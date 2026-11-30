-- Isolated PostgreSQL 16 verification suite for migrations 202611200001..202611200005.
-- Verifies:
-- 1. Legacy data preservation (counts, revenue, COGS, profit, expenses, purchases, zero auto-created stock movements, flags OFF)
-- 2. Non-destructive recipe_yield backfill (backfills default=1 from settings.menu_yields; preserves explicit recipe_yield=12)
-- 3. Material usage snapshots on legacy-mode sales (auto_deduct OFF -> snapshot saved, 0 movements, recipe edit immutable)
-- 4. Opening balance, physical stock count, purchase_in, sale_out + cancel_sale_stock_reversal
-- 5. Quick transfer + financial settlement (0 fake sales/expenses) + idempotency replay across all RPCs
-- 6. Standard transfer lifecycle (approve, block policy, partial dispatch/receive/return, cancel reversal, settle rejected on cancelled)
-- 7. rebuild_stock_balances parity
-- 8. Immutable stock_movements (blocked for both authenticated AND table owner via trg_stock_movements_immutable)
-- 9. RLS isolation between Owner A and Owner B across ALL 9 new tables

do $$
declare
  v_owner_a uuid := '11111111-1111-1111-1111-111111111111';
  v_owner_b uuid := '22222222-2222-2222-2222-222222222222';
  v_ing_legacy uuid := '10000000-0000-4000-8000-100000000001';
  v_menu_backfill uuid := '10000000-0000-4000-8000-200000000001';
  v_menu_explicit uuid := '10000000-0000-4000-8000-200000000002';
  v_ing_id uuid;
  v_menu_id uuid;
  v_sale_res jsonb;
  v_sale_id uuid;
  v_legacy_mode_sale_id uuid;
  v_tr_res jsonb;
  v_tr_id uuid;
  v_quick_tr_id uuid;
  v_line_id uuid;
  v_qty numeric;
  v_in_transit numeric;
  v_cnt integer;
  v_sum bigint;
  v_yield numeric;
  v_catalog text;
  v_sales_before integer;
  v_expenses_before integer;
  v_counts_before integer;
  v_blocked boolean;
  v_err text;
  v_replay jsonb;
  v_last_counted timestamptz;
begin
  -- =========================================================================
  -- 1. PRE-EXISTING LEGACY INVARIANTS (runs as postgres before switching role)
  -- =========================================================================
  select count(*) into v_cnt from public.stock_movements;
  if v_cnt <> 0 then
    raise exception 'FAIL: migration must not fabricate stock_movements from legacy purchases (got %)', v_cnt;
  end if;

  select count(*) into v_cnt from public.sale_item_material_usage;
  if v_cnt <> 0 then
    raise exception 'FAIL: migration must not fabricate material usage snapshots for historical sales (got %)', v_cnt;
  end if;

  select count(*) into v_cnt from public.locations where stock_tracking_enabled = true or auto_deduct_on_sale = true;
  if v_cnt <> 0 then
    raise exception 'FAIL: legacy locations must have stock flags OFF by default (got %)', v_cnt;
  end if;

  -- Verify locations backfilled from profiles + settings.shops_registry
  select catalog_shop_id into v_catalog
  from public.locations where owner_id = v_owner_a and shop_id = 'shop_b';
  if v_catalog is distinct from 'default' then
    raise exception 'FAIL: expected backfilled shop_b catalog_shop_id=default, got %', v_catalog;
  end if;

  -- Verify recipe_yield backfill respected explicit non-default yield
  select recipe_yield into v_yield from public.menus where id = v_menu_backfill;
  if v_yield <> 25 then
    raise exception 'FAIL: expected menu_backfill recipe_yield=25 from settings.menu_yields, got %', v_yield;
  end if;
  select recipe_yield into v_yield from public.menus where id = v_menu_explicit;
  if v_yield <> 12 then
    raise exception 'FAIL: expected explicit recipe_yield=12 untouched, got %', v_yield;
  end if;

  -- Verify historical sales, expenses, and purchases untouched
  select count(*), coalesce(sum(net_revenue_satang), 0) into v_cnt, v_sum
  from public.sales where owner_id = v_owner_a;
  if v_cnt <> 1 or v_sum <> 19500 then
    raise exception 'FAIL: historical sales mutated (cnt=%, sum=%)', v_cnt, v_sum;
  end if;
  select coalesce(sum(cogs_satang), 0) into v_sum from public.sales where owner_id = v_owner_a;
  if v_sum <> 6000 then
    raise exception 'FAIL: historical sales COGS mutated (got %)', v_sum;
  end if;
  select count(*), coalesce(sum(amount_satang), 0) into v_cnt, v_sum
  from public.expenses where owner_id = v_owner_a;
  if v_cnt <> 1 or v_sum <> 50000 then
    raise exception 'FAIL: historical expenses mutated (cnt=%, sum=%)', v_cnt, v_sum;
  end if;
  select count(*), coalesce(sum(price_satang), 0) into v_cnt, v_sum
  from public.ingredient_purchases where owner_id = v_owner_a;
  if v_cnt <> 1 or v_sum <> 50000 then
    raise exception 'FAIL: historical purchases mutated (cnt=%, sum=%)', v_cnt, v_sum;
  end if;

  -- =========================================================================
  -- 2. ACT AS OWNER A (authenticated role with RLS active)
  -- =========================================================================
  perform set_config('request.jwt.claim.sub', v_owner_a::text, true);
  perform set_config('role', 'authenticated', true);

  -- Sale while auto_deduct_on_sale is OFF: saves material usage snapshot (500 / 25 * 2 = 40g) and creates ZERO stock_movements
  v_sale_res := public.create_sale(jsonb_build_object(
    'items', jsonb_build_array(jsonb_build_object('menu_id', v_menu_backfill, 'quantity', 2)),
    'packaging', '[]'::jsonb,
    'payment_amount_satang', 13000,
    'payment_status', 'paid',
    'payment_method', 'cash'
  ));
  v_legacy_mode_sale_id := (v_sale_res->>'sale_id')::uuid;

  select quantity_base into v_qty from public.sale_item_material_usage where sale_id = v_legacy_mode_sale_id;
  if v_qty <> 40 then
    raise exception 'FAIL: expected 40g snapshot (500/25*2) on legacy-mode sale, got %', v_qty;
  end if;
  select count(*) into v_cnt from public.stock_movements;
  if v_cnt <> 0 then
    raise exception 'FAIL: auto_deduct_on_sale=false must not create stock_movements (got %)', v_cnt;
  end if;

  -- Mutate recipe AFTER sale -> snapshot MUST remain 40g
  update public.menu_recipe_items set quantity = 9999 where menu_id = v_menu_backfill and ingredient_id = v_ing_legacy;
  select quantity_base into v_qty from public.sale_item_material_usage where sale_id = v_legacy_mode_sale_id;
  if v_qty <> 40 then
    raise exception 'FAIL: recipe edit mutated historical sale_item_material_usage (got %)', v_qty;
  end if;

  -- Create fresh ingredient & batch menu (recipe_yield = 30)
  insert into public.ingredients(owner_id, name, category, costing, base_unit, purchase_unit, units_per_purchase_unit, price_per_purchase_unit_satang, weighted_unit_cost_satang)
  values (v_owner_a, 'รายการ A', 'ระบุในสูตร', 'per_unit', 'กรัม', 'กก.', 1000, 10000, 10)
  returning id into v_ing_id;

  insert into public.menus(owner_id, name, category, selling_price_satang, current_cost_satang, packaging_cost_satang, recipe_yield, is_available)
  values (v_owner_a, 'สินค้า A', 'เมนูหลัก', 5000, 333, 0, 30, true)
  returning id into v_menu_id;

  insert into public.menu_recipe_items(owner_id, menu_id, ingredient_id, quantity)
  values (v_owner_a, v_menu_id, v_ing_id, 900); -- 900g / 30 = 30g per item

  -- Enable stock tracking & auto deduct on default location + secondary loc_b
  insert into public.locations(owner_id, shop_id, name, catalog_shop_id, stock_tracking_enabled, auto_deduct_on_sale, allow_negative_sale_stock, transfer_dispatch_policy)
  values
    (v_owner_a, 'default', 'สถานที่ A', 'default', true, true, true, 'warn'),
    (v_owner_a, 'loc_b', 'สถานที่ B', 'default', true, true, true, 'warn')
  on conflict (owner_id, shop_id) do update
    set stock_tracking_enabled = excluded.stock_tracking_enabled,
        auto_deduct_on_sale = excluded.auto_deduct_on_sale,
        transfer_dispatch_policy = excluded.transfer_dispatch_policy;

  -- Opening balance via record_stock_adjustment (+500g) + idempotent duplicate replay
  perform public.record_stock_adjustment(jsonb_build_object(
    'location_shop_id', 'default',
    'ingredient_id', v_ing_id,
    'movement_type', 'opening_balance',
    'counted_quantity_base', 500,
    'unit_cost_satang', 10,
    'reason', 'ตั้งยอดเริ่มต้น',
    'idempotency_key', 'db-open-1'
  ));
  select count(*) into v_counts_before from public.stock_counts where owner_id = v_owner_a;
  v_replay := public.record_stock_adjustment(jsonb_build_object(
    'location_shop_id', 'default',
    'ingredient_id', v_ing_id,
    'movement_type', 'opening_balance',
    'counted_quantity_base', 500,
    'unit_cost_satang', 10,
    'idempotency_key', 'db-open-1'
  ));
  if coalesce((v_replay->>'idempotent_replay')::boolean, false) is not true then
    raise exception 'FAIL: expected idempotent_replay=true on duplicate record_stock_adjustment';
  end if;
  select count(*) into v_cnt from public.stock_counts where owner_id = v_owner_a;
  if v_cnt <> v_counts_before then
    raise exception 'FAIL: duplicate record_stock_adjustment created duplicate stock_counts row';
  end if;

  -- Purchase stock in at Location A (+1500g -> total 2000g) + duplicate replay
  perform public.record_purchase_stock_in(jsonb_build_object(
    'location_shop_id', 'default',
    'ingredient_id', v_ing_id,
    'quantity_base', 1500,
    'total_cost_satang', 15000,
    'idempotency_key', 'db-pur-1'
  ));
  perform public.record_purchase_stock_in(jsonb_build_object(
    'location_shop_id', 'default',
    'ingredient_id', v_ing_id,
    'quantity_base', 1500,
    'total_cost_satang', 15000,
    'idempotency_key', 'db-pur-1'
  ));
  select quantity_base into v_qty from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 2000 then raise exception 'FAIL: expected 2000g after opening+purchase+replay, got %', v_qty; end if;

  -- Physical stock count adjustment (1980g -> variance -20g) updates last_counted_at
  perform public.record_stock_adjustment(jsonb_build_object(
    'location_shop_id', 'default',
    'ingredient_id', v_ing_id,
    'movement_type', 'count_adjustment',
    'counted_quantity_base', 1980,
    'reason', 'นับจริงประจำวัน',
    'idempotency_key', 'db-count-1'
  ));
  select quantity_base, last_counted_at into v_qty, v_last_counted
  from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 1980 or v_last_counted is null then
    raise exception 'FAIL: count_adjustment failed (qty=%, last_counted_at=%)', v_qty, v_last_counted;
  end if;
  -- Restore to 2000g for subsequent checks
  perform public.record_stock_adjustment(jsonb_build_object(
    'location_shop_id', 'default',
    'ingredient_id', v_ing_id,
    'movement_type', 'count_adjustment',
    'counted_quantity_base', 2000,
    'idempotency_key', 'db-count-2'
  ));

  -- Sale of 2 items at Location A -> snapshots 60g and deducts 60g from Location A only
  v_sale_res := public.create_sale(jsonb_build_object(
    'items', jsonb_build_array(jsonb_build_object('menu_id', v_menu_id, 'quantity', 2)),
    'packaging', '[]'::jsonb,
    'payment_amount_satang', 10000,
    'payment_status', 'paid',
    'payment_method', 'transfer'
  ));
  v_sale_id := (v_sale_res->>'sale_id')::uuid;

  select quantity_base into v_qty from public.sale_item_material_usage where sale_id = v_sale_id;
  if v_qty <> 60 then raise exception 'FAIL: expected 60g snapshot, got %', v_qty; end if;

  select quantity_base into v_qty from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 1940 then raise exception 'FAIL: expected 1940g after sale_out, got %', v_qty; end if;

  -- Cancel sale reversal restores 60g (and replay is idempotent)
  perform public.cancel_sale_stock_reversal(v_sale_id);
  perform public.cancel_sale_stock_reversal(v_sale_id);
  select quantity_base into v_qty from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 2000 then raise exception 'FAIL: expected 2000g after sale cancel reversal, got %', v_qty; end if;

  -- =========================================================================
  -- 3. QUICK TRANSFER + SETTLEMENT (ZERO FAKE SALES / ZERO FAKE EXPENSES)
  -- =========================================================================
  select count(*) into v_sales_before from public.sales where owner_id = v_owner_a;
  select count(*) into v_expenses_before from public.expenses where owner_id = v_owner_a;

  v_tr_res := public.create_stock_transfer(jsonb_build_object(
    'from_shop_id', 'default',
    'to_shop_id', 'loc_b',
    'mode', 'quick',
    'settlement_mode', 'pending',
    'idempotency_key', 'db-quick-1',
    'items', jsonb_build_array(jsonb_build_object('ingredient_id', v_ing_id, 'quantity_base', 400))
  ));
  v_quick_tr_id := (v_tr_res->>'transfer_id')::uuid;

  -- Duplicate quick transfer replay must not double-move stock
  v_replay := public.create_stock_transfer(jsonb_build_object(
    'from_shop_id', 'default',
    'to_shop_id', 'loc_b',
    'mode', 'quick',
    'settlement_mode', 'pending',
    'idempotency_key', 'db-quick-1',
    'items', jsonb_build_array(jsonb_build_object('ingredient_id', v_ing_id, 'quantity_base', 400))
  ));
  if coalesce((v_replay->>'idempotent_replay')::boolean, false) is not true then
    raise exception 'FAIL: expected idempotent_replay=true on duplicate create_stock_transfer';
  end if;

  -- Settle transfer via bank transfer + duplicate settlement replay
  perform public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_quick_tr_id,
    'action', 'settle',
    'amount_satang', 4000,
    'method', 'transfer',
    'reference_number', 'REF-INT-01',
    'idempotency_key', 'db-settle-1'
  ));
  perform public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_quick_tr_id,
    'action', 'settle',
    'amount_satang', 4000,
    'method', 'transfer',
    'reference_number', 'REF-INT-01',
    'idempotency_key', 'db-settle-1'
  ));
  select count(*), coalesce(sum(amount_satang), 0) into v_cnt, v_sum
  from public.stock_transfer_settlements where transfer_id = v_quick_tr_id;
  if v_cnt <> 1 or v_sum <> 4000 then
    raise exception 'FAIL: settlement replay duplicated rows (cnt=%, sum=%)', v_cnt, v_sum;
  end if;

  -- Verify ZERO fake sales or expenses were created
  select count(*) into v_cnt from public.sales where owner_id = v_owner_a;
  if v_cnt <> v_sales_before then
    raise exception 'FAIL: internal transfer must NOT insert into public.sales';
  end if;
  select count(*) into v_cnt from public.expenses where owner_id = v_owner_a;
  if v_cnt <> v_expenses_before then
    raise exception 'FAIL: internal transfer must NOT insert into public.expenses';
  end if;

  select quantity_base into v_qty from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 1600 then raise exception 'FAIL: expected 1600g at A after quick transfer, got %', v_qty; end if;
  select quantity_base, in_transit_quantity_base into v_qty, v_in_transit from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'loc_b' and item_id = v_ing_id;
  if v_qty <> 400 or v_in_transit <> 0 then raise exception 'FAIL: expected 400/0 at B after quick transfer, got % / %', v_qty, v_in_transit; end if;

  -- =========================================================================
  -- 4. STANDARD TRANSFER: BLOCK POLICY, PARTIAL DISPATCH/RECEIVE/RETURN, REPLAY, CANCEL
  -- =========================================================================
  -- Verify transfer_dispatch_policy = 'block' rejects insufficient stock
  update public.locations set transfer_dispatch_policy = 'block' where owner_id = v_owner_a and shop_id = 'default';
  v_tr_res := public.create_stock_transfer(jsonb_build_object(
    'from_shop_id', 'default',
    'to_shop_id', 'loc_b',
    'mode', 'standard',
    'status', 'requested',
    'idempotency_key', 'db-tr-block',
    'items', jsonb_build_array(jsonb_build_object('ingredient_id', v_ing_id, 'quantity_base', 99999))
  ));
  v_blocked := false;
  begin
    perform public.transition_stock_transfer(jsonb_build_object('transfer_id', (v_tr_res->>'transfer_id')::uuid, 'action', 'dispatch'));
  exception when check_violation then
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'FAIL: transfer_dispatch_policy=block should have rejected insufficient stock';
  end if;
  perform public.transition_stock_transfer(jsonb_build_object('transfer_id', (v_tr_res->>'transfer_id')::uuid, 'action', 'reject', 'reason', 'test reject'));
  update public.locations set transfer_dispatch_policy = 'warn' where owner_id = v_owner_a and shop_id = 'default';

  -- Standard transfer: request -> approve -> partial dispatch (+replay) -> partial receive (+replay) -> return (+replay) -> cancel
  v_tr_res := public.create_stock_transfer(jsonb_build_object(
    'from_shop_id', 'default',
    'to_shop_id', 'loc_b',
    'mode', 'standard',
    'status', 'requested',
    'idempotency_key', 'db-tr-1',
    'items', jsonb_build_array(jsonb_build_object('ingredient_id', v_ing_id, 'quantity_base', 500))
  ));
  v_tr_id := (v_tr_res->>'transfer_id')::uuid;
  select id into v_line_id from public.stock_transfer_items where transfer_id = v_tr_id;

  perform public.transition_stock_transfer(jsonb_build_object('transfer_id', v_tr_id, 'action', 'approve'));

  perform public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_tr_id, 'action', 'dispatch', 'idempotency_key', 'd1',
    'items', jsonb_build_array(jsonb_build_object('transfer_item_id', v_line_id, 'quantity_base', 300))
  ));
  -- Duplicate dispatch replay must NOT double-increment dispatched_quantity_base
  v_replay := public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_tr_id, 'action', 'dispatch', 'idempotency_key', 'd1',
    'items', jsonb_build_array(jsonb_build_object('transfer_item_id', v_line_id, 'quantity_base', 300))
  ));
  if coalesce((v_replay->>'idempotent_replay')::boolean, false) is not true then
    raise exception 'FAIL: expected idempotent_replay=true on duplicate dispatch';
  end if;
  select dispatched_quantity_base into v_qty from public.stock_transfer_items where id = v_line_id;
  if v_qty <> 300 then raise exception 'FAIL: duplicate dispatch corrupted dispatched_quantity_base (got %)', v_qty; end if;

  select in_transit_quantity_base into v_in_transit from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'loc_b' and item_id = v_ing_id;
  if v_in_transit <> 300 then raise exception 'FAIL: expected 300g in transit, got %', v_in_transit; end if;

  perform public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_tr_id, 'action', 'receive', 'idempotency_key', 'r1',
    'items', jsonb_build_array(jsonb_build_object('transfer_item_id', v_line_id, 'quantity_base', 200))
  ));
  -- Duplicate receive replay
  v_replay := public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_tr_id, 'action', 'receive', 'idempotency_key', 'r1',
    'items', jsonb_build_array(jsonb_build_object('transfer_item_id', v_line_id, 'quantity_base', 200))
  ));
  if coalesce((v_replay->>'idempotent_replay')::boolean, false) is not true then
    raise exception 'FAIL: expected idempotent_replay=true on duplicate receive';
  end if;
  select quantity_base, in_transit_quantity_base into v_qty, v_in_transit from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'loc_b' and item_id = v_ing_id;
  if v_qty <> 600 or v_in_transit <> 100 then raise exception 'FAIL: expected 600 on-hand / 100 in-transit at B, got % / %', v_qty, v_in_transit; end if;

  -- Partial return of 50g (+ replay)
  perform public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_tr_id, 'action', 'return', 'idempotency_key', 'ret1',
    'items', jsonb_build_array(jsonb_build_object('transfer_item_id', v_line_id, 'quantity_base', 50))
  ));
  v_replay := public.transition_stock_transfer(jsonb_build_object(
    'transfer_id', v_tr_id, 'action', 'return', 'idempotency_key', 'ret1',
    'items', jsonb_build_array(jsonb_build_object('transfer_item_id', v_line_id, 'quantity_base', 50))
  ));
  if coalesce((v_replay->>'idempotent_replay')::boolean, false) is not true then
    raise exception 'FAIL: expected idempotent_replay=true on duplicate return';
  end if;
  select returned_quantity_base into v_qty from public.stock_transfer_items where id = v_line_id;
  if v_qty <> 50 then raise exception 'FAIL: expected returned_quantity_base=50, got %', v_qty; end if;

  -- Cancel reverses everything on v_tr_id back to 1600 at A, 400/0 at B
  perform public.transition_stock_transfer(jsonb_build_object('transfer_id', v_tr_id, 'action', 'cancel'));
  select quantity_base into v_qty from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 1600 then raise exception 'FAIL: expected 1600g at A after cancel, got %', v_qty; end if;
  select quantity_base, in_transit_quantity_base into v_qty, v_in_transit from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'loc_b' and item_id = v_ing_id;
  if v_qty <> 400 or v_in_transit <> 0 then raise exception 'FAIL: expected 400/0 at B after cancel, got % / %', v_qty, v_in_transit; end if;

  -- Settling a cancelled transfer must be rejected
  v_blocked := false;
  begin
    perform public.transition_stock_transfer(jsonb_build_object('transfer_id', v_tr_id, 'action', 'settle', 'amount_satang', 1000, 'method', 'cash'));
  exception when check_violation then
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'FAIL: settle on cancelled transfer should have been rejected';
  end if;

  -- Verify rebuild_stock_balances matches exact ledger totals at both locations
  perform public.rebuild_stock_balances(null);
  select quantity_base into v_qty from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'default' and item_id = v_ing_id;
  if v_qty <> 1600 then raise exception 'FAIL: rebuild_stock_balances mismatch at A (got %)', v_qty; end if;
  select quantity_base, in_transit_quantity_base into v_qty, v_in_transit from public.stock_balances where owner_id = v_owner_a and location_shop_id = 'loc_b' and item_id = v_ing_id;
  if v_qty <> 400 or v_in_transit <> 0 then raise exception 'FAIL: rebuild_stock_balances mismatch at B (got % / %)', v_qty, v_in_transit; end if;

  -- =========================================================================
  -- 5. IMMUTABILITY ENFORCEMENT (authenticated privilege + trigger for owner)
  -- =========================================================================
  begin
    delete from public.stock_movements where owner_id = v_owner_a;
    raise exception 'FAIL: authenticated delete on stock_movements should have been blocked';
  exception when insufficient_privilege then
    -- Expected
  end;

  -- Switch briefly back to owner (postgres) to prove trg_stock_movements_immutable blocks even privileged UPDATE/DELETE
  perform set_config('role', 'postgres', true);
  begin
    delete from public.stock_movements where owner_id = v_owner_a;
    raise exception 'FAIL: owner delete on stock_movements should have been blocked by trigger';
  exception when insufficient_privilege then
    get stacked diagnostics v_err = message_text;
    if v_err not like '%stock_movements rows are immutable%' then
      raise exception 'FAIL: expected immutability trigger message on DELETE, got %', v_err;
    end if;
  end;
  begin
    update public.stock_movements set notes = 'tampered' where owner_id = v_owner_a;
    raise exception 'FAIL: owner update on stock_movements should have been blocked by trigger';
  exception when insufficient_privilege then
    get stacked diagnostics v_err = message_text;
    if v_err not like '%stock_movements rows are immutable%' then
      raise exception 'FAIL: expected immutability trigger message on UPDATE, got %', v_err;
    end if;
  end;

  -- =========================================================================
  -- 6. RLS ISOLATION FOR OWNER B ACROSS ALL 9 NEW TABLES
  -- =========================================================================
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', v_owner_b::text, true);

  select count(*) into v_cnt from public.sale_item_material_usage;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on sale_item_material_usage (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.locations where owner_id = v_owner_a;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on locations (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_movements;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_movements (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_balances;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_balances (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_counts;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_counts (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_count_items;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_count_items (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_transfers;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_transfers (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_transfer_items;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_transfer_items (got %)', v_cnt; end if;
  select count(*) into v_cnt from public.stock_transfer_settlements;
  if v_cnt <> 0 then raise exception 'FAIL: RLS leak on stock_transfer_settlements (got %)', v_cnt; end if;

  raise notice 'ALL INVENTORY DB MIGRATION, LEGACY PRESERVATION, IDEMPOTENCY, LEDGER, TRANSFER, IMMUTABILITY, AND 9-TABLE RLS ASSERTIONS PASSED';
end $$;
