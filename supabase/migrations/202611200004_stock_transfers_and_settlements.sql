-- Phases 4 & 5: Inter-Location Stock Transfers & Separated Financial Settlements.
-- Additive, idempotent, backward-compatible.
-- Internal stock transfers are NEVER recorded as regular sales revenue or operating/bank expenses.

create table if not exists public.stock_transfers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  transfer_number bigint generated always as identity,
  from_shop_id text not null check (from_shop_id = 'default' or from_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  to_shop_id text not null check (to_shop_id = 'default' or to_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  mode text not null default 'standard' check (mode in ('standard', 'quick', 'return')),
  status text not null default 'draft' check (
    status in (
      'draft',
      'requested',
      'approved',
      'partially_dispatched',
      'dispatched',
      'partially_received',
      'received',
      'rejected',
      'cancelled'
    )
  ),
  transfer_type text not null default 'internal' check (transfer_type in ('internal', 'external')),
  settlement_mode text not null default 'none' check (settlement_mode in ('none', 'pending', 'transfer', 'cash')),
  settlement_status text not null default 'not_required' check (
    settlement_status in ('not_required', 'unsettled', 'partially_settled', 'settled')
  ),
  carrying_cost_total_satang bigint not null default 0 check (carrying_cost_total_satang >= 0),
  charge_total_satang bigint not null default 0 check (charge_total_satang >= 0),
  paid_amount_satang bigint not null default 0 check (paid_amount_satang >= 0),
  paid_at timestamptz,
  receipt_path text,
  reference_number text,
  notes text,
  idempotency_key text,
  requested_at timestamptz,
  approved_at timestamptz,
  dispatched_at timestamptz,
  received_at timestamptz,
  cancelled_at timestamptz,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (from_shop_id <> to_shop_id)
);

create index if not exists stock_transfers_owner_from_idx
  on public.stock_transfers(owner_id, from_shop_id, status, created_at desc);
create index if not exists stock_transfers_owner_to_idx
  on public.stock_transfers(owner_id, to_shop_id, status, created_at desc);
create index if not exists stock_transfers_owner_date_idx
  on public.stock_transfers(owner_id, created_at desc);
create unique index if not exists stock_transfers_owner_idempotency_uidx
  on public.stock_transfers(owner_id, idempotency_key)
  where idempotency_key is not null;

create table if not exists public.stock_transfer_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  transfer_id uuid not null references public.stock_transfers(id) on delete cascade,
  ingredient_id uuid references public.ingredients(id) on delete restrict,
  packaging_item_id uuid references public.packaging_items(id) on delete restrict,
  item_name_snapshot text not null,
  base_unit_snapshot text not null,
  requested_quantity_base numeric(16,4) not null check (requested_quantity_base > 0),
  dispatched_quantity_base numeric(16,4) not null default 0 check (dispatched_quantity_base >= 0),
  received_quantity_base numeric(16,4) not null default 0 check (received_quantity_base >= 0),
  returned_quantity_base numeric(16,4) not null default 0 check (returned_quantity_base >= 0),
  carrying_unit_cost_satang numeric(18,6) not null default 0 check (carrying_unit_cost_satang >= 0),
  charge_unit_cost_satang numeric(18,6) not null default 0 check (charge_unit_cost_satang >= 0),
  carrying_total_satang bigint not null default 0 check (carrying_total_satang >= 0),
  charge_total_satang bigint not null default 0 check (charge_total_satang >= 0),
  notes text,
  created_at timestamptz not null default now(),
  check ((ingredient_id is not null)::integer + (packaging_item_id is not null)::integer = 1),
  check (received_quantity_base <= dispatched_quantity_base),
  check (returned_quantity_base <= received_quantity_base)
);

create index if not exists stock_transfer_items_transfer_idx
  on public.stock_transfer_items(transfer_id);
create index if not exists stock_transfer_items_owner_ing_idx
  on public.stock_transfer_items(owner_id, ingredient_id) where ingredient_id is not null;
create index if not exists stock_transfer_items_owner_pack_idx
  on public.stock_transfer_items(owner_id, packaging_item_id) where packaging_item_id is not null;

-- Financial settlement records for actual money movement between locations
-- (Distinct from food revenue and operating expenses; visible in bank-check only when method = 'transfer')
create table if not exists public.stock_transfer_settlements (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  transfer_id uuid not null references public.stock_transfers(id) on delete cascade,
  payer_shop_id text not null check (payer_shop_id = 'default' or payer_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  receiver_shop_id text not null check (receiver_shop_id = 'default' or receiver_shop_id ~ '^[a-zA-Z0-9_-]{2,36}$'),
  method text not null check (method in ('transfer', 'cash')),
  amount_satang bigint not null check (amount_satang > 0),
  paid_at timestamptz not null default now(),
  receipt_path text,
  reference_number text,
  notes text,
  idempotency_key text,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  check (payer_shop_id <> receiver_shop_id)
);

create index if not exists stock_transfer_settlements_owner_date_idx
  on public.stock_transfer_settlements(owner_id, paid_at desc);
create index if not exists stock_transfer_settlements_transfer_idx
  on public.stock_transfer_settlements(transfer_id);
create unique index if not exists stock_transfer_settlements_idempotency_uidx
  on public.stock_transfer_settlements(owner_id, idempotency_key)
  where idempotency_key is not null;

-- Enable RLS
do $$
declare
  t text;
begin
  foreach t in array array['stock_transfers', 'stock_transfer_items', 'stock_transfer_settlements'] loop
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
  public.stock_transfers,
  public.stock_transfer_items,
  public.stock_transfer_settlements
  to authenticated;

do $$
declare
  v_seq text := pg_get_serial_sequence('public.stock_transfers', 'transfer_number');
begin
  if v_seq is not null then
    execute format('grant usage, select on sequence %s to authenticated', v_seq);
  end if;
end $$;

notify pgrst, 'reload schema';
