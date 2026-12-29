import { configured,send,reconcile } from "../_shared/affiliateMoney.ts";
import { AuthError, corsHeaders, createAdminClient, jsonResponse, requireAuth } from "../_shared/auth.ts";
import { isStripeConfigured, StripeError, stripeRequest } from "../_shared/stripe.ts";

interface ConnectRequest { id?:string; action?: "send"|"sync"|"mode"|"status" | "onboard" | "dashboard"; }
interface StripeAccount { id: string; payouts_enabled?: boolean; charges_enabled?: boolean; details_submitted?: boolean; requirements?: { currently_due?: string[] }; }
function returnBase(): string { return Deno.env.get("APP_RETURN_URL") ?? "https://harboursouth.us"; }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  try {
    const { supabase, userId } = await requireAuth(req);
    if (!isStripeConfigured()) return jsonResponse({ configured: false, detail: "Payouts are not switched on yet. Contact help@harboursouth.us." }, 200);
    const body = (await req.json().catch(() => ({}))) as ConnectRequest;
    const action = body.action ?? "status";
    if(action==='mode'||action==='send'||action==='sync'){
      const {data:owner}=await supabase.rpc('hs_owner');if(owner!==true)return jsonResponse({error:'Owner required'},403);
      if(!configured())return jsonResponse({configured:false,detail:'Stripe transfers disabled pending sandbox verification.'});
      if(action==='mode')return jsonResponse({configured:true,detail:Deno.env.get('AFFILIATE_TRANSFER_MODE')});
      const {data:p}=await supabase.from('partner_payouts').select('*').eq('id',body.id).single();
      if(!p?.stripe_account_id||p.method!=='stripe_connect'||(action==='sync'&&!p.transfer_started))return jsonResponse({error:'No eligible Stripe request.'},400);
      return jsonResponse({configured:true,detail:action==='send'?await send(p,userId):await reconcile(p)});
    }
    const { data: profile } = await supabase.from("partner_profiles").select("id,stripe_account_id,payout_method,status,country_code").eq("user_id", userId).maybeSingle();
    if (!profile || profile.status!=="approved") return jsonResponse({ error: "No partner account for this user." }, 403);
    const admin = createAdminClient();
    let accountId: string | undefined = profile.stripe_account_id ?? undefined;

    if (!accountId && action === "onboard") {
      const acct = await stripeRequest<StripeAccount>("/accounts", {
        type: "express",
        country: profile.country_code ?? "US",
        capabilities: { transfers: { requested: true } },
        metadata: { partner_id: profile.id, kind: "harbour_south_partner_payout" },
      }, { idempotencyKey: `hs-partner-acct-${profile.id}` });
      accountId = acct.id;
      const { error } = await admin.from("partner_profiles").update({ stripe_account_id: accountId }).eq("id", profile.id);
      if (error) throw new Error(`could not link the Stripe account: ${error.message}`);
    }
    if (!accountId) return jsonResponse({ configured: true, connected: false });
    if (action === "dashboard") {
      const link = await stripeRequest<{ url: string }>(`/accounts/${accountId}/login_links`);
      return jsonResponse({ configured: true, url: link.url });
    }
    if (action === "onboard") {
      const link = await stripeRequest<{ url: string }>("/account_links", {
        account: accountId, type: "account_onboarding",
        refresh_url: `${returnBase()}/affiliate/payouts`,
        return_url: `${returnBase()}/affiliate/payouts`,
      });
      return jsonResponse({ configured: true, url: link.url });
    }
    // status: re-read from Stripe and sync through the definer RPC.
    const acct = await stripeRequest<StripeAccount>(`/accounts/${accountId}`, {}, { method: "GET" });
    const {error:syncError}=await admin.rpc("partner_sync_stripe_account", {
      p_stripe_account_id: accountId, p_charges: acct.charges_enabled ?? false,
      p_payouts: acct.payouts_enabled ?? false, p_details: acct.details_submitted ?? false,
      p_due: acct.requirements?.currently_due?.join(", ") ?? null,
    });
    if(syncError)throw syncError;
    return jsonResponse({ configured: true, connected: true, payouts_enabled: acct.payouts_enabled ?? false, details_submitted: acct.details_submitted ?? false, requirements_due: acct.requirements?.currently_due?.join(", ") ?? null });
  } catch (err) {
    if (err instanceof AuthError) return jsonResponse({ error: "Unauthorized" }, 401);
    if (err instanceof StripeError) { console.error("[partner-connect] stripe", err.statusCode, err.code, err.message); return jsonResponse({ error: "Stripe couldn't complete that just now." }, 502); }
    console.error("[partner-connect] unexpected", err instanceof Error ? err.message : err);
    return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
  }
});
