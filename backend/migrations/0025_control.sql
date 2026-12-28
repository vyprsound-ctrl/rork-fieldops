create schema hs_control;
revoke all on schema hs_control from public,anon,authenticated;
create table hs_control.staff(uid uuid primary key references auth.users(id),kind text not null check(kind in ('owner','support','moderation')),permissions text[] not null default '{}',enabled boolean not null default true);
create unique index one_founder on hs_control.staff(kind) where kind='owner';
create table hs_control.sessions(sid uuid primary key,uid uuid not null references hs_control.staff,expires timestamptz not null default now()+interval '45 minutes',revoked boolean not null default false);
create table hs_control.events(id bigint generated always as identity primary key,ts timestamptz default now(),actor uuid default auth.uid(),action text not null,business uuid,target uuid,reason text,before_value jsonb,after_value jsonb);
create table hs_control.cases(id uuid default gen_random_uuid() primary key,business uuid references public.companies not null,category text not null,priority text not null,assigned uuid references hs_control.staff,reference text,state text default 'open',opened timestamptz default now(),resolved timestamptz,notes text not null);
create table hs_control.views(sid uuid primary key references hs_control.sessions,business uuid not null references public.companies,until_at timestamptz not null,editing boolean default false);
alter table hs_control.staff enable row level security;
alter table hs_control.sessions enable row level security;
alter table hs_control.events enable row level security;
alter table hs_control.cases enable row level security;
alter table hs_control.views enable row level security;
revoke all on all tables in schema hs_control from public,anon,authenticated;
create function hs_control.allowed(cap text) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from hs_control.staff a join hs_control.sessions s using(uid) join auth.sessions z on z.id=s.sid and z.user_id=a.uid where a.enabled and a.uid=auth.uid() and auth.jwt()->>'aal'='aal2' and s.sid=(auth.jwt()->>'session_id')::uuid and not s.revoked and s.expires>now() and (a.kind='owner' or cap='home' or cap=a.kind or cap=any(a.permissions)))
$$;
create function public.hs_owner() returns boolean language sql stable security definer set search_path='' as $$select hs_control.allowed('owner')$$;
revoke all on function public.hs_owner() from public,anon;
grant execute on function public.hs_owner() to authenticated;
create function public.hs_control_api(op text,p jsonb default '{}') returns jsonb language plpgsql security definer set search_path=pg_catalog,hs_control as $$
declare u uuid:=auth.uid(); s uuid:=(auth.jwt()->>'session_id')::uuid; b uuid:=(p->>'business')::uuid; t uuid:=(p->>'target')::uuid; why text:=nullif(trim(p->>'reason'),''); a staff; oldv jsonb; v jsonb; k text:=p->>'kind'; val text:=nullif(trim(p->>'value'),''); field text:=p->>'field'; tbl text; col text; caps text[]; n int;
begin
 select * into a from staff where uid=u and enabled;
 if a.uid is null or s is null or not exists(select from auth.users where id=u and email_confirmed_at is not null and deleted_at is null) then raise exception 'Access denied'; end if;
 if op='eligible' then return 'true'; end if;
 if op='login' then
 if auth.jwt()->>'aal' is distinct from 'aal2' or not exists(select from auth.sessions where user_id=u and id=s) then raise exception 'Two-factor authentication required'; end if;
 insert into sessions(sid,uid) values(s,u) on conflict do nothing;
 end if;
 if not allowed('home') then raise exception 'Session expired or revoked'; end if;
 if op in ('login','home') then
 select jsonb_build_object('role',a.kind,'permissions',a.permissions,'expires',(select expires from sessions where sid=s),'businesses',(select count(*) from public.companies),'active members',(select count(*) from public.app_users where status='active'),'open reports',(select count(*) from public.message_reports where status in ('open','under_review')),'open cases',(select count(*) from cases where resolved is null),'plans',case when allowed('support') then (select jsonb_agg(x) from (select plan,status,is_trial,count(*) as accounts from public.company_subscriptions group by 1,2,3)x) end,'inventory',case when allowed('support') then (select jsonb_agg(x) from (select provider,status,count(*) as accounts from public.inventory_subscriptions group by 1,2)x) end) into v;
 if op='home' then return v; end if;
 elsif op='logout' then update sessions set revoked=true where sid=s;delete from views where sid=s;
 elsif op='staff' and public.hs_owner() then select jsonb_agg(x) into v from (select uid,email,kind,permissions,enabled,(select count(*) from sessions where uid=d.uid and not revoked and expires>now()) as sessions from staff d join auth.users on id=uid)x;
 elsif op='audit' and public.hs_owner() then select jsonb_agg(x) into v from (select * from events where (b is null or business=b) and id<coalesce((p->>'cursor')::bigint,9223372036854775807) order by id desc limit 250)x;
 elsif op='directory' and allowed('support') then select jsonb_agg(x) into v from (select c.id,c.name,c.business_email,c.phone,c.created_at,c.closed_at,m.name as owner,m.email,m.phone as owner_phone,(select max(last_active_at) from public.app_users where company_id=c.id) as activity,q.plan,q.status,q.store,q.is_trial,q.current_period_end,q.last_payment_failed_at,i.status as inventory from public.companies c left join public.app_users m on m.company_id=c.id and m.role='owner' left join public.company_subscriptions q on q.company_id=c.id left join public.inventory_subscriptions i on i.company_id=c.id order by c.created_at desc)x;
 elsif op='cases' and allowed('support') then select jsonb_agg(c order by opened desc) into v from cases c where b is null or business=b;
 elsif op='reports' and allowed('moderation') then select jsonb_agg(x) into v from (select id,company_id,source,reported_user_id,reason,status,created_at,escalated_to_platform from public.message_reports order by created_at desc)x;
 else
 if why is null or length(why)>1000 then raise exception 'Give a reason (1–1000 characters)'; end if;
 if op in ('grant','disable','revoke','remove') and public.hs_owner() then
 if op='grant' then select id into t from auth.users where lower(email)=lower(trim(p->>'email')) and email_confirmed_at is not null and deleted_at is null; end if;
 if t is null or t=u then raise exception 'Choose another verified user'; end if;
 select to_jsonb(d) into oldv from staff d where uid=t for update;
 if op='grant' then
 caps:=array(select jsonb_array_elements_text(p->'permissions'));
 if k not in ('support','moderation') or not caps<@array['support','moderation','edit','restrict','export'] then raise exception 'Invalid permission'; end if;
 insert into staff values(t,k,caps,true) on conflict(uid) do update set kind=k,permissions=caps,enabled=true;
 elsif op in ('disable','remove') then update staff set enabled=false,permissions='{}' where uid=t;
 end if;
 update sessions set revoked=true where uid=t;
 select to_jsonb(d) into v from staff d where uid=t;
 elsif op='export' and allowed('export') then v:=to_jsonb(k);
 elsif op='case' and allowed('support') then
 if t is null then insert into cases(business,category,priority,assigned,reference,notes) values(b,k,p->>'priority',u,p->>'reference',why) returning id into t;
 else select to_jsonb(c) into oldv from cases c where id=t and business=b for update;
 if oldv is null or k not in ('open','investigating','resolved') then raise exception 'Invalid case';end if;
 update cases set state=k,assigned=coalesce((p->>'assigned')::uuid,u),priority=p->>'priority',resolved=case when k='resolved' then now() end,notes=notes||E'\n'||u::text||': '||why where id=t;end if;
 select to_jsonb(c) into v from cases c where id=t;
 elsif op='start' and allowed('support') then
 insert into views values(s,b,now()+interval '15 minutes',false) on conflict(sid) do update set business=b,until_at=excluded.until_at,editing=false;v:='true';
 elsif op='end' then delete from views where sid=s returning business into b;
 elsif op in ('inspect','edit','correct') and allowed('support') and exists(select from views where sid=s and business=b and until_at>now()) then
 if op='edit' and allowed('edit') then update views set editing=true where sid=s;v:='true';
 elsif op='inspect' then
 select jsonb_build_object('Business',(select jsonb_agg(x) from (select id,name,phone,business_email,city,state,country_code,currency_code,time_zone_identifier,default_payment_terms_days from public.companies where id=b)x),'People',(select jsonb_agg(x) from (select id,name,phone,email,role,status,last_active_at from public.app_users where company_id=b)x),'Subscriptions',(select jsonb_agg(x) from (select plan,status,store,renewal_date,is_trial,trial_ends_at,cancelled_at,last_payment_failed_at,stripe_status,stripe_synced_at,apple_synced_at from public.company_subscriptions where company_id=b)x),'Inventory',(select jsonb_agg(x) from (select provider,status,expires_at,last_verified_at from public.inventory_subscriptions where company_id=b)x),'Customers',(select jsonb_agg(x) from (select id,name,status from public.customers where company_id=b)x),'Jobs',(select jsonb_agg(x) from (select id,title,status,scheduled_start,scheduled_end from public.jobs where company_id=b)x),'Quotes',(select jsonb_agg(x) from (select id,title,status,total from public.quotes where company_id=b)x),'Invoices',(select jsonb_agg(x) from (select id,title,status,total,balance,amount_paid from public.invoices where company_id=b)x)) into v;
 elsif op='correct' and allowed('edit') and exists(select from views where sid=s and editing) then
 select x.rel,x.attr into tbl,col from (values ('Business','companies','name'),('Business','companies','phone'),('Customers','customers','name'),('People','app_users','phone'),('Jobs','jobs','title')) x(label,rel,attr) where x.label=k and x.attr=field;
 if tbl is null or val is null or length(val)>160 then raise exception 'Unsupported correction'; end if;
 execute format('select to_jsonb(%I) from public.%I where id=$1 and %I=$2 for update',col,tbl,case when tbl='companies' then 'id' else 'company_id' end) into oldv using t,b;
 get diagnostics n=row_count;if n<>1 or oldv is distinct from p->'previous' and not(oldv is null and p->'previous'='null'::jsonb) then raise exception 'Reload record before correcting';end if;
 execute format('update public.%I set %I=$1 where id=$2',tbl,col) using val,t;
 oldv:=jsonb_build_object('table',tbl,col,oldv);v:=jsonb_build_object('table',tbl,col,val);
 else raise exception 'Access denied';end if;
 elsif op in ('evidence','review','dismiss','resolve','escalate') and allowed('moderation') then
 select company_id,jsonb_build_object('status',status,'escalated',escalated_to_platform) into b,oldv from public.message_reports where id=t for update;
 if not found then raise exception 'Report not found';end if;
 if op='evidence' then select jsonb_build_object('sender',reported_user_id,'reporter',reporter_user_id,'message',snapshot_body,'sent',snapshot_sent_at,'details',details,'prior reports',(select count(*) from public.message_reports where reported_user_id=r.reported_user_id and created_at<r.created_at)) into v from public.message_reports r where id=t;
 else update public.message_reports set status=case op when 'dismiss' then 'dismissed' when 'resolve' then 'actioned' else 'under_review' end,escalated_to_platform=true,resolved_at=case when op in ('dismiss','resolve') then now() end,resolution_note=why where id=t and status in ('open','under_review'); if not found then raise exception 'Report closed';end if; v:=to_jsonb(op);end if;
 elsif op in ('restrict','lift') and allowed('restrict') and allowed('moderation') then
 select company_id into b from public.app_users where id=t;if not found then raise exception 'Unknown member';end if;
 select to_jsonb(r) into oldv from public.chat_restrictions r where user_id=t for update;
 if op='restrict' then n:=(p->>'days')::int;if n is null or n not between 1 and 365 then raise exception 'Choose 1–365 days';end if;
 insert into public.chat_restrictions(user_id,company_id,reason,expires_at) values(t,b,why,now()+make_interval(days=>n)) on conflict(user_id) do update set reason=why,expires_at=excluded.expires_at,lifted_at=null,created_at=now(),report_id=null,restricted_by_user_id=null,lifted_by_user_id=null;
 else update public.chat_restrictions set lifted_at=now() where user_id=t;end if;
 select to_jsonb(r) into v from public.chat_restrictions r where user_id=t;
 else raise exception 'Access denied';end if;
 end if;
 insert into events(action,business,target,reason,before_value,after_value) values(op,b,t,why,oldv,case when op in ('grant','disable','remove','correct','case','restrict','lift','export','review','resolve','dismiss','escalate') then v end);
 return coalesce(v,'[]'::jsonb);
end$$;
revoke all on function public.hs_control_api(text,jsonb) from public,anon;
grant execute on function public.hs_control_api(text,jsonb) to authenticated;
