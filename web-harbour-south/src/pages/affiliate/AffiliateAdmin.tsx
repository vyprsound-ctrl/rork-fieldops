import { useCallback, useEffect, useState } from "react";
import { effectivePlan, planLabel } from "@/lib/affiliates";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabase";
import { fmtDate, pct, usd, type PartnerAlert, type PartnerCommission, type PartnerPayout, type PartnerPlan, type PartnerProfile, type PartnerResource } from "@/lib/affiliates";

/** Rendered inside the parent MFA admin shell; every query here is also
 *  gated by RLS + hs_owner() RPCs, so a non-owner sees no rows at all. */
export function AffiliateAdmin() {
  const [partners, setPartners] = useState<PartnerProfile[]>([]);
  const [commissions, setCommissions] = useState<PartnerCommission[]>([]);
  const [payouts, setPayouts] = useState<PartnerPayout[]>([]);
  const [alerts, setAlerts] = useState<PartnerAlert[]>([]);
  const [plans, setPlans] = useState<PartnerPlan[]>([]);
  const [resources, setResources] = useState<PartnerResource[]>([]);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [msg, setMsg] = useState<string | null>(null);
  const [detail, setDetail] = useState<PartnerProfile | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    const [p, c, po, a, pl, r] = await Promise.all([
      supabase.from("partner_profiles").select("id,user_id,code,channels,promotion,updated_at,stripe_charges_enabled,stripe_requirements_due,display_name,legal_name,company_name,website,country_code,payout_method,tax_id_last4,status,status_reason,plan_id,commission_bps,stripe_account_id,stripe_payouts_enabled,stripe_details_submitted,fraud_score,terms_version,terms_accepted_at,approved_at,created_at").order("created_at", { ascending: false }).limit(200),
      supabase.from("partner_commissions").select("*").order("created_at", { ascending: false }).limit(100),
      supabase.from("partner_payouts").select("*").order("created_at", { ascending: false }).limit(100),
      supabase.from("partner_alerts").select("*").eq("status", "open").order("created_at", { ascending: false }).limit(100),
      supabase.from("partner_commission_plans").select("*").order("created_at"),
      supabase.from("partner_resources").select("*").order("sort_order"),
    ]);
    setFailure(p.error?.message ?? pl.error?.message ?? "");
    setPartners((p.data as PartnerProfile[] | null) ?? []);
    setCommissions((c.data as PartnerCommission[] | null) ?? []);
    setPayouts((po.data as PartnerPayout[] | null) ?? []);
    setAlerts((a.data as PartnerAlert[] | null) ?? []);
    setPlans((pl.data as PartnerPlan[] | null) ?? []);
    setResources((r.data as PartnerResource[] | null) ?? []);
    setLoaded(true);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const rpc = async (name: string, params: Record<string, unknown>, ok: string) => {
    const { error } = await supabase.rpc(name, params);
    setMsg(error ? error.message : ok);
    if (!error) void load();
  };
  const openDetail = async (id: string) => {
    const { data, error } = await supabase.rpc("partner_admin_profile", { p_partner: id });
    if (error) { setMsg(error.message); return; }
    setDetail(data as PartnerProfile);
  };
  const filtered = partners.filter((p) => (statusFilter === "all" || p.status === statusFilter) && (`${p.display_name} ${p.code} ${p.company_name ?? ""}`.toLowerCase().includes(search.toLowerCase())));

  const [failure,setFailure] = useState("");
  const pending = partners.filter(p=>p.status==='pending');
  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h2 className="text-[22px] font-bold">Affiliate programme</h2><p className="text-sm text-muted-foreground">{partners.filter((p) => p.status === "approved").length} approved · {partners.filter((p) => p.status === "pending").length} pending · {alerts.length} open alerts</p></div>
        <Button variant="outline" size="sm" onClick={() => void rpc("partner_admin_release_due", {}, "Due commissions released to payable.")}>Release due commissions</Button>
      </div>
      {msg && <p role="status" className="rounded-xl bg-secondary px-4 py-3 text-sm">{msg}</p>}
      {failure && <p role="alert">Unable to load affiliate data: {failure}</p>}
      <Card><CardHeader><CardTitle>Applications · {pending.length} pending</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
      {!loaded ? 'Loading applications…' : !pending.length && !failure ? 'No applications awaiting review. Approve or decline new applications here.' : null}
      {pending.map(p=><div key={p.id} className="space-y-2 border-t py-3 break-words"><strong>{p.display_name}</strong> · {fmtDate(p.created_at)} · {planLabel(effectivePlan(plans,p))}
      <p>{p.company_name} {p.website} {p.country_code}</p><p>{String(Reflect.get(p,'channels')??'')} · {String(Reflect.get(p,'promotion')??'')}</p>
      <div className="flex gap-2"><Button onClick={()=>void rpc('partner_admin_set_status',{p_partner:p.id,p_status:'approved'},'Application approved.')}>Approve</Button><Button variant="outline" onClick={()=>{if(confirm(`Decline ${p.display_name}’s application?`)) void rpc('partner_admin_set_status',{p_partner:p.id,p_status:'rejected',p_reason:'Application declined'},'Application declined.')}}>Decline</Button></div></div>)}
      </CardContent></Card>
      <PayoutCentre payouts={payouts} partners={partners} done={load}/>
      <PlansCard plans={plans} reload={load} setMsg={setMsg} />

      <div className="flex flex-wrap gap-3">
        <div className="space-y-2"><Label htmlFor="aa-search">Search partners</Label><Input id="aa-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, code, company…" /></div>
        <div className="space-y-2"><Label htmlFor="aa-status">Status</Label>
          <select id="aa-status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="h-10 rounded-lg border bg-card px-3">
            {["all", "pending", "approved", "suspended", "rejected", "terminated"].map((s) => <option key={s} value={s}>{s}</option>)}
          </select></div>
      </div>

      <Card><CardHeader><CardTitle>Partners</CardTitle></CardHeader><CardContent className="overflow-x-auto p-0 pt-2">
        <table className="w-full text-left text-sm"><thead className="border-b bg-secondary/60 text-muted-foreground">
          <tr>{["Partner", "Code", "Rate", "Status", "Fraud", "Stripe", "Actions"].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr></thead>
        <tbody>{filtered.map((p) => (
          <tr key={p.id} className="border-b align-top last:border-0">
            <td className="px-4 py-3"><button type="button" className="font-semibold text-brand-orange hover:underline" onClick={() => void openDetail(p.id)}>{p.display_name}</button><span className="block text-xs text-muted-foreground">{p.legal_name ?? p.company_name ?? ""} · applied {fmtDate(p.created_at)}</span></td>
            <td className="px-4 py-3">{p.code}</td><td className="px-4 py-3">{planLabel(effectivePlan(plans,p))}</td>
            <td className="px-4 py-3"><Badge variant={p.status === "approved" ? "default" : "secondary"}>{p.status}</Badge>{p.status_reason && <span className="block text-xs text-muted-foreground">{p.status_reason}</span>}</td>
            <td className="px-4 py-3">{p.fraud_score}</td>
            <td className="px-4 py-3 text-xs">{p.stripe_account_id ? (p.stripe_payouts_enabled ? "payouts on" : "connected, incomplete") : "not connected"}</td>
            <td className="px-4 py-3"><div className="flex flex-wrap gap-1.5">
              {p.status !== "approved" && <Button size="sm" onClick={() => void rpc("partner_admin_set_status", { p_partner: p.id, p_status: "approved" }, `${p.display_name} approved.`)}>Approve</Button>}
              {p.status === "approved" && <Button size="sm" variant="outline" onClick={() => void rpc("partner_admin_set_status", { p_partner: p.id, p_status: "suspended", p_reason: "Under review" }, `${p.display_name} suspended.`)}>Suspend</Button>}
              <Button size="sm" variant="ghost" onClick={() => void rpc("partner_admin_set_status", { p_partner: p.id, p_status: "rejected", p_reason: "Application rejected" }, `${p.display_name} rejected.`)}>Reject</Button>
              <select aria-label={`Plan for ${p.display_name}`} className="h-8 rounded-lg border bg-card px-2 text-xs" value={p.plan_id ?? ""} onChange={(e) => { if (e.target.value) void rpc("partner_admin_set_plan", { p_partner: p.id, p_plan: e.target.value }, "Plan updated."); }}>
                <option value="">Plan…</option>{plans.filter((pl) => pl.is_active).map((pl) => <option key={pl.id} value={pl.id}>{pl.name} · {pl.fixed_cents?usd(pl.fixed_cents):pct(pl.commission_bps)}</option>)}
              </select>
              <Button size="sm" variant="ghost" onClick={() => { const v = window.prompt(`Fraud score 0-100 for ${p.display_name}`, String(p.fraud_score)); if (v !== null) void rpc("partner_admin_set_fraud", { p_partner: p.id, p_score: Number(v) }, "Fraud score updated."); }}>Fraud</Button>
            </div></td>
          </tr>))}</tbody></table>
        {loaded && filtered.length === 0 && <p className="px-4 py-8 text-center text-muted-foreground">No partners match.</p>}
      </CardContent></Card>

      {detail && (
        <Card><CardHeader><CardTitle>Partner detail — {detail.display_name} <span className="text-sm font-normal text-muted-foreground">({detail.code})</span></CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p>Legal: {detail.legal_name ?? "—"} · Company: {detail.company_name ?? "—"} · Site: {detail.website ?? "—"} · Country: {detail.country_code ?? "—"}</p>
            <p>Payout: {detail.payout_method} · Tax ID last4: {detail.tax_id_last4 ?? "—"} · Stripe: {detail.stripe_account_id ?? "—"}</p>
            <p>Promotion: {String(Reflect.get(detail,"channels")??"—")} · {String(Reflect.get(detail,"promotion")??"—")}</p><p>Terms: {detail.terms_version ?? "not accepted"} · Approved: {fmtDate(detail.approved_at)}</p>
            <p><span className="font-semibold">Admin notes:</span> {detail.admin_notes ?? "—"}</p>
            <Button size="sm" variant="outline" onClick={() => setDetail(null)}>Close</Button>
          </CardContent></Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card><CardHeader><CardTitle>Recent commissions</CardTitle></CardHeader><CardContent className="text-sm">
          {commissions.slice(0, 8).map((c) => <div key={c.id} className="flex justify-between border-b py-2 last:border-0"><span>{fmtDate(c.created_at)} · {c.tier_id ?? "—"} · {usd(c.amount_paid_cents)} paid</span><span className="font-semibold">{usd(c.commission_cents)} <Badge variant="secondary">{c.status}</Badge></span></div>)}
          {commissions.length === 0 && <p className="text-muted-foreground">None yet — commissions appear only from Stripe-verified invoices.</p>}
        </CardContent></Card>
        <Card><CardHeader><CardTitle>Fraud alerts</CardTitle></CardHeader><CardContent className="text-sm">
          {alerts.slice(0, 8).map((a) => (
            <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 border-b py-2 last:border-0">
              <span>{a.alert_type} · {a.severity} · {fmtDate(a.created_at)}</span>
              <span className="flex gap-1.5">
                <Button size="sm" variant="outline" onClick={() => void supabase.from("partner_alerts").update({ status: "confirmed", resolved_at: new Date().toISOString() }).eq("id", a.id).then(() => void load())}>Confirm</Button>
                <Button size="sm" variant="ghost" onClick={() => void supabase.from("partner_alerts").update({ status: "dismissed", resolved_at: new Date().toISOString() }).eq("id", a.id).then(() => void load())}>Dismiss</Button>
              </span></div>))}
          {alerts.length === 0 && <p className="text-muted-foreground">No open alerts.</p>}
        </CardContent></Card>
      </div>

      <ResourcesCard resources={resources} reload={load} setMsg={setMsg} />
    </div>
  );
}

function PayoutCentre({payouts,partners,done}:{payouts:PartnerPayout[];partners:PartnerProfile[];done:()=>Promise<void>}){
 const [mode,setMode]=useState('Checking Stripe…');const [busy,setBusy]=useState(false);const [note,setNote]=useState('');
 const [review,setReview]=useState<{id:string;items:PartnerCommission[]}|null>(null);
 useEffect(()=>{void supabase.functions.invoke('partner-connect',{body:{action:'mode'}}).then(({data,error})=>setMode(error?'Stripe unavailable':data?.detail??'Disconnected'))},[]);
 const enabled=mode==='sandbox'||mode==='live-approved';
 async function act(p:PartnerPayout,action:string){
 if(action==='send'&&!window.confirm(`Authorise ${usd(p.amount_cents)} to ${partners.find(v=>v.id===p.partner_id)?.display_name??p.partner_id} via Stripe (${mode})?`))return;
 setBusy(true);setNote('');try{
 if(action==='review'){const {data,error}=await supabase.from('partner_commissions').select('*').eq('payout_id',p.id);if(error)throw error;setReview({id:p.id,items:data??[]});return}
 if(action==='send'||action==='sync'){const {data,error}=await supabase.functions.invoke('partner-connect',{body:{action,id:p.id}});setNote(error?'Could not confirm Stripe status. Check the request and Stripe before taking further action.':data.detail)}
 else {const {error}=await supabase.rpc('partner_review',{x:p.id,decision:action});setNote(error?.message??'Review saved.')}
 await done();
 }catch{setNote('Unable to confirm request. Refresh to check status.')}finally{setBusy(false)}
 }
 function report(){const csv=['Request,Partner,USD,Status,Transfer,Bank payout,Requested',...payouts.map(p=>[p.id,p.partner_id,(p.amount_cents/100).toFixed(2),p.bank_state??p.status,p.stripe_transfer_id,p.stripe_payout_id,p.created_at].map(v=>JSON.stringify(String(v??'').replace(/^[=+@-]/,"'"))).join(','))].join('\r\n');const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download='affiliate-payouts.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
 return <Card><CardHeader><CardTitle>Affiliate payout centre</CardTitle><p className="text-sm text-muted-foreground">Stripe · {mode} · Latest 100 requests</p></CardHeader><CardContent className="space-y-4 text-sm">
 <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{['Review','Held','Processing','Paid'].map((label,i)=><div key={label} className="rounded-xl bg-secondary p-3">{label}<strong className="block text-lg">{usd(payouts.filter(p=>p.bank_state==='held'?i===1:i===0?['requested','approved'].includes(p.status):i===2?p.status==='processing':i===3&&p.status==='paid').reduce((n,p)=>n+p.amount_cents,0))}</strong></div>)}</div>
 <Button variant="outline" onClick={report}>Download CSV</Button> <Button variant="ghost" onClick={()=>void done()}>Refresh</Button>
 {note&&<p role="status">{note}</p>}{!payouts.length&&<p>No payout requests yet.</p>}
 {payouts.map(p=>{const partner=partners.find(v=>v.id===p.partner_id);const ready=partner?.stripe_payouts_enabled&&partner.stripe_details_submitted&&partner.status==='approved';return <div key={p.id} className="space-y-2 border-t pt-3 break-all"><strong>{partner?.display_name??p.partner_id} · {usd(p.amount_cents)}</strong> <Badge>{p.bank_state??p.status}</Badge><p>{fmtDate(p.created_at)} · {ready?'Stripe verified':'Verification required'} · {p.stripe_transfer_id} {p.stripe_payout_id}</p>
 <div className="flex flex-wrap gap-2"><Button size="sm" disabled={busy} variant="outline" onClick={()=>void act(p,'review')}>Review invoices</Button>
 {['requested','approved'].includes(p.status)&&<><Button size="sm" disabled={busy||!enabled||!ready||p.bank_state==='held'||review?.id!==p.id} onClick={()=>void act(p,'send')}>Approve &amp; pay</Button><Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(p,p.bank_state==='held'?'resume':'hold')}>{p.bank_state==='held'?'Resume':'Hold'}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act(p,'reject')}>Decline</Button></>}
 {p.transfer_started&&<Button size="sm" disabled={!enabled||busy} onClick={()=>void act(p,'sync')}>Check Stripe</Button>}</div>
 {review?.id===p.id&&review.items.map(c=><p key={c.id}>{c.stripe_invoice_id} · {usd(c.amount_paid_cents)} paid · {usd(c.commission_cents)} commission · {c.status}</p>)}
 </div>})}</CardContent></Card>
}

function PlansCard({ plans, reload, setMsg }: { plans: PartnerPlan[]; reload: () => Promise<void>; setMsg: (s: string) => void }) {
  const [f, setF] = useState({ name: "", fixed_cents:"",commission_bps: "", hold_days: "30", payout_threshold_cents: "5000", recurring_months: "12" });
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const { error } = await supabase.from("partner_commission_plans").insert({
      name: f.name, fixed_cents:f.fixed_cents?Number(f.fixed_cents):null,commission_bps:f.fixed_cents?0:Math.round(Number(f.commission_bps)*100), hold_days: Number(f.hold_days),
      payout_threshold_cents: Number(f.payout_threshold_cents), recurring_months: Number(f.recurring_months),
    });
    setMsg(error ? error.message : "Plan created."); if (!error) { setF({ name: "", fixed_cents:"",commission_bps: "", hold_days: "30", payout_threshold_cents: "5000", recurring_months: "12" }); void reload(); }
  };
  const field = (label: string, k: keyof typeof f, props: Record<string, unknown> = {}) => (
    <div className="space-y-2" key={k}><Label>{label}</Label><Input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} {...props} /></div>
  );
  return (
    <Card><CardHeader><CardTitle>Commission plans</CardTitle></CardHeader><CardContent className="space-y-4 text-sm">
      <p>Public rate: <strong>{planLabel(plans.find(p=>p.is_default))}</strong>. Add a percentage plan, then publish it for future eligible payments. Individually assigned plans take priority. Fixed amounts are for individual assignments only.</p>
      {plans.map((p) => <div key={p.id} className="flex flex-wrap justify-between gap-2 border-b pb-2 last:border-0"><span><strong>{p.name}</strong>{p.is_default && <Badge className="ml-2">default</Badge>} {!p.is_active && <Badge variant="secondary" className="ml-2">inactive</Badge>}</span><span>{!p.is_default&&!p.fixed_cents&&p.commission_bps>0&&<Button size="sm" onClick={async()=>{if(!confirm('Publish this default rate for future payments?'))return;const {error}=await supabase.rpc('partner_publish_plan',{chosen:p.id});if(error)setMsg(error.message);else {setMsg("Public rate published: "+pct(p.commission_bps));void reload()}}}>Publish as default</Button>} {p.fixed_cents?usd(p.fixed_cents):pct(p.commission_bps)} · {p.hold_days}d hold · {usd(p.payout_threshold_cents)} min · {p.recurring_months} mo</span></div>)}
      <form onSubmit={create} className="grid gap-3 pt-2 sm:grid-cols-3 lg:grid-cols-6">
        {field("Name", "name", { required: true })}
        {field("Commission (%)", "commission_bps", { type: "number", min: 0.01, step: 0.01, max: 100, required: !f.fixed_cents, disabled: !!f.fixed_cents })}
        {field("Fixed USD cents (overrides rate)","fixed_cents",{type:"number",min:1})}
        {field("Hold days", "hold_days", { type: "number", min: 0, max: 365 })}
        {field("Threshold ¢", "payout_threshold_cents", { type: "number", min: 0 })}
        {field("Months (1 = first only, 0 = lifetime)", "recurring_months", { type: "number", min: 0, max: 120 })}
        <div className="flex items-end"><Button type="submit" className="bg-brand-orange hover:bg-brand-orange/90">Add plan</Button></div>
      </form>
    </CardContent></Card>
  );
}

function ResourcesCard({ resources, reload, setMsg }: { resources: PartnerResource[]; reload: () => Promise<void>; setMsg: (s: string) => void }) {
  const [f, setF] = useState({ title: "", kind: "copy", url: "", content: "", description: "" });
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const { error } = await supabase.from("partner_resources").insert({ title: f.title, kind: f.kind, url: f.url || null, content: f.content || null, description: f.description || null, sort_order: resources.length });
    setMsg(error ? error.message : "Resource published."); if (!error) { setF({ title: "", kind: "copy", url: "", content: "", description: "" }); void reload(); }
  };
  return (
    <Card><CardHeader><CardTitle>Partner resources</CardTitle></CardHeader><CardContent className="space-y-4 text-sm">
      {resources.map((r) => <div key={r.id} className="flex justify-between border-b pb-2 last:border-0"><span><strong>{r.title}</strong> · {r.kind}</span><span className="text-muted-foreground">{r.url ?? "copy text"}</span></div>)}
      <form onSubmit={create} className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2"><Label>Title</Label><Input required value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
        <div className="space-y-2"><Label>Kind</Label><select className="h-10 w-full rounded-lg border bg-card px-3" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{["link", "image", "copy", "email_template", "document"].map((k) => <option key={k}>{k}</option>)}</select></div>
        <div className="space-y-2"><Label>URL</Label><Input value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} /></div>
        <div className="space-y-2"><Label>Description</Label><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
        <div className="space-y-2 sm:col-span-2"><Label>Copy / content</Label><Input value={f.content} onChange={(e) => setF({ ...f, content: e.target.value })} /></div>
        <div><Button type="submit" className="bg-brand-orange hover:bg-brand-orange/90">Publish resource</Button></div>
      </form>
      <TermsPublisher setMsg={setMsg} reload={reload} />
    </CardContent></Card>
  );
}

function TermsPublisher({ setMsg, reload }: { setMsg: (s: string) => void; reload: () => Promise<void> }) {
  const [version, setVersion] = useState(""); const [body, setBody] = useState("");
  const publish = async (e: React.FormEvent) => {
    e.preventDefault();
    const { error } = await supabase.from("partner_terms_versions").update({ is_current: false }).eq("is_current", true);
    if (error) { setMsg(error.message); return; }
    const { error: insErr } = await supabase.from("partner_terms_versions").insert({ version, body, is_current: true });
    setMsg(insErr ? insErr.message : `Terms ${version} published. Partners will be asked to re-accept.`);
    if (!insErr) { setVersion(""); setBody(""); void reload(); }
  };
  return (
    <form onSubmit={publish} className="space-y-3 border-t pt-4">
      <p className="font-semibold">Publish new terms version</p>
      <div className="grid gap-3 sm:grid-cols-[180px_1fr]">
        <div className="space-y-2"><Label>Version</Label><Input required value={version} onChange={(e) => setVersion(e.target.value)} placeholder="2027-01-01" /></div>
        <div className="space-y-2"><Label>Body</Label><Input required value={body} onChange={(e) => setBody(e.target.value)} placeholder="Full terms text…" /></div>
      </div>
      <Button type="submit" variant="outline">Publish as current</Button>
    </form>
  );
}
