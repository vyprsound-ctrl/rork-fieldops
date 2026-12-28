-- Inventory Management add-on ($14.99/month). Additive only.
-- Stock is changed only by inventory_move / inventory_reverse; clients have no
-- write access to stock or the ledger. Nothing is deleted when the add-on lapses.

create table public.inventory_subscriptions (
  company_id uuid primary key references public.companies(id) on delete cascade,
  provider text not null check (provider in ('stripe','apple','comp')),
  stripe_customer_id text, stripe_subscription_id text unique,
  apple_original_transaction_id text unique, apple_latest_transaction_id text, app_account_token uuid,
  product_id text, status text not null,
  started_at timestamptz, renews_at timestamptz, expires_at timestamptz,
  cancel_at_period_end boolean not null default false, cancelled_at timestamptz, refunded_through timestamptz,
  last_verified_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);

create table public.inventory_suppliers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.current_company_id() references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  contact_name text not null default '', email text not null default '', phone text not null default '', notes text not null default '',
  archived_at timestamptz, created_at timestamptz not null default now(),
  unique (id, company_id)
);

create table public.inventory_locations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.current_company_id() references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  kind text not null default 'warehouse' check (kind in ('warehouse','shelf','bin','vehicle','engineer')),
  assigned_user_id uuid,
  archived_at timestamptz, created_at timestamptz not null default now(),
  unique (id, company_id), unique (company_id, name)
);

create table public.inventory_products (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null default public.current_company_id() references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  sku text not null default '', manufacturer text not null default '', part_number text not null default '',
  category text not null default '', supplier_id uuid, supplier_ref text not null default '',
  unit text not null default 'each',
  cost_price numeric(12,2) not null default 0 check (cost_price >= 0),
  sell_price numeric(12,2) not null default 0 check (sell_price >= 0),
  min_level numeric(12,3) not null default 0 check (min_level >= 0),
  preferred_location_id uuid, notes text not null default '',
  archived_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (id, company_id),
  foreign key (supplier_id, company_id) references public.inventory_suppliers(id, company_id),
  foreign key (preferred_location_id, company_id) references public.inventory_locations(id, company_id)
);
create unique index inventory_products_sku on public.inventory_products (company_id, lower(sku)) where sku <> '';

create table public.inventory_barcodes (
  company_id uuid not null default public.current_company_id() references public.companies(id) on delete cascade,
  code text not null check (length(btrim(code)) > 0),
  product_id uuid not null,
  primary key (company_id, code),
  foreign key (product_id, company_id) references public.inventory_products(id, company_id) on delete cascade
);

create table public.inventory_stock (
  company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null, location_id uuid not null,
  quantity numeric(12,3) not null default 0 check (quantity >= 0),
  primary key (product_id, location_id),
  foreign key (product_id, company_id) references public.inventory_products(id, company_id),
  foreign key (location_id, company_id) references public.inventory_locations(id, company_id)
);

create table public.inventory_movements (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null, location_id uuid not null,
  type text not null check (type in ('opening','received','job_use','transfer_in','transfer_out','adjustment','damaged','lost','returned','supplier_return','stocktake','reversal')),
  quantity numeric(12,3) not null,  -- signed change at this location
  unit_cost numeric(12,2) not null default 0,
  job_id uuid references public.jobs(id) on delete set null,
  supplier_id uuid, transfer_id uuid, reverses_id uuid unique references public.inventory_movements(id),
  note text not null default '', user_id uuid not null,
  request_id uuid not null, created_at timestamptz not null default now(),
  unique (company_id, request_id, location_id),
  foreign key (product_id, company_id) references public.inventory_products(id, company_id),
  foreign key (location_id, company_id) references public.inventory_locations(id, company_id)
);
create index inventory_movements_recent on public.inventory_movements (company_id, created_at desc);
create index inventory_movements_job on public.inventory_movements (job_id);

-- ---------------------------------------------------------------- entitlement
create function public.inventory_active(p_company uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from inventory_subscriptions s
    where s.company_id = p_company
      and s.status in ('active','trialing','past_due')
      and (s.expires_at is null or s.expires_at + interval '3 days' > now())
      and (s.refunded_through is null or s.refunded_through < s.expires_at)
  ) and coalesce((select e.has_entitlement from company_entitlement_for(p_company) e), false)
$$;

-- Owners and admins of a company with the add-on manage stock.
create function public.inventory_can_manage() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(current_app_role()::text in ('owner','admin'), false) and inventory_active(current_company_id())
$$;

create function public.inventory_is_office() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(current_app_role()::text in ('owner','admin','dispatcher','accounts'), false)
$$;

create function public.inventory_status() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'visible', s.company_id is not null or coalesce((select value = 'true'::jsonb from platform_settings where key = 'inventory_addon_enabled'), false),
    'on_sale', coalesce((select value = 'true'::jsonb from platform_settings where key = 'inventory_addon_enabled'), false),
    'active', inventory_active(c.id), 'can_manage', inventory_can_manage(),
    'status', s.status, 'provider', s.provider, 'started_at', s.started_at,
    'renews_at', s.renews_at, 'expires_at', s.expires_at, 'cancel_at_period_end', coalesce(s.cancel_at_period_end, false))
  from (select current_company_id() as id) c
  left join inventory_subscriptions s on s.company_id = c.id
  where c.id is not null
$$;

-- ---------------------------------------------------------------- RLS
alter table public.inventory_subscriptions enable row level security;
alter table public.inventory_suppliers enable row level security;
alter table public.inventory_locations enable row level security;
alter table public.inventory_products enable row level security;
alter table public.inventory_barcodes enable row level security;
alter table public.inventory_stock enable row level security;
alter table public.inventory_movements enable row level security;

revoke all on public.inventory_subscriptions, public.inventory_suppliers, public.inventory_locations, public.inventory_products,
  public.inventory_barcodes, public.inventory_stock, public.inventory_movements from anon, authenticated;
grant select on public.inventory_suppliers, public.inventory_locations, public.inventory_products,
  public.inventory_barcodes, public.inventory_stock, public.inventory_movements to authenticated;
grant insert, update on public.inventory_suppliers, public.inventory_locations, public.inventory_products to authenticated;
grant insert, delete on public.inventory_barcodes to authenticated;

do $$ declare t text; begin
  foreach t in array array['suppliers','locations','products','barcodes','stock','movements'] loop
    execute format('create policy office_read on public.inventory_%s for select to authenticated using (company_id = current_company_id() and inventory_is_office())', t);
  end loop;
  foreach t in array array['suppliers','locations','products'] loop
    execute format('create policy manage_insert on public.inventory_%s for insert to authenticated with check (company_id = current_company_id() and inventory_can_manage())', t);
    execute format('create policy manage_update on public.inventory_%s for update to authenticated using (company_id = current_company_id() and inventory_can_manage()) with check (company_id = current_company_id() and inventory_can_manage())', t);
  end loop;
end $$;
create policy manage_insert on public.inventory_barcodes for insert to authenticated with check (company_id = current_company_id() and inventory_can_manage());
create policy manage_delete on public.inventory_barcodes for delete to authenticated using (company_id = current_company_id() and inventory_can_manage());

-- ---------------------------------------------------------------- stock changes
create function public.inventory_apply(p_company uuid, p_product uuid, p_location uuid, p_delta numeric) returns void
language plpgsql security definer set search_path = public as $$
declare v numeric;
begin
  insert into inventory_stock (company_id, product_id, location_id) values (p_company, p_product, p_location)
    on conflict (product_id, location_id) do nothing;
  update inventory_stock set quantity = quantity + p_delta
    where company_id = p_company and product_id = p_product and location_id = p_location and quantity + p_delta >= 0
    returning quantity into v;
  if v is null then raise exception 'There isn''t enough stock at that location.' using errcode = 'TD422'; end if;
end $$;
revoke all on function public.inventory_apply(uuid,uuid,uuid,numeric) from public, anon, authenticated;

-- p_quantity is the amount moved (positive), the signed change for 'adjustment',
-- or the counted total for 'stocktake'. p_request makes a resubmission a no-op.
create function public.inventory_move(
  p_request uuid, p_type text, p_product uuid, p_location uuid, p_quantity numeric,
  p_to_location uuid default null, p_job uuid default null, p_note text default '', p_supplier uuid default null, p_unit_cost numeric default null
) returns text language plpgsql security definer set search_path = public as $$
declare
  c uuid := current_company_id(); r text := current_app_role()::text; u uuid := auth.uid();
  p inventory_products; l inventory_locations; v_delta numeric; v_cost numeric; v_transfer uuid; v_have numeric;
begin
  if c is null or r is null then raise exception 'Not allowed' using errcode = '42501'; end if;
  if not inventory_active(c) then raise exception 'Inventory Management isn''t active on your business account.' using errcode = 'TD422'; end if;
  if p_request is null or p_quantity is null then raise exception 'Enter a quantity.' using errcode = 'TD422'; end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory:' || c::text, 0));
  if exists (select 1 from inventory_movements where company_id = c and request_id = p_request) then return 'duplicate'; end if;

  select * into p from inventory_products where id = p_product and company_id = c;
  select * into l from inventory_locations where id = p_location and company_id = c;
  if p.id is null or l.id is null then raise exception 'That product or location couldn''t be found.' using errcode = 'TD422'; end if;
  if p_job is not null and not exists (select 1 from jobs where id = p_job and company_id = c) then
    raise exception 'That job couldn''t be found.' using errcode = 'TD422'; end if;
  if p_supplier is not null and not exists (select 1 from inventory_suppliers where id = p_supplier and company_id = c) then
    raise exception 'That supplier couldn''t be found.' using errcode = 'TD422'; end if;

  if r not in ('owner','admin') then
    -- Techs may only use stock from their own van or kit on a job assigned to them.
    if not (r = 'fieldWorker' and p_type = 'job_use' and l.assigned_user_id = u and p_job is not null and is_assigned_to_job(p_job)) then
      raise exception 'Your role doesn''t allow that.' using errcode = '42501';
    end if;
  end if;

  if p_type = 'adjustment' then
    if p_quantity = 0 then raise exception 'Enter a quantity.' using errcode = 'TD422'; end if;
    if btrim(coalesce(p_note,'')) = '' then raise exception 'Give a reason for the adjustment.' using errcode = 'TD422'; end if;
    v_delta := p_quantity;
  elsif p_type = 'stocktake' then
    if p_quantity < 0 then raise exception 'A count can''t be negative.' using errcode = 'TD422'; end if;
    select coalesce((select quantity from inventory_stock where product_id = p_product and location_id = p_location), 0) into v_have;
    v_delta := p_quantity - v_have;
  else
    if p_quantity <= 0 then raise exception 'Enter a quantity above zero.' using errcode = 'TD422'; end if;
    if p_type in ('opening','received','returned') then v_delta := p_quantity;
    elsif p_type in ('job_use','damaged','lost','supplier_return','transfer') then v_delta := -p_quantity;
    else raise exception 'Unknown stock change.' using errcode = 'TD422'; end if;
  end if;
  if p_type = 'job_use' and p_job is null then raise exception 'Choose a job.' using errcode = 'TD422'; end if;

  v_cost := case when p_type in ('received','opening') and r in ('owner','admin') then coalesce(p_unit_cost, p.cost_price) else p.cost_price end;

  if p_type = 'transfer' then
    if p_to_location is null or p_to_location = p_location
       or not exists (select 1 from inventory_locations where id = p_to_location and company_id = c) then
      raise exception 'Choose a different destination.' using errcode = 'TD422'; end if;
    v_transfer := gen_random_uuid();
    perform inventory_apply(c, p_product, p_location, v_delta);
    perform inventory_apply(c, p_product, p_to_location, p_quantity);
    insert into inventory_movements (company_id, product_id, location_id, type, quantity, unit_cost, transfer_id, note, user_id, request_id) values
      (c, p_product, p_location, 'transfer_out', v_delta, v_cost, v_transfer, coalesce(p_note,''), u, p_request),
      (c, p_product, p_to_location, 'transfer_in', p_quantity, v_cost, v_transfer, coalesce(p_note,''), u, p_request);
    return 'ok';
  end if;

  perform inventory_apply(c, p_product, p_location, v_delta);
  insert into inventory_movements (company_id, product_id, location_id, type, quantity, unit_cost, job_id, supplier_id, note, user_id, request_id)
    values (c, p_product, p_location, p_type, v_delta, v_cost, p_job, p_supplier, coalesce(p_note,''), u, p_request);
  if p_type = 'job_use' then
    -- the existing job-costing rows
    insert into job_parts (company_id, job_id, description, quantity, unit_cost, recorded_by_user_id)
      values (c, p_job, p.name || case when p.sku <> '' then ' (' || p.sku || ')' else '' end, p_quantity, v_cost, u);
  end if;
  return 'ok';
end $$;

-- Corrections never edit the ledger: they add an opposite entry.
create function public.inventory_reverse(p_movement uuid, p_request uuid) returns text
language plpgsql security definer set search_path = public as $$
declare c uuid := current_company_id(); u uuid := auth.uid(); m inventory_movements; x inventory_movements; v_name text;
begin
  if c is null or not inventory_can_manage() then raise exception 'Your role doesn''t allow that.' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory:' || c::text, 0));
  select * into m from inventory_movements where id = p_movement and company_id = c;
  if m.id is null then raise exception 'That entry couldn''t be found.' using errcode = 'TD422'; end if;
  if exists (select 1 from inventory_movements where company_id = c and request_id = p_request) then return 'duplicate'; end if;
  if m.type = 'reversal' or exists (select 1 from inventory_movements where reverses_id = m.id) then
    raise exception 'That entry has already been reversed.' using errcode = 'TD422'; end if;
  for x in select * from inventory_movements where company_id = c and (id = m.id or (m.transfer_id is not null and transfer_id = m.transfer_id and type <> 'reversal')) loop
    perform inventory_apply(c, x.product_id, x.location_id, -x.quantity);
    insert into inventory_movements (company_id, product_id, location_id, type, quantity, unit_cost, job_id, transfer_id, reverses_id, note, user_id, request_id)
      values (c, x.product_id, x.location_id, 'reversal', -x.quantity, x.unit_cost, x.job_id, x.transfer_id, x.id, 'Reversal of ' || replace(x.type,'_',' '), u, p_request);
    if x.type = 'job_use' and x.job_id is not null then
      select name into v_name from inventory_products where id = x.product_id;
      insert into job_parts (company_id, job_id, description, quantity, unit_cost, recorded_by_user_id)
        values (c, x.job_id, 'Removed: ' || v_name, x.quantity, x.unit_cost, u);  -- x.quantity is negative
    end if;
  end loop;
  return 'ok';
end $$;

-- Stock a tech can use: their own van/kit only, never prices.
create function public.inventory_my_stock() returns table
  (product_id uuid, name text, sku text, unit text, barcodes text[], location_id uuid, location_name text, quantity numeric)
language sql stable security definer set search_path = public as $$
  select p.id, p.name, p.sku, p.unit,
    array(select b.code from inventory_barcodes b where b.product_id = p.id),
    l.id, l.name, s.quantity
  from inventory_stock s
  join inventory_products p on p.id = s.product_id
  join inventory_locations l on l.id = s.location_id
  where s.company_id = current_company_id() and l.assigned_user_id = auth.uid() and s.quantity > 0
    and inventory_active(current_company_id())
  order by p.name
$$;

revoke all on function public.inventory_active(uuid) from public, anon, authenticated;
revoke all on function public.inventory_status(), public.inventory_can_manage(), public.inventory_is_office(),
  public.inventory_move(uuid,text,uuid,uuid,numeric,uuid,uuid,text,uuid,numeric), public.inventory_reverse(uuid,uuid),
  public.inventory_my_stock() from public, anon;
grant execute on function public.inventory_status(), public.inventory_can_manage(), public.inventory_is_office(),
  public.inventory_move(uuid,text,uuid,uuid,numeric,uuid,uuid,text,uuid,numeric), public.inventory_reverse(uuid,uuid),
  public.inventory_my_stock() to authenticated;
