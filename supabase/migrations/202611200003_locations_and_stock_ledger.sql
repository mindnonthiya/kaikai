-- Phase 3: Additive Locations table (compatible with settings.shops_registry) + Per-Location Immutable Stock Ledger & Balances.
-- Additive, idempotent, backward-compatible.
-- All stock features default to OFF for existing locations. Zero movements are generated from historical purchases.

-- 1. Locations (explicit separation of Stock Location vs Catalog Owner vs Capabilities)
create table if not exists public.locations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  shop_id text not null check (shop_id = 'default' or shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  name text not null,
  unit_label text not null default 'ชิ้น',
  catalog_shop_id text not null default 'default',
  can_sell boolean not null default true,
  can_store_stock boolean not null default true,
  can_purchase boolean not null default true,
  can_supply_others boolean not null default false,
  can_produce boolean not null default false,
  stock_tracking_enabled boolean not null default false,
  auto_deduct_on_sale boolean not null default false,
  allow_negative_sale_stock boolean not null default true,
  transfer_dispatch_policy text not null default 'warn' check (transfer_dispatch_policy in ('warn', 'block', 'allow')),
  stock_activated_at timestamptz,
  preset_key text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, shop_id)
);

create index if not exists locations_owner_idx on public.locations(owner_id);
create index if not exists locations_owner_catalog_idx on public.locations(owner_id, catalog_shop_id);

-- Idempotent backfill of existing locations from profiles & settings.shops_registry
-- Keeps stock_tracking_enabled = false and auto_deduct_on_sale = false for all legacy shops.
create or replace function public.backfill_locations_from_registry() returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- Primary/default location per existing profile
  insert into public.locations(
    owner_id, shop_id, name, unit_label, catalog_shop_id,
    can_sell, can_store_stock, can_purchase, can_supply_others, can_produce,
    stock_tracking_enabled, auto_deduct_on_sale, allow_negative_sale_stock, transfer_dispatch_policy
  )
  select
    p.id,
    'default',
    coalesce(nullif(trim(ps.value ->> 'shop_name'), ''), nullif(trim(p.shop_name), ''), 'สถานที่ 1'),
    coalesce(nullif(trim(ss.value ->> 'unit_label'), ''), 'ชิ้น'),
    'default',
    true, true, true, false, false,
    false, false, true, 'warn'
  from public.profiles p
  left join public.settings ps on ps.owner_id = p.id and ps.key = 'profile'
  left join public.settings ss on ss.owner_id = p.id and ss.key = 'sales'
  on conflict (owner_id, shop_id) do nothing;

  -- Secondary locations from settings.shops_registry
  insert into public.locations(
    owner_id, shop_id, name, unit_label, catalog_shop_id,
    can_sell, can_store_stock, can_purchase, can_supply_others, can_produce,
    stock_tracking_enabled, auto_deduct_on_sale, allow_negative_sale_stock, transfer_dispatch_policy
  )
  select
    s.owner_id,
    trim(entry ->> 'id'),
    coalesce(
      nullif(trim(entry ->> 'shopName'), ''),
      nullif(trim(entry ->> 'shop_name'), ''),
      'สถานที่เพิ่มเติม'
    ),
    coalesce(
      nullif(trim(entry ->> 'unitLabel'), ''),
      nullif(trim(entry ->> 'unit_label'), ''),
      'ชิ้น'
    ),
    coalesce(
      nullif(trim(entry ->> 'sharedIngredientsFromShopId'), ''),
      nullif(trim(entry ->> 'shared_ingredients_from_shop_id'), ''),
      trim(entry ->> 'id')
    ),
    true, true, true, false, false,
    false, false, true, 'warn'
  from public.settings s
  cross join lateral jsonb_array_elements(coalesce(s.value -> 'shops', '[]'::jsonb)) entry
  where s.key = 'shops_registry'
    and trim(coalesce(entry ->> 'id', '')) ~ '^[a-zA-Z0-9_-]{2,36}$'
    and trim(coalesce(entry ->> 'id', '')) <> 'default'
  on conflict (owner_id, shop_id) do nothing;
end;
$$;

select public.backfill_locations_from_registry();
revoke execute on function public.backfill_locations_from_registry() from public, anon, authenticated;

-- 2. Immutable Stock Movements Ledger
create table if not exists public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  location_shop_id text not null check (location_shop_id = 'default' or location_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  ingredient_id uuid references public.ingredients(id) on delete restrict,
  packaging_item_id uuid references public.packaging_items(id) on delete restrict,
  item_type text generated always as (
    case when ingredient_id is not null then 'ingredient' else 'packaging' end
  ) stored,
  item_id uuid generated always as (
    coalesce(ingredient_id, packaging_item_id)
  ) stored,
  movement_type text not null check (
    movement_type in (
      'purchase_in',
      'transfer_out',
      'transfer_in',
      'transfer_in_transit',
      'sale_out',
      'sale_cancel_in',
      'production_consume',
      'production_output',
      'waste_out',
      'return_out',
      'return_in',
      'count_adjustment',
      'opening_balance',
      'reversal'
    )
  ),
  quantity_base numeric(16,4) not null,
  unit_cost_satang numeric(18,6) not null default 0 check (unit_cost_satang >= 0),
  inventory_value_satang bigint not null default 0,
  reference_type text not null,
  reference_id uuid,
  reference_line_id uuid,
  occurred_at timestamptz not null default now(),
  created_by uuid not null default auth.uid(),
  reversal_of_id uuid references public.stock_movements(id) on delete restrict,
  reason text,
  notes text,
  idempotency_key text,
  created_at timestamptz not null default now(),
  check ((ingredient_id is not null)::integer + (packaging_item_id is not null)::integer = 1)
);

create index if not exists stock_movements_owner_loc_item_date_idx
  on public.stock_movements(owner_id, location_shop_id, item_type, item_id, occurred_at desc);
create index if not exists stock_movements_owner_ref_idx
  on public.stock_movements(owner_id, reference_type, reference_id);
create index if not exists stock_movements_owner_occurred_idx
  on public.stock_movements(owner_id, occurred_at desc);
create unique index if not exists stock_movements_owner_idempotency_uidx
  on public.stock_movements(owner_id, idempotency_key)
  where idempotency_key is not null;
create unique index if not exists stock_movements_owner_reversal_uidx
  on public.stock_movements(owner_id, reversal_of_id)
  where reversal_of_id is not null;

-- Enforce ledger immutability: confirmed movements cannot be modified or deleted (use reversal instead)
create or replace function public.prevent_stock_movement_mutation() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  raise exception 'stock_movements rows are immutable; create a reversal movement instead'
    using errcode = '42501';
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgname = 'trg_stock_movements_immutable'
      and tgrelid = 'public.stock_movements'::regclass
  ) then
    create trigger trg_stock_movements_immutable
      before update or delete on public.stock_movements
      for each row execute function public.prevent_stock_movement_mutation();
  end if;
end $$;

-- 3. Materialized Per-Location Stock Balances (updated atomically with movements; rebuildable from ledger)
create table if not exists public.stock_balances (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  location_shop_id text not null check (location_shop_id = 'default' or location_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  item_type text not null check (item_type in ('ingredient', 'packaging')),
  item_id uuid not null,
  quantity_base numeric(16,4) not null default 0,
  in_transit_quantity_base numeric(16,4) not null default 0 check (in_transit_quantity_base >= 0),
  inventory_value_satang bigint not null default 0,
  average_unit_cost_satang numeric(18,6) not null default 0 check (average_unit_cost_satang >= 0),
  version bigint not null default 1,
  last_counted_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (owner_id, location_shop_id, item_type, item_id)
);

create index if not exists stock_balances_owner_loc_idx
  on public.stock_balances(owner_id, location_shop_id, item_type, item_id);

-- 4. Stock Counts (supports verified/observed actual usage calculations)
create table if not exists public.stock_counts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  location_shop_id text not null check (location_shop_id = 'default' or location_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  count_type text not null default 'periodic' check (count_type in ('opening', 'periodic', 'closing')),
  counted_at timestamptz not null default now(),
  notes text,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists public.stock_count_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  stock_count_id uuid not null references public.stock_counts(id) on delete cascade,
  ingredient_id uuid references public.ingredients(id) on delete restrict,
  packaging_item_id uuid references public.packaging_items(id) on delete restrict,
  system_quantity_base numeric(16,4) not null default 0,
  counted_quantity_base numeric(16,4) not null default 0,
  variance_quantity_base numeric(16,4) not null default 0,
  movement_id uuid references public.stock_movements(id) on delete restrict,
  reason text,
  created_at timestamptz not null default now(),
  check ((ingredient_id is not null)::integer + (packaging_item_id is not null)::integer = 1)
);

create index if not exists stock_counts_owner_loc_date_idx
  on public.stock_counts(owner_id, location_shop_id, counted_at desc);
create index if not exists stock_count_items_count_idx
  on public.stock_count_items(stock_count_id);

-- 5. Enable RLS on all new tables
do $$
declare
  t text;
begin
  foreach t in array array['locations', 'stock_movements', 'stock_balances', 'stock_counts', 'stock_count_items'] loop
    execute format('alter table public.%I enable row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'owner_select') then
      execute format('create policy "owner_select" on public.%I for select to authenticated using ((select auth.uid()) = owner_id)', t);
    end if;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'owner_insert') then
      execute format('create policy "owner_insert" on public.%I for insert to authenticated with check ((select auth.uid()) = owner_id)', t);
    end if;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'owner_update') then
      execute format('create policy "owner_update" on public.%I for update to authenticated using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id)', t);
    end if;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'owner_delete') then
      execute format('create policy "owner_delete" on public.%I for delete to authenticated using ((select auth.uid()) = owner_id)', t);
    end if;
  end loop;
end $$;

grant select, insert, update, delete on
  public.locations,
  public.stock_balances,
  public.stock_counts,
  public.stock_count_items
  to authenticated;

-- stock_movements is append-only (enforced by both privileges and trg_stock_movements_immutable)
grant select, insert on public.stock_movements to authenticated;

notify pgrst, 'reload schema';
