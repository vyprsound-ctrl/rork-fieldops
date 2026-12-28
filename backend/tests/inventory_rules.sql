-- Rule test. Ends by raising an exception, so EVERYTHING it creates is rolled back.
-- Expected result: an error reading "INVENTORY_TESTS_PASSED".
do $$
declare c uuid; o uuid; t uuid; other uuid; p uuid; a uuid; b uuid; j uuid; req uuid := gen_random_uuid(); n numeric; k int;
begin
  select u.company_id, u.id into c, o from app_users u
    where u.role = 'owner' and u.status = 'active' and exists (select 1 from jobs where company_id = u.company_id) limit 1;
  if c is null then raise exception 'no company with a job'; end if;
  -- give it a live plan for the length of this (rolled back) test
  update company_subscriptions set store = 'apple', apple_expires_at = now() + interval '1 day', apple_revoked_at = null where company_id = c;
  if not (select e.has_entitlement from company_entitlement_for(c) e) then raise exception 'plan setup failed'; end if;
  select id into j from jobs where company_id = c limit 1;
  select id into other from companies where id <> c limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', o, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', o::text, true);
  set local role authenticated;

  if (inventory_status()->>'active')::boolean then raise exception 'active without add-on'; end if;
  begin insert into inventory_products (name) values ('x'); raise exception 'wrote without add-on';
  exception when insufficient_privilege then null; end;

  reset role;
  insert into inventory_subscriptions (company_id, provider, status, expires_at) values (c, 'comp', 'active', now() + interval '1 day');
  set local role authenticated;

  insert into inventory_products (name, cost_price) values ('ZZ test part', 4) returning id into p;
  insert into inventory_locations (name) values ('ZZ A') returning id into a;
  insert into inventory_locations (name) values ('ZZ B') returning id into b;
  insert into inventory_barcodes (code, product_id) values ('ZZ123', p);
  begin insert into inventory_barcodes (code, product_id) values ('ZZ123', p); raise exception 'duplicate barcode';
  exception when unique_violation then null; end;
  begin insert into inventory_products (company_id, name) values (other, 'y'); raise exception 'cross-company write';
  exception when insufficient_privilege then null; end;
  begin update inventory_stock set quantity = 99; raise exception 'direct stock write';
  exception when insufficient_privilege then null; end;

  perform inventory_move(req, 'received', p, a, 10);
  if inventory_move(req, 'received', p, a, 10) <> 'duplicate' then raise exception 'duplicate not caught'; end if;
  perform inventory_move(gen_random_uuid(), 'transfer', p, a, 4, b);
  begin perform inventory_move(gen_random_uuid(), 'transfer', p, a, 40, b); raise exception 'negative stock';
  exception when sqlstate 'TD422' then null; end;
  perform inventory_move(gen_random_uuid(), 'job_use', p, b, 3, null, j);
  select quantity into n from inventory_stock where product_id = p and location_id = a; if n <> 6 then raise exception 'A=%', n; end if;
  select quantity into n from inventory_stock where product_id = p and location_id = b; if n <> 1 then raise exception 'B=%', n; end if;
  perform inventory_reverse((select id from inventory_movements where product_id = p and type = 'job_use'), gen_random_uuid());
  select quantity into n from inventory_stock where product_id = p and location_id = b; if n <> 4 then raise exception 'reverse B=%', n; end if;
  select sum(quantity * unit_cost) into n from job_parts where job_id = j and description like '%ZZ test part%'; if n <> 0 then raise exception 'costing=%', n; end if;
  begin perform inventory_reverse((select id from inventory_movements where product_id = p and type = 'job_use'), gen_random_uuid()); raise exception 'double reverse';
  exception when sqlstate 'TD422' then null; end;
  begin delete from inventory_movements; raise exception 'ledger deleted';
  exception when insufficient_privilege then null; end;

  -- a tech: no tables, no prices, own van only
  reset role;
  select id into t from app_users where company_id = c and role = 'fieldWorker' and status = 'active' limit 1;
  if t is null then raise exception 'no tech to test with'; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', t, 'role', 'authenticated')::text, true); perform set_config('request.jwt.claim.sub', t::text, true); set local role authenticated;
  select count(*) into k from inventory_products; if k <> 0 then raise exception 'tech reads products'; end if;
  begin perform inventory_move(gen_random_uuid(), 'adjustment', p, b, 1, null, null, 'x'); raise exception 'tech adjusted';
  exception when insufficient_privilege then null; end;
  begin perform inventory_move(gen_random_uuid(), 'job_use', p, b, 1, null, j); raise exception 'tech used unassigned stock';
  exception when insufficient_privilege then null; end;

  -- lapsed add-on: records stay, changes stop
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', o, 'role', 'authenticated')::text, true); perform set_config('request.jwt.claim.sub', o::text, true);
  update inventory_subscriptions set status = 'canceled' where company_id = c; set local role authenticated;
  select count(*) into k from inventory_products where id = p; if k <> 1 then raise exception 'records hidden after lapse'; end if;
  begin perform inventory_move(gen_random_uuid(), 'received', p, a, 1); raise exception 'moved after lapse';
  exception when sqlstate 'TD422' then null; end;

  reset role;
  raise exception 'INVENTORY_TESTS_PASSED';
end $$;
