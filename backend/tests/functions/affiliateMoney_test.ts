import { enabled, matches } from "../../functions/_shared/affiliateMoney.ts";
Deno.test("no implicit activation or mismatched Stripe environments", () => {
  if (
    enabled("sk_live_example") || enabled("sk_live_example", "sandbox") ||
    enabled("sk_test_example", "live-approved") ||
    !enabled("sk_test_example", "sandbox") ||
    !enabled("sk_live_example", "live-approved")
  ) throw Error("mode");
});
Deno.test("transfer must match request, destination, amount and currency without reversal", () => {
  const p = {
    id: "1",
    stripe_account_id: "acct",
    amount_cents: 500,
    partner_id: "a",
    stripe_transfer_id: null,
    stripe_payout_id: null,
    approved_by: "o",
    bank_state: null,
  };
  const t = {
    id: "tr",
    destination: "acct",
    metadata: { request: "1" },
    amount: 500,
    amount_reversed: 0,
    currency: "usd",
    destination_payment: "py",
  };
  if (!matches(p, t)) throw Error("valid");
  for (
    const change of [
      { amount: 499 },
      { destination: "b" },
      { metadata: { request: "2" } },
      { currency: "gbp" },
      { amount_reversed: 1 },
      { destination_payment: "" },
    ]
  ) if (matches(p, { ...t, ...change })) throw Error("invalid");
});
