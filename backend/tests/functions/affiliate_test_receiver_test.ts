import { receive } from "../../functions/affiliate-test/index.ts";
const a = "whsec_" + crypto.randomUUID(), b = "whsec_" + crypto.randomUUID();
const platform = {
    id: "evt_sample",
    object: "event",
    livemode: false,
    type: "invoice.payment_succeeded",
  },
  connect = { ...platform, type: "payout.paid", account: "acct_sample" };
for (
  const [name, scope, body, secret, status] of [
    ["platform", "platform", platform, a, 200],
    ["connected", "connect", connect, b, 200],
    ["wrong signature", "connect", connect, a, 400],
    ["wrong scope", "platform", connect, a, 400],
    ["live", "platform", { ...platform, livemode: true }, a, 400],
    ["missing mode", "platform", { ...platform, livemode: undefined }, a, 400],
    ["expired", "platform", platform, a, 400],
    ["unlisted", "platform", { ...platform, type: "customer.created" }, a, 400],
    ["unset", "platform", platform, a, 503],
    ["same secret", "platform", platform, a, 503],
    ["unsigned", "platform", platform, a, 400],
  ] as const
) {
  Deno.test(name, async () => {
    const t = Math.floor(Date.now() / 1000) - (name === "expired" ? 600 : 0),
      raw = JSON.stringify(body),
      enc = new TextEncoder();
    const k = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = Array.from(
      new Uint8Array(
        await crypto.subtle.sign("HMAC", k, enc.encode(`${t}.${raw}`)),
      ),
      (v) => v.toString(16).padStart(2, "0"),
    ).join("");
    const res = await receive(
      new Request("https://example.org/?scope=" + scope, {
        method: "POST",
        body: raw,
        headers: {
          "Stripe-Signature": name === "unsigned" ? "" : `t=${t},v1=${sig}`,
        },
      }),
      name === "unset" ? undefined : a,
      name === "same secret" ? a : b,
    );
    if (res.status !== status) throw Error(String(res.status));
  });
}
