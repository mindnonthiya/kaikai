-- Phases 2, 3, 4, 5, 6: Atomic Stock Ledger RPCs, Inter-Location Transfer RPCs,
-- Financial Settlement RPC, and Backward-Compatible Sale Snapshot + Optional Stock Deduction.
-- Security: All RPCs verify auth.uid() and enforce owner scoping + row locking.

-- 1. Core atomic ledger helper: appends one immutable stock_movements row and updates stock_balances in the same tx.
create or replace function public.apply_stock_movement(
  p_location_shop_id text,
  p_ingredient_id uuid,
  p_packaging_item_id uuid,
  p_movement_type text,
  p_quantity_base numeric,
  p_unit_cost_satang numeric default null,
  p_inventory_value_satang bigint default null,
  p_reference_type text default 'adjustment',
  p_reference_id uuid default null,
  p_reference_line_id uuid default null,
  p_occurred_at timestamptz default now(),
  p_reversal_of_id uuid default null,
  p_reason text default null,
  p_notes text default null,
  p_idempotency_key text default null
) returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_existing_id uuid;
  v_item_type text;
  v_item_id uuid;
  v_bal public.stock_balances%rowtype;
  v_catalog_cost numeric(18,6) := 0;
  v_unit_cost numeric(18,6);
  v_value_delta bigint;
  v_new_qty numeric(16,4);
  v_new_val bigint;
  v_new_avg numeric(18,6);
  v_movement_id uuid;
begin
  if v_owner is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_location_shop_id is null or (p_location_shop_id <> 'default' and p_location_shop_id !~ '^[a-zA-Z0-9_-]{2,36}$') then
    raise exception 'invalid location_shop_id' using errcode = '23514';
  end if;
  if ((p_ingredient_id is not null)::integer + (p_packaging_item_id is not null)::integer) <> 1 then
    raise exception 'exactly one of ingredient_id or packaging_item_id is required' using errcode = '23514';
  end if;

  if p_idempotency_key is not null then
    select id into v_existing_id
    from public.stock_movements
    where owner_id = v_owner and idempotency_key = p_idempotency_key;
    if found then
      return v_existing_id;
    end if;
  end if;

  if p_ingredient_id is not null then
    v_item_type := 'ingredient';
    v_item_id := p_ingredient_id;
    select coalesce(weighted_unit_cost_satang, 0) into v_catalog_cost
    from public.ingredients
    where id = p_ingredient_id and owner_id = v_owner;
    if not found then
      raise exception 'ingredient not found' using errcode = 'P0002';
    end if;
  else
    v_item_type := 'packaging';
    v_item_id := p_packaging_item_id;
    select coalesce(unit_cost_satang, 0) into v_catalog_cost
    from public.packaging_items
    where id = p_packaging_item_id and owner_id = v_owner;
    if not found then
      raise exception 'packaging item not found' using errcode = 'P0002';
    end if;
  end if;

  -- Serialize concurrent updates for the same (owner, location, item)
  perform pg_advisory_xact_lock(hashtext(v_owner::text || ':' || p_location_shop_id || ':' || v_item_id::text));

  insert into public.stock_balances(owner_id, location_shop_id, item_type, item_id)
  values (v_owner, p_location_shop_id, v_item_type, v_item_id)
  on conflict (owner_id, location_shop_id, item_type, item_id) do nothing;

  select * into v_bal
  from public.stock_balances
  where owner_id = v_owner
    and location_shop_id = p_location_shop_id
    and item_type = v_item_type
    and item_id = v_item_id
  for update;

  v_unit_cost := coalesce(
    p_unit_cost_satang,
    nullif(v_bal.average_unit_cost_satang, 0),
    v_catalog_cost,
    0
  );
  if v_unit_cost < 0 then
    raise exception 'unit cost cannot be negative' using errcode = '23514';
  end if;

  v_value_delta := coalesce(p_inventory_value_satang, round(p_quantity_base * v_unit_cost)::bigint);

  insert into public.stock_movements(
    owner_id, location_shop_id, ingredient_id, packaging_item_id,
    movement_type, quantity_base, unit_cost_satang, inventory_value_satang,
    reference_type, reference_id, reference_line_id, occurred_at,
    created_by, reversal_of_id, reason, notes, idempotency_key, created_at
  ) values (
    v_owner, p_location_shop_id, p_ingredient_id, p_packaging_item_id,
    p_movement_type, p_quantity_base, v_unit_cost, v_value_delta,
    p_reference_type, p_reference_id, p_reference_line_id, coalesce(p_occurred_at, now()),
    v_owner, p_reversal_of_id, p_reason, p_notes, p_idempotency_key, clock_timestamp()
  ) returning id into v_movement_id;

  if p_movement_type = 'transfer_in_transit' then
    update public.stock_balances
    set in_transit_quantity_base = greatest(
          0,
          coalesce((
            select sum(m.quantity_base)
            from public.stock_movements m
            where m.owner_id = v_owner
              and m.location_shop_id = p_location_shop_id
              and m.item_type = v_item_type
              and m.item_id = v_item_id
              and m.movement_type = 'transfer_in_transit'
          ), 0)
        ),
        version = version + 1,
        updated_at = now()
    where id = v_bal.id;
    return v_movement_id;
  end if;

  v_new_qty := v_bal.quantity_base + p_quantity_base;
  if v_new_qty > 0 then
    if p_quantity_base > 0 then
      if v_bal.quantity_base <= 0 then
        v_new_avg := v_unit_cost;
        v_new_val := round(v_new_qty * v_new_avg)::bigint;
      else
        v_new_val := greatest(0, v_bal.inventory_value_satang + v_value_delta);
        v_new_avg := round((v_new_val::numeric / v_new_qty), 6);
      end if;
    else
      v_new_avg := coalesce(nullif(v_bal.average_unit_cost_satang, 0), v_unit_cost, 0);
      v_new_val := round(v_new_qty * v_new_avg)::bigint;
    end if;
  else
    v_new_avg := coalesce(nullif(v_bal.average_unit_cost_satang, 0), v_unit_cost, 0);
    v_new_val := round(v_new_qty * v_new_avg)::bigint;
  end if;

  update public.stock_balances
  set quantity_base = v_new_qty,
      inventory_value_satang = v_new_val,
      average_unit_cost_satang = greatest(0, v_new_avg),
      version = version + 1,
      last_counted_at = case
        when p_movement_type in ('opening_balance', 'count_adjustment') then coalesce(p_occurred_at, now())
        else last_counted_at
      end,
      updated_at = now()
  where id = v_bal.id;

  return v_movement_id;
end;
$$;

revoke all on function public.apply_stock_movement(text, uuid, uuid, text, numeric, numeric, bigint, text, uuid, uuid, timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.apply_stock_movement(text, uuid, uuid, text, numeric, numeric, bigint, text, uuid, uuid, timestamptz, uuid, text, text, text) to authenticated;


-- 2. Rebuild stock_balances deterministically from immutable stock_movements ledger
create or replace function public.rebuild_stock_balances(p_location_shop_id text default null)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_m record;
  v_rebuilt integer := 0;
  v_bal public.stock_balances%rowtype;
  v_new_qty numeric(16,4);
  v_new_val bigint;
  v_new_avg numeric(18,6);
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;

  perform pg_advisory_xact_lock(hashtext(v_owner::text || ':rebuild_balances'));

  update public.stock_balances
  set quantity_base = 0,
      in_transit_quantity_base = 0,
      inventory_value_satang = 0,
      average_unit_cost_satang = 0,
      version = version + 1,
      updated_at = now()
  where owner_id = v_owner
    and (p_location_shop_id is null or location_shop_id = p_location_shop_id);

  for v_m in
    select *
    from public.stock_movements
    where owner_id = v_owner
      and (p_location_shop_id is null or location_shop_id = p_location_shop_id)
    order by occurred_at asc, created_at asc, id asc
  loop
    insert into public.stock_balances(owner_id, location_shop_id, item_type, item_id)
    values (v_owner, v_m.location_shop_id, v_m.item_type, v_m.item_id)
    on conflict (owner_id, location_shop_id, item_type, item_id) do nothing;

    select * into v_bal
    from public.stock_balances
    where owner_id = v_owner
      and location_shop_id = v_m.location_shop_id
      and item_type = v_m.item_type
      and item_id = v_m.item_id
    for update;

    if v_m.movement_type = 'transfer_in_transit' then
      -- Computed order-independently via exact ledger aggregate after the replay loop
      null;
    else
      v_new_qty := v_bal.quantity_base + v_m.quantity_base;
      if v_new_qty > 0 then
        if v_m.quantity_base > 0 then
          if v_bal.quantity_base <= 0 then
            v_new_avg := v_m.unit_cost_satang;
            v_new_val := round(v_new_qty * v_new_avg)::bigint;
          else
            v_new_val := greatest(0, v_bal.inventory_value_satang + v_m.inventory_value_satang);
            v_new_avg := round((v_new_val::numeric / v_new_qty), 6);
          end if;
        else
          v_new_avg := coalesce(nullif(v_bal.average_unit_cost_satang, 0), v_m.unit_cost_satang, 0);
          v_new_val := round(v_new_qty * v_new_avg)::bigint;
        end if;
      else
        v_new_avg := coalesce(nullif(v_bal.average_unit_cost_satang, 0), v_m.unit_cost_satang, 0);
        v_new_val := round(v_new_qty * v_new_avg)::bigint;
      end if;

      update public.stock_balances
      set quantity_base = v_new_qty,
          inventory_value_satang = v_new_val,
          average_unit_cost_satang = greatest(0, v_new_avg),
          last_counted_at = case
            when v_m.movement_type in ('opening_balance', 'count_adjustment')
              then greatest(coalesce(last_counted_at, v_m.occurred_at), v_m.occurred_at)
            else last_counted_at
          end,
          version = version + 1,
          updated_at = now()
      where id = v_bal.id;
    end if;
    v_rebuilt := v_rebuilt + 1;
  end loop;

  -- Order-independent exact aggregation for in_transit_quantity_base
  update public.stock_balances b
  set in_transit_quantity_base = greatest(0, coalesce(agg.net_in_transit, 0)),
      version = b.version + 1,
      updated_at = now()
  from (
    select
      location_shop_id,
      item_type,
      item_id,
      sum(quantity_base) as net_in_transit
    from public.stock_movements
    where owner_id = v_owner
      and movement_type = 'transfer_in_transit'
      and (p_location_shop_id is null or location_shop_id = p_location_shop_id)
    group by location_shop_id, item_type, item_id
  ) agg
  where b.owner_id = v_owner
    and b.location_shop_id = agg.location_shop_id
    and b.item_type = agg.item_type
    and b.item_id = agg.item_id;

  return jsonb_build_object('replayed_movements', v_rebuilt);
end;
$$;

revoke all on function public.rebuild_stock_balances(text) from public, anon;
grant execute on function public.rebuild_stock_balances(text) to authenticated;


-- 3. Reverse a single stock movement immutably (never deletes the original row)
create or replace function public.reverse_stock_movement(
  p_movement_id uuid,
  p_reason text default 'ยกเลิกรายการ'
) returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_orig public.stock_movements%rowtype;
  v_existing_rev uuid;
  v_rev_id uuid;
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;

  select * into v_orig
  from public.stock_movements
  where id = p_movement_id and owner_id = v_owner;
  if not found then
    raise exception 'stock movement not found' using errcode = 'P0002';
  end if;

  select id into v_existing_rev
  from public.stock_movements
  where owner_id = v_owner and reversal_of_id = p_movement_id;
  if found then
    return v_existing_rev;
  end if;

  v_rev_id := public.apply_stock_movement(
    p_location_shop_id := v_orig.location_shop_id,
    p_ingredient_id := v_orig.ingredient_id,
    p_packaging_item_id := v_orig.packaging_item_id,
    p_movement_type := case when v_orig.movement_type = 'transfer_in_transit' then 'transfer_in_transit' else 'reversal' end,
    p_quantity_base := -v_orig.quantity_base,
    p_unit_cost_satang := v_orig.unit_cost_satang,
    p_inventory_value_satang := -v_orig.inventory_value_satang,
    p_reference_type := 'reversal',
    p_reference_id := v_orig.reference_id,
    p_reference_line_id := v_orig.reference_line_id,
    p_occurred_at := now(),
    p_reversal_of_id := v_orig.id,
    p_reason := coalesce(p_reason, 'ยกเลิกรายการ'),
    p_notes := 'reversal of ' || v_orig.id::text,
    p_idempotency_key := 'reversal:' || v_orig.id::text
  );

  insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
  values (v_owner, 'stock_movement', v_rev_id, 'reversed', jsonb_build_object(
    'reversal_of_id', v_orig.id,
    'location_shop_id', v_orig.location_shop_id,
    'quantity_base', -v_orig.quantity_base,
    'reason', p_reason
  ));

  return v_rev_id;
end;
$$;

revoke all on function public.reverse_stock_movement(uuid, text) from public, anon;
grant execute on function public.reverse_stock_movement(uuid, text) to authenticated;


-- 4. Record purchase stock-in for a specific purchasing location (ONLY if stock_tracking_enabled = true)
--    Updates ONLY the purchasing location's balance & weighted average cost — never overwrites another location's cost.
create or replace function public.record_purchase_stock_in(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_loc text := coalesce(nullif(trim(payload->>'location_shop_id'), ''), 'default');
  v_tracking boolean := false;
  v_ing_id uuid := nullif(payload->>'ingredient_id', '')::uuid;
  v_pack_id uuid := nullif(payload->>'packaging_item_id', '')::uuid;
  v_qty_base numeric(16,4) := (payload->>'quantity_base')::numeric;
  v_total_satang bigint := coalesce((payload->>'total_cost_satang')::bigint, 0);
  v_unit_cost numeric(18,6);
  v_purchase_id uuid := nullif(payload->>'purchase_id', '')::uuid;
  v_occurred_at timestamptz := coalesce((payload->>'occurred_at')::timestamptz, now());
  v_idem text := nullif(trim(payload->>'idempotency_key'), '');
  v_mov_id uuid;
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;
  if v_qty_base is null or v_qty_base <= 0 then
    raise exception 'purchase stock quantity must be positive' using errcode = '23514';
  end if;
  if v_total_satang < 0 then
    raise exception 'total cost cannot be negative' using errcode = '23514';
  end if;

  select stock_tracking_enabled into v_tracking
  from public.locations
  where owner_id = v_owner and shop_id = v_loc;

  if not coalesce(v_tracking, false) then
    return jsonb_build_object('skipped', true, 'reason', 'stock_tracking_disabled');
  end if;

  v_unit_cost := round((v_total_satang::numeric / v_qty_base), 6);

  v_mov_id := public.apply_stock_movement(
    p_location_shop_id := v_loc,
    p_ingredient_id := v_ing_id,
    p_packaging_item_id := v_pack_id,
    p_movement_type := 'purchase_in',
    p_quantity_base := v_qty_base,
    p_unit_cost_satang := v_unit_cost,
    p_inventory_value_satang := v_total_satang,
    p_reference_type := 'purchase',
    p_reference_id := v_purchase_id,
    p_occurred_at := v_occurred_at,
    p_reason := 'รับเข้าจากการซื้อ',
    p_idempotency_key := coalesce(v_idem, case when v_purchase_id is not null then 'purchase_in:' || v_purchase_id::text else null end)
  );

  return jsonb_build_object('skipped', false, 'movement_id', v_mov_id);
end;
$$;

revoke all on function public.record_purchase_stock_in(jsonb) from public, anon;
grant execute on function public.record_purchase_stock_in(jsonb) to authenticated;


-- 5. Record opening balance, physical stock count, waste, production, or manual adjustment
create or replace function public.record_stock_adjustment(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_loc text := coalesce(nullif(trim(payload->>'location_shop_id'), ''), 'default');
  v_action text := coalesce(nullif(trim(payload->>'movement_type'), ''), 'count_adjustment');
  v_ing_id uuid := nullif(payload->>'ingredient_id', '')::uuid;
  v_pack_id uuid := nullif(payload->>'packaging_item_id', '')::uuid;
  v_item_type text;
  v_item_id uuid;
  v_occurred_at timestamptz := coalesce((payload->>'occurred_at')::timestamptz, now());
  v_reason text := nullif(trim(payload->>'reason'), '');
  v_notes text := nullif(trim(payload->>'notes'), '');
  v_idem text := nullif(trim(payload->>'idempotency_key'), '');
  v_unit_cost numeric(18,6) := nullif(payload->>'unit_cost_satang', '')::numeric;
  v_current_qty numeric(16,4) := 0;
  v_counted_qty numeric(16,4);
  v_delta numeric(16,4);
  v_count_id uuid;
  v_mov_id uuid;
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;
  if v_action not in ('opening_balance', 'count_adjustment', 'waste_out', 'return_out', 'return_in', 'production_consume', 'production_output') then
    raise exception 'unsupported adjustment movement_type' using errcode = '23514';
  end if;
  if ((v_ing_id is not null)::integer + (v_pack_id is not null)::integer) <> 1 then
    raise exception 'exactly one of ingredient_id or packaging_item_id is required' using errcode = '23514';
  end if;

  v_item_type := case when v_ing_id is not null then 'ingredient' else 'packaging' end;
  v_item_id := coalesce(v_ing_id, v_pack_id);

  if v_idem is not null then
    select id, reference_id, quantity_base
      into v_mov_id, v_count_id, v_delta
    from public.stock_movements
    where owner_id = v_owner and idempotency_key = v_idem;
    if found then
      select coalesce(quantity_base, 0) into v_current_qty
      from public.stock_balances
      where owner_id = v_owner and location_shop_id = v_loc and item_type = v_item_type and item_id = v_item_id;
      return jsonb_build_object(
        'movement_id', v_mov_id,
        'stock_count_id', v_count_id,
        'delta_quantity_base', v_delta,
        'new_quantity_base', coalesce(v_current_qty, 0),
        'idempotent_replay', true
      );
    end if;
  end if;

  select coalesce(quantity_base, 0) into v_current_qty
  from public.stock_balances
  where owner_id = v_owner and location_shop_id = v_loc and item_type = v_item_type and item_id = v_item_id;

  if v_action in ('opening_balance', 'count_adjustment') and payload ? 'counted_quantity_base' then
    v_counted_qty := (payload->>'counted_quantity_base')::numeric;
    if v_counted_qty is null or v_counted_qty < 0 then
      raise exception 'counted quantity must be >= 0' using errcode = '23514';
    end if;
    v_delta := v_counted_qty - coalesce(v_current_qty, 0);
  else
    v_delta := (payload->>'quantity_base')::numeric;
    if v_delta is null or v_delta = 0 then
      raise exception 'quantity_base must be non-zero' using errcode = '23514';
    end if;
    if v_action in ('waste_out', 'return_out', 'production_consume') and v_delta > 0 then
      v_delta := -v_delta;
    elsif v_action in ('return_in', 'production_output', 'opening_balance') and v_delta < 0 then
      raise exception 'inflow quantity must be positive' using errcode = '23514';
    end if;
    v_counted_qty := coalesce(v_current_qty, 0) + v_delta;
  end if;

  if v_action in ('opening_balance', 'count_adjustment') then
    insert into public.stock_counts(owner_id, location_shop_id, count_type, counted_at, notes, created_by)
    values (
      v_owner,
      v_loc,
      case when v_action = 'opening_balance' then 'opening' else coalesce(nullif(payload->>'count_type', ''), 'periodic') end,
      v_occurred_at,
      coalesce(v_notes, v_reason),
      v_owner
    ) returning id into v_count_id;
  end if;

  if v_delta <> 0 or v_action = 'opening_balance' then
    v_mov_id := public.apply_stock_movement(
      p_location_shop_id := v_loc,
      p_ingredient_id := v_ing_id,
      p_packaging_item_id := v_pack_id,
      p_movement_type := v_action,
      p_quantity_base := v_delta,
      p_unit_cost_satang := v_unit_cost,
      p_reference_type := case when v_count_id is not null then 'stock_count' else 'adjustment' end,
      p_reference_id := v_count_id,
      p_occurred_at := v_occurred_at,
      p_reason := coalesce(v_reason, v_action),
      p_notes := v_notes,
      p_idempotency_key := v_idem
    );
  end if;

  if v_count_id is not null then
    insert into public.stock_count_items(
      owner_id, stock_count_id, ingredient_id, packaging_item_id,
      system_quantity_base, counted_quantity_base, variance_quantity_base, movement_id, reason
    ) values (
      v_owner, v_count_id, v_ing_id, v_pack_id,
      coalesce(v_current_qty, 0), v_counted_qty, v_delta, v_mov_id, v_reason
    );
  end if;

  if v_action = 'opening_balance' then
    update public.locations
    set stock_tracking_enabled = true,
        stock_activated_at = coalesce(stock_activated_at, v_occurred_at),
        updated_at = now()
    where owner_id = v_owner and shop_id = v_loc;
  end if;

  insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
  values (v_owner, 'stock_adjustment', coalesce(v_mov_id, v_count_id), v_action, jsonb_build_object(
    'location_shop_id', v_loc,
    'item_type', v_item_type,
    'item_id', v_item_id,
    'delta', v_delta,
    'counted_quantity_base', v_counted_qty,
    'reason', v_reason
  ));

  return jsonb_build_object(
    'movement_id', v_mov_id,
    'stock_count_id', v_count_id,
    'delta_quantity_base', v_delta,
    'new_quantity_base', v_counted_qty
  );
end;
$$;

revoke all on function public.record_stock_adjustment(jsonb) from public, anon;
grant execute on function public.record_stock_adjustment(jsonb) to authenticated;


-- 6. Create inter-location stock transfer (draft, requested, or quick = atomic request+dispatch+receive)
create or replace function public.create_stock_transfer(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_from text := trim(coalesce(payload->>'from_shop_id', ''));
  v_to text := trim(coalesce(payload->>'to_shop_id', ''));
  v_mode text := coalesce(nullif(trim(payload->>'mode'), ''), 'standard');
  v_initial_status text := coalesce(nullif(trim(payload->>'status'), ''), 'requested');
  v_transfer_type text := coalesce(nullif(trim(payload->>'transfer_type'), ''), 'internal');
  v_settlement_mode text := coalesce(nullif(trim(payload->>'settlement_mode'), ''), 'none');
  v_idem text := nullif(trim(payload->>'idempotency_key'), '');
  v_notes text := nullif(trim(payload->>'notes'), '');
  v_existing public.stock_transfers%rowtype;
  v_transfer_id uuid;
  v_item jsonb;
  v_ing_id uuid;
  v_pack_id uuid;
  v_item_name text;
  v_base_unit text;
  v_req_qty numeric(16,4);
  v_carry_cost numeric(18,6);
  v_charge_cost numeric(18,6);
  v_carry_line bigint;
  v_charge_line bigint;
  v_carry_total bigint := 0;
  v_charge_total bigint := 0;
  v_item_id uuid;
  v_from_policy text := 'warn';
  v_src_qty numeric(16,4);
  v_bal_cost numeric(18,6);
  v_bal_qty numeric(16,4);
  v_warnings jsonb := '[]'::jsonb;
  v_now timestamptz := now();
  v_settlement_status text;
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;
  if v_from = '' or v_to = '' or v_from = v_to then
    raise exception 'ต้นทางและปลายทางต้องเป็นคนละสถานที่' using errcode = '23514';
  end if;
  if v_mode not in ('standard', 'quick', 'return') then
    raise exception 'invalid transfer mode' using errcode = '23514';
  end if;
  if v_initial_status not in ('draft', 'requested') then
    raise exception 'invalid initial transfer status' using errcode = '23514';
  end if;
  if jsonb_typeof(payload->'items') <> 'array' or jsonb_array_length(payload->'items') = 0 then
    raise exception 'กรุณาเลือกอย่างน้อย 1 รายการ' using errcode = '23514';
  end if;

  if v_idem is not null then
    select * into v_existing
    from public.stock_transfers
    where owner_id = v_owner and idempotency_key = v_idem;
    if found then
      return jsonb_build_object(
        'transfer_id', v_existing.id,
        'transfer_number', v_existing.transfer_number,
        'status', v_existing.status,
        'idempotent_replay', true,
        'carrying_cost_total_satang', v_existing.carrying_cost_total_satang,
        'charge_total_satang', v_existing.charge_total_satang,
        'warnings', '[]'::jsonb
      );
    end if;
  end if;

  select coalesce(transfer_dispatch_policy, 'warn') into v_from_policy
  from public.locations
  where owner_id = v_owner and shop_id = v_from;
  v_from_policy := coalesce(v_from_policy, 'warn');

  v_settlement_status := case
    when v_settlement_mode = 'none' then 'not_required'
    when v_settlement_mode = 'pending' then 'unsettled'
    else 'unsettled'
  end;

  insert into public.stock_transfers(
    owner_id, from_shop_id, to_shop_id, mode, status, transfer_type,
    settlement_mode, settlement_status, notes, idempotency_key,
    requested_at, approved_at, dispatched_at, received_at, created_by
  ) values (
    v_owner, v_from, v_to, v_mode,
    case when v_mode = 'quick' then 'received' else v_initial_status end,
    v_transfer_type,
    v_settlement_mode, v_settlement_status, v_notes, v_idem,
    case when v_mode = 'quick' or v_initial_status = 'requested' then v_now else null end,
    case when v_mode = 'quick' then v_now else null end,
    case when v_mode = 'quick' then v_now else null end,
    case when v_mode = 'quick' then v_now else null end,
    v_owner
  ) returning id into v_transfer_id;

  for v_item in select * from jsonb_array_elements(payload->'items') loop
    v_ing_id := nullif(v_item->>'ingredient_id', '')::uuid;
    v_pack_id := nullif(v_item->>'packaging_item_id', '')::uuid;
    if ((v_ing_id is not null)::integer + (v_pack_id is not null)::integer) <> 1 then
      raise exception 'each transfer item must specify ingredient_id or packaging_item_id' using errcode = '23514';
    end if;
    v_req_qty := (v_item->>'quantity_base')::numeric;
    if v_req_qty is null or v_req_qty <= 0 then
      raise exception 'จำนวนที่โอนต้องมากกว่า 0' using errcode = '23514';
    end if;

    -- Server-side item & carrying cost lookup (never blindly trusting client cost)
    if v_ing_id is not null then
      select regexp_replace(name, '^\[s:[a-zA-Z0-9_-]{1,36}\]', ''), base_unit, coalesce(weighted_unit_cost_satang, 0)
      into v_item_name, v_base_unit, v_carry_cost
      from public.ingredients
      where id = v_ing_id and owner_id = v_owner;
      if not found then raise exception 'ไม่พบรายการวัตถุดิบ' using errcode = 'P0002'; end if;

      select average_unit_cost_satang, quantity_base
      into v_bal_cost, v_bal_qty
      from public.stock_balances
      where owner_id = v_owner and location_shop_id = v_from and item_type = 'ingredient' and item_id = v_ing_id;
      if found then
        v_carry_cost := coalesce(nullif(v_bal_cost, 0), v_carry_cost);
        v_src_qty := coalesce(v_bal_qty, 0);
      else
        v_src_qty := 0;
      end if;
    else
      select regexp_replace(name, '^\[s:[a-zA-Z0-9_-]{1,36}\]', ''), unit, coalesce(unit_cost_satang, 0)
      into v_item_name, v_base_unit, v_carry_cost
      from public.packaging_items
      where id = v_pack_id and owner_id = v_owner;
      if not found then raise exception 'ไม่พบรายการบรรจุภัณฑ์' using errcode = 'P0002'; end if;

      select average_unit_cost_satang, quantity_base
      into v_bal_cost, v_bal_qty
      from public.stock_balances
      where owner_id = v_owner and location_shop_id = v_from and item_type = 'packaging' and item_id = v_pack_id;
      if found then
        v_carry_cost := coalesce(nullif(v_bal_cost, 0), v_carry_cost);
        v_src_qty := coalesce(v_bal_qty, 0);
      else
        v_src_qty := 0;
      end if;
    end if;

    v_charge_cost := coalesce(nullif(v_item->>'charge_unit_cost_satang', '')::numeric, v_carry_cost);
    if v_charge_cost < 0 then raise exception 'ราคาคิดระหว่างสถานที่ต้องไม่ติดลบ' using errcode = '23514'; end if;

    v_carry_line := round(v_req_qty * v_carry_cost)::bigint;
    v_charge_line := round(v_req_qty * v_charge_cost)::bigint;
    v_carry_total := v_carry_total + v_carry_line;
    v_charge_total := v_charge_total + v_charge_line;

    if v_mode = 'quick' and v_src_qty < v_req_qty then
      if v_from_policy = 'block' then
        raise exception 'สต็อกที่ต้นทางไม่เพียงพอสำหรับ “%” (คงเหลือ %, ต้องการ %)', v_item_name, v_src_qty, v_req_qty using errcode = '23514';
      end if;
      v_warnings := v_warnings || jsonb_build_object(
        'item_name', v_item_name,
        'available', v_src_qty,
        'dispatched', v_req_qty
      );
    end if;

    insert into public.stock_transfer_items(
      owner_id, transfer_id, ingredient_id, packaging_item_id,
      item_name_snapshot, base_unit_snapshot,
      requested_quantity_base,
      dispatched_quantity_base,
      received_quantity_base,
      carrying_unit_cost_satang, charge_unit_cost_satang,
      carrying_total_satang, charge_total_satang, notes
    ) values (
      v_owner, v_transfer_id, v_ing_id, v_pack_id,
      v_item_name, v_base_unit,
      v_req_qty,
      case when v_mode = 'quick' then v_req_qty else 0 end,
      case when v_mode = 'quick' then v_req_qty else 0 end,
      v_carry_cost, v_charge_cost,
      v_carry_line, v_charge_line, nullif(trim(v_item->>'notes'), '')
    ) returning id into v_item_id;

    if v_mode = 'quick' then
      -- Atomic dispatch from source + receive into destination
      perform public.apply_stock_movement(
        p_location_shop_id := v_from,
        p_ingredient_id := v_ing_id,
        p_packaging_item_id := v_pack_id,
        p_movement_type := 'transfer_out',
        p_quantity_base := -v_req_qty,
        p_unit_cost_satang := v_carry_cost,
        p_inventory_value_satang := -v_carry_line,
        p_reference_type := 'transfer',
        p_reference_id := v_transfer_id,
        p_reference_line_id := v_item_id,
        p_occurred_at := v_now,
        p_reason := 'โอนออกด่วนไป ' || v_to,
        p_idempotency_key := 'transfer_out:' || v_transfer_id::text || ':' || v_item_id::text
      );
      perform public.apply_stock_movement(
        p_location_shop_id := v_to,
        p_ingredient_id := v_ing_id,
        p_packaging_item_id := v_pack_id,
        p_movement_type := 'transfer_in',
        p_quantity_base := v_req_qty,
        p_unit_cost_satang := v_carry_cost,
        p_inventory_value_satang := v_carry_line,
        p_reference_type := 'transfer',
        p_reference_id := v_transfer_id,
        p_reference_line_id := v_item_id,
        p_occurred_at := v_now,
        p_reason := 'รับโอนด่วนจาก ' || v_from,
        p_idempotency_key := 'transfer_in:' || v_transfer_id::text || ':' || v_item_id::text
      );
    end if;
  end loop;

  update public.stock_transfers
  set carrying_cost_total_satang = v_carry_total,
      charge_total_satang = v_charge_total,
      updated_at = v_now
  where id = v_transfer_id;

  insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
  values (v_owner, 'stock_transfer', v_transfer_id, case when v_mode = 'quick' then 'quick_transferred' else 'created' end, jsonb_build_object(
    'from_shop_id', v_from,
    'to_shop_id', v_to,
    'mode', v_mode,
    'carrying_cost_total_satang', v_carry_total,
    'charge_total_satang', v_charge_total
  ));

  return jsonb_build_object(
    'transfer_id', v_transfer_id,
    'status', case when v_mode = 'quick' then 'received' else v_initial_status end,
    'idempotent_replay', false,
    'carrying_cost_total_satang', v_carry_total,
    'charge_total_satang', v_charge_total,
    'warnings', v_warnings
  );
end;
$$;

revoke all on function public.create_stock_transfer(jsonb) from public, anon;
grant execute on function public.create_stock_transfer(jsonb) to authenticated;


-- 7. Transition an existing stock transfer: approve, dispatch (full/partial), receive (full/partial), return, reject, cancel (reversal), settle
create or replace function public.transition_stock_transfer(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_transfer_id uuid := (payload->>'transfer_id')::uuid;
  v_action text := trim(coalesce(payload->>'action', ''));
  v_explicit_idem text := nullif(trim(payload->>'idempotency_key'), '');
  v_step_key text := coalesce(v_explicit_idem, gen_random_uuid()::text);
  v_reason text := nullif(trim(payload->>'reason'), '');
  v_tr public.stock_transfers%rowtype;
  v_line public.stock_transfer_items%rowtype;
  v_item jsonb;
  v_qty numeric(16,4);
  v_line_cost bigint;
  v_from_policy text := 'warn';
  v_src_qty numeric(16,4);
  v_bal_cost numeric(18,6);
  v_bal_qty numeric(16,4);
  v_warnings jsonb := '[]'::jsonb;
  v_mov record;
  v_all_dispatched boolean;
  v_any_dispatched boolean;
  v_all_received boolean;
  v_any_received boolean;
  v_next_status text;
  v_pay_amount bigint;
  v_pay_method text;
  v_now timestamptz := now();
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;

  select * into v_tr
  from public.stock_transfers
  where id = v_transfer_id and owner_id = v_owner
  for update;
  if not found then raise exception 'ไม่พบรายการโอนสินค้า' using errcode = 'P0002'; end if;

  if v_action = 'approve' then
    if v_tr.status not in ('draft', 'requested') then
      raise exception 'รายการนี้ไม่สามารถอนุมัติได้ในสถานะปัจจุบัน' using errcode = '23514';
    end if;
    update public.stock_transfers
    set status = 'approved', approved_at = v_now, updated_at = v_now
    where id = v_transfer_id;
    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'approved', jsonb_build_object('status', 'approved'));
    return jsonb_build_object('transfer_id', v_transfer_id, 'status', 'approved');

  elsif v_action = 'reject' then
    if v_tr.status not in ('draft', 'requested', 'approved') then
      raise exception 'ไม่สามารถปฏิเสธรายการที่มีการส่งของออกไปแล้ว กรุณาใช้การยกเลิกแทน' using errcode = '23514';
    end if;
    update public.stock_transfers
    set status = 'rejected', cancelled_at = v_now, notes = coalesce(v_reason, notes), updated_at = v_now
    where id = v_transfer_id;
    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'rejected', jsonb_build_object('reason', v_reason));
    return jsonb_build_object('transfer_id', v_transfer_id, 'status', 'rejected');

  elsif v_action = 'dispatch' then
    if v_explicit_idem is not null and exists (
      select 1 from public.stock_movements
      where owner_id = v_owner
        and reference_type = 'transfer'
        and reference_id = v_transfer_id
        and idempotency_key like ('dispatch:' || v_transfer_id::text || ':%:' || v_explicit_idem)
    ) then
      return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_tr.status, 'idempotent_replay', true, 'warnings', '[]'::jsonb);
    end if;
    if v_tr.status not in ('requested', 'approved', 'partially_dispatched') then
      raise exception 'ไม่สามารถส่งของในสถานะปัจจุบันได้' using errcode = '23514';
    end if;

    select coalesce(transfer_dispatch_policy, 'warn') into v_from_policy
    from public.locations where owner_id = v_owner and shop_id = v_tr.from_shop_id;
    v_from_policy := coalesce(v_from_policy, 'warn');

    -- Either explicit items array (partial dispatch) or dispatch all remaining requested quantities
    if jsonb_typeof(payload->'items') = 'array' and jsonb_array_length(payload->'items') > 0 then
      for v_item in select * from jsonb_array_elements(payload->'items') loop
        select * into v_line
        from public.stock_transfer_items
        where id = (v_item->>'transfer_item_id')::uuid and transfer_id = v_transfer_id and owner_id = v_owner
        for update;
        if not found then raise exception 'ไม่พบรายการย่อยในใบโอน' using errcode = 'P0002'; end if;

        v_qty := (v_item->>'quantity_base')::numeric;
        if v_qty is null or v_qty <= 0 then continue; end if;
        if v_line.dispatched_quantity_base + v_qty > v_line.requested_quantity_base then
          raise exception 'จำนวนส่งออกเกินจำนวนที่ขอเบิกสำหรับ “%”', v_line.item_name_snapshot using errcode = '23514';
        end if;

        select coalesce(quantity_base, 0) into v_src_qty
        from public.stock_balances
        where owner_id = v_owner and location_shop_id = v_tr.from_shop_id
          and item_type = case when v_line.ingredient_id is not null then 'ingredient' else 'packaging' end
          and item_id = coalesce(v_line.ingredient_id, v_line.packaging_item_id);
        v_src_qty := coalesce(v_src_qty, 0);

        if v_src_qty < v_qty then
          if v_from_policy = 'block' then
            raise exception 'สต็อกที่ต้นทางไม่เพียงพอสำหรับ “%” (คงเหลือ %, ต้องการส่ง %)', v_line.item_name_snapshot, v_src_qty, v_qty using errcode = '23514';
          end if;
          v_warnings := v_warnings || jsonb_build_object('item_name', v_line.item_name_snapshot, 'available', v_src_qty, 'dispatched', v_qty);
        end if;

        v_line_cost := round(v_qty * v_line.carrying_unit_cost_satang)::bigint;
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.from_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_out',
          p_quantity_base := -v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := -v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'ส่งออกให้ ' || v_tr.to_shop_id,
          p_idempotency_key := 'dispatch:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.to_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_in_transit',
          p_quantity_base := v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'อยู่ระหว่างขนส่งจาก ' || v_tr.from_shop_id,
          p_idempotency_key := 'in_transit_add:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        update public.stock_transfer_items
        set dispatched_quantity_base = dispatched_quantity_base + v_qty
        where id = v_line.id;
      end loop;
    else
      for v_line in
        select * from public.stock_transfer_items
        where transfer_id = v_transfer_id and owner_id = v_owner
        for update
      loop
        v_qty := v_line.requested_quantity_base - v_line.dispatched_quantity_base;
        continue when v_qty <= 0;

        select coalesce(quantity_base, 0) into v_src_qty
        from public.stock_balances
        where owner_id = v_owner and location_shop_id = v_tr.from_shop_id
          and item_type = case when v_line.ingredient_id is not null then 'ingredient' else 'packaging' end
          and item_id = coalesce(v_line.ingredient_id, v_line.packaging_item_id);
        v_src_qty := coalesce(v_src_qty, 0);

        if v_src_qty < v_qty then
          if v_from_policy = 'block' then
            raise exception 'สต็อกที่ต้นทางไม่เพียงพอสำหรับ “%” (คงเหลือ %, ต้องการส่ง %)', v_line.item_name_snapshot, v_src_qty, v_qty using errcode = '23514';
          end if;
          v_warnings := v_warnings || jsonb_build_object('item_name', v_line.item_name_snapshot, 'available', v_src_qty, 'dispatched', v_qty);
        end if;

        v_line_cost := round(v_qty * v_line.carrying_unit_cost_satang)::bigint;
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.from_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_out',
          p_quantity_base := -v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := -v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'ส่งออกให้ ' || v_tr.to_shop_id,
          p_idempotency_key := 'dispatch:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.to_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_in_transit',
          p_quantity_base := v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'อยู่ระหว่างขนส่งจาก ' || v_tr.from_shop_id,
          p_idempotency_key := 'in_transit_add:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        update public.stock_transfer_items
        set dispatched_quantity_base = dispatched_quantity_base + v_qty
        where id = v_line.id;
      end loop;
    end if;

    select bool_and(dispatched_quantity_base >= requested_quantity_base), bool_or(dispatched_quantity_base > 0)
    into v_all_dispatched, v_any_dispatched
    from public.stock_transfer_items where transfer_id = v_transfer_id;

    v_next_status := case
      when coalesce(v_all_dispatched, false) then 'dispatched'
      when coalesce(v_any_dispatched, false) then 'partially_dispatched'
      else v_tr.status
    end;

    update public.stock_transfers
    set status = v_next_status, dispatched_at = coalesce(dispatched_at, v_now), updated_at = v_now
    where id = v_transfer_id;

    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'dispatched', jsonb_build_object('status', v_next_status, 'warnings', v_warnings));

    return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_next_status, 'warnings', v_warnings);

  elsif v_action = 'receive' then
    if v_explicit_idem is not null and exists (
      select 1 from public.stock_movements
      where owner_id = v_owner
        and reference_type = 'transfer'
        and reference_id = v_transfer_id
        and idempotency_key like ('receive:' || v_transfer_id::text || ':%:' || v_explicit_idem)
    ) then
      return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_tr.status, 'idempotent_replay', true);
    end if;
    if v_tr.status not in ('partially_dispatched', 'dispatched', 'partially_received') then
      raise exception 'ไม่สามารถรับของในสถานะปัจจุบันได้' using errcode = '23514';
    end if;

    if jsonb_typeof(payload->'items') = 'array' and jsonb_array_length(payload->'items') > 0 then
      for v_item in select * from jsonb_array_elements(payload->'items') loop
        select * into v_line
        from public.stock_transfer_items
        where id = (v_item->>'transfer_item_id')::uuid and transfer_id = v_transfer_id and owner_id = v_owner
        for update;
        if not found then raise exception 'ไม่พบรายการย่อยในใบโอน' using errcode = 'P0002'; end if;

        v_qty := (v_item->>'quantity_base')::numeric;
        if v_qty is null or v_qty <= 0 then continue; end if;
        if v_line.received_quantity_base + v_qty > v_line.dispatched_quantity_base then
          raise exception 'จำนวนรับเข้าเกินจำนวนที่ส่งออกมาสำหรับ “%”', v_line.item_name_snapshot using errcode = '23514';
        end if;

        v_line_cost := round(v_qty * v_line.carrying_unit_cost_satang)::bigint;
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.to_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_in_transit',
          p_quantity_base := -v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := -v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'รับของเข้าแล้ว (เคลียร์ระหว่างขนส่ง)',
          p_idempotency_key := 'in_transit_clear:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.to_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_in',
          p_quantity_base := v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'รับโอนจาก ' || v_tr.from_shop_id,
          p_idempotency_key := 'receive:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        update public.stock_transfer_items
        set received_quantity_base = received_quantity_base + v_qty
        where id = v_line.id;
      end loop;
    else
      for v_line in
        select * from public.stock_transfer_items
        where transfer_id = v_transfer_id and owner_id = v_owner
        for update
      loop
        v_qty := v_line.dispatched_quantity_base - v_line.received_quantity_base;
        continue when v_qty <= 0;

        v_line_cost := round(v_qty * v_line.carrying_unit_cost_satang)::bigint;
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.to_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_in_transit',
          p_quantity_base := -v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := -v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'รับของเข้าแล้ว (เคลียร์ระหว่างขนส่ง)',
          p_idempotency_key := 'in_transit_clear:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        perform public.apply_stock_movement(
          p_location_shop_id := v_tr.to_shop_id,
          p_ingredient_id := v_line.ingredient_id,
          p_packaging_item_id := v_line.packaging_item_id,
          p_movement_type := 'transfer_in',
          p_quantity_base := v_qty,
          p_unit_cost_satang := v_line.carrying_unit_cost_satang,
          p_inventory_value_satang := v_line_cost,
          p_reference_type := 'transfer',
          p_reference_id := v_transfer_id,
          p_reference_line_id := v_line.id,
          p_occurred_at := v_now,
          p_reason := 'รับโอนจาก ' || v_tr.from_shop_id,
          p_idempotency_key := 'receive:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
        );
        update public.stock_transfer_items
        set received_quantity_base = received_quantity_base + v_qty
        where id = v_line.id;
      end loop;
    end if;

    select bool_and(received_quantity_base >= requested_quantity_base), bool_or(received_quantity_base > 0)
    into v_all_received, v_any_received
    from public.stock_transfer_items where transfer_id = v_transfer_id;

    v_next_status := case
      when coalesce(v_all_received, false) then 'received'
      when coalesce(v_any_received, false) then 'partially_received'
      else v_tr.status
    end;

    update public.stock_transfers
    set status = v_next_status, received_at = case when v_next_status = 'received' then v_now else received_at end, updated_at = v_now
    where id = v_transfer_id;

    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'received', jsonb_build_object('status', v_next_status));

    return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_next_status);

  elsif v_action = 'return' then
    if v_explicit_idem is not null and exists (
      select 1 from public.stock_movements
      where owner_id = v_owner
        and reference_type = 'transfer'
        and reference_id = v_transfer_id
        and idempotency_key like ('return_out:' || v_transfer_id::text || ':%:' || v_explicit_idem)
    ) then
      return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_tr.status, 'idempotent_replay', true);
    end if;
    if v_tr.status not in ('partially_received', 'received') then
      raise exception 'สามารถคืนของได้เฉพาะรายการที่รับเข้าแล้วเท่านั้น' using errcode = '23514';
    end if;
    if jsonb_typeof(payload->'items') <> 'array' or jsonb_array_length(payload->'items') = 0 then
      raise exception 'กรุณาระบุรายการและจำนวนที่คืน' using errcode = '23514';
    end if;

    for v_item in select * from jsonb_array_elements(payload->'items') loop
      select * into v_line
      from public.stock_transfer_items
      where id = (v_item->>'transfer_item_id')::uuid and transfer_id = v_transfer_id and owner_id = v_owner
      for update;
      if not found then raise exception 'ไม่พบรายการย่อยในใบโอน' using errcode = 'P0002'; end if;

      v_qty := (v_item->>'quantity_base')::numeric;
      if v_qty is null or v_qty <= 0 then continue; end if;
      if v_line.returned_quantity_base + v_qty > v_line.received_quantity_base then
        raise exception 'จำนวนคืนเกินจำนวนที่รับเข้าสำหรับ “%”', v_line.item_name_snapshot using errcode = '23514';
      end if;

      v_line_cost := round(v_qty * v_line.carrying_unit_cost_satang)::bigint;
      perform public.apply_stock_movement(
        p_location_shop_id := v_tr.to_shop_id,
        p_ingredient_id := v_line.ingredient_id,
        p_packaging_item_id := v_line.packaging_item_id,
        p_movement_type := 'return_out',
        p_quantity_base := -v_qty,
        p_unit_cost_satang := v_line.carrying_unit_cost_satang,
        p_inventory_value_satang := -v_line_cost,
        p_reference_type := 'transfer',
        p_reference_id := v_transfer_id,
        p_reference_line_id := v_line.id,
        p_occurred_at := v_now,
        p_reason := coalesce(v_reason, 'คืนของให้ ' || v_tr.from_shop_id),
        p_idempotency_key := 'return_out:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
      );
      perform public.apply_stock_movement(
        p_location_shop_id := v_tr.from_shop_id,
        p_ingredient_id := v_line.ingredient_id,
        p_packaging_item_id := v_line.packaging_item_id,
        p_movement_type := 'return_in',
        p_quantity_base := v_qty,
        p_unit_cost_satang := v_line.carrying_unit_cost_satang,
        p_inventory_value_satang := v_line_cost,
        p_reference_type := 'transfer',
        p_reference_id := v_transfer_id,
        p_reference_line_id := v_line.id,
        p_occurred_at := v_now,
        p_reason := coalesce(v_reason, 'รับคืนจาก ' || v_tr.to_shop_id),
        p_idempotency_key := 'return_in:' || v_transfer_id::text || ':' || v_line.id::text || ':' || v_step_key
      );
      update public.stock_transfer_items
      set returned_quantity_base = returned_quantity_base + v_qty
      where id = v_line.id;
    end loop;

    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'returned', jsonb_build_object('reason', v_reason));

    return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_tr.status);

  elsif v_action = 'cancel' then
    if v_tr.status in ('cancelled', 'rejected') then
      return jsonb_build_object('transfer_id', v_transfer_id, 'status', v_tr.status, 'idempotent_replay', true);
    end if;

    -- Reverse every non-reversed movement created by this transfer (immutable ledger!)
    for v_mov in
      select m.id
      from public.stock_movements m
      where m.owner_id = v_owner
        and m.reference_type = 'transfer'
        and m.reference_id = v_transfer_id
        and m.reversal_of_id is null
        and not exists (
          select 1 from public.stock_movements r
          where r.owner_id = v_owner and r.reversal_of_id = m.id
        )
      order by m.created_at desc, m.id desc
    loop
      perform public.reverse_stock_movement(v_mov.id, coalesce(v_reason, 'ยกเลิกใบโอน #' || v_tr.transfer_number::text));
    end loop;

    update public.stock_transfers
    set status = 'cancelled', cancelled_at = v_now, notes = coalesce(v_reason, notes), updated_at = v_now
    where id = v_transfer_id;

    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'cancelled', jsonb_build_object('reason', v_reason));

    return jsonb_build_object('transfer_id', v_transfer_id, 'status', 'cancelled');

  elsif v_action = 'settle' then
    if v_tr.status in ('cancelled', 'rejected') then
      raise exception 'ไม่สามารถเคลียร์ยอดสำหรับรายการที่ยกเลิกหรือปฏิเสธแล้ว' using errcode = '23514';
    end if;
    v_pay_amount := (payload->>'amount_satang')::bigint;
    v_pay_method := coalesce(nullif(trim(payload->>'method'), ''), 'transfer');
    if v_pay_amount is null or v_pay_amount <= 0 then
      raise exception 'จำนวนเงินที่เคลียร์ยอดต้องมากกว่า 0' using errcode = '23514';
    end if;
    if v_pay_method not in ('transfer', 'cash') then
      raise exception 'วิธีชำระต้องเป็น transfer หรือ cash' using errcode = '23514';
    end if;

    insert into public.stock_transfer_settlements(
      owner_id, transfer_id, payer_shop_id, receiver_shop_id,
      method, amount_satang, paid_at, receipt_path, reference_number, notes, idempotency_key, created_by
    ) values (
      v_owner, v_transfer_id, v_tr.to_shop_id, v_tr.from_shop_id,
      v_pay_method, v_pay_amount, coalesce((payload->>'paid_at')::timestamptz, v_now),
      nullif(trim(payload->>'receipt_path'), ''), nullif(trim(payload->>'reference_number'), ''),
      v_reason, nullif(trim(payload->>'idempotency_key'), ''), v_owner
    ) on conflict (owner_id, idempotency_key) where idempotency_key is not null do nothing;

    select coalesce(sum(amount_satang), 0) into v_pay_amount
    from public.stock_transfer_settlements
    where owner_id = v_owner and transfer_id = v_transfer_id;

    update public.stock_transfers
    set settlement_mode = v_pay_method,
        paid_amount_satang = v_pay_amount,
        paid_at = coalesce((payload->>'paid_at')::timestamptz, v_now),
        receipt_path = coalesce(nullif(trim(payload->>'receipt_path'), ''), receipt_path),
        reference_number = coalesce(nullif(trim(payload->>'reference_number'), ''), reference_number),
        settlement_status = case
          when v_pay_amount >= charge_total_satang and charge_total_satang > 0 then 'settled'
          when v_pay_amount > 0 then 'partially_settled'
          else settlement_status
        end,
        updated_at = v_now
    where id = v_transfer_id;

    insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values (v_owner, 'stock_transfer', v_transfer_id, 'settled', jsonb_build_object(
      'paid_amount_satang', v_pay_amount, 'method', v_pay_method
    ));

    return jsonb_build_object('transfer_id', v_transfer_id, 'paid_amount_satang', v_pay_amount);

  else
    raise exception 'unsupported transfer action' using errcode = '23514';
  end if;
end;
$$;

revoke all on function public.transition_stock_transfer(jsonb) from public, anon;
grant execute on function public.transition_stock_transfer(jsonb) to authenticated;


-- 8. Cancel sale stock reversal RPC (for sales where auto_deduct_on_sale created sale_out movements)
create or replace function public.cancel_sale_stock_reversal(p_sale_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_mov record;
  v_count integer := 0;
begin
  if v_owner is null then raise exception 'authentication required' using errcode = '42501'; end if;

  for v_mov in
    select m.*
    from public.stock_movements m
    where m.owner_id = v_owner
      and m.reference_type = 'sale'
      and m.reference_id = p_sale_id
      and m.movement_type = 'sale_out'
      and m.reversal_of_id is null
      and not exists (
        select 1 from public.stock_movements r
        where r.owner_id = v_owner and r.reversal_of_id = m.id
      )
  loop
    perform public.apply_stock_movement(
      p_location_shop_id := v_mov.location_shop_id,
      p_ingredient_id := v_mov.ingredient_id,
      p_packaging_item_id := v_mov.packaging_item_id,
      p_movement_type := 'sale_cancel_in',
      p_quantity_base := -v_mov.quantity_base,
      p_unit_cost_satang := v_mov.unit_cost_satang,
      p_inventory_value_satang := -v_mov.inventory_value_satang,
      p_reference_type := 'sale',
      p_reference_id := p_sale_id,
      p_reference_line_id := v_mov.reference_line_id,
      p_occurred_at := now(),
      p_reversal_of_id := v_mov.id,
      p_reason := 'คืนสต็อกจากการยกเลิกบิล',
      p_idempotency_key := 'sale_cancel_in:' || v_mov.id::text
    );
    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('sale_id', p_sale_id, 'reversed_movements', v_count);
end;
$$;

revoke all on function public.cancel_sale_stock_reversal(uuid) from public, anon;
grant execute on function public.cancel_sale_stock_reversal(uuid) to authenticated;


-- 9. Update create_sale (100% backward-compatible with v6):
--    - Adds Phase 2 per-sale-item material usage snapshot (`sale_item_material_usage`)
--    - Adds Phase 6 optional auto stock deduction (`sale_out`) ONLY when the sale location has
--      `stock_tracking_enabled = true AND auto_deduct_on_sale = true`.
--    - Zero behavior change for existing locations where stock tracking is OFF.
create or replace function public.create_sale(payload jsonb) returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_owner uuid := auth.uid();
  v_sale_id uuid;
  v_sale_item_id uuid;
  v_item jsonb;
  v_menu public.menus%rowtype;
  v_pack public.packaging_items%rowtype;
  v_rec record;
  v_product bigint := 0;
  v_food bigint := 0;
  v_default_pack bigint := 0;
  v_pack_cost bigint := 0;
  v_cogs bigint;
  v_pool bigint;
  v_discount bigint := coalesce((payload->>'discount_satang')::bigint, 0);
  v_delivery bigint := coalesce((payload->>'delivery_charged_satang')::bigint, 0);
  v_tip bigint := coalesce((payload->>'tip_satang')::bigint, 0);
  v_fee bigint := coalesce((payload->>'payment_fee_satang')::bigint, 0);
  v_payment bigint := coalesce((payload->>'payment_amount_satang')::bigint, 0);
  v_bps integer := coalesce((payload->>'pooled_ingredient_bps')::integer, 0);
  v_fulfillment text := coalesce(payload->>'fulfillment', 'pickup');
  v_has_packaging boolean := coalesce(jsonb_typeof(payload->'packaging') = 'array', false);
  v_has_custom boolean := coalesce(jsonb_typeof(payload->'custom_items') = 'array', false);
  v_net bigint;
  v_quantity integer;
  v_custom_price bigint;
  v_custom_cost bigint;
  v_custom_name text;
  v_item_count integer := 0;
  v_due bigint;
  v_status public.payment_status := coalesce((payload->>'payment_status')::public.payment_status, 'paid');
  v_packaging jsonb;
  v_field text;
  v_sold_at timestamptz := coalesce((payload->>'sold_at')::timestamptz, now());
  v_location_shop_id text;
  v_auto_deduct boolean := false;
  v_allow_negative boolean := true;
  v_stock_warnings jsonb := '[]'::jsonb;
  v_cur_qty numeric(16,4);
  v_usage_qty numeric(16,4);
  v_usage_cost bigint;
  v_yield_div numeric(12,4);
begin
  if v_owner is null then raise exception 'authentication required'; end if;
  if v_discount < 0 or v_delivery < 0 or v_tip < 0 or v_fee < 0 or v_payment < 0 then
    raise exception 'negative money is not allowed';
  end if;
  if v_bps < 0 or v_bps > 10000 then raise exception 'invalid pooled ingredient rate'; end if;
  if v_fulfillment not in ('pickup', 'delivery') then raise exception 'invalid fulfillment'; end if;

  foreach v_field in array array['discount_satang','delivery_charged_satang','tip_satang','payment_fee_satang','payment_amount_satang','pooled_ingredient_bps'] loop
    if payload ? v_field and coalesce(payload->>v_field, '') !~ '^[0-9]+$' then raise exception 'money must be whole satang'; end if;
  end loop;
  if payload ? 'packaging' and not v_has_packaging then raise exception 'invalid packaging array'; end if;
  if payload ? 'items' and jsonb_typeof(payload->'items') <> 'array' then raise exception 'invalid items array'; end if;
  if payload ? 'custom_items' and not v_has_custom then raise exception 'invalid custom items array'; end if;

  -- Determine sale location from notes prefix (matching sales.shop_scope_id)
  v_location_shop_id := coalesce(
    substring(coalesce(payload->>'notes', '') from '^\[s:([a-zA-Z0-9_-]{1,36})\]'),
    'default'
  );
  select (stock_tracking_enabled and auto_deduct_on_sale), allow_negative_sale_stock
  into v_auto_deduct, v_allow_negative
  from public.locations
  where owner_id = v_owner and shop_id = v_location_shop_id;
  v_auto_deduct := coalesce(v_auto_deduct, false);
  v_allow_negative := coalesce(v_allow_negative, true);

  -- 1. Process regular menu items
  if jsonb_typeof(payload->'items') = 'array' then
    for v_item in select * from jsonb_array_elements(payload->'items') loop
      if coalesce(v_item->>'quantity', '') !~ '^[0-9]+$' then raise exception 'quantity must be a whole number'; end if;
      v_quantity := (v_item->>'quantity')::integer;
      if v_quantity is null or v_quantity <= 0 then raise exception 'quantity must be positive'; end if;
      v_item_count := v_item_count + v_quantity;

      select * into v_menu from public.menus
        where id = (v_item->>'menu_id')::uuid and owner_id = v_owner and is_available = true for share;
      if not found then raise exception 'menu unavailable'; end if;

      v_pool := case when public.is_service_menu(v_menu.category, v_menu.name) then 0
        else round(v_menu.selling_price_satang::numeric * v_bps / 10000)::bigint end;
      v_product := v_product + v_menu.selling_price_satang * v_quantity;
      v_food := v_food + (greatest(0, v_menu.current_cost_satang - v_menu.packaging_cost_satang) + v_pool) * v_quantity;
      v_default_pack := v_default_pack + v_menu.packaging_cost_satang * v_quantity;
    end loop;
  end if;

  -- 2. Process custom quick items
  if v_has_custom then
    for v_item in select * from jsonb_array_elements(payload->'custom_items') loop
      if coalesce(v_item->>'quantity', '1') !~ '^[0-9]+$' then raise exception 'quantity must be a whole number'; end if;
      v_quantity := coalesce((v_item->>'quantity')::integer, 1);
      if v_quantity is null or v_quantity <= 0 then raise exception 'custom item quantity must be positive'; end if;
      v_item_count := v_item_count + v_quantity;

      if coalesce(v_item->>'price_satang', '0') !~ '^[0-9]+$' or coalesce(v_item->>'cost_satang', '0') !~ '^[0-9]+$' then
        raise exception 'custom money must be whole satang';
      end if;
      v_custom_price := coalesce((v_item->>'price_satang')::bigint, 0);
      v_custom_cost := coalesce((v_item->>'cost_satang')::bigint, 0);
      if v_custom_price < 0 or v_custom_cost < 0 then raise exception 'custom price and cost cannot be negative'; end if;

      v_product := v_product + v_custom_price * v_quantity;
      v_food := v_food + v_custom_cost * v_quantity;
    end loop;
  end if;

  if v_item_count = 0 and v_delivery = 0 and v_tip = 0 then
    raise exception 'at least one item or service fee is required';
  end if;

  -- 3. Resolve packaging
  if v_has_packaging then
    v_packaging := payload->'packaging';
  else
    select coalesce(jsonb_agg(jsonb_build_object('packaging_item_id', id, 'quantity', quantity)), '[]'::jsonb)
    into v_packaging from (
      select p.id, greatest(
        ceil(coalesce(sum(r.quantity * (j->>'quantity')::integer) filter (where trim(m.category) <> 'เพิ่มเติม'), 0)),
        ceil(coalesce(sum(r.quantity * (j->>'quantity')::integer) filter (where trim(m.category) = 'เพิ่มเติม'), 0))
      )::integer as quantity
      from jsonb_array_elements(coalesce(payload->'items', '[]'::jsonb)) j
      join public.menus m on m.id = (j->>'menu_id')::uuid and m.owner_id = v_owner
      join public.menu_recipe_items r on r.menu_id = m.id and r.owner_id = v_owner
      join public.packaging_items p on p.id = r.packaging_item_id and p.owner_id = v_owner and p.per_order and p.is_active
      where not public.is_service_menu(m.category, m.name)
      group by p.id
    ) defaults where quantity > 0;
  end if;
  for v_item in select * from jsonb_array_elements(v_packaging) loop
    if coalesce(v_item->>'quantity', '') !~ '^[0-9]+$' then raise exception 'packaging quantity must be a whole number'; end if;
    v_quantity := (v_item->>'quantity')::integer;
    continue when v_quantity = 0;
    select * into v_pack from public.packaging_items where id = (v_item->>'packaging_item_id')::uuid
      and owner_id = v_owner and is_active and per_order for share;
    if not found then raise exception 'packaging not found'; end if;
    v_pack_cost := v_pack_cost + round(v_pack.unit_cost_satang * v_quantity)::bigint;
  end loop;

  v_cogs := v_food + v_pack_cost;
  v_net := v_product - v_discount + v_delivery + v_tip - v_fee;
  if v_discount > v_product then raise exception 'ส่วนลดต้องไม่เกินยอดสินค้า'; end if;
  if v_net < 0 then raise exception 'ค่าธรรมเนียมต้องไม่เกินยอดรับ'; end if;
  v_due := v_product - v_discount + v_delivery + v_tip;
  if (v_status = 'paid' and v_payment <> v_due)
    or (v_status = 'partial' and (v_payment <= 0 or v_payment >= v_due))
    or (v_status = 'unpaid' and v_payment <> 0) or v_status = 'refunded' then
    raise exception 'ยอดรับเงินไม่ตรงกับสถานะชำระเงิน';
  end if;
  if (payload ? 'expected_net_revenue_satang' and (payload->>'expected_net_revenue_satang')::bigint <> v_net)
    or (payload ? 'expected_cogs_satang' and (payload->>'expected_cogs_satang')::bigint <> v_cogs) then
    raise exception 'ราคาหรือต้นทุนเปลี่ยนแล้ว กรุณารีเฟรชหน้าและตรวจยอดใหม่';
  end if;

  -- 4. Insert sales row
  insert into public.sales(
    owner_id, sold_at, status, payment_status, customer_name, notes, fulfillment,
    product_revenue_satang, discount_satang, delivery_charged_satang, tip_satang,
    payment_fee_satang, packaging_cost_satang, net_revenue_satang, cogs_satang, gross_profit_satang
  ) values (
    v_owner, v_sold_at, 'confirmed',
    v_status,
    payload->>'customer_name', payload->>'notes', v_fulfillment,
    v_product, v_discount, v_delivery, v_tip,
    v_fee, v_pack_cost, v_net, v_cogs, v_net - v_cogs
  ) returning id into v_sale_id;

  -- 5. Insert menu snapshot items + Phase 2 per-ingredient usage snapshots + optional Phase 6 auto stock deduction
  if jsonb_typeof(payload->'items') = 'array' then
    for v_item in select * from jsonb_array_elements(payload->'items') loop
      if coalesce(v_item->>'quantity', '') !~ '^[0-9]+$' then raise exception 'quantity must be a whole number'; end if;
      v_quantity := (v_item->>'quantity')::integer;
      select * into v_menu from public.menus where id = (v_item->>'menu_id')::uuid and owner_id = v_owner;
      v_pool := case when public.is_service_menu(v_menu.category, v_menu.name) then 0
        else round(v_menu.selling_price_satang::numeric * v_bps / 10000)::bigint end;

      insert into public.menu_cost_snapshots(owner_id, menu_id, ingredient_cost_satang, packaging_cost_satang, labor_cost_satang, overhead_cost_satang, total_cost_satang)
        values(v_owner, v_menu.id, greatest(0, v_menu.current_cost_satang - v_menu.packaging_cost_satang) + v_pool, v_menu.packaging_cost_satang, 0, 0, v_menu.current_cost_satang + v_pool);

      insert into public.sale_items(
        owner_id, sale_id, menu_id, menu_name_snapshot, menu_category_snapshot,
        quantity, unit_price_satang, ingredient_cost_satang, packaging_cost_satang, pooled_cost_satang,
        labor_cost_satang, overhead_cost_satang, unit_cost_satang, unit_profit_satang,
        line_revenue_satang, line_cost_satang
      ) values (
        v_owner, v_sale_id, v_menu.id, v_menu.name, v_menu.category,
        v_quantity, v_menu.selling_price_satang,
        greatest(0, v_menu.current_cost_satang - v_menu.packaging_cost_satang) + v_pool,
        v_menu.packaging_cost_satang, v_pool, 0, 0,
        v_menu.current_cost_satang + v_pool,
        v_menu.selling_price_satang - v_menu.current_cost_satang - v_pool,
        v_menu.selling_price_satang * v_quantity,
        (v_menu.current_cost_satang + v_pool) * v_quantity
      ) returning id into v_sale_item_id;

      -- Snapshot recipe ingredient usage at time of sale
      v_yield_div := greatest(coalesce(v_menu.recipe_yield, 1), 0.0001);
      for v_rec in
        select
          i.id as ingredient_id,
          regexp_replace(i.name, '^\[s:[a-zA-Z0-9_-]{1,36}\]', '') as clean_name,
          i.base_unit,
          coalesce(i.weighted_unit_cost_satang, 0) as unit_cost,
          sum(r.quantity) as total_recipe_qty
        from public.menu_recipe_items r
        join public.ingredients i on i.id = r.ingredient_id and i.owner_id = v_owner
        where r.menu_id = v_menu.id
          and r.owner_id = v_owner
          and r.ingredient_id is not null
          and i.costing <> 'pooled'
          and r.quantity > 0
        group by i.id, i.name, i.base_unit, i.weighted_unit_cost_satang
      loop
        v_usage_qty := round(((v_rec.total_recipe_qty / v_yield_div) * v_quantity)::numeric, 4);
        v_usage_cost := round((v_usage_qty * v_rec.unit_cost)::numeric)::bigint;

        insert into public.sale_item_material_usage(
          owner_id, sale_id, sale_item_id, menu_id, ingredient_id,
          ingredient_name_snapshot, quantity_base, base_unit_snapshot,
          unit_cost_satang_snapshot, total_cost_satang,
          recipe_yield_snapshot, recipe_calculated_at
        ) values (
          v_owner, v_sale_id, v_sale_item_id, v_menu.id, v_rec.ingredient_id,
          v_rec.clean_name, v_usage_qty, v_rec.base_unit,
          v_rec.unit_cost, v_usage_cost,
          v_yield_div, v_menu.cost_calculated_at
        ) on conflict (sale_item_id, ingredient_id) do nothing;

        if v_auto_deduct and v_usage_qty > 0 then
          select coalesce(quantity_base, 0) into v_cur_qty
          from public.stock_balances
          where owner_id = v_owner and location_shop_id = v_location_shop_id
            and item_type = 'ingredient' and item_id = v_rec.ingredient_id;
          v_cur_qty := coalesce(v_cur_qty, 0);

          if v_cur_qty < v_usage_qty then
            if not v_allow_negative then
              raise exception 'สต็อก “%” ไม่เพียงพอ (คงเหลือ % %, ต้องการ % %)',
                v_rec.clean_name, v_cur_qty, v_rec.base_unit, v_usage_qty, v_rec.base_unit using errcode = '23514';
            end if;
            v_stock_warnings := v_stock_warnings || jsonb_build_object(
              'item_name', v_rec.clean_name, 'available', v_cur_qty, 'required', v_usage_qty, 'unit', v_rec.base_unit
            );
          end if;

          perform public.apply_stock_movement(
            p_location_shop_id := v_location_shop_id,
            p_ingredient_id := v_rec.ingredient_id,
            p_packaging_item_id := null,
            p_movement_type := 'sale_out',
            p_quantity_base := -v_usage_qty,
            p_unit_cost_satang := null,
            p_reference_type := 'sale',
            p_reference_id := v_sale_id,
            p_reference_line_id := v_sale_item_id,
            p_occurred_at := v_sold_at,
            p_reason := 'ตัดสต็อกตามบิลขาย',
            p_idempotency_key := 'sale_out:' || v_sale_id::text || ':ing:' || v_sale_item_id::text || ':' || v_rec.ingredient_id::text
          );
        end if;
      end loop;
    end loop;
  end if;

  -- 6. Insert custom quick items
  if v_has_custom then
    for v_item in select * from jsonb_array_elements(payload->'custom_items') loop
      if coalesce(v_item->>'quantity', '1') !~ '^[0-9]+$' then raise exception 'quantity must be a whole number'; end if;
      v_quantity := coalesce((v_item->>'quantity')::integer, 1);
      if coalesce(v_item->>'price_satang', '0') !~ '^[0-9]+$' or coalesce(v_item->>'cost_satang', '0') !~ '^[0-9]+$' then
        raise exception 'custom money must be whole satang';
      end if;
      v_custom_price := coalesce((v_item->>'price_satang')::bigint, 0);
      v_custom_cost := coalesce((v_item->>'cost_satang')::bigint, 0);
      v_custom_name := coalesce(v_item->>'name', 'รายการพิเศษ');

      insert into public.sale_items(
        owner_id, sale_id, menu_id, menu_name_snapshot, menu_category_snapshot,
        quantity, unit_price_satang, ingredient_cost_satang, packaging_cost_satang,
        labor_cost_satang, overhead_cost_satang, unit_cost_satang, unit_profit_satang,
        line_revenue_satang, line_cost_satang
      ) values (
        v_owner, v_sale_id, null, v_custom_name, 'พิเศษ',
        v_quantity, v_custom_price,
        v_custom_cost, 0, 0, 0,
        v_custom_cost,
        v_custom_price - v_custom_cost,
        v_custom_price * v_quantity,
        v_custom_cost * v_quantity
      );
    end loop;
  end if;

  -- 7. Insert packaging tracking + optional auto stock deduction from actual packaging handed out
  if jsonb_array_length(v_packaging) > 0 then
    for v_item in select * from jsonb_array_elements(v_packaging) loop
      if coalesce(v_item->>'quantity', '') !~ '^[0-9]+$' then raise exception 'packaging quantity must be a whole number'; end if;
      v_quantity := (v_item->>'quantity')::integer;
      continue when v_quantity = 0;
      select * into v_pack from public.packaging_items where id = (v_item->>'packaging_item_id')::uuid and owner_id = v_owner;
      insert into public.sale_packaging(owner_id, sale_id, packaging_item_id, name_snapshot, quantity, unit_cost_satang, line_cost_satang)
        values(v_owner, v_sale_id, v_pack.id, v_pack.name, v_quantity, v_pack.unit_cost_satang, round(v_pack.unit_cost_satang * v_quantity)::bigint);

      if v_auto_deduct then
        select coalesce(quantity_base, 0) into v_cur_qty
        from public.stock_balances
        where owner_id = v_owner and location_shop_id = v_location_shop_id
          and item_type = 'packaging' and item_id = v_pack.id;
        v_cur_qty := coalesce(v_cur_qty, 0);

        if v_cur_qty < v_quantity then
          if not v_allow_negative then
            raise exception 'สต็อกบรรจุภัณฑ์ “%” ไม่เพียงพอ (คงเหลือ % %, ต้องการ % %)',
              regexp_replace(v_pack.name, '^\[s:[a-zA-Z0-9_-]{1,36}\]', ''), v_cur_qty, v_pack.unit, v_quantity, v_pack.unit using errcode = '23514';
          end if;
          v_stock_warnings := v_stock_warnings || jsonb_build_object(
            'item_name', regexp_replace(v_pack.name, '^\[s:[a-zA-Z0-9_-]{1,36}\]', ''), 'available', v_cur_qty, 'required', v_quantity, 'unit', v_pack.unit
          );
        end if;

        perform public.apply_stock_movement(
          p_location_shop_id := v_location_shop_id,
          p_ingredient_id := null,
          p_packaging_item_id := v_pack.id,
          p_movement_type := 'sale_out',
          p_quantity_base := -v_quantity::numeric,
          p_unit_cost_satang := null,
          p_reference_type := 'sale',
          p_reference_id := v_sale_id,
          p_occurred_at := v_sold_at,
          p_reason := 'ตัดบรรจุภัณฑ์ตามบิลขาย',
          p_idempotency_key := 'sale_out:' || v_sale_id::text || ':pack:' || v_pack.id::text
        );
      end if;
    end loop;
  end if;

  -- 8. Payment & slip
  if v_payment > 0 then
    insert into public.payments(owner_id, sale_id, method, amount_satang, paid_at, reference_number)
      values(v_owner, v_sale_id, coalesce((payload->>'payment_method')::public.payment_method, 'cash'), v_payment, now(), payload->>'reference_number');
  end if;

  if payload ? 'slip' then
    insert into public.slip_uploads(owner_id, sale_id, storage_path, mime_type, size_bytes, file_hash_sha256, ocr_status)
      values(v_owner, v_sale_id, payload#>>'{slip,storage_path}', payload#>>'{slip,mime_type}', (payload#>>'{slip,size_bytes}')::bigint, payload#>>'{slip,file_hash_sha256}', 'pending');
  end if;

  insert into public.audit_logs(owner_id, entity_type, entity_id, action, new_data)
    values(v_owner, 'sale', v_sale_id, 'created', jsonb_build_object('net_revenue_satang', v_net, 'cogs_satang', v_cogs, 'packaging_cost_satang', v_pack_cost, 'tip_satang', v_tip, 'pooled_ingredient_bps', v_bps));

  return jsonb_build_object(
    'sale_id', v_sale_id,
    'product_revenue_satang', v_product,
    'net_revenue_satang', v_net,
    'cogs_satang', v_cogs,
    'tip_satang', v_tip,
    'packaging_cost_satang', v_pack_cost,
    'gross_profit_satang', v_net - v_cogs,
    'stock_warnings', v_stock_warnings
  );
end $$;

revoke all on function public.create_sale(jsonb) from public, anon;
grant execute on function public.create_sale(jsonb) to authenticated;

-- 10. Preserve custom sale items (menu_id IS NULL) in enforce_sale_item_shop_scope
--     while continuing to enforce strict owner & shop-scope matching on menu-backed items.
create or replace function public.enforce_sale_item_shop_scope()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_sale_owner uuid;
  v_sale_notes text;
  v_menu_owner uuid;
  v_menu_name text;
  v_sale_shop text;
  v_menu_shop text;
begin
  select owner_id, notes into v_sale_owner, v_sale_notes
  from public.sales where id = new.sale_id;

  if v_sale_owner is null or new.owner_id <> v_sale_owner then
    raise exception 'sale item owner mismatch' using errcode = '23514';
  end if;

  -- Custom sale items have menu_id IS NULL; owner check above is sufficient.
  if new.menu_id is null then
    return new;
  end if;

  select owner_id, name into v_menu_owner, v_menu_name
  from public.menus where id = new.menu_id;

  if v_menu_owner is null or new.owner_id <> v_menu_owner then
    raise exception 'sale item owner mismatch' using errcode = '23514';
  end if;

  v_sale_shop := coalesce(substring(coalesce(v_sale_notes, '') from '^\[s:([a-zA-Z0-9_-]{1,36})\]'), 'default');
  v_menu_shop := coalesce(substring(coalesce(v_menu_name, '') from '^\[s:([a-zA-Z0-9_-]{1,36})\]'), 'default');
  if v_sale_shop <> v_menu_shop then
    raise exception 'sale and menu belong to different shops' using errcode = '23514';
  end if;
  return new;
end;
$$;

notify pgrst, 'reload schema';
