import { supabase } from "./supabase";
import { AppError, rpc } from "./api";

export type PartnerStatus = "pending" | "approved" | "suspended" | "rejected" | "terminated";
export type CommissionStatus = "hold" | "payable" | "payout_pending" | "paid" | "reversed" | "void";

export interface PartnerProfile {
  id: string; user_id: string; code: string; display_name: string; legal_name: string | null;
  company_name: string | null; website: string | null; country_code: string | null;
  payout_method: string; tax_id_last4: string | null;
  status: PartnerStatus; status_reason: string | null; plan_id: string | null;
  commission_bps: number; stripe_account_id: string | null;
  stripe_charges_enabled: boolean; stripe_payouts_enabled: boolean; stripe_details_submitted: boolean;
  stripe_requirements_due: string | null; fraud_score: number; admin_notes?: string | null;
  terms_version: string | null; terms_accepted_at: string | null; approved_at: string | null;
  created_at: string; updated_at: string;
}
export interface PartnerLink { id: string; partner_id: string; name: string; slug: string; utm_source: string | null; utm_medium: string | null; utm_campaign: string | null; is_active: boolean; created_at: string; }
export interface PartnerCommission {
  id: string; partner_id: string; referral_id: string; company_id: string; tier_id: string | null;
  billing_period: string | null; stripe_invoice_id: string; amount_paid_cents: number;
  commission_bps: number; commission_cents: number; status: CommissionStatus;
  available_at: string; payout_id: string | null; verified_at: string; reversal_reason: string | null; created_at: string;
}
export interface PartnerPayout {
  id: string; partner_id: string; amount_cents: number; currency: string; status: string; method: string;
  bank_state:string|null; stripe_payout_id:string|null; transfer_started:string|null; stripe_transfer_id: string | null; failure_reason: string | null; created_at: string; paid_at: string | null;
}
export interface PartnerReferral { id: string; partner_id: string; code: string; status: string; referred_company_id: string | null; signed_up_at: string | null; converted_at: string | null; created_at: string; }
export interface PartnerPlan { fixed_cents?:number|null; id: string; partner_id: string | null; name: string; commission_bps: number; hold_days: number; payout_threshold_cents: number; recurring_months: number; is_default: boolean; is_active: boolean; }
export interface PartnerResource { id: string; title: string; description: string | null; kind: string; url: string | null; content: string | null; sort_order: number; }
export interface PartnerTerms { id: string; version: string; title: string; body: string; is_current: boolean; effective_at: string; }
export interface PartnerAlert { id: string; partner_id: string; referral_id: string | null; commission_id: string | null; alert_type: string; severity: string; status: string; details: Record<string, unknown>; created_at: string; }
export interface PartnerStats { clicks: number; signups: number; converted: number; excluded: number; hold_cents: number; payable_cents: number; pending_payout_cents: number; paid_cents: number; lifetime_cents: number; reversed_cents: number; open_alerts: number; }

export const usd = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
export const pct = (bps: number) => `${bps / 100}%`;
export const fmtDate = (iso: string | null) => iso ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(iso)) : "—";

const VISITOR_KEY = "hs_affiliate_visitor";
const REF_KEY = "hs_affiliate_ref";
export function visitorId(): string {
  try {
    let v = localStorage.getItem(VISITOR_KEY);
    if (!v) { v = crypto.randomUUID(); localStorage.setItem(VISITOR_KEY, v); }
    return v;
  } catch { return "unknown"; }
}
export function storedRef(): string | null { try { return localStorage.getItem(REF_KEY); } catch { return null; } }
export function storeRef(code: string) { try { localStorage.setItem(REF_KEY, code.toLowerCase()); } catch { /* private mode */ } }

export async function recordClick(code: string): Promise<void> {
  storeRef(code);
  try { await rpc("partner_record_click", { p_code: code, p_visitor_id: visitorId(), p_user_agent: navigator.userAgent, p_landing_path: window.location.pathname }); } catch { /* tracking never blocks the visitor */ }
}

/** Called by the customer signup page before signUp, and again with a session. */
export async function attributeSignup(code?: string | null): Promise<void> {
  const ref = (code ?? storedRef())?.toLowerCase();
  if (!ref) return;
  storeRef(ref);
  try { await rpc("partner_attribute_signup", { p_code: ref, p_visitor_id: visitorId(), p_user_agent: navigator.userAgent }); } catch { /* attribution is best-effort at signup */ }
}
export async function bindReferralToCompany(): Promise<void> {
  try { await rpc("partner_bind_referral_to_company", { p_code: storedRef(), p_visitor_id: visitorId() }); } catch { /* company may not exist yet; retried from dashboard/session */ }
}

export async function myProfile(userId: string): Promise<PartnerProfile | null> {
  const { data, error } = await supabase.from("partner_profiles").select("id,user_id,code,display_name,legal_name,company_name,website,country_code,payout_method,tax_id_last4,status,status_reason,plan_id,commission_bps,stripe_account_id,stripe_charges_enabled,stripe_payouts_enabled,stripe_details_submitted,stripe_requirements_due,fraud_score,terms_version,terms_accepted_at,approved_at,created_at,updated_at").eq("user_id", userId).maybeSingle();
  if (error) throw new AppError("Couldn't load your partner account. Try again in a moment.");
  return (data as PartnerProfile | null) ?? null;
}

export async function partnerConnect(action: "status" | "onboard" | "dashboard"): Promise<{ configured: boolean; url?: string; detail?: string; payouts_enabled?: boolean; details_submitted?: boolean; requirements_due?: string | null }> {
  const { data, error } = await supabase.functions.invoke("partner-connect", { body: { action } });
  if (error) {
    const ctx = (error as { context?: Response }).context;
    const payload = ctx && typeof ctx.json === "function" ? (await ctx.json().catch(() => null)) as { error?: string } | null : null;
    throw new AppError(payload?.error ?? "Stripe isn't available right now.");
  }
  if ((data as { error?: string })?.error) throw new AppError((data as { error: string }).error);
  return data as { configured: boolean; url?: string };
}

export const commissionLabel: Record<CommissionStatus, string> = {
  hold: "On hold", payable: "Payable", payout_pending: "Payout pending", paid: "Paid", reversed: "Reversed", void: "Void",
};

export function effectivePlan(plans: PartnerPlan[], profile: PartnerProfile) {
 const active = plans.filter(p=>p.is_active);
 return active.find(p=>p.id===profile.plan_id) ?? active.find(p=>p.partner_id===profile.id) ?? active.find(p=>p.is_default);
}
export function planLabel(plan?: PartnerPlan) {
 return !plan ? 'Rate unavailable' : plan.fixed_cents ? usd(plan.fixed_cents)+' per eligible payment' : plan.commission_bps ? pct(plan.commission_bps) : 'Rate not published';
}
