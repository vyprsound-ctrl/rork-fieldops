alter table public.partner_payouts add column bank_state text, add column transfer_started timestamptz;
revoke execute on function public.partner_admin_payout(uuid,text,text,text) from authenticated,public,anon;
create function public.partner_review(x uuid, decision text) returns void language plpgsql security definer set search_path=public as $$
declare p partner_payouts;
begin
 if not coalesce(public.hs_owner(),false) then raise exception 'Owner required';end if;
 select * into p from partner_payouts where id=x for update;
 if not found or p.status not in ('requested','approved') or p.stripe_transfer_id is not null then raise exception 'Not reviewable';end if;
 if decision='reject' then perform partner_admin_payout(x,'reject');
 elsif decision in ('hold','resume') then update partner_payouts set bank_state=case when decision='hold' then 'held' end,updated_at=now() where id=x;
 else raise exception 'Invalid decision';end if;
end$$;
revoke all on function public.partner_review(uuid,text) from public,anon;
grant execute on function public.partner_review(uuid,text) to authenticated;
create function public.partner_dispatch(x uuid,actor uuid,dest text,cents int,stage text,tr text default null,po text default null) returns void language plpgsql security definer set search_path=public as $$
declare p partner_payouts;
begin
 select * into p from partner_payouts where id=x for update;
 if not found or actor is null or p.method<>'stripe_connect' or p.currency<>'usd' or p.amount_cents is distinct from cents or dest is null or p.stripe_account_id is distinct from dest then raise exception 'Invalid payout';end if;
 if stage='start' then
 if p.status not in ('requested','approved') or p.bank_state is not null or p.transfer_started is not null or p.stripe_transfer_id is not null then raise exception 'Already started or held';end if;
 perform 1 from partner_profiles where id=p.partner_id and status='approved' and stripe_account_id=dest and stripe_payouts_enabled and stripe_details_submitted for update;
 if not found or exists(select from partner_alerts where partner_id=p.partner_id and status='open') or exists(select from partner_payouts where partner_id=p.partner_id and transfer_started>=date_trunc('month',now()) and id<>x) then raise exception 'Review partner, alerts or monthly limit';end if;
 perform 1 from partner_commissions where payout_id=x for update;
 if cents<>(select coalesce(sum(commission_cents),0) from partner_commissions where payout_id=x and partner_id=p.partner_id and status='payout_pending' and available_at<=now()) then raise exception 'Balance changed';end if;
 update partner_payouts set status='processing',approved_by=actor,approved_at=now(),transfer_started=now(),bank_state='initiated',updated_at=now() where id=x;
 elsif stage='transferred' and p.status='processing' and p.bank_state='initiated' and tr like 'tr\_%' then
 update partner_payouts set stripe_transfer_id=tr,bank_state=stage,updated_at=now() where id=x;
 elsif stage in ('pending','in_transit','failed','canceled','paid') and p.status in ('processing','paid') and p.stripe_transfer_id=tr and po like 'po\_%' and (p.stripe_payout_id is null or p.stripe_payout_id=po) then
 if p.status='paid' and stage not in ('failed','canceled') then return;end if;
 update partner_payouts set stripe_payout_id=po,bank_state=stage,status=case when stage='paid' then 'paid' else 'processing' end,paid_at=case when stage='paid' then now() else paid_at end,paid_by=case when stage='paid' then actor else paid_by end,updated_at=now() where id=x;
 update partner_commissions set status=case when stage='paid' then 'paid' else 'payout_pending' end,updated_at=now() where payout_id=x and status in ('paid','payout_pending');
 else raise exception 'Invalid settlement';end if;
 insert into hs_control.events(action,target,reason,after_value) values('affiliate.'||stage,x,'Stripe reconciliation',jsonb_build_object('operator',actor,'transfer',tr,'bank',po));
end$$;
revoke all on function public.partner_dispatch(uuid,uuid,text,int,text,text,text) from public,anon,authenticated;
grant execute on function public.partner_dispatch(uuid,uuid,text,int,text,text,text) to service_role;
create or replace function public.partner_request_payout(p_amount_cents int default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_partner public.partner_profiles%rowtype; v_plan record; v_due int; v_amount int; v_id uuid;
begin
  select * into v_partner from public.partner_profiles where user_id = auth.uid() for update;
  if v_partner.id is null then raise exception 'You do not have a partner account.' using errcode = '42501'; end if;
  if v_partner.status <> 'approved' then raise exception 'Only approved partners can request payouts.' using errcode = '42501'; end if;
  if (v_partner.stripe_account_id is null or not v_partner.stripe_payouts_enabled) or not v_partner.stripe_details_submitted then
    raise exception 'Complete Stripe verification before requesting a payout.' using errcode = '22023';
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
  values (v_partner.id, v_amount, 'stripe_connect', v_partner.stripe_account_id, auth.uid())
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
