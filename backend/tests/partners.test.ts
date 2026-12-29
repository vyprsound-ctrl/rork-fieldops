import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestDatabase } from "./rls-harness";

// Isolated copy: only 0026 replays, on minimal stand-ins for live tables.
// hs_owner() stub: true when JWT carries hs_owner=true (parent supplies the
// real MFA-session check live). Synthetic users only. db.as rolls back, so
// seeds use db.admin and each flow runs in one db.as callback.
const OWNER = "11111111-1111-1111-1111-111111111111";
const ALICE = "22222222-2222-2222-2222-222222222222";
const BOB = "33333333-3333-3333-3333-333333333333";
const CAROL = "44444444-4444-4444-4444-444444444444";
const DAVE = "77777777-7777-7777-7777-777777777777";
const COMPANY = "55555555-5555-5555-5555-555555555555";
const COMPANY2 = "66666666-6666-6666-6666-666666666666";
const setup = `
create schema hs_control;create table hs_control.events(action text,target uuid,reason text,before_value jsonb,after_value jsonb);
alter table auth.users add column if not exists email_confirmed_at timestamp;
create table public.companies (id uuid primary key,created_at timestamptz default now());
create table public.app_users (id uuid primary key, company_id uuid, status text default 'active',role text default 'owner');
create function public.hs_owner() returns boolean language sql stable as $$ select coalesce(auth.jwt() ->> 'hs_owner','false') = 'true' $$;
create function public.current_company_id() returns uuid language sql stable security definer set search_path = public as $$ select company_id from public.app_users where id = auth.uid() $$;
insert into auth.users (id, email) values ('${OWNER}','o@test'),('${ALICE}','alice@test'),('${BOB}','bob@test'),('${CAROL}','carol@test'),('${DAVE}','dave@test');
insert into public.companies values ('${COMPANY}'),('${COMPANY2}');
insert into public.app_users values ('${CAROL}','${COMPANY}','active'),('${DAVE}','${COMPANY}','active'),('${ALICE}','${COMPANY2}','active');
`;
const db = await createTestDatabase({ auth: "supabase", setup, only: ["0026_partners.sql","0028_partner_stripe.sql"] });
const owner = { userId: OWNER, claims: { hs_owner: "true" } };
const alice = { userId: ALICE }; const bob = { userId: BOB }; const carol = { userId: CAROL };
let partnerId = "";
beforeAll(async () => {
  await db.admin('update partner_commission_plans set commission_bps=2000 where is_default');
  const a = await db.admin<{id:string}>(`insert into partner_profiles (user_id, code, display_name) values ('${ALICE}','alice','Alice') returning id`);
  partnerId = a[0].id;
  await db.admin(`insert into partner_profiles (user_id, code, display_name, status, approved_at) values ('${BOB}','bob','Bob','approved',now())`);
  await db.admin(`select set_config('request.jwt.claims','{"sub":"${OWNER}","role":"authenticated","hs_owner":"true"}', false)`);
  await db.admin(`update partner_profiles set status='approved', approved_at=now() where id='${partnerId}'`);
  await db.admin(`select set_config('request.jwt.claims','{}', false)`);
});
afterAll(() => db.close());

test("partner cannot self-approve, change rate/code, or forge another profile", async () => {
  await expect(db.as(alice, (q) => q("update partner_profiles set status='suspended' where user_id='"+ALICE+"'"))).rejects.toThrow(/Only Harbour South|permission denied/);
  await expect(db.as(alice, (q) => q("update partner_profiles set commission_bps=9000 where user_id='"+ALICE+"'"))).rejects.toThrow(/Only Harbour South|permission denied/);
  await expect(db.as(alice, (q) => q("update partner_profiles set code='hacked' where user_id='"+ALICE+"'"))).rejects.toThrow(/Only Harbour South|permission denied/);
  await expect(db.as(alice, (q) => q(`insert into partner_profiles (user_id, code, display_name) values ('${BOB}','eve','Eve')`))).rejects.toThrow(/row-level security/);
  const upd = await db.as(alice, (q) => q(`update partner_profiles set display_name='Alice A' where user_id='${ALICE}' returning display_name`));
  expect(upd).toEqual([{ display_name: "Alice A" }]);
});

test("each partner sees only own profile; anon none; owner all", async () => {
  expect(await db.as(alice, (q) => q("select code from partner_profiles"))).toEqual([{ code: "alice" }]);
  await expect(db.as("anon", (q) => q("select code from partner_profiles"))).rejects.toThrow(/permission denied/);
  expect((await db.as(owner, (q) => q("select code from partner_profiles order by code"))).length).toBe(2);
});

test("anon landing reads only default plan and current terms", async () => {
  expect(await db.as("anon", (q) => q("select commission_bps from partner_commission_plans where is_default"))).toEqual([{ commission_bps: 2000 }]);
  expect(await db.as("anon", (q) => q("select version from partner_terms_versions where is_current"))).toEqual([{ version: "2026-12-28" }]);
});

test("click dedup, unknown code, signup attribution and self-referral exclusion in one flow", async () => {
  await db.as("anon", async (q) => {
    const c1 = await q<{v:string}>(`select partner_record_click('ALICE','visitor-1','iphash1','UA','/r/alice') as v`);
    const c2 = await q<{v:string}>(`select partner_record_click('alice','visitor-1') as v`);
    expect(c2[0].v).toBe(c1[0].v);
    const anonRef = await q<{v:string}>(`select partner_attribute_signup('alice','visitor-1','iphash1') as v`);
    expect(anonRef[0].v).toBeTruthy();
  });
  // Real flow: Carol (signed in as new customer) attributes, Alice self-ref excluded.
  await expect(db.as("anon", (q) => q(`select partner_record_click('nope')`))).rejects.toThrow(/Unknown or inactive/);
  await db.as(carol, async (q) => {
    const r = await q<{v:string}>(`select partner_attribute_signup('alice','visitor-1','iphash1') as v`);
    expect(r[0].v).toBeTruthy();
    const bound = await q<{v:string}>(`select partner_bind_referral_to_company('alice','visitor-1') as v`);
    expect(bound[0].v).toBe(r[0].v);
  });
  await db.as(alice, async (q) => {
    const s = await q<{v:string}>(`select partner_attribute_signup('alice','visitor-self') as v`);
    const st = await q(`select status from partner_referrals where id='${s[0].v}'`);
    expect(st).toEqual([{ status: "excluded" }]);
    const alerts = await q("select alert_type from partner_alerts where alert_type='self_referral'");
    expect(alerts.length).toBe(1);
  });
});

test("commission: clients cannot create; service path pays 20% of verified 1999c, dedupes, hold only", async () => {
  // Seed Carol's referral+company via admin (persisted), as prior test rolled back.
  const ref = await db.admin<{id:string}>(`insert into partner_referrals (partner_id, code, referred_user_id, referred_company_id, status, signed_up_at)
    values ('${partnerId}','alice','${CAROL}','${COMPANY}','signed_up',now()) returning id`);
  await expect(db.as(alice, (q) => q(`insert into partner_commissions (partner_id, referral_id, company_id, stripe_invoice_id, amount_paid_cents, commission_bps, commission_cents, available_at) values ('${partnerId}','${ref[0].id}','${COMPANY}','in_fake',1999,2000,400,now())`))).rejects.toThrow(/row-level security|permission/);
  await expect(db.as(alice, (q) => q(`select partner_record_commission('in_x','sub_1','${COMPANY}',1999)`))).rejects.toThrow(/permission/);
  const rows = await db.admin<{v:string}>(`select partner_record_commission('in_123','sub_1','${COMPANY}',1999,'starter','monthly') as v`);
  const again = await db.admin<{v:string}>(`select partner_record_commission('in_123','sub_1','${COMPANY}',1999) as v`);
  expect(again[0].v).toBe(rows[0].v);
  expect(await db.as(alice, (q) => q("select commission_cents, status, tier_id from partner_commissions"))).toEqual([{ commission_cents: 400, status: "hold", tier_id: "starter" }]);
  expect(await db.as(bob, (q) => q("select id from partner_commissions"))).toEqual([]);
});

test('verified Stripe only, no manual settlement, holds and duplicate prevention',async()=>{
 await db.admin(`update partner_commission_plans set payout_threshold_cents=100 where is_default`);await db.admin(`update partner_commissions set available_at=now()-interval '1 day' where status='hold'`);await db.admin(`select partner_release_due_commissions()`);
 await expect(db.as(alice,q=>q('select partner_request_payout()'))).rejects.toThrow(/verification/);
 await db.admin(`select set_config('request.jwt.claims','{"sub":"${ALICE}","role":"service_role"}',false)`);await db.admin(`update partner_profiles set stripe_account_id='acct_test',stripe_details_submitted=true,stripe_payouts_enabled=true where id='${partnerId}'`);
 const [{id}]=await db.admin<{id:string}>('select partner_request_payout() id');
 const call=(stage:string,tail='')=>`select partner_dispatch('${id}','${OWNER}','acct_test',400,'${stage}'${tail})`;
 await expect(db.as(owner,q=>q(call('start')))).rejects.toThrow(/permission/);
 await expect(db.as(owner,q=>q(`select partner_admin_payout('${id}','paid','fake')`))).rejects.toThrow(/permission/);
 await expect(db.as(alice,q=>q(`select partner_review('${id}','reject')`))).rejects.toThrow(/Owner/);
 await db.as(owner,async q=>{await q(`select partner_review('${id}','hold')`);await q(`select partner_review('${id}','resume')`);await q(`select partner_review('${id}','reject')`)});
 await expect(db.admin(call('start').replace('400','401'))).rejects.toThrow(/Invalid payout/);
 await db.admin(call('start'));await expect(db.admin(call('start'))).rejects.toThrow(/Already/);
 await db.admin(call('transferred',",'tr_test'"));await expect(db.admin(call('paid',",'tr_wrong','po_test'"))).rejects.toThrow(/settlement/);
 await db.admin(call('paid',",'tr_test','po_test'"));expect(await db.as(alice,q=>q('select status from partner_commissions'))).toEqual([{status:'paid'}]);
  await db.admin(`select partner_reverse_commission('in_123','Refunded')`);
  expect(await db.as(alice, (q) => q("select status from partner_commissions"))).toEqual([{ status: "reversed" }]);
  expect(await db.as(owner, (q) => q("select alert_type, severity from partner_alerts where alert_type='refund_reversal'"))).toEqual([{ alert_type: "refund_reversal", severity: "high" }]);
});

test("links own-only; resources approved-partner read, owner write; stats scope", async () => {
  await db.as(alice, async (q) => {
    await q(`insert into partner_links (partner_id, name, slug) values ('${partnerId}','Site','site')`);
    expect(await q("select slug from partner_links")).toEqual([{ slug: "site" }]);
    await expect(q(`select partner_dashboard_stats('${partnerId}')`)).resolves.toBeTruthy();
  });
  expect(await db.as(bob, (q) => q("select slug from partner_links"))).toEqual([]);
  await expect(db.as(bob, (q) => q(`select partner_dashboard_stats('${partnerId}')`))).rejects.toThrow(/Not your partner/);
  await db.admin(`insert into partner_resources (title, kind, content) values ('Banner','copy','Use us')`);
  expect((await db.as(alice, (q) => q("select title from partner_resources"))).length).toBe(1);
  await expect(db.as("anon", (q) => q("select title from partner_resources"))).rejects.toThrow(/permission denied/);
  await expect(db.as(alice, (q) => q(`insert into partner_resources (title, content) values ('Hack','x')`))).rejects.toThrow(/permission denied|row-level security/);
  await expect(db.as(alice, (q) => q(`select partner_admin_payout(gen_random_uuid(),'paid','tr_9')`))).rejects.toThrow(/permission denied/);
  await expect(db.as(owner, (q) => q(`select partner_admin_payout(gen_random_uuid(),'paid','')`))).rejects.toThrow(/permission denied/);
});

test('only owner can publish plans and assigned fixed rule overrides default',async()=>{
 await expect(db.as(alice,q=>q('select partner_publish_plan(gen_random_uuid())'))).rejects.toThrow(/Owner required/);
 await db.as(owner,async q=>{await q("insert into partner_commission_plans(name,commission_bps) values('test',1500)");await q("select partner_publish_plan(id) from partner_commission_plans where name='test'");expect(await q('select name from partner_commission_plans where is_default')).toEqual([{name:'test'}])});
 await db.admin(`insert into partner_commission_plans(name,commission_bps,fixed_cents) values('Fixed',0,234)`);
 await db.admin(`select set_config('request.jwt.claims','{"sub":"${OWNER}","role":"authenticated","hs_owner":"true"}', false)`);
 await db.admin(`select partner_admin_set_plan('${partnerId}',id) from partner_commission_plans where name='Fixed'`);
 await db.admin(`select partner_record_commission('in_fixed','sub_1','${COMPANY}',5000)`);
 expect(await db.admin(`select commission_cents from partner_commissions where stripe_invoice_id='in_fixed'`)).toEqual([{commission_cents:234}]);
});

test('registration requires current terms, logs consent, approval needs verified email',async()=>{
 await expect(db.as(carol,q=>q(`insert into partner_profiles(user_id,code,display_name) values('${CAROL}','carol','C')`))).rejects.toThrow(/Accept current terms/);
 await db.as(carol,async q=>{await q(`insert into partner_profiles(user_id,code,display_name,terms_version) select '${CAROL}','carol','C',version from partner_terms_versions where is_current`);expect((await q('select code from partner_profiles')).length).toBe(1)});
 await expect(db.as(owner,q=>q(`select partner_admin_set_status('${partnerId}','approved')`))).rejects.toThrow(/verified email/);
 await db.admin(`update auth.users set email_confirmed_at=now() where id='${ALICE}'`);
 await db.as(owner,async q=>{await q(`update partner_profiles set terms_version='2026-12-28' where id='${partnerId}'`);await q(`select partner_admin_set_status('${partnerId}','approved')`)});
});
