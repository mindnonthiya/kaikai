-- Pre-migration realistic legacy data seeded BEFORE migrations 202611200001..202611200005.
-- Used to prove zero data loss, zero mutation of historical revenue/COGS/profit/expenses/purchases,
-- safe backfill of menus.recipe_yield and locations (with stock flags OFF), and zero fabricated movements.

do $$
declare
  v_owner_a uuid := '11111111-1111-1111-1111-111111111111';
  v_owner_b uuid := '22222222-2222-2222-2222-222222222222';
  v_ing_legacy uuid := '10000000-0000-4000-8000-100000000001';
  v_menu_backfill uuid := '10000000-0000-4000-8000-200000000001';
  v_menu_explicit uuid := '10000000-0000-4000-8000-200000000002';
begin
  insert into auth.users(id) values (v_owner_a), (v_owner_b);

  perform set_config('request.jwt.claim.sub', v_owner_a::text, true);
  perform set_config('role', 'authenticated', true);

  insert into public.settings(owner_id, key, value) values
    (v_owner_a, 'profile', jsonb_build_object('shop_name', 'สถานที่หลักเดิม')),
    (v_owner_a, 'sales', jsonb_build_object('unit_label', 'จาน')),
    (v_owner_a, 'shops_registry', jsonb_build_object(
      'activeShopId', 'default',
      'shops', jsonb_build_array(
        jsonb_build_object(
          'id', 'shop_b',
          'shopName', 'สาขาเดิม B',
          'unitLabel', 'กล่อง',
          'sharedIngredientsFromShopId', 'default'
        )
      )
    )),
    (v_owner_a, 'menu_yields', jsonb_build_object(
      v_menu_backfill::text, 25,
      v_menu_explicit::text, 99
    ));

  insert into public.ingredients(
    id, owner_id, name, category, costing, base_unit, purchase_unit,
    units_per_purchase_unit, price_per_purchase_unit_satang, weighted_unit_cost_satang
  ) values (
    v_ing_legacy, v_owner_a, 'วัตถุดิบเดิม', 'ระบุในสูตร', 'per_unit', 'กรัม', 'กก.', 1000, 10000, 10
  );

  -- Historical purchase that MUST NOT be converted into opening stock automatically
  insert into public.ingredient_purchases(
    owner_id, ingredient_id, price_satang, purchased_quantity, usable_quantity, purchase_unit, vendor
  ) values (
    v_owner_a, v_ing_legacy, 50000, 5, 5000, 'กก.', 'ผู้ขายเดิม'
  );

  insert into public.menus(
    id, owner_id, name, category, selling_price_satang, current_cost_satang, packaging_cost_satang, recipe_yield, is_available
  ) values
    (v_menu_backfill, v_owner_a, 'เมนูเดิมรอ backfill', 'เมนูหลัก', 6500, 2000, 0, 1, true),
    (v_menu_explicit, v_owner_a, 'เมนูเดิมระบุ yield แล้ว', 'เมนูหลัก', 7500, 2500, 0, 12, true);

  insert into public.menu_recipe_items(owner_id, menu_id, ingredient_id, quantity) values
    (v_owner_a, v_menu_backfill, v_ing_legacy, 500),
    (v_owner_a, v_menu_explicit, v_ing_legacy, 600);

  insert into public.expenses(owner_id, category, kind, amount_satang, description, payment_method)
  values (v_owner_a, 'ค่าวัตถุดิบ', 'direct', 50000, 'ซื้อของเดิมก่อน migrate', 'transfer');

  -- Historical sale created using pre-migration create_sale
  perform public.create_sale(jsonb_build_object(
    'items', jsonb_build_array(jsonb_build_object('menu_id', v_menu_backfill, 'quantity', 3)),
    'packaging', '[]'::jsonb,
    'payment_amount_satang', 19500,
    'payment_status', 'paid',
    'payment_method', 'transfer'
  ));
end $$;
