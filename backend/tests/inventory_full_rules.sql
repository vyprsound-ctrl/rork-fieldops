-- Rule test for 0024. Ends by raising an exception, so EVERYTHING it creates is rolled back.
-- Expected result: an error reading "INVENTORY_FULL_TESTS_PASSED".
do $$
declare c uuid; o uuid; t uuid; other uuid; p uuid; a uuid; b uuid; s uuid; j uuid; cust uuid; inv uuid; po uuid; line uuid; st uuid;
  req uuid := gen_random_uuid(); n numeric; k int; r json; tx jsonb; ms bigint;
begin
  set constraints all immediate;
  select u.company_id, u.id into c, o from app_users u
    where u.role = 'owner' and u.status = 'active' and exists (select 1 from jobs where company_id = u.company_id) limit 1;
  select id into t from app_users where company_id = c and role = 'fieldWorker' and status = 'active' limit 1;
  update company_subscriptions set store = 'apple', apple_expires_at = now() + interval '1 day', apple_revoked_at = null where company_id = c;
  select id, customer_id into j, cust from jobs where company_id = c limit 1;
  select id into other from companies where id <> c limit 1;
  insert into inventory_subscriptions (company_id, provider, status, expires_at) values (c, 'comp', 'active', now() + interval '1 day');
  perform set_config('request.jwt.claims', json_build_object('sub', o, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', o::text, true);
  set local role authenticated;
  insert into inventory_products (name, cost_price, sell_price, min_level) values ('ZZ part', 4, 10, 2) returning id into p;
  insert into inventory_locations (name) values ('ZZ A') returning id into a;
  insert into inventory_suppliers (name) values ('ZZ Supplier') returning id into s;

  -- purchase orders
  po := inventory_po_save(null, s, a, jsonb_build_array(jsonb_build_object('product_id', p, 'quantity', 10, 'unit_cost', 5)));
  select id into line from inventory_po_lines where po_id = po;
  begin perform inventory_po_receive(po, gen_random_uuid(), jsonb_build_array(jsonb_build_object('line_id', line, 'quantity', 1))); raise exception 'received a draft';
  exception when sqlstate 'TD422' then null; end;
  perform inventory_po_set_status(po, 'sent');
  perform inventory_po_receive(po, req, jsonb_build_array(jsonb_build_object('line_id', line, 'quantity', 6)));
  if inventory_po_receive(po, req, jsonb_build_array(jsonb_build_object('line_id', line, 'quantity', 6))) <> 'duplicate' then raise exception 'po duplicate'; end if;
  if (select status from inventory_purchase_orders where id = po) <> 'part_received' then raise exception 'po status'; end if;
  begin perform inventory_po_receive(po, gen_random_uuid(), jsonb_build_array(jsonb_build_object('line_id', line, 'quantity', 5))); raise exception 'over received';
  exception when sqlstate 'TD422' then null; end;
  perform inventory_reverse((select id from inventory_movements where po_line_id = line), gen_random_uuid());
  if (select received_quantity from inventory_po_lines where id = line) <> 0 then raise exception 'po not reopened'; end if;
  perform inventory_po_receive(po, gen_random_uuid(), jsonb_build_array(jsonb_build_object('line_id', line, 'quantity', 10)));
  if (select status from inventory_purchase_orders where id = po) <> 'received' then raise exception 'po not received'; end if;

  -- low stock
  select count(*) into k from inventory_alerts where product_id = p and resolved_at is null; if k <> 0 then raise exception 'alert at 10'; end if;
  perform inventory_move(gen_random_uuid(), 'damaged', p, a, 9);
  select count(*) into k from inventory_alerts where product_id = p and resolved_at is null; if k <> 1 then raise exception 'no alert'; end if;
  perform inventory_move(gen_random_uuid(), 'returned', p, a, 9);
  select count(*) into k from inventory_alerts where product_id = p and resolved_at is null; if k <> 0 then raise exception 'alert not cleared'; end if;

  -- stocktake: stock used after counting is preserved
  st := inventory_stocktake_start(a);
  perform inventory_stocktake_count(st, p, 8);
  perform inventory_move(gen_random_uuid(), 'damaged', p, a, 1);
  perform inventory_stocktake_finish(st);
  select quantity into n from inventory_stock where product_id = p and location_id = a; if n <> 7 then raise exception 'stocktake=%', n; end if;
  if inventory_stocktake_finish(st) <> 'duplicate' then raise exception 'stocktake twice'; end if;

  -- import: preview writes nothing, errors block the whole file
  r := inventory_import('[{"name":"ZZ imp","sku":"ZZI1","quantity":"3","location":"ZZ A"}]', false);
  if (r->>'committed')::boolean or exists (select 1 from inventory_products where sku = 'ZZI1') then raise exception 'preview wrote'; end if;
  r := inventory_import('[{"name":"ZZ imp","sku":"ZZI1"},{"name":"","sku":"ZZI2"},{"name":"q","cost":"abc"}]', true);
  if (r->>'errors')::int <> 2 or exists (select 1 from inventory_products where sku = 'ZZI1') then raise exception 'partial import %', r; end if;
  r := inventory_import('[{"name":"ZZ imp","sku":"ZZI1","barcode":"ZZB1","quantity":"3","location":"ZZ A","supplier":"ZZ Supplier"}]', true);
  if not (r->>'committed')::boolean then raise exception 'import %', r; end if;
  r := inventory_import('[{"name":"ZZ imp 2","sku":"zzi1","quantity":"50"}]', true);
  if (select count(*) from inventory_products where lower(sku) = 'zzi1' and name = 'ZZ imp 2') <> 1
     or (select sum(quantity) from inventory_stock k2 join inventory_products pp on pp.id = k2.product_id where pp.sku = 'ZZI1') <> 3 then raise exception 'update import'; end if;

  -- parts to invoice
  perform inventory_move(gen_random_uuid(), 'job_use', p, a, 2, null, j);
  reset role;
  delete from inventory_billed_parts where job_id = j;
  insert into invoices select (jsonb_populate_record(i, jsonb_build_object('id', gen_random_uuid(), 'job_id', j, 'status', 'draft', 'number', 'ZZ-TEST', 'quote_id', null))).*
    from invoices i where company_id = c limit 1 returning id into inv;
  if inv is null then raise notice 'no invoice to copy'; else
    set local role authenticated;
    if inventory_bill_parts(inv) <> 1 then raise exception 'bill'; end if;
    if inventory_bill_parts(inv) <> 0 then raise exception 'billed twice'; end if;
    select line_total into n from invoice_line_items where invoice_id = inv and item_description = 'ZZ part'; if n <> 20 then raise exception 'line=%', n; end if;
    reset role;
  end if;

  -- inventory manager who is a technician
  if t is not null then
    set local role authenticated;
    perform inventory_set_manager(t, true);
    perform set_config('request.jwt.claims', json_build_object('sub', t, 'role', 'authenticated')::text, true); perform set_config('request.jwt.claim.sub', t::text, true);
    select count(*) into k from inventory_products where id = p; if k <> 1 then raise exception 'manager cannot read'; end if;
    perform inventory_move(gen_random_uuid(), 'received', p, a, 1);
    begin perform inventory_set_manager(t, true); raise exception 'manager granted a manager';
    exception when insufficient_privilege then null; end;
    reset role;
    perform set_config('request.jwt.claims', json_build_object('sub', o, 'role', 'authenticated')::text, true); perform set_config('request.jwt.claim.sub', o::text, true);
    set local role authenticated; perform inventory_set_manager(t, false);
    perform set_config('request.jwt.claims', json_build_object('sub', t, 'role', 'authenticated')::text, true); perform set_config('request.jwt.claim.sub', t::text, true);
    select count(*) into k from inventory_products; if k <> 0 then raise exception 'manager not removed'; end if;
    begin perform inventory_import('[{"name":"x"}]', true); raise exception 'tech imported';
    exception when insufficient_privilege then null; end;
    reset role;
  end if;

  -- Apple entitlement (server only)
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true); perform set_config('request.jwt.claim.sub', '', true);
  delete from inventory_subscriptions where company_id = c;
  ms := (extract(epoch from now()) * 1000)::bigint;
  tx := jsonb_build_object('originalTransactionId','ZZ1','transactionId','ZZ1','productId','com.harboursouth.fieldops.inventory.monthly',
    'environment','Production','expiresDate', ms + 2592000000, 'signedDate', ms, 'originalPurchaseDate', ms, 'appAccountToken', c);
  if inventory_apply_apple(c, tx) <> 'applied:active' then raise exception 'apple buy'; end if;
  if not inventory_active(c) then raise exception 'apple not active'; end if;
  perform inventory_apply_apple(c, tx || jsonb_build_object('signedDate', ms + 1), jsonb_build_object('autoRenewStatus','0','signedDate', ms + 1));
  if not (select cancel_at_period_end and renews_at is null from inventory_subscriptions where company_id = c) or not inventory_active(c) then raise exception 'apple cancel'; end if;
  perform inventory_apply_apple(c, tx || jsonb_build_object('transactionId','ZZ2','expiresDate', ms - 1000, 'signedDate', ms + 2));
  if (select expires_at < now() + interval '1 day' from inventory_subscriptions where company_id = c) then raise exception 'older renewal shortened access'; end if;
  if inventory_apply_apple(c, tx || jsonb_build_object('signedDate', ms + 3, 'revocationDate', ms)) <> 'applied:refunded' then raise exception 'apple refund'; end if;
  -- a separate statement: a STABLE function in the same one would still see the pre-refund row
  if inventory_active(c) then raise exception 'refunded still active'; end if;
  update inventory_subscriptions set status = 'active', expires_at = now() - interval '10 days' where company_id = c;
  if inventory_active(c) then raise exception 'expired still active'; end if;
  begin perform inventory_apply_apple(other, tx || jsonb_build_object('appAccountToken', other)); raise exception 'stolen subscription';
  exception when sqlstate 'TD409' then null; end;
  begin perform inventory_apply_apple(other, tx); raise exception 'wrong token';
  exception when sqlstate 'TD409' then null; end;
  if inventory_apply_apple(c, tx || '{"productId":"nope"}') <> 'unknownProduct' then raise exception 'product'; end if;
  delete from inventory_subscriptions where company_id = c;
  insert into inventory_subscriptions (company_id, provider, status, expires_at) values (c, 'stripe', 'active', now() + interval '1 day');
  if inventory_apply_apple(c, tx) <> 'alreadyActiveOnWeb' then raise exception 'duplicate provider'; end if;

  -- preview list opens the sale for one company only
  if inventory_sale_open(c) then raise exception 'sale open by default'; end if;
  insert into platform_settings (key, value) values ('inventory_preview_companies', jsonb_build_array(c)) on conflict (key) do update set value = excluded.value;
  if not inventory_sale_open(c) or inventory_sale_open(other) then raise exception 'preview'; end if;

  raise exception 'INVENTORY_FULL_TESTS_PASSED';
end $$;
