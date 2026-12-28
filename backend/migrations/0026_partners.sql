-- =============================================================================
-- 0026 - Partner (affiliate) programme: profiles, tracking, commissions,
--        payouts, fraud alerts, plans, resources and terms.
-- =============================================================================
-- Additive only. Depends on coalesce(public.hs_owner(), false) -> boolean, supplied by the
-- owner-admin migration (security definer; true only for a valid MFA admin
-- session). This migration never defines or replaces hs_owner().
--
-- Money rule: a commission row is created ONLY by
-- partner_record_commission(), which is granted to service_role alone and is
-- called by the signature-verified Stripe webhook after a paid subscription
-- invoice. No authenticated or anon client can insert or edit commissions,
-- clicks, referrals or payouts directly; partners read only their own rows,
-- hs_owner() reads and_admin-manages everything.
-- Attribution window: 30 days from click/signup. Hold: plan hold_days.
-- =============================================================================

-- ------------------------------------------------------------------ plans
create table public.partner_commission_plans (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid, -- null = default plan for every approved partner
  name text not null check (char_length(btrim(name)) between 1 and 80),
  commission_bps int not null check (commission_bps between 0 and 10000),
  fixed_cents int check(fixed_cents>0),
  hold_days int not null default 30 check (hold_days between 0 and 365),
  payout_threshold_cents int not null default 5000 check (payout_threshold_cents >= 0),
  recurring_months int not null default 12 check (recurring_months between 0 and 120),
  is_default boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index partner_plans_one_default on public.partner_commission_plans ((true)) where is_default;
create unique index partner_plans_partner_unique on public.partner_commission_plans (partner_id) where partner_id is not null;

-- Optional per-subscription-tier rate overrides inside a plan.
create table public.partner_plan_rates (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.partner_commission_plans(id) on delete cascade,
  tier_id text not null check (char_length(tier_id) between 1 and 64),
  billing_period text check (billing_period in ('monthly','annual')),
  commission_bps int not null check (commission_bps between 0 and 10000),
  created_at timestamptz not null default now(),
  unique (plan_id, tier_id, billing_period)
);

insert into public.partner_commission_plans (name, commission_bps, hold_days, payout_threshold_cents, recurring_months, is_default)
values ('Unconfigured', 0, 30, 5000, 12, true)
on conflict do nothing;

-- ---------------------------------------------------------------- profiles
create table public.partner_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  code text not null unique check (code ~ '^[a-z0-9][a-z0-9_-]{2,63}$'),
  channels text, promotion text,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 120),
  legal_name text,
  company_name text,
  website text,
  country_code text check (country_code is null or char_length(country_code) between 2 and 3),
  payout_email text,
  payout_method text not null default 'stripe_connect' check (payout_method in ('stripe_connect','bank_manual')),
  tax_id_last4 text check (tax_id_last4 is null or tax_id_last4 ~ '^[0-9A-Za-z]{4}$'),
  status text not null default 'pending' check (status in ('pending','approved','suspended','rejected','terminated')),
  status_reason text,
  plan_id uuid references public.partner_commission_plans(id) on delete set null,
  commission_bps int not null default 0 check (commission_bps between 0 and 10000),
  stripe_account_id text unique,
  stripe_charges_enabled boolean not null default false,
  stripe_payouts_enabled boolean not null default false,
  stripe_details_submitted boolean not null default false,
  stripe_requirements_due text,
  fraud_score int not null default 0 check (fraud_score between 0 and 100),
  admin_notes text,
  terms_version text,
  terms_accepted_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- A partner-specific plan row points back once profiles exist.
alter table public.partner_commission_plans
  add constraint partner_plans_partner_fk foreign key (partner_id) references public.partner_profiles(id) on delete cascade;

create index partner_profiles_status_idx on public.partner_profiles (status, created_at desc);

-- ------------------------------------------------------------------- links
create table public.partner_links (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partner_profiles(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  utm_source text, utm_medium text, utm_campaign text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (partner_id, slug)
);

-- ------------------------------------------------------------------ clicks
create table public.partner_clicks (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partner_profiles(id) on delete cascade,
  link_id uuid references public.partner_links(id) on delete set null,
  code text not null,
  visitor_id text check (visitor_id is null or char_length(visitor_id) <= 128),
  ip_hash text, user_agent_hash text,
  landing_path text check (landing_path is null or char_length(landing_path) <= 512),
  referrer text check (referrer is null or char_length(referrer) <= 1024),
  created_at timestamptz not null default now()
);
create index partner_clicks_partner_idx on public.partner_clicks (partner_id, created_at desc);
create index partner_clicks_visitor_idx on public.partner_clicks (visitor_id, created_at desc) where visitor_id is not null;

-- --------------------------------------------------------------- referrals
create table public.partner_referrals (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partner_profiles(id) on delete cascade,
  link_id uuid references public.partner_links(id) on delete set null,
  code text not null,
  visitor_id text check (visitor_id is null or char_length(visitor_id) <= 128),
  ip_hash text, user_agent_hash text,
  referred_user_id uuid references auth.users(id) on delete set null,
  referred_company_id uuid references public.companies(id) on delete set null,
  status text not null default 'clicked' check (status in ('clicked','signed_up','converted','excluded','expired')),
  exclusion_reason text,
  clicked_at timestamptz not null default now(),
  signed_up_at timestamptz,
  converted_at timestamptz,
  expires_at timestamptz not null default (now() + interval '30 days'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index partner_referrals_user_unique on public.partner_referrals (partner_id, referred_user_id)
  where referred_user_id is not null;
create unique index partner_referrals_company_unique on public.partner_referrals (referred_company_id)
  where referred_company_id is not null;
create index partner_referrals_partner_idx on public.partner_referrals (partner_id, created_at desc);
create index partner_referrals_visitor_idx on public.partner_referrals (visitor_id, created_at desc) where visitor_id is not null;

-- ------------------------------------------------------------- commissions
create table public.partner_commissions (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partner_profiles(id) on delete cascade,
  referral_id uuid not null references public.partner_referrals(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  plan_id uuid references public.partner_commission_plans(id) on delete set null,
  tier_id text, billing_period text,
  rule_snapshot jsonb,
  stripe_invoice_id text not null unique,
  stripe_subscription_id text,
  amount_paid_cents int not null check (amount_paid_cents > 0),
  commission_bps int not null check (commission_bps between 0 and 10000),
  commission_cents int not null check (commission_cents >= 0),
  status text not null default 'hold' check (status in ('hold','payable','payout_pending','paid','reversed','void')),
  available_at timestamptz not null,
  payout_id uuid,
  source text not null default 'stripe_invoice',
  verified_at timestamptz not null default now(),
  reversed_at timestamptz, reversal_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index partner_commissions_partner_idx on public.partner_commissions (partner_id, status, created_at desc);
create index partner_commissions_company_idx on public.partner_commissions (company_id, created_at desc);

-- ----------------------------------------------------------------- payouts
create table public.partner_payouts (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partner_profiles(id) on delete cascade,
  amount_cents int not null check (amount_cents > 0),
  currency text not null default 'usd',
  status text not null default 'requested' check (status in ('requested','approved','processing','paid','failed','rejected','cancelled')),
  method text not null default 'stripe_connect',
  stripe_account_id text, stripe_transfer_id text unique, stripe_payout_id text,
  failure_reason text, admin_note text,
  requested_by uuid references auth.users(id) on delete set null,
  approved_by uuid references auth.users(id) on delete set null,
  paid_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz, paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.partner_commissions
  add constraint partner_commissions_payout_fk foreign key (payout_id) references public.partner_payouts(id) on delete set null;
create index partner_payouts_partner_idx on public.partner_payouts (partner_id, created_at desc);
create index partner_payouts_status_idx on public.partner_payouts (status, created_at desc);

-- ------------------------------------------------------------- fraud alerts
create table public.partner_alerts (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partner_profiles(id) on delete cascade,
  referral_id uuid references public.partner_referrals(id) on delete set null,
  commission_id uuid references public.partner_commissions(id) on delete set null,
  alert_type text not null check (alert_type in ('self_referral','duplicate_company','click_velocity','commission_velocity','refund_reversal','manual_review','payout_risk')),
  severity text not null default 'medium' check (severity in ('low','medium','high','critical')),
  status text not null default 'open' check (status in ('open','confirmed','dismissed')),
  details jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  resolved_by uuid references auth.users(id) on delete set null,
  resolved_at timestamptz, resolution_note text,
  created_at timestamptz not null default now()
);
create index partner_alerts_partner_idx on public.partner_alerts (partner_id, status, created_at desc);

-- ------------------------------------------------------ resources & terms
create table public.partner_resources (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  description text,
  kind text not null default 'link' check (kind in ('link','image','copy','email_template','document')),
  url text, content text,
  is_active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (url is not null or content is not null)
);

create table public.partner_terms_versions (
  id uuid primary key default gen_random_uuid(),
  version text not null unique check (char_length(version) between 1 and 32),
  title text not null default 'Partner Programme Terms',
  body text not null check (char_length(body) >= 40),
  is_current boolean not null default false,
  published_by uuid references auth.users(id) on delete set null,
  effective_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create unique index partner_terms_one_current on public.partner_terms_versions ((true)) where is_current;

insert into public.partner_terms_versions (version, title, body, is_current)
values ('2026-12-28', 'Harbour South Partner Programme Terms',
  'By joining the Harbour South Partner Programme you agree to promote Harbour South FieldOps honestly and lawfully, to disclose your material connection where required, and never to use deceptive redirects, spam, misleading claims, self-referrals or fabricated conversions. Commissions are calculated only on subscription payments verified by Stripe, are subject to the hold period and recurring-month limit in your plan, and may be reversed on refund, chargeback or a confirmed fraud finding. Harbour South may suspend or terminate a partner, withhold commissions arising from policy breaches, and change rates or terms prospectively. You are responsible for your own taxes and for any tax information you provide. Payouts require a completed payout method and meeting the plan threshold. Contact help@harboursouth.us with questions about these terms.',
  true)
on conflict (version) do nothing;

-- ------------------------------------------------------------- helper fns
create function public.partner_my_id() returns uuid language sql stable security definer set search_path = public as $$
  select id from public.partner_profiles where user_id = auth.uid()
$$;
revoke all on function public.partner_my_id() from public, anon;
grant execute on function public.partner_my_id() to authenticated;

create function public.partner_is_mine(p_partner uuid) returns boolean language sql stable security definer set search_path = public as $$
  select p_partner is not null and exists (select 1 from public.partner_profiles where id = p_partner and user_id = auth.uid())
$$;
revoke all on function public.partner_is_mine(uuid) from public, anon;
grant execute on function public.partner_is_mine(uuid) to authenticated;

create function public.partner_resolve_plan(p_partner uuid, p_tier text default null, p_period text default null)
returns table (plan_id uuid, commission_bps int, hold_days int, payout_threshold_cents int, recurring_months int)
language plpgsql stable security definer set search_path = public as $$
declare v_plan public.partner_commission_plans%rowtype; v_rate int;
begin
  select * into v_plan from public.partner_commission_plans p
   where p.is_active and (p.id=(select pp.plan_id from public.partner_profiles pp where pp.id=p_partner) or p.partner_id=p_partner or p.is_default)
   order by (p.id=(select pp.plan_id from public.partner_profiles pp where pp.id=p_partner)) desc nulls last, p.is_default, p.created_at limit 1;
  if v_plan.id is null then return; end if;
  v_rate := v_plan.commission_bps;
  if p_tier is not null then
    select r.commission_bps into v_rate from public.partner_plan_rates r
     where r.plan_id = v_plan.id and r.tier_id = p_tier and (r.billing_period = p_period or r.billing_period is null)
     order by (r.billing_period is null) limit 1;
    if v_rate is null then v_rate := v_plan.commission_bps; end if;
  end if;
  return query select v_plan.id, v_rate, v_plan.hold_days, v_plan.payout_threshold_cents, v_plan.recurring_months;
end $$;
revoke all on function public.partner_resolve_plan(uuid,text,text) from public, anon;
grant execute on function public.partner_resolve_plan(uuid,text,text) to authenticated, service_role;

-- Guard: partners may edit their own presentation/payout fields, never
-- status, rate, code, Stripe ids, fraud score or another user's row.
create function public.partner_guard_profile() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid()=new.user_id and (tg_op='INSERT' or new.terms_version is distinct from old.terms_version) then
    if not exists(select from public.partner_terms_versions where is_current and version=new.terms_version) then raise exception 'Accept current terms';end if;
    new.terms_accepted_at:=now();
  elsif tg_op='UPDATE' then new.terms_accepted_at:=old.terms_accepted_at;end if;
  if coalesce(public.hs_owner(), false) or coalesce(auth.role(), '') = 'service_role' then return new; end if;
  if tg_op = 'UPDATE' then
    if new.user_id is distinct from old.user_id
       or new.code is distinct from old.code
       or new.status is distinct from old.status
       or new.plan_id is distinct from old.plan_id
       or new.commission_bps is distinct from old.commission_bps
       or new.stripe_account_id is distinct from old.stripe_account_id
       or new.stripe_charges_enabled is distinct from old.stripe_charges_enabled
       or new.stripe_payouts_enabled is distinct from old.stripe_payouts_enabled
       or new.stripe_details_submitted is distinct from old.stripe_details_submitted
       or new.stripe_requirements_due is distinct from old.stripe_requirements_due
       or new.fraud_score is distinct from old.fraud_score
       or new.admin_notes is distinct from old.admin_notes
       or new.approved_at is distinct from old.approved_at
       or new.created_at is distinct from old.created_at then
      raise exception 'Only Harbour South can change programme status, rates or payout account details.' using errcode = '42501';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger partner_profiles_guard before insert or update on public.partner_profiles
  for each row execute function public.partner_guard_profile();

-- --------------------------------------------------------------------- RLS
alter table public.partner_profiles enable row level security;
alter table public.partner_commission_plans enable row level security;
alter table public.partner_plan_rates enable row level security;
alter table public.partner_links enable row level security;
alter table public.partner_clicks enable row level security;
alter table public.partner_referrals enable row level security;
alter table public.partner_commissions enable row level security;
alter table public.partner_payouts enable row level security;
alter table public.partner_alerts enable row level security;
alter table public.partner_resources enable row level security;
alter table public.partner_terms_versions enable row level security;

revoke all on public.partner_profiles, public.partner_commission_plans, public.partner_plan_rates,
  public.partner_links, public.partner_clicks, public.partner_referrals, public.partner_commissions,
  public.partner_payouts, public.partner_alerts, public.partner_resources, public.partner_terms_versions
  from anon, authenticated;

-- profiles
-- Column grants: partners (and the owner-admin UI, which is also an
-- authenticated session) can never read admin_notes; the admin detail view
-- uses partner_admin_profile() below. Guarded programme columns are not in
-- the INSERT/UPDATE grants at all, so a client cannot set payout eligibility
-- (status, plan, rate, Stripe flags) even before the trigger runs.
grant select (id, user_id, code, display_name, legal_name, company_name, website, country_code,
  payout_email, payout_method, tax_id_last4, status, status_reason, plan_id, commission_bps,
  stripe_account_id, stripe_charges_enabled, stripe_payouts_enabled, stripe_details_submitted,
  stripe_requirements_due, fraud_score, terms_version, terms_accepted_at, approved_at, created_at, updated_at)
  on public.partner_profiles to authenticated;
grant select(channels,promotion) on public.partner_profiles to authenticated;
grant insert (channels,promotion,user_id, code, display_name, legal_name, company_name, website, country_code,
  payout_email, payout_method, tax_id_last4, terms_version, terms_accepted_at)
  on public.partner_profiles to authenticated;
grant update (display_name, legal_name, company_name, website, country_code,
  payout_email, payout_method, tax_id_last4, terms_version, terms_accepted_at)
  on public.partner_profiles to authenticated;
create policy partner_profile_read on public.partner_profiles for select to authenticated
  using (user_id = auth.uid() or coalesce(public.hs_owner(), false));
create policy partner_profile_insert on public.partner_profiles for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and commission_bps = 0 and plan_id is null and stripe_account_id is null);
create policy partner_profile_update on public.partner_profiles for update to authenticated
  using (user_id = auth.uid() or coalesce(public.hs_owner(), false)) with check (user_id = auth.uid() or coalesce(public.hs_owner(), false));

-- plans: public may read only the active default (landing-page rates).
grant select on public.partner_commission_plans, public.partner_plan_rates to anon, authenticated;
create policy partner_plans_read_anon on public.partner_commission_plans for select to anon
  using (is_active and is_default);
create policy partner_plans_read on public.partner_commission_plans for select to authenticated
  using (coalesce(public.hs_owner(), false) or (is_active and (is_default or partner_id = public.partner_my_id() or id=(select pr.plan_id from public.partner_profiles pr where pr.user_id=auth.uid()))));
create policy partner_plans_write on public.partner_commission_plans for all to authenticated
  using (coalesce(public.hs_owner(), false)) with check (coalesce(public.hs_owner(), false));
create policy partner_plan_rates_read_anon on public.partner_plan_rates for select to anon
  using (exists (select 1 from public.partner_commission_plans p where p.id = plan_id and p.is_active and p.is_default));
create policy partner_plan_rates_read on public.partner_plan_rates for select to authenticated
  using (coalesce(public.hs_owner(), false) or exists (select 1 from public.partner_commission_plans p where p.id = plan_id and p.is_active and (p.is_default or p.partner_id = public.partner_my_id())));
create policy partner_plan_rates_write on public.partner_plan_rates for all to authenticated
  using (coalesce(public.hs_owner(), false)) with check (coalesce(public.hs_owner(), false));

-- links
grant select, insert, update, delete on public.partner_links to authenticated;
create policy partner_links_read on public.partner_links for select to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));
create policy partner_links_write on public.partner_links for all to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false))
  with check (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));

-- clicks / referrals: read own or owner; writes only through RPCs below.
grant select on public.partner_clicks, public.partner_referrals to authenticated;
create policy partner_clicks_read on public.partner_clicks for select to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));
create policy partner_referrals_read on public.partner_referrals for select to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));

-- commissions / payouts / alerts: read own or owner; writes only via RPCs
-- (plus owner updates to alerts).
grant select on public.partner_commissions, public.partner_payouts, public.partner_alerts to authenticated;
create policy partner_commissions_read on public.partner_commissions for select to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));
create policy partner_payouts_read on public.partner_payouts for select to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));
create policy partner_alerts_read on public.partner_alerts for select to authenticated
  using (public.partner_is_mine(partner_id) or coalesce(public.hs_owner(), false));
create policy partner_alerts_owner_update on public.partner_alerts for update to authenticated
  using (coalesce(public.hs_owner(), false)) with check (coalesce(public.hs_owner(), false));

-- resources: approved partners read; owner writes.
grant select on public.partner_resources to authenticated;
create policy partner_resources_read on public.partner_resources for select to authenticated
  using (coalesce(public.hs_owner(), false) or (is_active and exists (
    select 1 from public.partner_profiles p where p.user_id = auth.uid() and p.status = 'approved')));
create policy partner_resources_write on public.partner_resources for all to authenticated
  using (coalesce(public.hs_owner(), false)) with check (coalesce(public.hs_owner(), false));

-- terms: any signed-in user reads current; anon reads current (landing);
-- owner writes. Publishing a new current version is done by the admin UI.
grant select on public.partner_terms_versions to anon, authenticated;
create policy partner_terms_read_anon on public.partner_terms_versions for select to anon
  using (is_current);
create policy partner_terms_read on public.partner_terms_versions for select to authenticated
  using (is_current or coalesce(public.hs_owner(), false));
create policy partner_terms_write on public.partner_terms_versions for all to authenticated
  using (coalesce(public.hs_owner(), false)) with check (coalesce(public.hs_owner(), false));

-- ---------------------------------------------------------- tracking RPCs
-- Record a landing click. Callable signed out. De-duplicates the same
-- visitor+partner within 60s and raises a velocity alert past 50/ip-hour
-- (by visitor when no IP hash is available).
create function public.partner_record_click(
  p_code text, p_visitor_id text default null, p_ip_hash text default null,
  p_user_agent text default null, p_landing_path text default null, p_referrer text default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_partner public.partner_profiles%rowtype; v_link public.partner_links%rowtype; v_existing uuid; v_count int;
begin
  select * into v_partner from public.partner_profiles where code = lower(btrim(coalesce(p_code,''))) ;
  if v_partner.id is null or v_partner.status <> 'approved' then raise exception 'Unknown or inactive partner link.' using errcode = 'P0002'; end if;
  select * into v_link from public.partner_links
   where partner_id = v_partner.id and is_active order by created_at limit 1;
  if p_visitor_id is not null then
    select id into v_existing from public.partner_clicks
     where partner_id = v_partner.id and visitor_id = p_visitor_id and created_at > now() - interval '60 seconds'
     order by created_at desc limit 1;
    if v_existing is not null then return v_existing; end if;
  end if;
  insert into public.partner_clicks (partner_id, link_id, code, visitor_id, ip_hash, user_agent_hash, landing_path, referrer)
  values (v_partner.id, v_link.id, v_partner.code, nullif(p_visitor_id,''), nullif(p_ip_hash,''), case when p_user_agent is null then null else md5(p_user_agent) end, p_landing_path, p_referrer)
  returning id into v_existing;
  if p_ip_hash is not null then
    select count(*) into v_count from public.partner_clicks where ip_hash = p_ip_hash and created_at > now() - interval '1 hour';
    if v_count = 51 then
      insert into public.partner_alerts (partner_id, alert_type, severity, details)
      values (v_partner.id, 'click_velocity', 'medium', jsonb_build_object('ip_hash', p_ip_hash, 'clicks_1h', v_count));
    end if;
  end if;
  return v_existing;
end $$;
revoke all on function public.partner_record_click(text,text,text,text,text,text) from public;
grant execute on function public.partner_record_click(text,text,text,text,text,text) to anon, authenticated, service_role;

-- Attribute a signup (called from the customer signup page, signed out or
-- with the new session). Self-referrals are recorded as excluded + alert,
-- never deleted, so fraud review keeps the evidence.
create function public.partner_attribute_signup(
  p_code text, p_visitor_id text default null, p_ip_hash text default null, p_user_agent text default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_partner public.partner_profiles%rowtype; v_link_id uuid; v_existing uuid; v_status text; v_reason text := null; v_uid uuid := auth.uid();
begin
  select * into v_partner from public.partner_profiles where code = lower(btrim(coalesce(p_code,'')));
  if v_partner.id is null or v_partner.status <> 'approved' then raise exception 'Unknown or inactive partner link.' using errcode = 'P0002'; end if;
  select id into v_link_id from public.partner_links where partner_id = v_partner.id and is_active order by created_at limit 1;
  v_status := case when v_uid is null then 'clicked' else 'signed_up' end;
  if v_uid is not null and v_uid = v_partner.user_id then v_status := 'excluded'; v_reason := 'Partner signed up through their own link.'; end if;
  if v_uid is not null then
    select id into v_existing from public.partner_referrals where partner_id = v_partner.id and referred_user_id = v_uid;
    if v_existing is not null then return v_existing; end if;
  end if;
  if v_uid is null and p_visitor_id is not null then
    select id into v_existing from public.partner_referrals
     where partner_id = v_partner.id and visitor_id = p_visitor_id and referred_user_id is null and status <> 'excluded'
     order by created_at desc limit 1;
    if v_existing is not null then
      update public.partner_referrals set status = case when v_status = 'excluded' then 'excluded' else status end,
        exclusion_reason = coalesce(v_reason, exclusion_reason), updated_at = now() where id = v_existing;
      return v_existing;
    end if;
  end if;
  insert into public.partner_referrals (partner_id, link_id, code, visitor_id, ip_hash, user_agent_hash, referred_user_id, status, exclusion_reason, signed_up_at)
  values (v_partner.id, v_link_id, v_partner.code, nullif(p_visitor_id,''), nullif(p_ip_hash,''), case when p_user_agent is null then null else md5(p_user_agent) end, v_uid, v_status, v_reason,
          case when v_status = 'signed_up' then now() end)
  returning id into v_existing;
  if v_status = 'excluded' then
    insert into public.partner_alerts (partner_id, referral_id, alert_type, severity, details)
    values (v_partner.id, v_existing, 'self_referral', 'high', jsonb_build_object('user_id', v_uid));
  end if;
  return v_existing;
end $$;
revoke all on function public.partner_attribute_signup(text,text,text,text) from public;
grant execute on function public.partner_attribute_signup(text,text,text,text) to anon, authenticated, service_role;

-- Bind the stored referral to the caller's company once it exists. The
-- company is derived from the caller's membership, never supplied.
create function public.partner_bind_referral_to_company(p_code text default null, p_visitor_id text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_company uuid := public.current_company_id(); v_ref public.partner_referrals%rowtype; v_partner_user uuid;
begin
  if not exists(select 1 from public.app_users a join public.companies c on c.id=a.company_id where a.id=auth.uid() and a.role='owner' and c.created_at>now()-interval '1 day') then return null;end if;
  if v_company is null then raise exception 'No company for this user yet.' using errcode = '42501'; end if;
  select * into v_ref from public.partner_referrals r
   where r.referred_company_id is null
     and r.referred_user_id = auth.uid()
     and (p_code is null or r.code = lower(p_code))
     and r.status in ('clicked','signed_up') and r.expires_at > now()
   order by (r.referred_user_id = auth.uid()) desc, r.created_at desc limit 1;
  if v_ref.id is null then return null; end if;
  -- Self-referral through a company the partner owns/controls.
  select user_id into v_partner_user from public.partner_profiles where id = v_ref.partner_id;
  if v_partner_user = auth.uid() or exists(select from public.app_users where id=v_partner_user and company_id=v_company) then
    update public.partner_referrals set status = 'excluded', exclusion_reason = 'Partner belongs to the referred company.', updated_at = now() where id = v_ref.id;
    insert into public.partner_alerts (partner_id, referral_id, alert_type, severity, details)
    values (v_ref.partner_id, v_ref.id, 'self_referral', 'high', jsonb_build_object('company_id', v_company));
    return v_ref.id;
  end if;
  if exists (select 1 from public.partner_referrals where referred_company_id = v_company) then
    insert into public.partner_alerts (partner_id, referral_id, alert_type, severity, details)
    values (v_ref.partner_id, v_ref.id, 'duplicate_company', 'medium', jsonb_build_object('company_id', v_company));
    return v_ref.id;
  end if;
  update public.partner_referrals set referred_company_id = v_company, status = 'signed_up',
    signed_up_at = coalesce(signed_up_at, now()), updated_at = now() where id = v_ref.id;
  return v_ref.id;
end $$;
revoke all on function public.partner_bind_referral_to_company(text,text) from public;
grant execute on function public.partner_bind_referral_to_company(text,text) to authenticated;

-- ----------------------------------------------------------- commissions
-- service_role only: called by the verified Stripe webhook.
create function public.partner_record_commission(
  p_stripe_invoice_id text, p_stripe_subscription_id text, p_company_id uuid,
  p_amount_paid_cents int, p_tier_id text default null, p_billing_period text default null,
  p_period_start timestamptz default null, p_period_end timestamptz default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_ref public.partner_referrals%rowtype; v_partner public.partner_profiles%rowtype;
  v_plan record; v_bps int; v_existing uuid; v_rule public.partner_commission_plans; v_commission int; v_id uuid;
begin
  if coalesce(p_stripe_invoice_id,'') = '' or p_amount_paid_cents is null or p_amount_paid_cents <= 0 or p_company_id is null then
    raise exception 'A verified paid invoice, amount and company are required.' using errcode = '22023';
  end if;
  select id into v_existing from public.partner_commissions where stripe_invoice_id = p_stripe_invoice_id;
  if v_existing is not null then return v_existing; end if;
  select * into v_ref from public.partner_referrals
   where referred_company_id = p_company_id and status in ('signed_up','converted') and (converted_at is not null or expires_at>now())
   order by created_at desc limit 1 for update;
  if v_ref.id is null then return null; end if;
  select * into v_partner from public.partner_profiles where id = v_ref.partner_id;
  if v_partner.status <> 'approved' then
    insert into public.partner_alerts (partner_id, referral_id, alert_type, severity, details)
    values (v_ref.partner_id, v_ref.id, 'manual_review', 'low', jsonb_build_object('reason', 'commission_skipped_partner_not_approved', 'company_id', p_company_id, 'stripe_invoice_id', p_stripe_invoice_id));
    return null;
  end if;
  select * into v_plan from public.partner_resolve_plan(v_ref.partner_id, p_tier_id, p_billing_period);
  v_bps := coalesce(v_plan.commission_bps, v_partner.commission_bps);
  select * into v_rule from public.partner_commission_plans where id=v_plan.plan_id;
  if not found then return null;end if;
  if v_rule.recurring_months>0 and v_ref.converted_at is not null and (v_rule.recurring_months=1 or now()>=v_ref.converted_at+make_interval(months=>v_rule.recurring_months)) then return null; end if;
  v_commission := coalesce(v_rule.fixed_cents,round(p_amount_paid_cents::numeric * v_bps / 10000.0)::int);
  if v_commission <= 0 then return null; end if;
  insert into public.partner_commissions (
    partner_id, referral_id, company_id, plan_id, tier_id, billing_period,
    stripe_invoice_id, stripe_subscription_id, amount_paid_cents, commission_bps,
    commission_cents, status, available_at,rule_snapshot)
  values (v_ref.partner_id, v_ref.id, p_company_id, v_plan.plan_id, p_tier_id, p_billing_period,
    p_stripe_invoice_id, p_stripe_subscription_id, p_amount_paid_cents, v_bps,
    v_commission, 'hold', now() + make_interval(days => coalesce(v_plan.hold_days, 30)),to_jsonb(v_rule))
  returning id into v_id;
  update public.partner_referrals set status = 'converted', converted_at = coalesce(converted_at, now()), updated_at = now() where id = v_ref.id;
  return v_id;
end $$;
revoke all on function public.partner_record_commission(text,text,uuid,int,text,text,timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.partner_record_commission(text,text,uuid,int,text,text,timestamptz,timestamptz) to service_role;

create function public.partner_reverse_commission(p_stripe_invoice_id text, p_reason text default 'Subscription payment refunded.')
returns uuid language plpgsql security definer set search_path = public as $$
declare v_c public.partner_commissions%rowtype;
begin
  select * into v_c from public.partner_commissions where stripe_invoice_id = p_stripe_invoice_id;
  if v_c.id is null then return null; end if;
  if v_c.status = 'reversed' or v_c.status = 'void' then return v_c.id; end if;
  update public.partner_commissions set status = 'reversed', reversed_at = now(),
    reversal_reason = p_reason, updated_at = now() where id = v_c.id;
  insert into public.partner_alerts (partner_id, referral_id, commission_id, alert_type, severity, details)
  values (v_c.partner_id, v_c.referral_id, v_c.id, 'refund_reversal',
    case when v_c.status = 'paid' then 'high' else 'medium' end,
    jsonb_build_object('stripe_invoice_id', p_stripe_invoice_id, 'was_status', v_c.status, 'amount_cents', v_c.commission_cents, 'reason', p_reason));
  return v_c.id;
end $$;
revoke all on function public.partner_reverse_commission(text,text) from public, anon, authenticated;
grant execute on function public.partner_reverse_commission(text,text) to service_role;

create function public.partner_release_due_commissions() returns int language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  update public.partner_commissions set status = 'payable', updated_at = now()
   where status = 'hold' and available_at <= now() and exists(select from public.partner_profiles pr where pr.id=partner_commissions.partner_id and pr.status='approved');
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.partner_release_due_commissions() from public, anon, authenticated;
grant execute on function public.partner_release_due_commissions() to service_role;
create function public.partner_admin_release_due() returns int language plpgsql security definer set search_path = public as $$
begin
  if not coalesce(public.hs_owner(), false) then raise exception 'Harbour South admins only.' using errcode = '42501'; end if;
  return public.partner_release_due_commissions();
end $$;
revoke all on function public.partner_admin_release_due() from public, anon;
grant execute on function public.partner_admin_release_due() to authenticated;

-- ---------------------------------------------------------------- payouts
create function public.partner_request_payout(p_amount_cents int default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_partner public.partner_profiles%rowtype; v_plan record; v_due int; v_amount int; v_id uuid;
begin
  select * into v_partner from public.partner_profiles where user_id = auth.uid() for update;
  if v_partner.id is null then raise exception 'You do not have a partner account.' using errcode = '42501'; end if;
  if v_partner.status <> 'approved' then raise exception 'Only approved partners can request payouts.' using errcode = '42501'; end if;
  if (v_partner.stripe_account_id is null or not v_partner.stripe_payouts_enabled) and v_partner.payout_method = 'stripe_connect' then
    raise exception 'Connect Stripe or choose manual bank payout before requesting a payout.' using errcode = '22023';
  end if;
  select * into v_plan from public.partner_resolve_plan(v_partner.id);
  select coalesce(sum(commission_cents),0) into v_due from public.partner_commissions
   where partner_id = v_partner.id and status = 'payable';
  v_amount := coalesce(p_amount_cents, v_due);
  if v_due < coalesce(v_plan.payout_threshold_cents, 0) then
    raise exception 'Payout balance is below the plan threshold.' using errcode = '22023';
  end if;
  if v_amount <= 0 or v_amount <> v_due then raise exception 'Request the full payable balance.' using errcode = '22023'; end if;
  insert into public.partner_payouts (partner_id, amount_cents, method, stripe_account_id, requested_by)
  values (v_partner.id, v_amount, v_partner.payout_method, v_partner.stripe_account_id, auth.uid())
  returning id into v_id;
  -- Reserve payable commissions up to the requested amount, oldest first.
  with ranked as (
    select id, commission_cents, sum(commission_cents) over (order by available_at, created_at) running
      from public.partner_commissions where partner_id = v_partner.id and status = 'payable'
  ), chosen as (
    select id from ranked where running - commission_cents < v_amount
  )
  update public.partner_commissions c set status = 'payout_pending', payout_id = v_id, updated_at = now()
   where c.id in (select id from chosen);
  return v_id;
end $$;
revoke all on function public.partner_request_payout(int) from public, anon;
grant execute on function public.partner_request_payout(int) to authenticated;

create function public.partner_admin_payout(p_payout uuid, p_action text, p_transfer_id text default null, p_note text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_p public.partner_payouts%rowtype;
begin
  if not coalesce(public.hs_owner(), false) then raise exception 'Harbour South admins only.' using errcode = '42501'; end if;
  select * into v_p from public.partner_payouts where id = p_payout for update;
  if v_p.id is null then raise exception 'Unknown payout.' using errcode = 'P0002'; end if;
  if v_p.status in ('paid','cancelled','failed','rejected') then raise exception 'Payout is closed';end if;
  if p_action in ('paid','processing') and v_p.status not in ('approved','processing') then raise exception 'Approve first';end if;
  if p_action in ('paid','processing','approve') and (not exists(select from public.partner_profiles where id=v_p.partner_id and status='approved') or v_p.amount_cents<>(select coalesce(sum(commission_cents),0) from public.partner_commissions where payout_id=v_p.id and status='payout_pending')) then raise exception 'Review the changed balance or partner status';end if;
  if p_action = 'approve' then
    update public.partner_payouts set status = 'approved', approved_by = auth.uid(), approved_at = now(), admin_note = coalesce(p_note, admin_note), updated_at = now() where id = v_p.id;
  elsif p_action = 'processing' then
    update public.partner_payouts set status = 'processing', admin_note = coalesce(p_note, admin_note), updated_at = now() where id = v_p.id;
  elsif p_action = 'paid' then
    if coalesce(btrim(p_transfer_id),'') = '' then raise exception 'A Stripe transfer or bank reference is required to mark a payout paid.' using errcode = '22023'; end if;
    if exists (select 1 from public.partner_payouts where stripe_transfer_id = p_transfer_id and id <> v_p.id) then
      raise exception 'That transfer reference is already recorded.' using errcode = '23505';
    end if;
    update public.partner_payouts set status = 'paid', stripe_transfer_id = p_transfer_id, admin_note = coalesce(p_note, admin_note),
      paid_by = auth.uid(), paid_at = now(), updated_at = now() where id = v_p.id;
    update public.partner_commissions set status = 'paid', updated_at = now() where payout_id = v_p.id and status = 'payout_pending';
  elsif p_action in ('reject','failed','cancel') then
    update public.partner_payouts set status = case p_action when 'reject' then 'rejected' when 'failed' then 'failed' else 'cancelled' end,
      failure_reason = coalesce(p_note, failure_reason), admin_note = coalesce(p_note, admin_note), updated_at = now() where id = v_p.id;
    update public.partner_commissions set status = 'payable', payout_id = null, updated_at = now()
     where payout_id = v_p.id and status = 'payout_pending';
  else raise exception 'Unknown payout action.' using errcode = '22023';
  end if;
  return v_p.id;
end $$;
revoke all on function public.partner_admin_payout(uuid,text,text,text) from public, anon;
grant execute on function public.partner_admin_payout(uuid,text,text,text) to authenticated;

-- ------------------------------------------------------------ admin tools
create function public.partner_admin_set_status(p_partner uuid, p_status text, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not coalesce(public.hs_owner(), false) then raise exception 'Harbour South admins only.' using errcode = '42501'; end if;
  if p_status='approved' then
    if not exists(select from public.partner_profiles pr join auth.users u on u.id=pr.user_id join public.partner_terms_versions tv on tv.version=pr.terms_version and tv.is_current where pr.id=p_partner and u.email_confirmed_at is not null) then raise exception 'Current terms and verified email required';end if;
    if not exists(select from public.partner_resolve_plan(p_partner) r join public.partner_commission_plans x on x.id=r.plan_id where r.commission_bps>0 or x.fixed_cents>0) then raise exception 'Set a commission plan first';end if;
  end if;
  if p_status not in ('pending','approved','suspended','rejected','terminated') then raise exception 'Unknown partner status.' using errcode = '22023'; end if;
  update public.partner_profiles set status = p_status, status_reason = p_reason,
    approved_at = case when p_status = 'approved' then coalesce(approved_at, now()) else approved_at end,
    updated_at = now() where id = p_partner;
  if not found then raise exception 'Unknown partner.' using errcode = 'P0002'; end if;
end $$;
revoke all on function public.partner_admin_set_status(uuid,text,text) from public, anon;
grant execute on function public.partner_admin_set_status(uuid,text,text) to authenticated;

create function public.partner_admin_set_plan(p_partner uuid, p_plan uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_bps int;
begin
  if not coalesce(public.hs_owner(), false) then raise exception 'Harbour South admins only.' using errcode = '42501'; end if;
  select commission_bps into v_bps from public.partner_commission_plans where id = p_plan and is_active;
  if v_bps is null then raise exception 'Unknown or inactive plan.' using errcode = 'P0002'; end if;
  update public.partner_profiles set plan_id = p_plan, commission_bps = v_bps, updated_at = now() where id = p_partner;
  if not found then raise exception 'Unknown partner.' using errcode = 'P0002'; end if;
end $$;
revoke all on function public.partner_admin_set_plan(uuid,uuid) from public, anon;
grant execute on function public.partner_admin_set_plan(uuid,uuid) to authenticated;

create function public.partner_admin_set_fraud(p_partner uuid, p_score int, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not coalesce(public.hs_owner(), false) then raise exception 'Harbour South admins only.' using errcode = '42501'; end if;
  if p_score < 0 or p_score > 100 then raise exception 'Fraud score must be between 0 and 100.' using errcode = '22023'; end if;
  update public.partner_profiles set fraud_score = p_score, admin_notes = coalesce(p_note, admin_notes), updated_at = now() where id = p_partner;
end $$;
revoke all on function public.partner_admin_set_fraud(uuid,int,text) from public, anon;
grant execute on function public.partner_admin_set_fraud(uuid,int,text) to authenticated;

create function public.partner_admin_profile(p_partner uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_row jsonb;
begin
  if not coalesce(public.hs_owner(), false) then raise exception 'Harbour South admins only.' using errcode = '42501'; end if;
  select to_jsonb(p) into v_row from public.partner_profiles p where p.id = p_partner;
  return v_row;
end $$;
revoke all on function public.partner_admin_profile(uuid) from public, anon;
grant execute on function public.partner_admin_profile(uuid) to authenticated;

-- Stripe Connect status sync (called by partner-connect + webhook with
-- service_role; account id is matched server-side, never trusted from UI).
create function public.partner_sync_stripe_account(p_stripe_account_id text, p_charges boolean, p_payouts boolean, p_details boolean, p_due text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.partner_profiles set stripe_charges_enabled = coalesce(p_charges,false),
    stripe_payouts_enabled = coalesce(p_payouts,false), stripe_details_submitted = coalesce(p_details,false),
    stripe_requirements_due = p_due, updated_at = now()
   where stripe_account_id = p_stripe_account_id;
end $$;
revoke all on function public.partner_sync_stripe_account(text,boolean,boolean,boolean,text) from public, anon, authenticated;
grant execute on function public.partner_sync_stripe_account(text,boolean,boolean,boolean,text) to service_role;

-- Owner-scoped dashboard totals. Partners may only ask for themselves.
create function public.partner_dashboard_stats(p_partner uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_id uuid := coalesce(p_partner, public.partner_my_id()); v_result jsonb;
begin
  if not (coalesce(public.hs_owner(), false) or public.partner_is_mine(v_id)) then raise exception 'Not your partner account.' using errcode = '42501'; end if;
  select jsonb_build_object(
    'clicks', (select count(*) from public.partner_clicks where partner_id = v_id),
    'signups', (select count(*) from public.partner_referrals where partner_id = v_id and status <> 'excluded'),
    'converted', (select count(*) from public.partner_referrals where partner_id = v_id and status = 'converted'),
    'excluded', (select count(*) from public.partner_referrals where partner_id = v_id and status = 'excluded'),
    'hold_cents', (select coalesce(sum(commission_cents),0) from public.partner_commissions where partner_id = v_id and status = 'hold'),
    'payable_cents', (select coalesce(sum(commission_cents),0) from public.partner_commissions where partner_id = v_id and status = 'payable'),
    'pending_payout_cents', (select coalesce(sum(commission_cents),0) from public.partner_commissions where partner_id = v_id and status = 'payout_pending'),
    'paid_cents', (select coalesce(sum(commission_cents),0) from public.partner_commissions where partner_id = v_id and status = 'paid'),
    'lifetime_cents', (select coalesce(sum(commission_cents),0) from public.partner_commissions where partner_id = v_id and status not in ('void','reversed')),
    'reversed_cents', (select coalesce(sum(commission_cents),0) from public.partner_commissions where partner_id = v_id and status = 'reversed'),
    'open_alerts', (select count(*) from public.partner_alerts where partner_id = v_id and status = 'open')
  ) into v_result;
  return v_result;
end $$;
revoke all on function public.partner_dashboard_stats(uuid) from public, anon;
grant execute on function public.partner_dashboard_stats(uuid) to authenticated;

comment on table public.partner_commissions is 'Verified Stripe subscription commissions. Written only by partner_record_commission() (service_role) from the signature-verified webhook.';

grant insert on public.partner_commission_plans,public.partner_resources,public.partner_terms_versions to authenticated;
grant update(is_current) on public.partner_terms_versions to authenticated;
grant update(status,resolved_at) on public.partner_alerts to authenticated;
create function public.partner_publish_plan(chosen uuid) returns void language plpgsql security definer set search_path='' as $$begin
if not public.hs_owner() then raise exception 'Owner required';end if;
if not exists(select from public.partner_commission_plans where id=chosen and is_active and partner_id is null and fixed_cents is null and commission_bps>0) then raise exception 'Choose an active percentage plan';end if;
update public.partner_commission_plans set is_default=false where is_default;
update public.partner_commission_plans set is_default=true where id=chosen;end$$;
revoke all on function public.partner_publish_plan(uuid) from public,anon;
grant execute on function public.partner_publish_plan(uuid) to authenticated;

create function hs_control.partner_audit() returns trigger language plpgsql security definer set search_path='' as $$begin
 if public.hs_owner() or (tg_table_name='partner_profiles' and (tg_op='INSERT' or to_jsonb(old)->>'terms_version' is distinct from to_jsonb(new)->>'terms_version')) then
 insert into hs_control.events(action,target,reason,before_value,after_value) values(tg_table_name||'.'||tg_op,new.id,coalesce(to_jsonb(new)->>'status_reason',to_jsonb(new)->>'admin_note','Programme update'),to_jsonb(old)-'tax_id_last4'-'payout_email',to_jsonb(new)-'tax_id_last4'-'payout_email');end if;return new;end$$;
create trigger hs_audit after insert or update on public.partner_profiles for each row execute function hs_control.partner_audit();
create trigger hs_audit after insert or update on public.partner_commission_plans for each row execute function hs_control.partner_audit();
create trigger hs_audit after insert or update on public.partner_terms_versions for each row execute function hs_control.partner_audit();
create trigger hs_audit after insert or update on public.partner_payouts for each row execute function hs_control.partner_audit();
create trigger hs_audit after insert or update on public.partner_resources for each row execute function hs_control.partner_audit();
create trigger hs_audit after insert or update on public.partner_alerts for each row execute function hs_control.partner_audit();
create trigger hs_audit after insert or update on public.partner_commissions for each row execute function hs_control.partner_audit();
