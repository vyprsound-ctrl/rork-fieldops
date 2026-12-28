// Handler rules for the Inventory add-on. Stripe is stubbed: no network, no charges.
// Run: deno test --allow-env backend/tests/functions/inventory_billing_test.ts
import { appleRpcArgs, appleTarget, INVENTORY_APPLE_PRODUCT } from "../../functions/_shared/appleRouting.ts";
import { applyInventorySubscription, refundInventoryCharge } from "../../functions/_shared/inventorySubscriptions.ts";

const eq = (a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};

function fakeAdmin(current: Record<string, unknown> | null) {
  const writes: Record<string, unknown>[] = [];
  const builder = {
    select: () => builder,
    eq: () => builder,
    maybeSingle: () => Promise.resolve({ data: current, error: null }),
    upsert: (row: Record<string, unknown>) => (writes.push(row), Promise.resolve({ error: null })),
    update: (row: Record<string, unknown>) => ({ eq: () => (writes.push(row), Promise.resolve({ error: null })) }),
  };
  return { admin: { from: () => builder }, writes };
}

const sub = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "sub_new", status, customer: "cus_1", current_period_end: 1_900_000_000, ...extra,
});

Deno.test("App Store products go to the right entitlement", () => {
  eq(appleTarget(INVENTORY_APPLE_PRODUCT).rpc, "inventory_apply_apple");
  eq(appleTarget("com.harboursouth.fieldops.solo.monthly").rpc, "apple_apply_transaction");
  eq("p_source" in appleRpcArgs("c", { productId: INVENTORY_APPLE_PRODUCT }, null, "app"), false);
  eq(appleRpcArgs("c", { productId: "plan" }, null, "app").p_source, "app");
});

Deno.test("card subscription: active, failed renewal, cancel at period end, ended", async () => {
  for (const [status, extra, renews, cancels] of [
    ["active", {}, true, false],
    ["past_due", {}, true, false],
    ["active", { cancel_at_period_end: true }, false, true],
    ["canceled", { canceled_at: 1_800_000_000 }, false, false],
  ] as const) {
    const { admin, writes } = fakeAdmin(null);
    eq(await applyInventorySubscription(admin, sub(status, extra), "c1"), `inventory:${status}`);
    eq([writes[0].status, writes[0].renews_at !== null, writes[0].cancel_at_period_end], [status, renews, cancels]);
  }
});

Deno.test("an old subscription never overwrites a live one", async () => {
  for (const provider of ["stripe", "apple"]) {
    const { admin, writes } = fakeAdmin({ provider, stripe_subscription_id: "sub_other", status: "active" });
    eq(await applyInventorySubscription(admin, sub("canceled"), "c1"), "inventory:ignored_other_active");
    eq(writes.length, 0);
  }
});

Deno.test("full refund ends the paid period; partial refunds and other charges are left alone", async () => {
  Deno.env.set("STRIPE_SECRET_KEY", "sk_test_stub");
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request) => {
    const path = String(url instanceof Request ? url.url : url);
    const body = path.includes("/charges/") ? { invoice: "in_1" } : { subscription: "sub_1" };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as typeof fetch;
  try {
    const { admin, writes } = fakeAdmin({ company_id: "c1", expires_at: "2027-01-28T00:00:00Z" });
    eq(await refundInventoryCharge(admin, { id: "ch_1", refunded: false }), "notInventoryRefund");
    eq(await refundInventoryCharge(admin, { id: "ch_1", refunded: true }), "inventory:refunded");
    eq(writes.map((w) => w.refunded_through), ["2027-01-28T00:00:00Z"]);
    const other = fakeAdmin(null);
    eq(await refundInventoryCharge(other.admin, { id: "ch_2", refunded: true }), "notInventoryRefund");
  } finally {
    globalThis.fetch = real;
  }
});
