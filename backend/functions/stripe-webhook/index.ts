import {bankEvent,configured} from "../_shared/affiliateMoney.ts";
import { corsHeaders, createAdminClient, jsonResponse } from "../_shared/auth.ts";
import { isStripeConfigured, StripeError, stripeRequest, verifyStripeSignature } from "../_shared/stripe.ts";
import { refundInventoryCharge } from "../_shared/inventorySubscriptions.ts";
import { syncStripeSubscription } from "../_shared/webSubscriptions.ts";

/// The authoritative source of payment truth.
///
/// NOTHING ELSE MARKS AN INVOICE PAID. The iOS app can report that a payment
/// sheet closed successfully; that is a UI event, not money. Only a
/// signature-verified event from Stripe, processed here, moves an invoice to
/// paid or part-paid.
///
/// SECURITY MODEL
///   1. Signature first. The body is verified against STRIPE_WEBHOOK_SECRET,
///      STRIPE_CONNECT_WEBHOOK_SECRET (connected-account events) or
///      STRIPE_SUBSCRIPTIONS_WEBHOOK_SECRET (the separate Stripe endpoint for
///      Harbour South's own web subscriptions) before it is parsed. Each Stripe
///      endpoint signs with its own secret; any one matching is enough. An
///      unsigned or stale payload never reaches any logic.
///   2. Company is resolved from the connected account id or from metadata
///      written by our own code at creation time — never from a company_id in
///      the event body.
///   3. Idempotency is a primary key. The event id is inserted into
///      `stripe_events` before the work is done; a duplicate delivery loses the
///      insert and returns 200 without repeating anything.
///
/// FLOW SEPARATION
///   Events carrying an `account` field belong to FLOW B (a customer paying the
///   trade business). Events without one belong to FLOW A (the trade business
///   paying Harbour South). They are dispatched separately and can never be
///   confused for one another.

interface StripeEvent {
  id: string;
  type: string;
  livemode?: boolean;
  account?: string;
  data: { object: Record<string, unknown> };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const payload = await req.text();
  const signature = req.headers.get("Stripe-Signature");

  const platformSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  const connectSecret = Deno.env.get("STRIPE_CONNECT_WEBHOOK_SECRET") ?? platformSecret;
  const subscriptionsSecret = Deno.env.get("STRIPE_SUBSCRIPTIONS_WEBHOOK_SECRET");

  if (!platformSecret && !connectSecret && !subscriptionsSecret) {
    console.error("[stripe-webhook] no webhook secret configured — refusing every event");
    return jsonResponse({ error: "Webhook not configured" }, 500);
  }

  // --- 1. Verify before parsing ------------------------------------------
  let verified = false;
  for (const secret of [platformSecret, connectSecret, subscriptionsSecret]) {
    if (!secret) continue;
    if (await verifyStripeSignature(payload, signature, secret)) {
      verified = true;
      break;
    }
  }

  if (!verified) {
    console.warn("[stripe-webhook] rejected an event with an invalid signature");
    return jsonResponse({ error: "Invalid signature" }, 400);
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return jsonResponse({ error: "Malformed payload" }, 400);
  }

  const admin = createAdminClient();

  // --- 2. Idempotency, arbitrated by the primary key ----------------------
  //
  // Claim the event id first. If the insert fails on a duplicate key this
  // delivery is a repeat and there is nothing to do — return 200 so Stripe
  // stops retrying.
  const { error: claimError } = await admin.from("stripe_events").insert({
    id: event.id,
    type: event.type,
    account_id: event.account ?? null,
    livemode: event.livemode ?? false,
  });

  if (claimError) {
    if (claimError.code === "23505") {
      return jsonResponse({ received: true, duplicate: true });
    }
    console.error("[stripe-webhook] could not claim the event", claimError.message);
    // 500 makes Stripe retry, which is correct: we have not processed it.
    return jsonResponse({ error: "Could not record the event" }, 500);
  }

  let outcome = "ignored";
  let companyId: string | null = null;
  let errorDetail: string | null = null;

  try {
    const object = event.data.object;

    // --- 3. Resolve the company, server-side only -------------------------
    if (event.account) {
      // FLOW B. The connected account IS the tenant key.
      const { data } = await admin
        .from("stripe_connect_accounts")
        .select("company_id")
        .eq("stripe_account_id", event.account)
        .maybeSingle();
      companyId = data?.company_id ?? null;
    } else {
      // FLOW A, or a platform-side object for FLOW B (checkout sessions for SMS
      // credits are created on the platform). Metadata here was written by our
      // own functions, never by a client.
      const metadata = (object.metadata ?? {}) as Record<string, string>;
      companyId = metadata.company_id ?? null;

      if (!companyId && typeof object.customer === "string") {
        const { data } = await admin
          .from("company_subscriptions")
          .select("company_id")
          .eq("stripe_customer_id", object.customer)
          .maybeSingle();
        companyId = data?.company_id ?? null;
      }
    }

    switch (event.type) {
      // ---------- FLOW B: a customer paid the trade business --------------
      case "payment_intent.succeeded":
        outcome = await handlePaymentSucceeded(admin, object, event.account ?? null, companyId);
        break;

      case "payment_intent.payment_failed":
        outcome = await handlePaymentFailed(admin, object, "failed");
        break;

      case "payment_intent.canceled":
        outcome = await handlePaymentFailed(admin, object, "cancelled");
        break;

      case "charge.refunded": {
        const refundInvoiceId = typeof object.invoice === "string" ? object.invoice : null;
        let affiliateOutcome: string | null = null;
        if (!event.account && refundInvoiceId) {
          const { data: reversedId } = await admin.rpc("partner_reverse_commission", { p_stripe_invoice_id: refundInvoiceId, p_reason: "Subscription charge refunded." });
          if (reversedId) affiliateOutcome = "partnerCommissionReversed";
        }
        outcome = !event.account && isStripeConfigured() ? await refundInventoryCharge(admin, object) : "notInventoryRefund";
        if (outcome === "notInventoryRefund") outcome = affiliateOutcome ?? await handleChargeRefunded(admin, object, companyId);
        break;
      }

      case "payout.paid": case "payout.failed": case "payout.updated": case "payout.reconciliation_completed":
        if(event.account && typeof object.id==='string' && configured()){await bankEvent(event.account,object.id);outcome='affiliateBankChecked'}
        break;
      case "account.updated":
        outcome = event.account ? await syncPartnerAccount(admin, object) : await handleAccountUpdated(admin, object, companyId);
        if (outcome === "noPartnerAccount" && event.account) outcome = await handleAccountUpdated(admin, object, companyId);
        break;

      // ---------- Platform checkout: web subscription or SMS credits -------
      case "checkout.session.completed":
        if (!event.account && object.mode === "subscription") {
          outcome = await handleSubscriptionEvent(admin, object.subscription, companyId);
        } else {
          outcome = await handleCheckoutCompleted(admin, object);
        }
        break;

      // ---------- FLOW A: Harbour South's own subscription (web) ----------
      // Every subscription event re-reads the subscription from Stripe and
      // applies it through apply_stripe_subscription(), which never touches a
      // company that is on a live Apple plan.
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        if (event.account) { outcome = "ignoredConnectedAccount"; break; }
        outcome = await handleSubscriptionEvent(admin, object.id, companyId);
        break;

      case "invoice.payment_failed":
      case "invoice.payment_succeeded":
        if (event.account) { outcome = "ignoredConnectedAccount"; break; }
        outcome = await handleSubscriptionInvoice(admin, object, event.type === "invoice.payment_failed", companyId);
        break;

      default:
        outcome = "unhandled";
    }
  } catch (err) {
    errorDetail = err instanceof Error ? err.message : String(err);
    outcome = "error";
    console.error(`[stripe-webhook] ${event.type} failed`, errorDetail);
  }

  await admin.from("stripe_events").update({
    company_id: companyId,
    processed_at: new Date().toISOString(),
    outcome,
    error_detail: errorDetail,
  }).eq("id", event.id);

  // A handler failure still returns 200 once recorded: the event is stored with
  // its error for replay, and letting Stripe hammer a deterministic failure
  // helps nobody.
  return jsonResponse({ received: true, outcome });
});

// ---------------------------------------------------------------------------
// FLOW B handlers
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
async function handlePaymentSucceeded(
  admin: any,
  intent: Record<string, unknown>,
  account: string | null,
  companyId: string | null,
): Promise<string> {
  const intentId = String(intent.id);

  // The invoice is taken from OUR record of the intent, not from the event's
  // metadata: the payment_intents row was written by this backend when the
  // intent was created, so it cannot have been influenced by a client.
  const { data: record } = await admin
    .from("payment_intents")
    .select("id,company_id,invoice_id,amount_cents,currency_code,application_fee_cents,stripe_account_id")
    .eq("stripe_payment_intent_id", intentId)
    .maybeSingle();

  if (!record) return "unknownIntent";
  if (companyId && record.company_id !== companyId) return "companyMismatch";

  const amountReceived = Number(intent.amount_received ?? intent.amount ?? record.amount_cents);
  const applicationFee = Number(intent.application_fee_amount ?? record.application_fee_cents ?? 0);

  // The charge id and Stripe's own processing fee. That fee is a DIFFERENT
  // number from Harbour South's application fee and is only known once the
  // balance transaction has settled. Absent is recorded as null, never as zero.
  const resolved = await resolveCharge(intent, account ?? record.stripe_account_id ?? null);
  const chargeId = resolved.id;
  const processingFee = resolved.processingFeeCents;

  const net = processingFee === null
    ? amountReceived - applicationFee
    : amountReceived - applicationFee - processingFee;

  // record_payment re-derives the invoice balance and status inside one
  // transaction, so a payment without a re-derived balance is not expressible.
  const { error: paymentError } = await admin.rpc("record_payment_from_stripe", {
    p_invoice: record.invoice_id,
    p_company: record.company_id,
    p_amount_cents: amountReceived,
    p_intent: intentId,
    p_charge: chargeId,
    p_account: account ?? record.stripe_account_id,
    p_application_fee_cents: applicationFee,
    p_processing_fee_cents: processingFee,
    p_net_cents: net,
    p_currency: String(intent.currency ?? record.currency_code ?? "usd"),
  });

  if (paymentError) {
    // Fall back to a direct insert guarded by the unique index on the intent id,
    // so a missing helper function cannot lose a real payment.
    const { error: insertError } = await admin.from("payments").insert({
      company_id: record.company_id,
      invoice_id: record.invoice_id,
      amount: amountReceived / 100,
      method: "stripe",
      status: "succeeded",
      stripe_payment_intent_id: intentId,
      stripe_charge_id: chargeId,
      stripe_account_id: account ?? record.stripe_account_id,
      application_fee_cents: applicationFee,
      processing_fee_cents: processingFee,
      net_cents: net,
      currency_code: String(intent.currency ?? "usd"),
      paid_by_customer: true,
      is_simulated: false,
      received_at: new Date().toISOString(),
      recorded_by_user_id: null,
      reference: intentId,
    });

    if (insertError && insertError.code !== "23505") {
      throw new Error(`payment not recorded: ${paymentError.message} / ${insertError.message}`);
    }
    if (insertError?.code === "23505") return "alreadyRecorded";
  }

  await admin.from("payment_intents")
    .update({ status: "succeeded", updated_at: new Date().toISOString() })
    .eq("id", record.id);

  return "paymentRecorded";
}

/// Resolves the charge behind a PaymentIntent, and Stripe's processing fee.
///
/// `intent.charges` was REMOVED from the Stripe API in 2022-11-15 and does not
/// exist on this project's pinned version, so reading it silently produced a
/// null charge id and a null processing fee on every live payment. The current
/// representation is `latest_charge`, which arrives as a bare id string in a
/// webhook payload and has to be fetched to see its balance transaction.
///
/// The fetch is ON BEHALF OF the connected account, because a FLOW B charge
/// lives on the merchant's account and is invisible to a platform-scoped read.
///
/// This NEVER throws. A payment we cannot fully annotate is still a real
/// payment: the fee is recorded as null rather than guessed, and the invoice is
/// still settled by the caller.
async function resolveCharge(
  intent: Record<string, unknown>,
  account: string | null,
): Promise<{ id: string | null; processingFeeCents: number | null }> {
  const feeOf = (charge: Record<string, unknown> | undefined): number | null => {
    const balanceTransaction = charge?.balance_transaction;
    if (balanceTransaction && typeof balanceTransaction === "object") {
      const fee = (balanceTransaction as { fee?: number }).fee;
      return fee === undefined || fee === null ? null : Number(fee);
    }
    return null;
  };

  const latest = intent.latest_charge;

  // Already expanded by whoever produced the payload.
  if (latest && typeof latest === "object") {
    const charge = latest as Record<string, unknown>;
    return { id: charge.id ? String(charge.id) : null, processingFeeCents: feeOf(charge) };
  }

  if (typeof latest === "string" && latest.length > 0) {
    if (!isStripeConfigured()) return { id: latest, processingFeeCents: null };
    try {
      const charge = await stripeRequest<Record<string, unknown>>(
        `/charges/${latest}`,
        { expand: ["balance_transaction"] },
        { method: "GET", stripeAccount: account ?? undefined },
      );
      return { id: charge.id ? String(charge.id) : latest, processingFeeCents: feeOf(charge) };
    } catch (err) {
      // The id is still known and worth recording even when the expansion fails.
      const detail = err instanceof StripeError ? err.message : String(err);
      console.error("[stripe-webhook] could not expand the charge", detail);
      return { id: latest, processingFeeCents: null };
    }
  }

  // Pre-2022 payload shape, kept only so an old replayed event still resolves.
  const legacy = (intent.charges ?? {}) as { data?: Array<Record<string, unknown>> };
  const first = legacy.data?.[0];
  if (first) return { id: first.id ? String(first.id) : null, processingFeeCents: feeOf(first) };

  return { id: null, processingFeeCents: null };
}

// deno-lint-ignore no-explicit-any
async function handlePaymentFailed(
  admin: any,
  intent: Record<string, unknown>,
  status: "failed" | "cancelled",
): Promise<string> {
  const intentId = String(intent.id);
  const lastError = (intent.last_payment_error ?? {}) as { message?: string };

  // The invoice is deliberately left exactly as it was. A failed payment
  // changes nothing about what is owed.
  const { error } = await admin.from("payment_intents").update({
    status,
    updated_at: new Date().toISOString(),
  }).eq("stripe_payment_intent_id", intentId);

  if (error) throw new Error(error.message);
  return `payment${status === "failed" ? "Failed" : "Cancelled"}`;
}

/// Stripe's own answer about whether this connected account can trade.
///
/// An owner who completes Stripe in the browser and never reopens the app is
/// still moved onto Harbour South Payments here. `adopt_harbour_south_payments()`
/// re-checks `charges_enabled` from the row updated immediately above and is
/// idempotent. It changes the payment model only — no subscription benefit.
// deno-lint-ignore no-explicit-any
// Partner Connect payout accounts report charges/payouts enablement here
// (connected-account event). Matched by stripe_account_id server-side.
// deno-lint-ignore no-explicit-any
async function syncPartnerAccount(admin: any, account: Record<string, unknown>): Promise<string> {
  const id = String(account.id ?? "");
  if (!id.startsWith("acct_")) return "noPartnerAccount";
  const { data } = await admin.from("partner_profiles").select("id").eq("stripe_account_id", id).maybeSingle();
  if (!data) return "noPartnerAccount";
  const req = (account.requirements ?? {}) as { currently_due?: string[] };
  await admin.rpc("partner_sync_stripe_account", {
    p_stripe_account_id: id, p_charges: account.charges_enabled ?? false,
    p_payouts: account.payouts_enabled ?? false, p_details: account.details_submitted ?? false,
    p_due: req.currently_due?.join(", ") ?? null,
  });
  return "partnerAccountSynced";
}

async function handleAccountUpdated(
  admin: any,
  account: Record<string, unknown>,
  companyId: string | null,
): Promise<string> {
  const requirements = (account.requirements ?? {}) as { currently_due?: string[]; disabled_reason?: string | null };
  const { error } = await admin.from("stripe_connect_accounts").update({
    charges_enabled: Boolean(account.charges_enabled),
    payouts_enabled: Boolean(account.payouts_enabled),
    details_submitted: Boolean(account.details_submitted),
    requirements_due: requirements.currently_due ?? [],
    disabled_reason: requirements.disabled_reason ?? null,
    onboarded_at: account.charges_enabled ? new Date().toISOString() : null,
    last_synced_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("stripe_account_id", String(account.id));

  if (error) throw new Error(error.message);

  if (!account.charges_enabled || !companyId) return "accountUpdated";

  const { error: adoptError } = await admin.rpc("adopt_harbour_south_payments", { p_company: companyId });

  // A failed model update must never fail the event: the account genuinely
  // can take payments now, and that fact is already recorded above.
  if (adoptError) {
    console.error("[stripe-webhook] payment model update failed", adoptError.message);
    return "accountUpdated";
  }

  return "accountUpdated:harbourSouthPayments";
}

/// Re-derives an invoice's paid amount, balance and status from its payment
/// rows, exactly the way `record_payment_from_stripe` does on the way in.
///
/// Sums rather than increments, so a refund, a replay or a manual correction
/// all converge on the same answer instead of drifting a counter. Every query
/// is filtered on company_id as well as invoice id, so tenancy still holds even
/// though this runs under the service role.
// deno-lint-ignore no-explicit-any
async function rederiveInvoice(admin: any, invoiceId: string, companyId: string): Promise<string> {
  const { data: invoice, error: invoiceError } = await admin
    .from("invoices")
    .select("id,total,status")
    .eq("id", invoiceId)
    .eq("company_id", companyId)
    .maybeSingle();

  if (invoiceError) throw new Error(invoiceError.message);
  if (!invoice) return "unknownInvoice";

  // A voided invoice is a closed book. A refund does not reopen it.
  if (invoice.status === "void") return "void";

  const { data: rows, error: rowsError } = await admin
    .from("payments")
    .select("amount")
    .eq("invoice_id", invoiceId)
    .eq("company_id", companyId)
    .eq("status", "succeeded");

  if (rowsError) throw new Error(rowsError.message);

  const paid = (rows ?? []).reduce(
    (running: number, row: { amount: number | string }) => running + Number(row.amount ?? 0),
    0,
  );
  const total = Number(invoice.total ?? 0);
  const balance = Math.max(total - paid, 0);

  // Only ever moves a settled invoice back to what the money now says. An
  // invoice that was never paid keeps whatever lifecycle status it already had
  // (draft, sent, viewed, overdue) — a refund is not a reason to overwrite it.
  let status: string = invoice.status;
  if (paid > 0 && balance <= 0) {
    status = "paid";
  } else if (paid > 0) {
    status = "partPaid";
  } else if (invoice.status === "paid" || invoice.status === "partPaid") {
    status = "sent";
  }

  const { error: updateError } = await admin.from("invoices").update({
    amount_paid: paid,
    balance,
    status,
    paid_at: paid > 0 && balance <= 0 ? new Date().toISOString() : null,
    updated_at: new Date().toISOString(),
  }).eq("id", invoiceId).eq("company_id", companyId);

  if (updateError) throw new Error(updateError.message);
  return status;
}

/// A customer payment was refunded by the trade business.
///
/// Uses the EXISTING payments row and the existing `refunded` payment_status.
/// There is no separate refunds table and no second ledger: a full refund stops
/// the row counting towards the invoice, and a partial refund reduces it to
/// what the business actually kept, with the gross preserved in the note.
///
/// Refunds are issued by the merchant in their own Stripe dashboard, so this
/// handler is the only way that fact ever reaches the invoice.
// deno-lint-ignore no-explicit-any
async function handleChargeRefunded(
  admin: any,
  charge: Record<string, unknown>,
  companyId: string | null,
): Promise<string> {
  const chargeId = String(charge.id);
  const intentId = typeof charge.payment_intent === "string" ? charge.payment_intent : null;

  const columns =
    "id,company_id,invoice_id,amount,status,note,processing_fee_cents,application_fee_cents";

  // Match on the charge first, then on the intent: a payment recorded before
  // the latest_charge fix may carry a null stripe_charge_id.
  const { data: byCharge } = await admin
    .from("payments").select(columns).eq("stripe_charge_id", chargeId).maybeSingle();

  let payment = byCharge ?? null;

  if (!payment && intentId) {
    const { data: byIntent } = await admin
      .from("payments").select(columns).eq("stripe_payment_intent_id", intentId).maybeSingle();
    payment = byIntent ?? null;
  }

  if (!payment) return "unknownCharge";
  // The connected account that sent the event must own the payment.
  if (companyId && payment.company_id !== companyId) return "companyMismatch";
  if (payment.status === "refunded") return "alreadyRefunded";

  const grossCents = Math.round(Number(payment.amount ?? 0) * 100);
  const chargeCents = Number(charge.amount ?? grossCents);
  const refundedCents = Number(charge.amount_refunded ?? 0);
  if (refundedCents <= 0) return "noRefundAmount";

  const fullyRefunded = charge.refunded === true || refundedCents >= chargeCents;
  const stamp = new Date().toISOString();
  const update: Record<string, unknown> = {};

  if (fullyRefunded) {
    // The gross stays on the row as the historical fact of what was taken. The
    // status is what stops it counting towards the invoice.
    update.status = "refunded";
    update.note = appendNote(payment.note, `Refunded in full (${money(refundedCents)}) on ${stamp}.`);
  } else {
    const retainedCents = Math.max(grossCents - refundedCents, 0);
    update.amount = retainedCents / 100;
    update.net_cents = retainedCents -
      Number(payment.application_fee_cents ?? 0) -
      Number(payment.processing_fee_cents ?? 0);
    update.note = appendNote(
      payment.note,
      `Partially refunded ${money(refundedCents)} of ${money(grossCents)} on ${stamp}.`,
    );
  }

  const { error: paymentError } = await admin.from("payments").update(update).eq("id", payment.id);
  if (paymentError) throw new Error(paymentError.message);

  // What is owed has changed, so the invoice has to be re-derived. Without this
  // a refunded invoice would still read "paid in full".
  const status = await rederiveInvoice(admin, payment.invoice_id, payment.company_id);

  return `refund:${fullyRefunded ? "full" : "partial"}:${status}`;
}

function appendNote(existing: string | null, addition: string): string {
  const base = (existing ?? "").trim();
  return base.length > 0 ? `${base}\n${addition}` : addition;
}

function money(cents: number): string {
  return (cents / 100).toFixed(2);
}

// ---------------------------------------------------------------------------
// SMS credit purchase
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
async function handleCheckoutCompleted(admin: any, session: Record<string, unknown>): Promise<string> {
  if (session.payment_status !== "paid") return "checkoutUnpaid";

  const { data: purchase } = await admin
    .from("sms_credit_purchases")
    .select("id,status")
    .eq("stripe_checkout_session_id", String(session.id))
    .maybeSingle();

  if (!purchase) return "unknownPurchase";

  // credit_sms_purchase is itself idempotent — an already-credited purchase
  // returns 'alreadyCredited' and writes no second ledger row.
  const { data, error } = await admin.rpc("credit_sms_purchase", { p_purchase: purchase.id });
  if (error) throw new Error(error.message);

  const result = Array.isArray(data) ? data[0] : data;
  return `sms:${result?.outcome ?? "unknown"}`;
}

// ---------------------------------------------------------------------------
// FLOW A handlers — Harbour South's subscription
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
async function handleSubscriptionEvent(admin: any, subscription: unknown, companyId: string | null): Promise<string> {
  const id = typeof subscription === "string"
    ? subscription
    : subscription && typeof subscription === "object"
    ? String((subscription as { id?: string }).id ?? "")
    : "";
  if (!id.startsWith("sub_")) return "noSubscription";
  if (!isStripeConfigured()) return "stripeNotConfigured";
  const result = await syncStripeSubscription(admin, id, companyId);
  return result.outcome;
}

/// A subscription invoice was paid or failed. The subscription itself is the
/// source of truth, so it is re-read and re-applied. A failed payment is also
/// noted for the owner, but only on a company that is billed through Stripe:
/// an Apple company's row is never written from here.
// deno-lint-ignore no-explicit-any
async function handleSubscriptionInvoice(
  admin: any,
  invoice: Record<string, unknown>,
  failed: boolean,
  companyId: string | null,
): Promise<string> {
  // Newer Stripe API versions moved the field under `parent`.
  const parent = (invoice.parent ?? {}) as { subscription_details?: { subscription?: unknown } };
  const subscription = invoice.subscription ?? parent.subscription_details?.subscription;
  if (!subscription) return "notASubscriptionInvoice";
  const outcome = await handleSubscriptionEvent(admin, subscription, companyId);

  const subscriptionId = typeof subscription === "string" ? subscription : String((subscription as { id?: string }).id ?? "");
  if (failed && subscriptionId) {
    const lastError = (invoice.last_finalization_error as { message?: string } | undefined)?.message;
    await admin.from("company_subscriptions").update({
      last_payment_failure: lastError ?? "The card on file was declined.",
      last_payment_failed_at: new Date().toISOString(),
    }).eq("stripe_subscription_id", subscriptionId).eq("store", "stripe");
  } else if (subscriptionId) {
    await admin.from("company_subscriptions").update({ last_payment_failure: null })
      .eq("stripe_subscription_id", subscriptionId).eq("store", "stripe");
    // Partner commission: ONLY from this signature-verified paid invoice.
    // Amount is Stripe's amount_paid; company/tier come from our own rows.
    const amountPaid = Number(invoice.amount_paid ?? 0);
    const invoiceId = String(invoice.id ?? "");
    if (invoice.currency === "usd" && invoice.status === "paid" && !invoice.paid_out_of_band && amountPaid > 0 && invoiceId.startsWith("in_")) {
      const { data: subRow } = await admin.from("company_subscriptions")
        .select("company_id,tier_id,billing_period").eq("store","stripe").eq("stripe_subscription_id", subscriptionId).maybeSingle();
      if(!subRow || (companyId && companyId!==subRow.company_id))return outcome;
      const lines = ((invoice.lines as {data?:unknown})?.data ?? []) as Array<{ period?: { start?: number; end?: number } }>;
      const periodStart = lines[0]?.period?.start ? new Date(Number(lines[0].period.start) * 1000).toISOString() : null;
      const periodEnd = lines[0]?.period?.end ? new Date(Number(lines[0].period.end) * 1000).toISOString() : null;
      await admin.rpc("partner_record_commission", {
        p_stripe_invoice_id: invoiceId, p_stripe_subscription_id: subscriptionId,
        p_company_id: subRow.company_id, p_amount_paid_cents: amountPaid,
        p_tier_id: subRow?.tier_id ?? null, p_billing_period: subRow.billing_period,
        p_period_start: periodStart, p_period_end: periodEnd,
      });
    }
  }
  return outcome;
}
