-- Inventory add-on, remaining database features. Additive: no existing table's data changes.

-- ---------------------------------------------------------- inventory manager + preview
create table public.inventory_managers (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.app_users(id) on delete cascade,
  granted_by uuid not null, created_at timestamptz not null default now(),
  primary key (company_id, user_id)
);
alter table public.inventory_managers enable row level security;
revoke all on public.inventory_managers from anon, authenticated;
grant select on public.inventory_managers to authenticated;
create policy read_own_company on public.inventory_managers for select to authenticated
  using (company_id = current_company_id() and (user_id = auth.uid() or coalesce(current_app_role()::text in ('owner','admin'), false)));

create function public.inventory_is_manager() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(current_app_role()::text in ('owner','admin'), false) or exists (
    select 1 from inventory_managers m join app_users u on u.id = m.user_id
    where m.user_id = auth.uid() and m.company_id = current_company_id() and u.company_id = m.company_id and u.status = 'active')
$$;
create or replace function public.inventory_can_manage() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(inventory_is_manager() and inventory_active(current_company_id()), false)
$$;
create or replace function public.inventory_is_office() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(current_app_role()::text in ('owner','admin','dispatcher','accounts'), false) or inventory_is_manager()
$$;

create function public.inventory_set_manager(p_user uuid, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
declare c uuid := current_company_id();
begin
  if c is null or not coalesce(current_app_role()::text in ('owner','admin'), false) then
    raise exception 'Only an owner or admin can choose inventory managers.' using errcode = '42501'; end if;
  if not exists (select 1 from app_users where id = p_user and company_id = c) then
    raise exception 'That person isn''t in your company.' using errcode = 'TD422'; end if;
  if p_on then insert into inventory_managers (company_id, user_id, granted_by) values (c, p_user, auth.uid()) on conflict do nothing;
  else delete from inventory_managers where company_id = c and user_id = p_user; end if;
end $$;

-- On sale for everyone (the switch) or for a listed preview company only.
create function public.inventory_sale_open(p_company uuid) returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select value = 'true'::jsonb from platform_settings where key = 'inventory_addon_enabled'), false)
    or coalesce((select value ? p_company::text from platform_settings where key = 'inventory_preview_companies'), false)
$$;
revoke all on function public.inventory_sale_open(uuid) from public, anon, authenticated;
grant execute on function public.inventory_sale_open(uuid) to service_role;

create or replace function public.inventory_status() returns json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'visible', s.company_id is not null or inventory_sale_open(c.id),
    'on_sale', inventory_sale_open(c.id),
    'active', inventory_active(c.id), 'can_manage', inventory_can_manage(),
    'can_view', inventory_is_office(), 'is_manager', inventory_is_manager(),
    'status', s.status, 'provider', s.provider, 'started_at', s.started_at,
    'renews_at', s.renews_at, 'expires_at', s.expires_at, 'cancel_at_period_end', coalesce(s.cancel_at_period_end, false))
  from (select current_company_id() as id) c
  left join inventory_subscriptions s on s.company_id = c.id
  where c.id is not null
$$;

-- Managers (of any role) may move stock; technicians keep the own-van rule.
do $$ declare d text; begin
  d := pg_get_functiondef('public.inventory_move(uuid,text,uuid,uuid,numeric,uuid,uuid,text,uuid,numeric)'::regprocedure);
  d := replace(d, 'if r not in (''owner'',''admin'') then', 'if not inventory_is_manager() then');
  d := replace(d, 'and r in (''owner'',''admin'') then coalesce(p_unit_cost', 'and inventory_is_manager() then coalesce(p_unit_cost');
  if position('if not inventory_is_manager()' in d) = 0 then raise exception 'inventory_move patch failed'; end if;
  execute d;
end $$;

-- ---------------------------------------------------------------- photos
alter table public.inventory_products add column photo_path text;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('inventory-photos', 'inventory-photos', false, 5242880, array['image/jpeg','image/png','image/webp','image/heic'])
  on conflict (id) do nothing;
create policy inventory_photos_read on storage.objects for select to authenticated
  using (bucket_id = 'inventory-photos' and (storage.foldername(name))[1] = public.current_company_id()::text);
create policy inventory_photos_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'inventory-photos' and (storage.foldername(name))[1] = public.current_company_id()::text and public.inventory_can_manage());
create policy inventory_photos_delete on storage.objects for delete to authenticated
  using (bucket_id = 'inventory-photos' and (storage.foldername(name))[1] = public.current_company_id()::text and public.inventory_can_manage());

-- ---------------------------------------------------------- low-stock alerts
create table public.inventory_alerts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null references public.inventory_products(id) on delete cascade,
  quantity numeric(12,3) not null, min_level numeric(12,3) not null,
  created_at timestamptz not null default now(), resolved_at timestamptz
);
create unique index inventory_alerts_open on public.inventory_alerts (product_id) where resolved_at is null;
alter table public.inventory_alerts enable row level security;
revoke all on public.inventory_alerts from anon, authenticated;
grant select on public.inventory_alerts to authenticated;
create policy office_read on public.inventory_alerts for select to authenticated using (company_id = current_company_id() and inventory_is_office());

create function public.inventory_check_low(p_product uuid) returns void language plpgsql security definer set search_path = public as $$
declare p inventory_products; q numeric; r record;
begin
  select * into p from inventory_products where id = p_product;
  if p.id is null then return; end if;
  select coalesce(sum(quantity), 0) into q from inventory_stock where product_id = p.id;
  if p.archived_at is not null or p.min_level <= 0 or q > p.min_level then
    update inventory_alerts set resolved_at = now() where product_id = p.id and resolved_at is null;
    return;
  end if;
  insert into inventory_alerts (company_id, product_id, quantity, min_level) values (p.company_id, p.id, q, p.min_level)
    on conflict (product_id) where resolved_at is null do nothing;
  if not found then return; end if;
  perform set_config('harbour.push_link_event', 'inventory.low_stock', true);
  perform set_config('harbour.push_link', 'tradedesk://inventory', true);
  for r in select id from app_users u where u.company_id = p.company_id and u.status = 'active'
      and (u.role::text in ('owner','admin') or exists (select 1 from inventory_managers m where m.user_id = u.id and m.company_id = u.company_id)) loop
    perform enqueue_push(p.company_id, r.id, 'inventory.low_stock',
      case when q = 0 then 'Out of stock' else 'Low stock' end,
      p.name || ': ' || trim_scale(q) || ' left (minimum ' || trim_scale(p.min_level) || ')');
  end loop;
end $$;
revoke all on function public.inventory_check_low(uuid) from public, anon, authenticated;

-- Deferred, so a transfer's two halves are judged on the final total.
create function public.inventory_low_trigger() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'inventory_stock' then perform inventory_check_low(new.product_id);
  else perform inventory_check_low(new.id); end if;
  return null;
end $$;
create constraint trigger inventory_stock_low after insert or update on public.inventory_stock
  deferrable initially deferred for each row execute function public.inventory_low_trigger();
create trigger inventory_product_low after update of min_level, archived_at on public.inventory_products
  for each row execute function public.inventory_low_trigger();

-- ---------------------------------------------------------------- purchase orders
create table public.inventory_purchase_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  number text not null, supplier_id uuid not null, location_id uuid not null,
  status text not null default 'draft' check (status in ('draft','sent','part_received','received','cancelled')),
  notes text not null default '', expected_on date, created_by uuid not null,
  created_at timestamptz not null default now(), sent_at timestamptz,
  unique (company_id, number), unique (id, company_id),
  foreign key (supplier_id, company_id) references public.inventory_suppliers(id, company_id),
  foreign key (location_id, company_id) references public.inventory_locations(id, company_id)
);
create table public.inventory_po_lines (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null, po_id uuid not null, product_id uuid not null,
  quantity numeric(12,3) not null check (quantity > 0), unit_cost numeric(12,2) not null default 0 check (unit_cost >= 0),
  received_quantity numeric(12,3) not null default 0 check (received_quantity >= 0 and received_quantity <= quantity),
  unique (po_id, product_id),
  foreign key (po_id, company_id) references public.inventory_purchase_orders(id, company_id) on delete cascade,
  foreign key (product_id, company_id) references public.inventory_products(id, company_id)
);
alter table public.inventory_movements add column po_line_id uuid;

-- ---------------------------------------------------------------- stocktakes
create table public.inventory_stocktakes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  location_id uuid not null, status text not null default 'open' check (status in ('open','completed','cancelled')),
  note text not null default '', started_by uuid not null, started_at timestamptz not null default now(), completed_at timestamptz,
  unique (id, company_id),
  foreign key (location_id, company_id) references public.inventory_locations(id, company_id)
);
create unique index inventory_stocktakes_open on public.inventory_stocktakes (location_id) where status = 'open';
create table public.inventory_stocktake_lines (
  company_id uuid not null, stocktake_id uuid not null, product_id uuid not null,
  expected numeric(12,3) not null default 0, counted numeric(12,3) check (counted >= 0),
  primary key (stocktake_id, product_id),
  foreign key (stocktake_id, company_id) references public.inventory_stocktakes(id, company_id) on delete cascade,
  foreign key (product_id, company_id) references public.inventory_products(id, company_id)
);

-- ---------------------------------------------------------------- billed parts
create table public.inventory_billed_parts (
  line_id uuid primary key references public.invoice_line_items(id) on delete cascade,
  company_id uuid not null, invoice_id uuid not null references public.invoices(id) on delete cascade,
  job_id uuid not null, product_id uuid not null, quantity numeric(12,3) not null
);
create index inventory_billed_job on public.inventory_billed_parts (job_id);

do $$ declare t text; begin
  foreach t in array array['purchase_orders','po_lines','stocktakes','stocktake_lines','billed_parts'] loop
    execute format('alter table public.inventory_%s enable row level security', t);
    execute format('revoke all on public.inventory_%s from anon, authenticated', t);
    execute format('grant select on public.inventory_%s to authenticated', t);
    execute format('create policy office_read on public.inventory_%s for select to authenticated using (company_id = current_company_id() and inventory_is_office())', t);
  end loop;
end $$;

create function public.inventory_require_manage() returns uuid language plpgsql security definer set search_path = public as $$
declare c uuid := current_company_id();
begin
  if c is null or not inventory_is_manager() then raise exception 'Your role doesn''t allow that.' using errcode = '42501'; end if;
  if not inventory_active(c) then raise exception 'Inventory Management isn''t active on your business account.' using errcode = 'TD422'; end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory:' || c::text, 0));
  return c;
end $$;
revoke all on function public.inventory_require_manage() from public, anon, authenticated;

create function public.inventory_po_save(p_po uuid, p_supplier uuid, p_location uuid, p_lines jsonb, p_notes text default '', p_expected date default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare c uuid := inventory_require_manage(); v_id uuid := p_po; n int; x jsonb;
begin
  if not exists (select 1 from inventory_suppliers where id = p_supplier and company_id = c) then raise exception 'Choose a supplier.' using errcode = 'TD422'; end if;
  if not exists (select 1 from inventory_locations where id = p_location and company_id = c) then raise exception 'Choose where to deliver.' using errcode = 'TD422'; end if;
  if coalesce(jsonb_array_length(p_lines), 0) = 0 then raise exception 'Add at least one product.' using errcode = 'TD422'; end if;
  if v_id is null then
    select coalesce(max(substring(number from '[0-9]+')::int), 0) + 1 into n from inventory_purchase_orders where company_id = c;
    insert into inventory_purchase_orders (company_id, number, supplier_id, location_id, notes, expected_on, created_by)
      values (c, 'PO-' || lpad(n::text, 4, '0'), p_supplier, p_location, coalesce(p_notes,''), p_expected, auth.uid()) returning id into v_id;
  else
    update inventory_purchase_orders set supplier_id = p_supplier, location_id = p_location, notes = coalesce(p_notes,''), expected_on = p_expected
      where id = v_id and company_id = c and status = 'draft';
    if not found then raise exception 'Only a draft order can be edited.' using errcode = 'TD422'; end if;
    delete from inventory_po_lines where po_id = v_id;
  end if;
  for x in select * from jsonb_array_elements(p_lines) loop
    insert into inventory_po_lines (company_id, po_id, product_id, quantity, unit_cost)
      values (c, v_id, (x->>'product_id')::uuid, (x->>'quantity')::numeric, coalesce((x->>'unit_cost')::numeric, 0));
  end loop;
  return v_id;
end $$;

create function public.inventory_po_set_status(p_po uuid, p_status text) returns void language plpgsql security definer set search_path = public as $$
declare c uuid := inventory_require_manage();
begin
  update inventory_purchase_orders set status = p_status, sent_at = case when p_status = 'sent' then coalesce(sent_at, now()) else sent_at end
    where id = p_po and company_id = c and ((p_status = 'sent' and status in ('draft','sent')) or (p_status = 'cancelled' and status in ('draft','sent','part_received')));
  if not found then raise exception 'That order can''t be changed now.' using errcode = 'TD422'; end if;
end $$;

-- p_lines: [{"line_id": uuid, "quantity": n}]. p_request makes a resubmission a no-op.
create function public.inventory_po_receive(p_po uuid, p_request uuid, p_lines jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare c uuid := inventory_require_manage(); o inventory_purchase_orders; l inventory_po_lines; x jsonb; q numeric; done boolean := false;
begin
  if exists (select 1 from inventory_movements where company_id = c and request_id = p_request) then return 'duplicate'; end if;
  select * into o from inventory_purchase_orders where id = p_po and company_id = c;
  if o.id is null or o.status not in ('sent','part_received') then raise exception 'Mark the order as sent before receiving it.' using errcode = 'TD422'; end if;
  for x in select * from jsonb_array_elements(p_lines) loop
    q := (x->>'quantity')::numeric;
    continue when coalesce(q, 0) = 0;
    select * into l from inventory_po_lines where id = (x->>'line_id')::uuid and po_id = o.id;
    if l.id is null or q < 0 or l.received_quantity + q > l.quantity then raise exception 'You can''t receive more than was ordered.' using errcode = 'TD422'; end if;
    update inventory_po_lines set received_quantity = received_quantity + q where id = l.id;
    perform inventory_apply(c, l.product_id, o.location_id, q);
    -- one request id per order line, derived so a retry is recognised
    insert into inventory_movements (company_id, product_id, location_id, type, quantity, unit_cost, supplier_id, note, user_id, request_id, po_line_id)
      values (c, l.product_id, o.location_id, 'received', q, l.unit_cost, o.supplier_id, o.number, auth.uid(),
        case when done then md5(p_request::text || l.id::text)::uuid else p_request end, l.id);
    done := true;
  end loop;
  if not done then raise exception 'Enter a quantity to receive.' using errcode = 'TD422'; end if;
  update inventory_purchase_orders set status = case when exists (select 1 from inventory_po_lines where po_id = o.id and received_quantity < quantity)
    then 'part_received' else 'received' end where id = o.id;
  return 'ok';
end $$;

-- Reversing a received delivery also reopens the order line.
create function public.inventory_po_unreceive() returns trigger language plpgsql security definer set search_path = public as $$
declare m inventory_movements; v_po uuid;
begin
  select * into m from inventory_movements where id = new.reverses_id;
  if m.po_line_id is null then return null; end if;
  update inventory_po_lines set received_quantity = greatest(received_quantity - m.quantity, 0) where id = m.po_line_id returning po_id into v_po;
  update inventory_purchase_orders o set status = case when exists (select 1 from inventory_po_lines where po_id = o.id and received_quantity > 0)
    then 'part_received' else 'sent' end where o.id = v_po and o.status <> 'cancelled';
  return null;
end $$;
create trigger inventory_po_unreceive after insert on public.inventory_movements
  for each row when (new.reverses_id is not null) execute function public.inventory_po_unreceive();

create function public.inventory_stocktake_start(p_location uuid, p_note text default '') returns uuid
language plpgsql security definer set search_path = public as $$
declare c uuid := inventory_require_manage(); v_id uuid;
begin
  if not exists (select 1 from inventory_locations where id = p_location and company_id = c) then raise exception 'Choose a location.' using errcode = 'TD422'; end if;
  select id into v_id from inventory_stocktakes where location_id = p_location and status = 'open';
  if v_id is not null then return v_id; end if;
  insert into inventory_stocktakes (company_id, location_id, note, started_by) values (c, p_location, coalesce(p_note,''), auth.uid()) returning id into v_id;
  insert into inventory_stocktake_lines (company_id, stocktake_id, product_id, expected)
    select c, v_id, s.product_id, s.quantity from inventory_stock s join inventory_products p on p.id = s.product_id
    where s.location_id = p_location and p.archived_at is null and s.quantity > 0;
  return v_id;
end $$;

-- "expected" is the system figure at the moment of counting, so stock that moves afterwards isn't lost.
create function public.inventory_stocktake_count(p_stocktake uuid, p_product uuid, p_counted numeric) returns void
language plpgsql security definer set search_path = public as $$
declare c uuid := inventory_require_manage(); s inventory_stocktakes;
begin
  select * into s from inventory_stocktakes where id = p_stocktake and company_id = c and status = 'open';
  if s.id is null then raise exception 'That stocktake is closed.' using errcode = 'TD422'; end if;
  if p_counted < 0 then raise exception 'A count can''t be negative.' using errcode = 'TD422'; end if;
  insert into inventory_stocktake_lines (company_id, stocktake_id, product_id, expected, counted)
    values (c, s.id, p_product, coalesce((select quantity from inventory_stock where product_id = p_product and location_id = s.location_id), 0), p_counted)
    on conflict (stocktake_id, product_id) do update set counted = excluded.counted, expected = excluded.expected;
end $$;

create function public.inventory_stocktake_finish(p_stocktake uuid, p_cancel boolean default false) returns text
language plpgsql security definer set search_path = public as $$
declare c uuid := inventory_require_manage(); s inventory_stocktakes; l inventory_stocktake_lines; v_cost numeric;
begin
  select * into s from inventory_stocktakes where id = p_stocktake and company_id = c;
  if s.id is null then raise exception 'That stocktake couldn''t be found.' using errcode = 'TD422'; end if;
  if s.status <> 'open' then return 'duplicate'; end if;
  if not p_cancel then
    for l in select * from inventory_stocktake_lines where stocktake_id = s.id and counted is not null and counted <> expected loop
      select cost_price into v_cost from inventory_products where id = l.product_id;
      perform inventory_apply(c, l.product_id, s.location_id, l.counted - l.expected);
      insert into inventory_movements (company_id, product_id, location_id, type, quantity, unit_cost, note, user_id, request_id)
        values (c, l.product_id, s.location_id, 'stocktake', l.counted - l.expected, v_cost, 'Stocktake', auth.uid(), md5(s.id::text || l.product_id::text)::uuid);
    end loop;
  end if;
  update inventory_stocktakes set status = case when p_cancel then 'cancelled' else 'completed' end, completed_at = now() where id = s.id;
  return 'ok';
end $$;

-- ---------------------------------------------------------------- import
-- p_rows: [{name, sku, barcode, category, unit, cost, price, min_level, supplier, location, quantity}]
-- p_commit false = preview. Commit is all-or-nothing.
create function public.inventory_import(p_rows jsonb, p_commit boolean default false) returns json
language plpgsql security definer set search_path = public as $$
declare
  c uuid := inventory_require_manage(); x jsonb; i int := 0; out jsonb := '[]'; err text; act text; bad int := 0;
  v_name text; v_sku text; v_code text; v_cost numeric; v_price numeric; v_min numeric; v_qty numeric;
  v_pid uuid; v_sup uuid; v_loc uuid; seen_sku text[] := '{}'; seen_code text[] := '{}';
begin
  if coalesce(jsonb_array_length(p_rows), 0) = 0 then raise exception 'The file has no rows.' using errcode = 'TD422'; end if;
  if jsonb_array_length(p_rows) > 2000 then raise exception 'Import up to 2,000 rows at a time.' using errcode = 'TD422'; end if;
  begin  -- preview runs the same writes, then rolls this block back
    for x in select * from jsonb_array_elements(p_rows) loop
      i := i + 1; err := null; act := 'create'; v_pid := null; v_sup := null; v_loc := null;
      v_name := btrim(coalesce(x->>'name','')); v_sku := btrim(coalesce(x->>'sku','')); v_code := btrim(coalesce(x->>'barcode',''));
      begin
        v_cost := nullif(btrim(coalesce(x->>'cost','')),'')::numeric; v_price := nullif(btrim(coalesce(x->>'price','')),'')::numeric;
        v_min := nullif(btrim(coalesce(x->>'min_level','')),'')::numeric; v_qty := nullif(btrim(coalesce(x->>'quantity','')),'')::numeric;
        if v_name = '' then raise exception 'Name is missing'; end if;
        if least(v_cost, v_price, v_min, v_qty) < 0 then raise exception 'Numbers can''t be negative'; end if;
        if v_sku <> '' and lower(v_sku) = any(seen_sku) then raise exception 'SKU is repeated in the file'; end if;
        if v_code <> '' and v_code = any(seen_code) then raise exception 'Barcode is repeated in the file'; end if;
        if v_sku <> '' then select id into v_pid from inventory_products where company_id = c and lower(sku) = lower(v_sku); end if;
        if v_code <> '' and exists (select 1 from inventory_barcodes where company_id = c and code = v_code and product_id is distinct from v_pid)
          then raise exception 'Barcode belongs to another product'; end if;
        if coalesce(v_qty,0) > 0 and v_pid is null and btrim(coalesce(x->>'location','')) = '' then raise exception 'A quantity needs a location'; end if;
        if btrim(coalesce(x->>'supplier','')) <> '' then
          select id into v_sup from inventory_suppliers where company_id = c and lower(name) = lower(btrim(x->>'supplier')) limit 1;
          if v_sup is null then insert into inventory_suppliers (company_id, name) values (c, btrim(x->>'supplier')) returning id into v_sup; end if;
        end if;
        if v_pid is null then
          insert into inventory_products (company_id, name, sku, category, unit, cost_price, sell_price, min_level, supplier_id)
            values (c, v_name, v_sku, btrim(coalesce(x->>'category','')), coalesce(nullif(btrim(coalesce(x->>'unit','')),''),'each'),
              coalesce(v_cost,0), coalesce(v_price,0), coalesce(v_min,0), v_sup) returning id into v_pid;
          if coalesce(v_qty,0) > 0 then
            select id into v_loc from inventory_locations where company_id = c and lower(name) = lower(btrim(x->>'location'));
            if v_loc is null then insert into inventory_locations (company_id, name) values (c, btrim(x->>'location')) returning id into v_loc; end if;
            perform inventory_apply(c, v_pid, v_loc, v_qty);
            insert into inventory_movements (company_id, product_id, location_id, type, quantity, unit_cost, note, user_id, request_id)
              values (c, v_pid, v_loc, 'opening', v_qty, coalesce(v_cost,0), 'Import', auth.uid(), gen_random_uuid());
          end if;
        else
          act := 'update';
          update inventory_products set name = v_name, category = coalesce(nullif(btrim(coalesce(x->>'category','')),''), category),
            unit = coalesce(nullif(btrim(coalesce(x->>'unit','')),''), unit), cost_price = coalesce(v_cost, cost_price),
            sell_price = coalesce(v_price, sell_price), min_level = coalesce(v_min, min_level), supplier_id = coalesce(v_sup, supplier_id), updated_at = now()
            where id = v_pid;
          if coalesce(v_qty,0) > 0 then err := 'Quantity ignored: product already exists (use a stock change or stocktake)'; end if;
        end if;
        if v_code <> '' then insert into inventory_barcodes (company_id, code, product_id) values (c, v_code, v_pid) on conflict do nothing; end if;
        if v_sku <> '' then seen_sku := seen_sku || lower(v_sku); end if;
        if v_code <> '' then seen_code := seen_code || v_code; end if;
      exception when others then
        act := 'error'; bad := bad + 1;
        err := case when sqlstate = '22P02' then 'A number column contains text' else sqlerrm end;
      end;
      out := out || jsonb_build_object('row', i, 'name', v_name, 'action', act, 'message', err);
    end loop;
    if not p_commit or bad > 0 then raise exception using errcode = 'P0099', message = 'rollback'; end if;
  exception when sqlstate 'P0099' then
    return json_build_object('committed', false, 'errors', bad, 'rows', out);
  end;
  return json_build_object('committed', true, 'errors', 0, 'rows', out);
end $$;

-- ---------------------------------------------------------- parts onto invoices
create function public.inventory_billing_allowed(p_invoice uuid) returns invoices
language plpgsql security definer set search_path = public as $$
declare c uuid := current_company_id(); v invoices;
begin
  if c is null or not inventory_active(c) then raise exception 'Inventory Management isn''t active on your business account.' using errcode = 'TD422'; end if;
  if coalesce(has_perm('invoicesManage'::app_permission), false) then
    select * into v from invoices where id = p_invoice and company_id = c;
  elsif coalesce(has_engineer_financial_grant('invoice'), false) then
    v := engineer_scoped_invoice(p_invoice);
  else raise exception 'Your role doesn''t allow that.' using errcode = '42501'; end if;
  if v.id is null then raise exception 'That invoice couldn''t be found.' using errcode = 'TD422'; end if;
  return v;
end $$;
revoke all on function public.inventory_billing_allowed(uuid) from public, anon, authenticated;

-- Parts used on the invoice's job that no live invoice has billed yet, at selling price.
create function public.inventory_unbilled_parts(p_invoice uuid) returns table (product_id uuid, name text, quantity numeric, unit_price numeric)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare v invoices := inventory_billing_allowed(p_invoice);
begin
  if v.job_id is null then return; end if;
  return query
    select p.id, p.name, u.q - coalesce(b.q, 0), p.sell_price
    from (select m.product_id pid, -sum(m.quantity) q from inventory_movements m
          where m.company_id = v.company_id and m.job_id = v.job_id and m.type in ('job_use','reversal') group by 1) u
    join inventory_products p on p.id = u.pid
    left join (select bp.product_id pid, sum(bp.quantity) q from inventory_billed_parts bp join invoices i on i.id = bp.invoice_id
               where bp.job_id = v.job_id and i.status::text <> 'void' group by 1) b on b.pid = u.pid
    where u.q - coalesce(b.q, 0) > 0 order by p.name;
end $$;

create function public.inventory_bill_parts(p_invoice uuid) returns integer
language plpgsql security definer set search_path = public as $$
declare v invoices := inventory_billing_allowed(p_invoice); r record; v_tax numeric; v_order int; v_line uuid; n int := 0;
begin
  if v.status::text <> 'draft' then raise exception 'This invoice has already been issued, so its line items are locked.' using errcode = 'TD422'; end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory:' || v.company_id::text, 0));
  select default_tax_rate into v_tax from companies where id = v.company_id;
  select coalesce(max(sort_order), -1) into v_order from invoice_line_items where invoice_id = v.id;
  for r in select * from inventory_unbilled_parts(p_invoice) loop
    v_order := v_order + 1; v_line := gen_random_uuid(); n := n + 1;
    insert into invoice_line_items (id, company_id, invoice_id, item_description, quantity, unit_price, tax_rate, line_total, sort_order)
      values (v_line, v.company_id, v.id, r.name, r.quantity, r.unit_price, coalesce(v_tax, 0), round(r.quantity * r.unit_price, 2), v_order);
    insert into inventory_billed_parts (line_id, company_id, invoice_id, job_id, product_id, quantity)
      values (v_line, v.company_id, v.id, v.job_id, r.product_id, r.quantity);
  end loop;
  if n > 0 then perform recalculate_invoice_totals(v.id); end if;
  return n;
end $$;

-- ---------------------------------------------------------------- Apple billing
alter table public.inventory_subscriptions add column apple_environment text, add column apple_signed_at timestamptz;

create function public.inventory_apply_apple(p_company uuid, p_transaction jsonb, p_renewal jsonb default null) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_orig text := p_transaction->>'originalTransactionId'; v_env text := p_transaction->>'environment';
  v_token text := lower(nullif(p_transaction->>'appAccountToken',''));
  v_expires timestamptz := apple_ms(p_transaction->>'expiresDate'); v_revoked timestamptz := apple_ms(p_transaction->>'revocationDate');
  v_signed timestamptz := greatest(apple_ms(p_transaction->>'signedDate'), apple_ms(p_renewal->>'signedDate'));
  v_grace timestamptz := apple_ms(p_renewal->>'gracePeriodExpiresDate');
  v_auto boolean := case when p_renewal ? 'autoRenewStatus' then p_renewal->>'autoRenewStatus' = '1' end;
  s inventory_subscriptions; v_status text;
begin
  if not push_caller_is_service_role() then raise exception 'Apple entitlement is written by the server only.' using errcode = 'TD403'; end if;
  if p_company is null or v_orig is null or p_transaction->>'transactionId' is null or v_expires is null then return 'invalidPayload'; end if;
  if p_transaction->>'productId' <> 'com.harboursouth.fieldops.inventory.monthly' then return 'unknownProduct'; end if;
  if v_env is null or v_env not in ('Production','Sandbox') then return 'unsupportedEnvironment'; end if;
  if v_env = 'Sandbox' and not (
       coalesce((select value = 'true'::jsonb from platform_settings where key = 'apple_sandbox_any_company'), false)
       or coalesce((select value ? p_company::text from platform_settings where key = 'inventory_preview_companies'), false))
    then return 'sandboxRefused'; end if;
  if coalesce(p_transaction->>'inAppOwnershipType','PURCHASED') <> 'PURCHASED' then return 'notPurchaser'; end if;
  if v_token ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and v_token::uuid <> p_company then
    raise exception 'This App Store subscription was bought for another Harbour South company.' using errcode = 'TD409'; end if;
  if exists (select 1 from inventory_subscriptions where apple_original_transaction_id = v_orig and company_id <> p_company) then
    raise exception 'This App Store subscription already belongs to another Harbour South company.' using errcode = 'TD409'; end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory:' || p_company::text, 0));
  select * into s from inventory_subscriptions where company_id = p_company;
  v_status := case when v_revoked is not null then 'refunded'
                   when v_expires > now() then 'active'
                   when v_grace > now() then 'past_due' else 'expired' end;
  -- A company already paying by card keeps that subscription; the person is told to cancel the second one.
  if s.company_id is not null and s.provider = 'stripe' and inventory_active(p_company) then
    return case when v_status in ('active','past_due') then 'alreadyActiveOnWeb' else 'ignored' end;
  end if;
  if s.company_id is not null and s.provider = 'apple' then
    if v_env = 'Sandbox' and s.apple_environment = 'Production' and s.expires_at > now() then return 'ignored'; end if;
    if s.apple_original_transaction_id = v_orig and v_signed < s.apple_signed_at then return 'stale'; end if;
    if s.apple_original_transaction_id <> v_orig and v_status <> 'active' and s.expires_at > v_expires then return 'ignored'; end if;
    -- an older renewal's transaction must not shorten access
    if s.apple_original_transaction_id = v_orig and v_revoked is null and v_expires < s.expires_at and s.status = 'active' then return 'stale'; end if;
  end if;
  insert into inventory_subscriptions as t (company_id, provider, apple_original_transaction_id, apple_latest_transaction_id, app_account_token,
      product_id, status, started_at, renews_at, expires_at, cancel_at_period_end, cancelled_at, refunded_through, last_verified_at, apple_environment, apple_signed_at, updated_at)
    values (p_company, 'apple', v_orig, p_transaction->>'transactionId', case when v_token is not null then v_token::uuid end,
      p_transaction->>'productId', v_status, apple_ms(p_transaction->>'originalPurchaseDate'),
      case when v_status = 'active' and coalesce(v_auto, true) then v_expires end,
      case when v_status = 'past_due' then v_grace when v_revoked is not null then v_revoked else v_expires end,
      not coalesce(v_auto, true), case when v_auto = false then now() end, null, now(), v_env, v_signed, now())
  on conflict (company_id) do update set provider = 'apple', stripe_subscription_id = null,
      apple_original_transaction_id = excluded.apple_original_transaction_id, apple_latest_transaction_id = excluded.apple_latest_transaction_id,
      app_account_token = excluded.app_account_token, product_id = excluded.product_id, status = excluded.status, started_at = excluded.started_at,
      renews_at = case when v_auto is null and t.cancel_at_period_end then null else excluded.renews_at end,
      expires_at = excluded.expires_at,
      cancel_at_period_end = case when v_auto is null then t.cancel_at_period_end else excluded.cancel_at_period_end end,
      cancelled_at = case when v_auto is null then t.cancelled_at else excluded.cancelled_at end,
      refunded_through = null, last_verified_at = now(), apple_environment = excluded.apple_environment,
      apple_signed_at = excluded.apple_signed_at, updated_at = now();
  return 'applied:' || v_status;
end $$;

revoke all on function public.inventory_is_manager(), public.inventory_set_manager(uuid,boolean), public.inventory_po_save(uuid,uuid,uuid,jsonb,text,date),
  public.inventory_po_set_status(uuid,text), public.inventory_po_receive(uuid,uuid,jsonb), public.inventory_stocktake_start(uuid,text),
  public.inventory_stocktake_count(uuid,uuid,numeric), public.inventory_stocktake_finish(uuid,boolean), public.inventory_import(jsonb,boolean),
  public.inventory_unbilled_parts(uuid), public.inventory_bill_parts(uuid), public.inventory_apply_apple(uuid,jsonb,jsonb) from public, anon;
grant execute on function public.inventory_is_manager(), public.inventory_set_manager(uuid,boolean), public.inventory_po_save(uuid,uuid,uuid,jsonb,text,date),
  public.inventory_po_set_status(uuid,text), public.inventory_po_receive(uuid,uuid,jsonb), public.inventory_stocktake_start(uuid,text),
  public.inventory_stocktake_count(uuid,uuid,numeric), public.inventory_stocktake_finish(uuid,boolean), public.inventory_import(jsonb,boolean),
  public.inventory_unbilled_parts(uuid), public.inventory_bill_parts(uuid) to authenticated;
revoke execute on function public.inventory_apply_apple(uuid,jsonb,jsonb) from authenticated;
grant execute on function public.inventory_apply_apple(uuid,jsonb,jsonb) to service_role;
