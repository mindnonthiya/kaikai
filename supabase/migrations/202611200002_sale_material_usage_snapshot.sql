-- Phase 2: Per-sale-item material usage snapshot so future recipe edits never alter historical usage.
-- Additive, idempotent, backward-compatible. Does NOT fabricate snapshots for historical sales.

create table if not exists public.sale_item_material_usage (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  sale_id uuid not null references public.sales(id) on delete cascade,
  sale_item_id uuid not null references public.sale_items(id) on delete cascade,
  menu_id uuid references public.menus(id) on delete set null,
  ingredient_id uuid references public.ingredients(id) on delete set null,
  ingredient_name_snapshot text not null,
  quantity_base numeric(16,4) not null check (quantity_base >= 0),
  base_unit_snapshot text not null,
  unit_cost_satang_snapshot numeric(18,6) not null default 0 check (unit_cost_satang_snapshot >= 0),
  total_cost_satang bigint not null default 0 check (total_cost_satang >= 0),
  recipe_yield_snapshot numeric(12,4) not null default 1 check (recipe_yield_snapshot > 0),
  recipe_calculated_at timestamptz,
  created_at timestamptz not null default now(),
  unique (sale_item_id, ingredient_id)
);

create index if not exists sale_item_material_usage_owner_sale_idx
  on public.sale_item_material_usage(owner_id, sale_id);
create index if not exists sale_item_material_usage_owner_ing_date_idx
  on public.sale_item_material_usage(owner_id, ingredient_id, created_at desc);
create index if not exists sale_item_material_usage_owner_item_idx
  on public.sale_item_material_usage(owner_id, sale_item_id);

alter table public.sale_item_material_usage enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sale_item_material_usage' and policyname = 'owner_select'
  ) then
    create policy "owner_select" on public.sale_item_material_usage
      for select to authenticated using ((select auth.uid()) = owner_id);
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sale_item_material_usage' and policyname = 'owner_insert'
  ) then
    create policy "owner_insert" on public.sale_item_material_usage
      for insert to authenticated with check ((select auth.uid()) = owner_id);
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sale_item_material_usage' and policyname = 'owner_update'
  ) then
    create policy "owner_update" on public.sale_item_material_usage
      for update to authenticated
      using ((select auth.uid()) = owner_id)
      with check ((select auth.uid()) = owner_id);
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'sale_item_material_usage' and policyname = 'owner_delete'
  ) then
    create policy "owner_delete" on public.sale_item_material_usage
      for delete to authenticated using ((select auth.uid()) = owner_id);
  end if;
end $$;

grant select, insert, update, delete on public.sale_item_material_usage to authenticated;

notify pgrst, 'reload schema';
