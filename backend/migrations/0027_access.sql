create table hs_control.sanctions(id uuid primary key default gen_random_uuid(),business uuid not null,member uuid,kind text not null check(kind in ('warning','suspend','block')),issued timestamptz not null default now(),expires timestamptz,lifted timestamptz,reason text not null,actor uuid default auth.uid(),identity_hash text);
alter table hs_control.sanctions enable row level security;
revoke all on hs_control.sanctions from public,anon,authenticated;
create index sanctions_business on hs_control.sanctions(business) where lifted is null;
create function hs_control.notice() returns trigger language plpgsql security definer set search_path=pg_catalog,hs_control as $$
declare m uuid;
begin
 for m in select id from public.app_users where company_id=new.business and (new.member is null or id=new.member) and status='active' loop
 perform public.enqueue_push(new.business,m,'platform.notice','FieldOps account notice',case when new.lifted is not null then 'Restriction lifted' when new.kind='warning' then 'Formal warning' when new.kind='block' then 'Access blocked' else 'Access suspended' end || '. Contact help@harboursouth.us for review.');
 end loop;return new;
end$$;
create trigger notify_access after insert or update of lifted on hs_control.sanctions for each row execute function hs_control.notice();
create function public.hs_access(op text,p jsonb default '{}') returns jsonb language plpgsql security definer set search_path=pg_catalog,hs_control as $$
declare b uuid:=(p->>'business')::uuid; m uuid:=(p->>'member')::uuid; why text:=nullif(trim(p->>'reason'),''); days int:=(p->>'days')::int; item sanctions; prev jsonb;
begin
 if not allowed('restrict') then raise exception 'Access denied';end if;
 if op='list' then return coalesce((select jsonb_agg(to_jsonb(r)-'identity_hash' order by issued desc) from sanctions r),'[]');end if;
 if why is null or length(why)>1000 then raise exception 'Reason required';end if;
 if op='lift' then
 select * into item from sanctions where id=(p->>'target')::uuid and lifted is null and kind<>'warning' for update;
 if item.id is null or (item.kind='block' and not public.hs_owner()) then raise exception 'Denied';end if;
 prev:=to_jsonb(item)-'identity_hash';update sanctions set lifted=now() where id=item.id returning * into item;
 else
 if op='block' and (not public.hs_owner() or p->>'confirm' is distinct from 'BLOCK') then raise exception 'Owner confirmation required';end if;
 if op='suspend' and (days is null or days not between 1 and 365) then raise exception 'Invalid duration';end if;
 if not exists(select from public.app_users where company_id=b and (m is null or id=m)) then raise exception 'Invalid scope';end if;
 insert into sanctions(business,member,kind,expires,reason,identity_hash) values(b,m,op,case when op='suspend' then now()+make_interval(days=>days) end,why,case when op='block' then (select encode(sha256(convert_to(lower(email),'UTF8')),'hex') from auth.users where id=m) end) returning * into item;
 end if;
 insert into events(action,business,target,reason,before_value,after_value) values('access.'||op,item.business,item.id,why,prev,to_jsonb(item)-'identity_hash');return 'true';
end$$;
revoke all on function public.hs_access(text,jsonb) from public,anon;
grant execute on function public.hs_access(text,jsonb) to authenticated;
create or replace function public.current_company_id() returns uuid language sql stable security definer set search_path='' as $$
 select a.company_id from public.app_users a where a.id=auth.uid() and a.status='active' and not exists(select from hs_control.sanctions r where r.kind<>'warning' and r.lifted is null and (r.expires is null or r.expires>now()) and ((r.member is null and r.business=a.company_id) or r.member=a.id or (r.identity_hash is not null and r.identity_hash=encode(sha256(convert_to(lower(auth.jwt()->>'email'),'UTF8')),'hex'))))
$$;
