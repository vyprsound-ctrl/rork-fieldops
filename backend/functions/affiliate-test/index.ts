const platform = [
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
  "transfer.created",
  "transfer.reversed",
];
const connected = [
  "account.updated",
  "payout.created",
  "payout.paid",
  "payout.updated",
  "payout.failed",
  "payout.canceled",
  "payout.reconciliation_completed",
];
const encoder = new TextEncoder();
export async function receive(
  req: Request,
  platformKey?: string,
  connectKey?: string,
) {
  const reject = (status: number) => new Response(null, { status });
  if (req.method !== "POST") return reject(405);
  const scope = new URL(req.url).searchParams.get("scope");
  if (scope !== "platform" && scope !== "connect") return reject(400);
  const secret = scope === "platform" ? platformKey : connectKey;
  if (!secret?.startsWith("whsec_") || platformKey === connectKey) {
    return reject(503);
  }
  const fields = (req.headers.get("Stripe-Signature") ?? "").split(",").map(
    (v) => v.trim(),
  );
  const t = fields.find((v) => /^t=\d+$/.test(v))?.slice(2);
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return reject(400);
  const raw = await req.text();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  let valid = false;
  for (const field of fields) {
    if (!/^v1=[a-f0-9]{64}$/i.test(field)) continue;
    const bytes = Uint8Array.from(
      field.slice(3).match(/../g)!,
      (x) => parseInt(x, 16),
    );
    if (
      await crypto.subtle.verify(
        "HMAC",
        key,
        bytes,
        encoder.encode(`${t}.${raw}`),
      )
    ) {
      valid = true;
      break;
    }
  }
  if (!valid) return reject(400);
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return reject(400);
  }
  if (
    event?.livemode !== false || event.object !== "event" ||
    !/^evt_[a-zA-Z0-9_]+$/.test(event.id) ||
    !(scope === "connect"
      ? typeof event.account === "string" && event.account.startsWith("acct_")
      : event.account == null)
  ) return reject(400);
  if (!(scope === "connect" ? connected : platform).includes(event.type)) {
    return reject(400);
  }
  console.info("affiliate_test_received", scope, event.type, event.id);
  return Response.json({
    received: true,
    scope,
    type: event.type,
    livemode: false,
  });
}
if (import.meta.main) {
  Deno.serve((req) =>
    receive(
      req,
      Deno.env.get("AFFILIATE_TEST_PLATFORM_SIGNING_SECRET"),
      Deno.env.get("AFFILIATE_TEST_CONNECT_SIGNING_SECRET"),
    )
  );
}
