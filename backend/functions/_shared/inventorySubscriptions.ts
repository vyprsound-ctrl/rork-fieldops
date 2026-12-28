import { stripeRequest } from "./stripe.ts";

/// The Inventory Management add-on: a second, separate Stripe subscription on
/// the company's existing customer. It never touches the plan entitlement.
export const INVENTORY_KIND = "inventory_addon";
export const INVENTORY_CENTS = 1499;
const PRODUCT_ID = "hs_inventory_addon";
const LIVE = ["active", "trialing", "past_due"];

// deno-lint-ignore no-explicit-any
type Admin = any;

export async function inventoryPrice(): Promise<string> {
  const lookupKey = `hs_inventory_monthly_${INVENTORY_CENTS}`;
  const found = await stripeRequest<{ data: Array<{ id: string }> }>(
    "/prices",
    { lookup_keys: [lookupKey], active: true, limit: 1 },
    { method: "GET" },
  );
  if (found.data[0]) return found.data[0].id;
  try {
    await stripeRequest(`/products/${PRODUCT_ID}`, {}, { method: "GET" });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    await stripeRequest("/products", { id: PRODUCT_ID, name: "FieldOps Inventory Management" }, { idempotencyKey: `hs-product-${PRODUCT_ID}` });
  }
  const price = await stripeRequest<{ id: string }>("/prices", {
    product: PRODUCT_ID,
    currency: "usd",
    unit_amount: INVENTORY_CENTS,
    recurring: { interval: "month" },
    lookup_key: lookupKey,
    nickname: "Inventory Management monthly",
  }, { idempotencyKey: `hs-price-${lookupKey}` });
  return price.id;
}

export interface InventorySub {
  id: string;
  status: string;
  customer: string;
  created?: number;
  start_date?: number;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  canceled_at?: number | null;
  current_period_end?: number;
  metadata?: Record<string, string>;
  items?: { data: Array<{ current_period_end?: number; price?: { id: string; product?: string } }> };
}

const iso = (seconds?: number | null) => (seconds ? new Date(seconds * 1000).toISOString() : null);

/// Writes the company's single inventory entitlement from a subscription that
/// was just read from Stripe. A dead subscription never overwrites a live one.
export async function applyInventorySubscription(admin: Admin, sub: InventorySub, companyId: string): Promise<string> {
  const { data: current, error: readError } = await admin
    .from("inventory_subscriptions")
    .select("provider,stripe_subscription_id,status")
    .eq("company_id", companyId)
    .maybeSingle();
  if (readError) throw new Error(readError.message);

  const live = LIVE.includes(sub.status);
  const otherIsLive = current && current.stripe_subscription_id !== sub.id && LIVE.includes(current.status);
  // 'comp' rows are placeholders and give way to a real purchase.
  if (otherIsLive && current.provider !== "comp") return "inventory:ignored_other_active";

  const periodEnd = iso(sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end);
  const now = new Date().toISOString();
  const { error } = await admin.from("inventory_subscriptions").upsert({
    company_id: companyId,
    provider: "stripe",
    stripe_customer_id: sub.customer,
    stripe_subscription_id: sub.id,
    product_id: PRODUCT_ID,
    status: sub.status,
    started_at: iso(sub.start_date ?? sub.created),
    renews_at: live && !sub.cancel_at_period_end && !sub.cancel_at ? periodEnd : null,
    expires_at: periodEnd,
    cancel_at_period_end: Boolean(sub.cancel_at_period_end) || Boolean(sub.cancel_at),
    cancelled_at: iso(sub.canceled_at),
    last_verified_at: now,
    updated_at: now,
  });
  if (error) throw new Error(`inventory entitlement: ${error.message}`);
  return `inventory:${sub.status}`;
}

/// A live add-on subscription already on this customer, if any.
export async function findLiveInventorySubscription(customer: string): Promise<InventorySub | null> {
  const list = await stripeRequest<{ data: InventorySub[] }>("/subscriptions", { customer, status: "all", limit: 30 }, { method: "GET" });
  return list.data.find((s) => s.metadata?.kind === INVENTORY_KIND && LIVE.includes(s.status)) ?? null;
}

/// A full refund of an add-on payment ends access for the period it paid for.
/// The next successful renewal (a later period) restores it.
export async function refundInventoryCharge(admin: Admin, charge: Record<string, unknown>): Promise<string> {
  if (charge.refunded !== true || typeof charge.id !== "string") return "notInventoryRefund";
  // Re-read the charge with our pinned API version: newer webhook payloads no longer carry `invoice`.
  const fresh = await stripeRequest<{ invoice?: string | null }>(`/charges/${charge.id}`, {}, { method: "GET" });
  if (!fresh.invoice) return "notInventoryRefund";
  const invoice = await stripeRequest<{ subscription?: string | null }>(`/invoices/${fresh.invoice}`, {}, { method: "GET" });
  if (!invoice.subscription) return "notInventoryRefund";
  const { data: row } = await admin
    .from("inventory_subscriptions")
    .select("company_id,expires_at")
    .eq("stripe_subscription_id", invoice.subscription)
    .maybeSingle();
  if (!row) return "notInventoryRefund";
  const { error } = await admin.from("inventory_subscriptions")
    .update({ refunded_through: row.expires_at, updated_at: new Date().toISOString() })
    .eq("company_id", row.company_id);
  if (error) throw new Error(error.message);
  return "inventory:refunded";
}
