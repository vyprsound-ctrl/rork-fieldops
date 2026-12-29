import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {downloadCsv} from "@/lib/spreadsheet";
import { Link } from "react-router-dom";
import { ArrowRight, BadgeCheck, Banknote, BarChart3, Check, Copy, ExternalLink, HandCoins, Link2, LogOut, MousePointerClick, ShieldAlert, ShieldCheck, Sparkles, UserPlus, Wallet } from "lucide-react";
import type { Session, User } from "@supabase/supabase-js";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabase";
import { PLANS } from "@/lib/publicPlans";
import { effectivePlan, planLabel } from "@/lib/affiliates";
import { SiteFooter, SiteHeader, usePageTitle } from "./site/SiteChrome";
import {
  attributeSignup, bindReferralToCompany, commissionLabel, fmtDate, myProfile, partnerConnect,
  pct, recordClick, storedRef, usd, visitorId,
  type PartnerCommission, type PartnerLink, type PartnerPayout, type PartnerPlan, type PartnerProfile,
  type PartnerReferral, type PartnerResource, type PartnerStats, type PartnerTerms,
} from "@/lib/affiliates";

export { AffiliateAdmin } from "./affiliate/AffiliateAdmin";

const PENDING_KEY = "hs_partner_application";

function slugify(s: string) { return s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40); }

export default function Affiliates() {
  const parts = window.location.pathname.split("/").filter(Boolean); // ['affiliate', ...]
  const sub = parts[1] ?? "";
  if (sub === "r" && parts[2]) return <TrackPage code={parts[2]} />;
  if (sub === "login") return <PartnerLogin />;
  if (sub === "apply" || sub === "signup" || sub === "join") return <PartnerApply />;
  if (sub === "terms") return <TermsPage />;
  if (sub === "dashboard" || ["links","commissions","payouts","resources","settings","agreement"].includes(sub)) return <Dashboard tab={sub === "dashboard" ? "overview" : sub === "agreement" ? "terms" : sub} />;
  return <Landing />;
}

function Chrome({ children }: { children: ReactNode }) {
  return <div className="min-h-full bg-background"><SiteHeader tone="dark" />{children}<SiteFooter /></div>;
}

/* ------------------------------------------------------------------ track */
function TrackPage({ code }: { code: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      await recordClick(code);
      if (!alive) return;
      // Customer signup lives in the office app; the ref + visitor id are in
      // localStorage so signup attribution survives the hop.
      const q = new URLSearchParams({ ref: code.toLowerCase() });
      window.location.replace(`/app/signup?${q.toString()}`);
    })().catch(() => alive && setFailed(true));
    return () => { alive = false; };
  }, [code]);
  return (
    <Chrome><main className="mx-auto flex max-w-xl flex-col items-center px-5 py-32 text-center">
      <MousePointerClick className="h-10 w-10 text-brand-orange" />
      <h1 className="mt-6 text-2xl font-bold">Taking you to Harbour South…</h1>
      <p className="mt-3 text-muted-foreground">Thanks to {code} for sharing FieldOps. {failed ? "Your link had a hiccup — " : ""}you can also start your free trial from the App Store link on harboursouth.us.</p>
      <Button asChild className="mt-8 bg-brand-orange hover:bg-brand-orange/90"><Link to="/affiliate">Learn about the partner programme</Link></Button>
    </main></Chrome>
  );
}

/* ---------------------------------------------------------------- landing */
function usePublicRate(){
 const [plan,setPlan]=useState<PartnerPlan|null>(null);
 useEffect(()=>{
 const refresh=()=>{void supabase.from('partner_commission_plans').select('*').eq('is_default',true).eq('is_active',true).maybeSingle().then(({data})=>setPlan(data?.commission_bps?data:null))};
 refresh(); window.addEventListener('focus',refresh);return ()=>window.removeEventListener('focus',refresh);
 },[]);
 return {bps:plan?.commission_bps??null,months:plan?.recurring_months??null,threshold:plan?.payout_threshold_cents??null,holdDays:plan?.hold_days??null};
}
function Estimator({bps,months}:{bps:number|null;months:number|null}){
 const tiers=PLANS.map(p=>({...p,display_name:p.name,base_cents:p.monthly}));
 const [customers,setCustomers]=useState(25);
  const team = tiers.find((t) => t.id === "team") ?? tiers[1];
  const monthlyPer = team && bps !== null ? Math.round(team.base_cents * bps / 10000) : null;
 return (      <section className="bg-secondary/60">
        <div className="mx-auto grid max-w-6xl gap-10 px-5 py-16 md:grid-cols-2">
          <div>
            <h2 className="text-2xl font-bold">What you could earn</h2>
            <p className="mt-3 text-muted-foreground">{team && monthlyPer !== null ? <>On the Team plan ({usd(team.base_cents)}/month), each paying customer earns you <strong className="text-foreground">{usd(monthlyPer)}/month</strong> at {pct(bps!)}.</> : "No standard commission rate is currently published."}</p>
            <div className="mt-6 space-y-4">
              <div><Label>Paying customers you introduce: {customers}</Label>
                <input type="range" min={1} max={100} value={customers} onChange={(e) => setCustomers(Number(e.target.value))} className="w-full accent-[#f26522]" /></div>
              <p className="text-[28px] font-bold">{monthlyPer !== null ? usd(monthlyPer * customers) : "—"}<span className="text-base font-medium text-muted-foreground"> / month at {customers} customers</span></p>
              <p className="text-sm text-muted-foreground">{months === 0 ? "No month limit." : months === 1 ? "First eligible payment only." : months ? `For up to ${months} months per customer.` : ""} Annual plans pay the same percentage of the amount Stripe actually collects. Revised rates apply prospectively only.</p>
            </div>
          </div>
          <Card><CardHeader><CardTitle>Subscription plans you can earn on</CardTitle></CardHeader><CardContent className="space-y-3">
            {(tiers.length ? tiers : []).map((t) => (
              <div key={t.id} className="flex items-center justify-between border-b pb-3 last:border-0 last:pb-0">
                <div><p className="font-semibold">{t.display_name}</p><p className="text-sm text-muted-foreground">{t.tagline}</p></div>
                <div className="text-right"><p className="font-semibold">{usd(t.base_cents)}/mo</p>{bps !== null && <p className="text-sm text-brand-orange">{pct(bps)} · you earn {usd(Math.round(t.base_cents * bps / 10000))}</p>}</div>
              </div>
            ))}
            <p className="pt-2 text-xs text-muted-foreground">Commissions need Stripe-verified payment — trials and unpaid invoices earn nothing, and refunds reverse the related commission.</p>
          </CardContent></Card>
        </div>
      </section>);
}
function AccountRate({profile}:{profile:PartnerProfile}){
 const [plans,setPlans]=useState<PartnerPlan[]>([]);
 useEffect(()=>{const refresh=()=>{void supabase.from('partner_commission_plans').select('*').eq('is_active',true).then(({data})=>setPlans(data??[]))};refresh();window.addEventListener('focus',refresh);return ()=>window.removeEventListener('focus',refresh)},[profile.id,profile.plan_id]);
 const plan=effectivePlan(plans,profile);
 return <div className="mb-6 rounded-xl border bg-card p-4">Your commission · <strong>{planLabel(plan)}</strong> {plan && <> · {plan.name} · {plan.hold_days}-day hold · {usd(plan.payout_threshold_cents)} minimum payout</>}<p className="text-sm text-muted-foreground">Only approved partners earn on eligible payments.</p></div>
}
function Landing() {
  usePageTitle("Partner Programme — Harbour South FieldOps");
  const {bps,holdDays,threshold,months}=usePublicRate();
  return (
    <Chrome>
      <section className="bg-brand-navy text-white">
        <div className="mx-auto max-w-6xl px-5 py-20">
          <Badge className="bg-brand-orange text-white hover:bg-brand-orange">Partner Programme</Badge>
          <h1 className="mt-5 max-w-2xl text-[42px] font-bold leading-[1.05] tracking-tight">Introduce trade businesses to FieldOps.</h1>
          <p className="mt-5 max-w-xl text-lg text-white/70">{bps ? `Approved partners earn ${pct(bps)} on eligible Stripe subscription payments. ${threshold!==null?`Minimum payout: ${usd(threshold)}.`:''}` : 'FieldOps helps trades manage jobs, schedules and invoicing. Applications are reviewed individually. No standard commission rate is currently published.'}</p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Button asChild size="lg" className="bg-brand-orange hover:bg-brand-orange/90"><Link to="/affiliate/apply">Apply to join <ArrowRight className="ml-2 h-4 w-4" /></Link></Button>
            <Button asChild size="lg" variant="outline" className="border-white/25 bg-transparent text-white hover:bg-white/10"><Link to="/affiliate/login">Partner sign in</Link></Button>
          </div>
          <div className="mt-10 flex flex-wrap gap-x-8 gap-y-2 text-sm text-white/60">
            <span className="inline-flex items-center gap-2"><ShieldCheck className="h-4 w-4 text-brand-orange" /> Verified by Stripe payments</span>
            {holdDays !== null && <span className="inline-flex items-center gap-2"><HandCoins className="h-4 w-4 text-brand-orange" /> {holdDays}-day hold, then payable</span>}
            {months !== null && <span className="inline-flex items-center gap-2"><BadgeCheck className="h-4 w-4 text-brand-orange" /> {months === 0 ? "No month limit" : months === 1 ? "First payment only" : `${months} months of commissions per customer`}</span>}
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-5 py-16">
        <h2 className="text-2xl font-bold">How it works</h2>
        <div className="mt-8 grid gap-6 md:grid-cols-3">
          {[
            { icon: UserPlus, title: "1. Apply & get approved", body: "Tell us who you are and where you reach trade businesses. Harbour South approves every partner before commissions start." },
            { icon: Link2, title: "2. Share your tracked link", body: "Every click is recorded for 30 days. When a business signs up through your link — or enters your code at signup — the referral is theirs to you." },
            { icon: Banknote, title: "3. Request a payout", body: "Commissions are created only when Stripe confirms a paid subscription invoice, held briefly for refunds, then reviewed for payment after you request a payout." },
          ].map((s) => (
            <Card key={s.title}><CardHeader><s.icon className="h-6 w-6 text-brand-orange" /><CardTitle className="mt-2 text-lg">{s.title}</CardTitle></CardHeader><CardContent className="text-muted-foreground">{s.body}</CardContent></Card>
          ))}
        </div>
      </section>

      <Estimator bps={bps} months={months}/>

      <section className="mx-auto max-w-6xl px-5 py-16">
        <div className="grid gap-10 md:grid-cols-2">
          <div>
            <h2 className="text-2xl font-bold">Fair rules, in plain sight</h2>
            <ul className="mt-5 space-y-3 text-muted-foreground">
              {["Disclose your connection where the law requires it — no disguised ads or fake reviews.", "No self-referrals, spam, deceptive redirects or buying your own signups. Those commissions are excluded and flagged.", "30-day attribution window; the last tracked signup before company creation wins.", "Harbour South may pause a partner under review. Payable, legitimate earnings are not held hostage to an investigation."].map((r) => (
                <li key={r} className="flex gap-3"><Check className="mt-0.5 h-5 w-5 shrink-0 text-brand-orange" />{r}</li>
              ))}
            </ul>
            <Link to="/affiliate/terms" className="mt-5 inline-flex items-center gap-2 font-semibold text-brand-orange">Read the partner terms <ArrowRight className="h-4 w-4" /></Link>
          </div>
          <Card><CardHeader><CardTitle>Frequently asked</CardTitle></CardHeader><CardContent className="space-y-4 text-muted-foreground">
            <p><strong className="text-foreground">When do I get paid?</strong> {holdDays !== null && threshold !== null ? `After the ${holdDays}-day hold and once your payable balance reaches ${usd(threshold)} — request a payout from your dashboard.` : "After the plan hold period, once your payable balance reaches the plan threshold — request a payout from your dashboard."}</p>
            <p><strong className="text-foreground">How is a signup credited?</strong> Through your tracked link (30 days), or the referral code entered at customer signup.</p>
            <p><strong className="text-foreground">What if a customer refunds?</strong> That month's commission is reversed. Paid-out reversals are netted against future payouts and flagged for review.</p>
            <p><strong className="text-foreground">Do I need a company account?</strong> No — partners sign in separately from FieldOps company accounts.</p>
          </CardContent></Card>
        </div>
      </section>
    </Chrome>
  );
}

/* ------------------------------------------------------------------ terms */
function TermsPage() {
  usePageTitle("Partner Terms — Harbour South");
  const {bps,months}=usePublicRate();
  const [terms, setTerms] = useState<PartnerTerms | null>(null);
  useEffect(() => {
    supabase.from("partner_terms_versions").select("*").eq("is_current", true).maybeSingle().then(({ data }) => setTerms((data as PartnerTerms | null) ?? null));
  }, []);
  return (
    <Chrome><main className="mx-auto max-w-3xl px-5 py-16">
      <h1 className="text-3xl font-bold">{terms?.title ?? "Partner Programme Terms"}</h1>
      <p className="mt-2 text-sm text-muted-foreground">Version {terms?.version ?? "2026-12-28"}</p>
      <div className="prose mt-8 whitespace-pre-line leading-relaxed text-muted-foreground">{terms?.body ?? "The current partner terms are unavailable right now — please check back shortly or contact help@harboursouth.us."}</div>
    </main><Estimator bps={bps} months={months}/></Chrome>
  );
}

/* ------------------------------------------------------------------ login */
function PartnerLogin() {
  usePageTitle("Partner sign in — Harbour South");
  const [email, setEmail] = useState(""); const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  useEffect(() => { void visitorId(); void storedRef(); }, []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (err) { setError("Couldn't sign in with that email and password."); return; }
    window.location.assign("/affiliate/dashboard");
  };
  return (
    <Chrome><main className="mx-auto max-w-md px-5 py-20">
      <h1 className="text-[28px] font-bold">Partner sign in</h1>
      <p className="mt-2 text-muted-foreground">Your dashboard, links, commissions and payouts.</p>
      <form onSubmit={submit} className="mt-8 space-y-5">
        <div className="space-y-2"><Label htmlFor="p-email">Email</Label><Input id="p-email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></div>
        <div className="space-y-2"><Label htmlFor="p-pass">Password</Label><Input id="p-pass" type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>
        {error && <p className="rounded-xl bg-[hsl(6_80%_95%)] px-3 py-2.5 text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={busy} className="h-12 w-full bg-brand-orange font-semibold hover:bg-brand-orange/90">{busy ? "Signing in…" : "Sign in"}</Button>
      </form>
      <p className="mt-6 text-sm text-muted-foreground"><a href="/app/forgot-password" className="block text-primary">Reset password</a>Not a partner yet? <Link className="font-semibold text-brand-orange" to="/affiliate/apply">Apply to join</Link></p>
    </main></Chrome>
  );
}

/* ------------------------------------------------------------------ apply */
interface PendingApp {channels:string;promotion:string; code: string; display_name: string; legal_name: string; company_name: string; website: string; country_code: string; payout_email: string; terms_version: string; }
function PartnerApply() {
  usePageTitle("Apply — Harbour South Partner Programme");
  const [f, setF] = useState({ name: "", email: "", password: "",channels:"",promotion:"", code: "", legal: "", company: "", website: "", country: "", payoutEmail: "", terms: false });
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null); const [done, setDone] = useState<"session" | "email" | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(null);
    if (f.password.length < 8) return setError("Use at least 8 characters for your password.");
    if (!f.terms) return setError("Please agree to the partner terms.");
    const code = slugify(f.code || f.name);
    if (code.length < 3) return setError("Choose a referral code of at least 3 letters or numbers.");
    const {data:current}=await supabase.from('partner_terms_versions').select('version').eq('is_current',true).single();if(!current)return setError('Current terms unavailable. Try again later.');
    const pending: PendingApp = { channels:f.channels,promotion:f.promotion,code, display_name: f.name.trim(), legal_name: f.legal.trim(), company_name: f.company.trim(), website: f.website.trim(), country_code: f.country.trim().toUpperCase(), payout_email: f.payoutEmail.trim(), terms_version: current.version };
    setBusy(true);
    const { data, error: err } = await supabase.auth.signUp({
      email: f.email.trim(), password: f.password,
      options: { data: { partner_application: pending }, emailRedirectTo: `${window.location.origin}/affiliate/login` },
    });
    if (err) { setBusy(false); setError(/already/i.test(err.message) ? "There's already an account with that email. Sign in instead." : "Couldn't create your account right now."); return; }
    
    if (data.session) {
      const { error: insErr } = await supabase.from("partner_profiles").insert({
        channels:pending.channels,promotion:pending.promotion,user_id: data.session.user.id, code: pending.code, display_name: pending.display_name,
        legal_name: pending.legal_name || null, company_name: pending.company_name || null,
        website: pending.website || null, country_code: pending.country_code || null,
        payout_email: pending.payout_email || null, terms_version: pending.terms_version, terms_accepted_at: new Date().toISOString(),
      });
      setBusy(false);
      if (insErr) { setError(/unique|duplicate/i.test(insErr.message) ? "That referral code is taken — choose another." : "Account created, but your application couldn't be saved. Sign in and we'll finish it."); setDone("session"); return; }
      try { localStorage.removeItem(PENDING_KEY); } catch { /* ignore */ }
      setDone("session");
    } else { setBusy(false); setDone("email"); }
  };
  if (done) return (
    <Chrome><main className="mx-auto max-w-md px-5 py-24 text-center">
      <BadgeCheck className="mx-auto h-10 w-10 text-brand-orange" />
      <h1 className="mt-5 text-2xl font-bold">{done === "email" ? "Check your email" : "Application received"}</h1>
      <p className="mt-3 text-muted-foreground">{done === "email" ? "Confirm your email, then sign in — your application will be waiting in your dashboard." : "You're in as a pending partner. Harbour South reviews every application; your tracked link activates once you're approved."}</p>
      <Button asChild className="mt-8 bg-brand-orange hover:bg-brand-orange/90"><Link to="/affiliate/dashboard">Go to your dashboard</Link></Button>
    </main></Chrome>
  );
  const field = (id: string, label: string, props: Record<string, unknown>, key: keyof typeof f) => (
    <div className="space-y-2" key={id}><Label htmlFor={id}>{label}</Label><Input id={id} value={String(f[key])} onChange={set(key)} {...props} /></div>
  );
  return (
    <Chrome><main className="mx-auto max-w-xl px-5 py-16">
      <h1 className="text-[28px] font-bold">Apply to the Partner Programme</h1>
      <p className="mt-2 text-muted-foreground">Approval is manual and usually quick. Your referral code becomes part of every link you share — pick something simple.</p>
      <form onSubmit={submit} className="mt-8 space-y-5">
        <div className="grid gap-5 sm:grid-cols-2">
          {field("a-name", "Your name", { required: true, autoComplete: "name", placeholder: "Jordan Lee" }, "name")}
          {field("a-code", "Referral code", { required: true, placeholder: "jordanlee" }, "code")}
        </div>
        {field("a-email", "Email", { type: "email", required: true, autoComplete: "email" }, "email")}
        {field("channels","Promotional channels",{required:true},"channels")}
        {field("promotion","How will you promote FieldOps?",{required:true},"promotion")}
        {field("a-pass", "Password", { type: "password", required: true, autoComplete: "new-password" }, "password")}
        <div className="grid gap-5 sm:grid-cols-2">
          {field("a-legal", "Legal name (for payouts)", { placeholder: "Jordan Lee LLC" }, "legal")}
          {field("a-company", "Company / brand", { placeholder: "Lee Consulting" }, "company")}
        </div>
        <div className="grid gap-5 sm:grid-cols-2">
          {field("a-web", "Website / where you promote", { placeholder: "leesite.com" }, "website")}
          {field("a-country", "Country (2 letters)", { maxLength: 2, placeholder: "US" }, "country")}
        </div>
        {field("a-payout", "Payout email (if different)", { type: "email" }, "payoutEmail")}
        <label className="flex items-start gap-3 text-sm text-muted-foreground">
          <input type="checkbox" checked={f.terms} onChange={set("terms")} className="mt-1 accent-[#f26522]" />
          <span>I agree to the <Link className="font-semibold text-brand-orange" to="/affiliate/terms" target="_blank">Partner Programme Terms</Link>, including honest promotion, disclosure, and commissions only on Stripe-verified payments.</span>
        </label>
        {error && <p className="rounded-xl bg-[hsl(6_80%_95%)] px-3 py-2.5 text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={busy} className="h-12 w-full bg-brand-orange font-semibold hover:bg-brand-orange/90">{busy ? "Submitting…" : "Submit application"}</Button>
      </form>
    </main></Chrome>
  );
}

/* -------------------------------------------------------------- dashboard */
function useSessionUser(): { user: User | null; ready: boolean } {
  const [user, setUser] = useState<User | null>(null); const [ready, setReady] = useState(false);
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => { setUser(data.session?.user ?? null); setReady(true); });
    const { data } = supabase.auth.onAuthStateChange((_e, s: Session | null) => { setUser(s?.user ?? null); setReady(true); });
    return () => data.subscription.unsubscribe();
  }, []);
  return { user, ready };
}

const TABS = [
  { id: "overview", label: "Overview", icon: BarChart3 }, { id: "links", label: "Links", icon: Link2 },
  { id: "commissions", label: "Commissions", icon: HandCoins }, { id: "payouts", label: "Payouts", icon: Wallet },
  { id: "resources", label: "Resources", icon: Sparkles }, { id: "settings", label: "Settings", icon: BadgeCheck },
] as const;
type TabId = typeof TABS[number]["id"] | "terms";

function Dashboard({ tab }: { tab: string }) {
  usePageTitle("Partner dashboard — Harbour South");
  const { user, ready } = useSessionUser();
  const [profile, setProfile] = useState<PartnerProfile | null>(null);
  const [stats, setStats] = useState<PartnerStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      let p = await myProfile(user.id);
      if (!p) {
        try {
          const raw = typeof user.user_metadata.partner_application==="object"? JSON.stringify(user.user_metadata.partner_application):null;
          if (raw) {
            const app = JSON.parse(raw) as PendingApp;
            const { error } = await supabase.from("partner_profiles").insert({
              channels:app.channels,promotion:app.promotion,user_id: user.id, code: app.code, display_name: app.display_name,
              legal_name: app.legal_name || null, company_name: app.company_name || null,
              website: app.website || null, country_code: app.country_code || null,
              payout_email: app.payout_email || null, terms_version: app.terms_version, terms_accepted_at: new Date().toISOString(),
            });
            if (!error) { localStorage.removeItem(PENDING_KEY); p = await myProfile(user.id); }
          }
        } catch { /* fall through to no-profile state */ }
      }
      setProfile(p);
      if (p) {
        const { data, error } = await supabase.rpc("partner_dashboard_stats", { p_partner: p.id });
        if (!error) setStats(data as PartnerStats);
        // Heal attribution if this session also created a company.
        void bindReferralToCompany();
      }
    } catch { setNotice("Some dashboard data couldn't load. Refresh to try again."); }
    setLoading(false);
  }, [user]);

  useEffect(() => { if (ready && user) void load(); else if (ready) setLoading(false); }, [ready, user, load]);

  if (!ready || loading) return <Chrome><main className="px-5 py-32 text-center text-muted-foreground">Loading your dashboard…</main></Chrome>;
  if (!user) return (
    <Chrome><main className="mx-auto max-w-md px-5 py-24 text-center">
      <h1 className="text-2xl font-bold">Partner sign in required</h1>
      <p className="mt-3 text-muted-foreground">Sign in with the email you applied with.</p>
      <Button asChild className="mt-8 bg-brand-orange hover:bg-brand-orange/90"><Link to="/affiliate/login">Sign in</Link></Button>
    </main></Chrome>
  );
  if (!profile) return (
    <Chrome><main className="mx-auto max-w-md px-5 py-24 text-center">
      <h1 className="text-2xl font-bold">No partner application yet</h1>
      <p className="mt-3 text-muted-foreground">This account hasn't applied to the Partner Programme.</p>
      <Button asChild className="mt-8 bg-brand-orange hover:bg-brand-orange/90"><Link to="/affiliate/apply">Apply to join</Link></Button>
    </main></Chrome>
  );

  const activeTab = (TABS.some((t) => t.id === tab) || tab === "terms" ? tab : "overview") as TabId;
  return (
    <div className="min-h-full bg-background">
      <SiteHeader tone="dark" />
      <div className="border-b bg-card"><div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-5 py-3">
        <nav className="flex flex-wrap gap-1">
          {TABS.map((t) => (
            <Link key={t.id} to={`/affiliate/${t.id === "overview" ? "dashboard" : t.id}`}
              className={`inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium ${activeTab === t.id ? "bg-brand-navy text-white" : "text-muted-foreground hover:bg-secondary"}`}>
              <t.icon className="h-4 w-4" />{t.label}
            </Link>
          ))}
          <Link to="/affiliate/agreement" className={`inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium ${activeTab === "terms" ? "bg-brand-navy text-white" : "text-muted-foreground hover:bg-secondary"}`}>Terms</Link>
        </nav>
        <span className="ml-auto flex items-center gap-3 text-sm text-muted-foreground">
          <Badge variant={profile.status === "approved" ? "default" : "secondary"}>{profile.status}</Badge>
          <button type="button" className="inline-flex items-center gap-1 hover:text-foreground" onClick={() => { void supabase.auth.signOut().then(() => window.location.assign("/affiliate/login")); }}><LogOut className="h-4 w-4" /> Sign out</button>
        </span>
      </div></div>
      <main className="mx-auto max-w-6xl px-5 py-10">
        {notice && <p className="mb-6 rounded-xl bg-secondary px-4 py-3 text-sm">{notice}</p>}
        {profile.status !== "approved" && (
          <p className="mb-6 flex items-start gap-3 rounded-xl bg-[hsl(36_90%_92%)] px-4 py-3 text-sm text-[hsl(28_80%_32%)]">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0" />
            <span>{profile.status === "pending" ? "Your application is under review. Your tracked link is ready below, but commissions start only once you're approved." : `This partner account is ${profile.status}${profile.status_reason ? `: ${profile.status_reason}` : ". Contact help@harboursouth.us if you think this is a mistake."}`}</span>
          </p>
        )}
        <AccountRate profile={profile}/>
        {activeTab === "overview" && <Overview profile={profile} stats={stats} reload={load} />}
        {activeTab === "links" && <LinksTab profile={profile} reload={load} />}
        {activeTab === "commissions" && <CommissionsTab profile={profile} />}
        {activeTab === "payouts" && <PayoutsTab profile={profile} stats={stats} reload={load} />}
        {activeTab === "resources" && <ResourcesTab />}
        {activeTab === "settings" && <SettingsTab profile={profile} reload={load} />}
        {activeTab === "terms" && <DashboardTerms profile={profile} reload={load} />}
      </main>
      <SiteFooter />
    </div>
  );
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <Button type="button" variant="outline" size="sm" onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1600); }); }}>
      {ok ? <Check className="mr-1.5 h-4 w-4" /> : <Copy className="mr-1.5 h-4 w-4" />}{ok ? "Copied" : label}
    </Button>
  );
}

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return <Card><CardContent className="pt-6"><p className="text-sm text-muted-foreground">{label}</p><p className="mt-1 text-[26px] font-bold">{value}</p>{sub && <p className="text-xs text-muted-foreground">{sub}</p>}</CardContent></Card>;
}

function Overview({ profile, stats, reload }: { profile: PartnerProfile; stats: PartnerStats | null; reload: () => Promise<void> }) {
  const [referrals, setReferrals] = useState<PartnerReferral[]>([]);
  const [qr,showQR]=useState("");const mainLink = useMemo(() => `${window.location.origin}/affiliate/r/${profile.code}`, [profile.code]);
  useEffect(() => {
    supabase.from("partner_referrals").select("id,partner_id,code,status,referred_company_id,signed_up_at,converted_at,created_at")
      .eq("partner_id", profile.id).order("created_at", { ascending: false }).limit(8)
      .then(({ data }) => setReferrals((data as PartnerReferral[] | null) ?? []));
  }, [profile.id]);
  useEffect(()=>{void import('qrcode').then(q=>q.toDataURL(mainLink)).then(showQR).catch(()=>showQR(''))},[mainLink]);
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-[26px] font-bold">Welcome, {profile.display_name.split(" ")[0]}</h1>
        <p className="mt-1 text-muted-foreground">Code <strong className="text-foreground">{profile.code}</strong> · Affiliate ID {profile.id} · your link:</p>
        <div className="mt-3 flex flex-wrap items-center gap-2"><code className="break-all rounded-lg bg-secondary px-3 py-2 text-sm">{mainLink}</code><CopyButton text={mainLink} /></div><div className="mt-3 flex flex-wrap items-center gap-3">{qr&&<a download="FieldOps.png" href={qr}><img width="128" src={qr} alt="Download referral QR code"/></a>}<a className="text-primary" href={'https://www.linkedin.com/sharing/share-offsite/?url='+encodeURIComponent(mainLink)}>Share on LinkedIn</a><a href={'mailto:?body='+encodeURIComponent('I may earn a commission if you subscribe through my link: '+mainLink)}>Email link</a></div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Payable now" value={usd(stats?.payable_cents ?? 0)} sub="Ready to request as a payout" />
        <StatCard label="On hold" value={usd(stats?.hold_cents ?? 0)} sub="Releases after the plan hold" />
        <StatCard label="Lifetime earned" value={usd(stats?.lifetime_cents ?? 0)} sub={`${usd(stats?.paid_cents ?? 0)} paid out`} />
        <StatCard label="Conversions" value={String(stats?.converted ?? 0)} sub={`${stats?.signups ?? 0} signups · ${stats?.clicks ?? 0} clicks`} />
      </div>
      <Card><CardHeader><CardTitle>Recent referrals</CardTitle></CardHeader><CardContent>
        {referrals.length === 0 ? <p className="text-sm text-muted-foreground">No signups attributed yet. Share your link — attribution lasts 30 days.</p> : (
          <ul className="divide-y text-sm">{referrals.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <span>{fmtDate(r.created_at)} · {r.referred_company_id ? "company created" : "signup only"}</span>
              <Badge variant={r.status === "converted" ? "default" : r.status === "excluded" ? "destructive" : "secondary"}>{r.status}</Badge>
            </li>))}</ul>
        )}
        <Button variant="outline" size="sm" className="mt-4" onClick={() => void reload()}>Refresh</Button>
      </CardContent></Card>
    </div>
  );
}

function LinksTab({ profile, reload }: { profile: PartnerProfile; reload: () => Promise<void> }) {
  const [links, setLinks] = useState<PartnerLink[]>([]);
  const [name, setName] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const loadLinks = useCallback(async () => {
    const { data } = await supabase.from("partner_links").select("*").eq("partner_id", profile.id).order("created_at", { ascending: false });
    setLinks((data as PartnerLink[] | null) ?? []);
  }, [profile.id]);
  useEffect(() => { void loadLinks(); }, [loadLinks]);
  const create = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    const slug = slugify(name) || "main";
    const { error: err } = await supabase.from("partner_links").insert({ partner_id: profile.id, name: name.trim(), slug, utm_source: "partner", utm_medium: "referral", utm_campaign: slug });
    setBusy(false);
    if (err) { setError(/unique|duplicate/i.test(err.message) ? "You already have a link with that name." : "Couldn't create that link."); return; }
    setName(""); void loadLinks();
  };
  const toggle = async (l: PartnerLink) => {
    await supabase.from("partner_links").update({ is_active: !l.is_active }).eq("id", l.id); void loadLinks(); void reload();
  };
  const urlFor = (l: PartnerLink) => `${window.location.origin}/affiliate/r/${profile.code}?campaign=${l.slug}`;
  return (
    <div className="space-y-8">
      <div><h1 className="text-[26px] font-bold">Tracking links</h1><p className="mt-1 text-muted-foreground">Campaign links use the same partner code with a campaign tag, so every signup still credits you.</p></div>
      <form onSubmit={create} className="flex flex-wrap items-end gap-3">
        <div className="space-y-2"><Label htmlFor="link-name">Campaign name</Label><Input id="link-name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Spring HVAC guide" /></div>
        <Button type="submit" disabled={busy} className="bg-brand-orange hover:bg-brand-orange/90">{busy ? "Creating…" : "Create link"}</Button>
      </form>
      {error && <p className="rounded-xl bg-[hsl(6_80%_95%)] px-3 py-2.5 text-sm text-destructive">{error}</p>}
      <div className="space-y-3">
        {links.map((l) => (
          <div key={l.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3">
            <div className="min-w-0 flex-1"><p className="font-semibold">{l.name} {!l.is_active && <Badge variant="secondary" className="ml-1">paused</Badge>}</p><code className="block truncate text-sm text-muted-foreground">{urlFor(l)}</code></div>
            <CopyButton text={urlFor(l)} /><CopyButton text={profile.code} label="Copy code" />
            <Button variant="ghost" size="sm" onClick={() => void toggle(l)}>{l.is_active ? "Pause" : "Resume"}</Button>
          </div>
        ))}
        {links.length === 0 && <p className="text-sm text-muted-foreground">Your main link is your dashboard link above — campaign links are optional.</p>}
      </div>
    </div>
  );
}

function CommissionsTab({ profile }: { profile: PartnerProfile }) {
  const [rows, setRows] = useState<PartnerCommission[]>([]); const [filter, setFilter] = useState<string>("all"); const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let q = supabase.from("partner_commissions").select("*").eq("partner_id", profile.id).order("created_at", { ascending: false }).limit(100);
    if (filter !== "all") q = q.eq("status", filter);
    void q.then(({ data }) => { setRows((data as PartnerCommission[] | null) ?? []); setLoaded(true); });
  }, [profile.id, filter]);
  return (
    <div className="space-y-6">
      <Statement rows={rows}/><div><h1 className="text-[26px] font-bold">Commissions</h1><p className="mt-1 text-muted-foreground">Every row comes from a Stripe-verified paid subscription invoice.</p></div>
      <div className="flex flex-wrap gap-2">{["all", "hold", "payable", "payout_pending", "paid", "reversed"].map((s) => (
        <button key={s} type="button" onClick={() => setFilter(s)} className={`rounded-full px-3 py-1.5 text-sm font-medium ${filter === s ? "bg-brand-navy text-white" : "bg-secondary"}`}>{s === "all" ? "All" : commissionLabel[s as keyof typeof commissionLabel]}</button>
      ))}</div>
      <div className="overflow-x-auto rounded-xl border bg-card"><table className="w-full text-left text-sm">
        <thead className="border-b bg-secondary/60 text-muted-foreground"><tr>{["Date", "Plan", "Paid by customer", "Rate", "Commission", "Status", "Available"].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} className="border-b last:border-0">
            <td className="px-4 py-3">{fmtDate(r.created_at)}</td><td className="px-4 py-3">{r.tier_id ?? "—"}</td>
            <td className="px-4 py-3">{usd(r.amount_paid_cents)}</td><td className="px-4 py-3">{pct(r.commission_bps)}</td>
            <td className="px-4 py-3 font-semibold">{usd(r.commission_cents)}</td>
            <td className="px-4 py-3"><Badge variant={r.status === "paid" ? "default" : r.status === "reversed" || r.status === "void" ? "destructive" : "secondary"}>{commissionLabel[r.status]}</Badge>{r.reversal_reason && <span className="block text-xs text-muted-foreground">{r.reversal_reason}</span>}</td>
            <td className="px-4 py-3">{fmtDate(r.available_at)}</td>
          </tr>))}</tbody>
      </table>{loaded && rows.length === 0 && <p className="px-4 py-8 text-center text-muted-foreground">No commissions here yet.</p>}</div>
    </div>
  );
}

function PayoutsTab({ profile, stats, reload }: { profile: PartnerProfile; stats: PartnerStats | null; reload: () => Promise<void> }) {
  const [rows, setRows] = useState<PartnerPayout[]>([]);
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null); const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<PartnerPlan | null>(null);
  useEffect(() => {
    supabase.from("partner_payouts").select("*").eq("partner_id", profile.id).order("created_at", { ascending: false }).then(({ data }) => setRows((data as PartnerPayout[] | null) ?? []));
    supabase.from("partner_commission_plans").select("*").eq("is_active", true).then(({ data }) => {
      const plans = (data as PartnerPlan[] | null) ?? [];
      setPlan(plans.find((p) => p.id === profile.plan_id) ?? plans.find((p) => p.is_default) ?? plans[0] ?? null);
    });
  }, [profile.id, profile.plan_id]);
  const request = async () => {
    setBusy(true); setError(null); setMsg(null);
    const { error: err } = await supabase.rpc("partner_request_payout", {});
    setBusy(false);
    if (err) { setError(err.message); return; }
    setMsg("Payout requested. Harbour South reviews and pays it to your payout method."); void reload();
    const { data } = await supabase.from("partner_payouts").select("*").eq("partner_id", profile.id).order("created_at", { ascending: false });
    setRows((data as PartnerPayout[] | null) ?? []);
  };
  const connect = async (action: "onboard" | "dashboard") => {
    setError(null);
    try { const r = await partnerConnect(action); if (r.url) window.open(r.url, "_blank"); else if (r.detail) setError(r.detail); }
    catch (e) { setError(e instanceof Error ? e.message : "Stripe isn't available right now."); }
  };
  const threshold = plan?.payout_threshold_cents ?? 5000;
  const payable = stats?.payable_cents ?? 0;
  return (
    <div className="space-y-8">
      <div><h1 className="text-[26px] font-bold">Payouts</h1><p className="mt-1 text-muted-foreground">Minimum payout {usd(threshold)} · method: {profile.payout_method === "stripe_connect" ? "Stripe Connect" : "manual bank"}.</p></div>
      <Card><CardContent className="flex flex-wrap items-center gap-4 pt-6">
        <div className="flex-1"><p className="text-sm text-muted-foreground">Payable balance</p><p className="text-[28px] font-bold">{usd(payable)}</p></div>
        <Button disabled={busy || payable < threshold || profile.status !== "approved"} onClick={() => void request()} className="bg-brand-orange hover:bg-brand-orange/90">{busy ? "Requesting…" : "Request payout"}</Button>
        {profile.payout_method === "stripe_connect" && <>
          <Button variant="outline" onClick={() => void connect("onboard")}>{profile.stripe_account_id ? "Continue Stripe onboarding" : "Connect Stripe"}</Button>
          {profile.stripe_account_id && <Button variant="ghost" onClick={() => void connect("dashboard")}>Stripe dashboard <ExternalLink className="ml-1.5 h-4 w-4" /></Button>}
        </>}
      </CardContent>
      {profile.stripe_account_id && <p className="px-6 pb-5 text-sm text-muted-foreground">{profile.stripe_details_submitted ? "Stripe onboarding complete." : `Stripe still needs: ${profile.stripe_requirements_due ?? "details"}.`}</p>}
      {payable < threshold && <p className="px-6 pb-5 text-sm text-muted-foreground">You need {usd(threshold - payable)} more payable to reach the threshold.</p>}
      </Card>
      {msg && <p className="rounded-xl bg-secondary px-4 py-3 text-sm">{msg}</p>}
      {error && <p className="rounded-xl bg-[hsl(6_80%_95%)] px-3 py-2.5 text-sm text-destructive">{error}</p>}
      <Statement rows={rows}/><div className="overflow-x-auto rounded-xl border bg-card"><table className="w-full text-left text-sm">
        <thead className="border-b bg-secondary/60 text-muted-foreground"><tr>{["Requested", "Amount", "Method", "Status", "Reference", "Paid"].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} className="border-b last:border-0"><td className="px-4 py-3">{fmtDate(r.created_at)}</td><td className="px-4 py-3 font-semibold">{usd(r.amount_cents)}</td><td className="px-4 py-3">{r.method}</td>
            <td className="px-4 py-3"><Badge variant={r.status === "paid" ? "default" : "secondary"}>{r.status}</Badge>{r.failure_reason && <span className="block text-xs text-muted-foreground">{r.failure_reason}</span>}</td>
            <td className="px-4 py-3">{r.stripe_transfer_id ?? "—"}</td><td className="px-4 py-3">{fmtDate(r.paid_at)}</td></tr>))}</tbody>
      </table>{rows.length === 0 && <p className="px-4 py-8 text-center text-muted-foreground">No payouts yet.</p>}</div>
    </div>
  );
}

function ResourcesTab() {
  const [rows, setRows] = useState<PartnerResource[]>([]); const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    supabase.from("partner_resources").select("*").eq("is_active", true).order("sort_order").then(({ data }) => { setRows((data as PartnerResource[] | null) ?? []); setLoaded(true); });
  }, []);
  return (
    <div className="space-y-6"><div><h1 className="text-[26px] font-bold">Resources</h1><p className="mt-1 text-muted-foreground">Approved creative and copy. Keep your disclosure clear wherever you use it.</p></div>
      <div className="grid gap-4 md:grid-cols-2">{rows.map((r) => (
        <Card key={r.id}><CardHeader><CardTitle className="text-lg">{r.title}</CardTitle>{r.description && <p className="text-sm text-muted-foreground">{r.description}</p>}</CardHeader>
          <CardContent className="space-y-3">
            {r.kind === "image" && r.url && <img src={r.url} alt={r.title} className="max-h-40 w-full rounded-lg object-cover" />}
            {r.content && <pre className="whitespace-pre-wrap rounded-lg bg-secondary p-3 text-sm">{r.content}</pre>}
            <div className="flex gap-2">{r.url && <CopyButton text={r.url} label="Copy link" />}{r.content && <CopyButton text={r.content} label="Copy text" />}{r.url && <Button asChild variant="ghost" size="sm"><a href={r.url} target="_blank" rel="noreferrer">Open <ExternalLink className="ml-1 h-4 w-4" /></a></Button>}</div>
          </CardContent></Card>
      ))}</div>
      {loaded && rows.length === 0 && <p className="text-muted-foreground">Resources appear here once you're approved and Harbour South publishes them.</p>}
    </div>
  );
}

function SettingsTab({ profile, reload }: { profile: PartnerProfile; reload: () => Promise<void> }) {
  const [f, setF] = useState({
    display_name: profile.display_name, legal_name: profile.legal_name ?? "", company_name: profile.company_name ?? "",
    website: profile.website ?? "", country_code: profile.country_code ?? "", payout_email: profile.payout_email ?? "",
    payout_method: profile.payout_method, tax_id_last4: profile.tax_id_last4 ?? "",
  });
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null); const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null); setMsg(null);
    const { error: err } = await supabase.from("partner_profiles").update({
      display_name: f.display_name, legal_name: f.legal_name || null, company_name: f.company_name || null,
      website: f.website || null, country_code: f.country_code.toUpperCase() || null, payout_email: f.payout_email || null,
      payout_method: f.payout_method, tax_id_last4: f.tax_id_last4 || null,
    }).eq("id", profile.id);
    setBusy(false);
    if (err) { setError(/Only Harbour South/.test(err.message) ? "Programme fields can't be changed here." : "Couldn't save — check the tax ID is exactly 4 characters if filled in."); return; }
    setMsg("Saved."); void reload();
  };
  const field = (id: string, label: string, k: keyof typeof f, props: Record<string, unknown> = {}) => (
    <div className="space-y-2" key={id}><Label htmlFor={id}>{label}</Label><Input id={id} value={f[k]} onChange={set(k)} {...props} /></div>
  );
  return (
    <form onSubmit={save} className="max-w-2xl space-y-5">
      <h1 className="text-[26px] font-bold">Settings</h1>
      <p className="text-sm text-muted-foreground">Referral code <strong className="text-foreground">{profile.code}</strong>, programme rate and status are managed by Harbour South.</p>
      <div className="grid gap-5 sm:grid-cols-2">
        {field("s-name", "Display name", "display_name", { required: true })}
        {field("s-legal", "Legal name for payouts", "legal_name")}
        {field("s-company", "Company / brand", "company_name")}
        {field("s-web", "Website", "website")}
        {field("s-country", "Country (2 letters)", "country_code", { maxLength: 2 })}
        {field("s-tax", "Tax ID last 4 only", "tax_id_last4", { maxLength: 4, placeholder: "Never the full number" })}
      </div>
      {field("s-payout-email", "Payout email", "payout_email", { type: "email" })}
      <div className="space-y-2"><Label htmlFor="s-method">Payout method</Label>
        <select id="s-method" value={f.payout_method} onChange={set("payout_method")} className="h-10 w-full rounded-lg border bg-card px-3">
          <option value="stripe_connect">Stripe Connect (recommended)</option><option value="bank_manual">Manual bank transfer</option>
        </select></div>
      {msg && <p className="rounded-xl bg-secondary px-4 py-3 text-sm">{msg}</p>}
      {error && <p className="rounded-xl bg-[hsl(6_80%_95%)] px-3 py-2.5 text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={busy} className="bg-brand-orange hover:bg-brand-orange/90">{busy ? "Saving…" : "Save settings"}</Button>
    </form>
  );
}

function DashboardTerms({ profile, reload }: { profile: PartnerProfile; reload: () => Promise<void> }) {
  const [terms, setTerms] = useState<PartnerTerms | null>(null); const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { supabase.from("partner_terms_versions").select("*").eq("is_current", true).maybeSingle().then(({ data }) => setTerms((data as PartnerTerms | null) ?? null)); }, []);
  const accept = async () => {
    if (!terms) return; setBusy(true);
    const { error } = await supabase.from("partner_profiles").update({ terms_version: terms.version, terms_accepted_at: new Date().toISOString() }).eq("id", profile.id);
    setBusy(false); if (!error) { setMsg(`Accepted version ${terms.version}.`); void reload(); }
  };
  const behind = terms && profile.terms_version !== terms.version;
  return (
    <div className="max-w-3xl space-y-6">
      <h1 className="text-[26px] font-bold">Partner terms</h1>
      {behind && <p className="rounded-xl bg-[hsl(36_90%_92%)] px-4 py-3 text-sm text-[hsl(28_80%_32%)]">Terms version {terms.version} is current — you've accepted {profile.terms_version ?? "none"}. Please review and accept.</p>}
      {msg && <p className="rounded-xl bg-secondary px-4 py-3 text-sm">{msg}</p>}
      <div className="whitespace-pre-line leading-relaxed text-muted-foreground">{terms?.body ?? "The current partner terms are unavailable right now — please check back shortly or contact help@harboursouth.us."}</div>
      {behind && <Button disabled={busy} onClick={() => void accept()} className="bg-brand-orange hover:bg-brand-orange/90">{busy ? "Saving…" : `Accept version ${terms.version}`}</Button>}
      <p className="text-sm text-muted-foreground">You accepted: {profile.terms_version ?? "—"} on {fmtDate(profile.terms_accepted_at)}</p>
    </div>
  );
}

function Statement({rows}:{rows:object[]}){const [from,setFrom]=useState(''),[to,setTo]=useState('');const data=rows.filter(r=>{const d=String(Reflect.get(r,'created_at')).slice(0,10);return (!from||d>=from)&&(!to||d<=to)});return <div className="flex flex-wrap items-end gap-3"><label>Statement from<Input type="date" onChange={e=>setFrom(e.target.value)}/></label><label>To<Input type="date" onChange={e=>setTo(e.target.value)}/></label><Button disabled={!data.length} onClick={()=>downloadCsv('FieldOps-statement',[Object.keys(data[0]),...data.map(r=>Object.values(r).map(v=>String(v??'')))])}>Export {data.length} loaded rows</Button></div>}
