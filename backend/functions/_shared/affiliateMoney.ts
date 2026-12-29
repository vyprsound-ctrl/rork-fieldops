import { createAdminClient } from "./auth.ts";
import { stripeRequest, stripeSecret } from "./stripe.ts";
export function enabled(key: string, mode?: string) {
  return (mode === "sandbox" && key.startsWith("sk_test_")) ||
    (mode === "live-approved" && key.startsWith("sk_live_"));
}
export function configured() {
  return enabled(stripeSecret(), Deno.env.get("AFFILIATE_TRANSFER_MODE"));
}
type Row = {
  id: string;
  partner_id: string;
  stripe_account_id: string;
  amount_cents: number;
  stripe_transfer_id: string | null;
  stripe_payout_id: string | null;
  approved_by: string;
  bank_state: string | null;
};
type Transfer = {
  id: string;
  destination: string;
  destination_payment: string;
  currency: string;
  amount: number;
  amount_reversed: number;
  metadata: { request: string };
};
type Bank = {
  id: string;
  automatic: boolean;
  status: string;
  currency: string;
};
export function matches(p: Row, t: Transfer) {
  return t.destination === p.stripe_account_id &&
    t.metadata?.request === p.id && t.amount === p.amount_cents &&
    t.currency === "usd" && !t.amount_reversed && !!t.destination_payment;
}
const get = <T>(
  path: string,
  stripeAccount?: string,
  params: Record<string, unknown> = {},
) => stripeRequest<T>(path, params, { method: "GET", stripeAccount });
async function record(p: Row, stage: string, tr?: string, po?: string) {
  const { error } = await createAdminClient().rpc("partner_dispatch", {
    x: p.id,
    actor: p.approved_by,
    dest: p.stripe_account_id,
    cents: p.amount_cents,
    stage,
    tr,
    po,
  });
  if (error) throw Error(error.message);
}
export async function send(p: Row, actor: string) {
  const acct = await get<
    {
      payouts_enabled: boolean;
      details_submitted: boolean;
      metadata: { partner_id: string };
      capabilities: { transfers: string };
      requirements: { disabled_reason?: string };
      settings: { payouts: { schedule: { interval: string } } };
    }
  >(`/accounts/${p.stripe_account_id}`);
  if (
    !acct.payouts_enabled || !acct.details_submitted ||
    acct.metadata?.partner_id !== p.partner_id ||
    acct.capabilities?.transfers !== "active" ||
    acct.requirements?.disabled_reason ||
    acct.settings?.payouts.schedule.interval === "manual"
  ) return "Stripe verification or automatic bank payouts required.";
  const bal = await get<{ available: { amount: number; currency: string }[] }>(
    "/balance",
  );
  if (
    !bal.available.some((b) =>
      b.currency === "usd" && b.amount >= p.amount_cents
    )
  ) return "Insufficient available USD balance.";
  const { data, error } = await createAdminClient().from("partner_commissions")
    .select("stripe_invoice_id,amount_paid_cents").eq("payout_id", p.id).eq(
      "status",
      "payout_pending",
    ).limit(101);
  if (error || !data?.length || data.length > 100) {
    return "Review invoice list before dispatch.";
  }
  for (const c of data) {
    const inv = await get<
      {
        paid: boolean;
        currency: string;
        amount_paid: number;
        charge: { paid: boolean; disputed: boolean; amount_refunded: number };
      }
    >(`/invoices/${encodeURIComponent(c.stripe_invoice_id)}`, undefined, {
      "expand[0]": "charge",
    });
    if (
      !inv.paid || inv.currency !== "usd" ||
      inv.amount_paid !== c.amount_paid_cents || !inv.charge?.paid ||
      inv.charge.disputed || inv.charge.amount_refunded
    ) return "Invoice unavailable, refunded or disputed. Review required.";
  }
  p.approved_by = actor;
  await record(p, "start");
  const t = await stripeRequest<Transfer>("/transfers", {
    amount: p.amount_cents,
    currency: "usd",
    destination: p.stripe_account_id,
    metadata: { request: p.id },
    transfer_group: `affiliate_${p.id}`,
  }, { idempotencyKey: `affiliate_${p.id}` });
  if (!matches(p, t)) throw Error("Transfer mismatch");
  await record(p, "transferred", t.id);
  return "Transferred to Stripe. Awaiting bank confirmation.";
}
export async function reconcile(p: Row, bankId?: string) {
  const account = p.stripe_account_id;
  const t = p.stripe_transfer_id
    ? await get<Transfer>(`/transfers/${p.stripe_transfer_id}`)
    : (await get<{ data: Transfer[] }>("/transfers", undefined, {
      transfer_group: `affiliate_${p.id}`,
      destination: account,
    })).data.find((v) => matches(p, v));
  if (!t || !matches(p, t)) {
    return "Transfer not verified. Do not resend; review in Stripe.";
  }
  if (!p.stripe_transfer_id) await record(p, "transferred", t.id);
  const id = p.stripe_payout_id || bankId;
  const banks = id
    ? [await get<Bank>(`/payouts/${id}`, account)]
    : (await get<{ data: Bank[] }>("/payouts", account, { limit: 10 })).data;
  for (const bank of banks) {
    if (!bank.automatic || bank.currency !== "usd") continue;
    if (!p.stripe_payout_id) {
      let cursor = "";
      let found = false;
      do {
        const page: {
          data: { id: string; source: string }[];
          has_more: boolean;
        } = await get("/balance_transactions", account, {
          payout: bank.id,
          limit: 100,
          ...(cursor ? { starting_after: cursor } : {}),
        });
        found = page.data.some((v) => v.source === t.destination_payment);
        cursor = page.has_more ? page.data.at(-1)?.id ?? "" : "";
      } while (cursor && !found);
      if (!found) continue;
    }
    await record(p, bank.status, t.id, bank.id);
    return "Stripe bank payout: " + bank.status;
  }
  return "Awaiting a matching automatic bank payout.";
}
export async function bankEvent(account: string, id: string) {
  const { data, error } = await createAdminClient().from("partner_payouts")
    .select("*").eq("stripe_account_id", account).in("status", [
      "processing",
      "paid",
    ]).not("transfer_started", "is", null).or(
      `stripe_payout_id.is.null,stripe_payout_id.eq.${id}`,
    );
  if (error) throw error;
  for (const p of data ?? []) await reconcile(p, id);
}
