-- A location with no assigned tech must not be usable by a tech (null comparison).
create or replace function public.inventory_move(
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
    if not coalesce(r = 'fieldWorker' and p_type = 'job_use' and l.assigned_user_id = u and p_job is not null and is_assigned_to_job(p_job), false) then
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

