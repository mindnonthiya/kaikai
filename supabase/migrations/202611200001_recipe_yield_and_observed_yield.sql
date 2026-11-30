-- Phase 1: Recipe batch yield as source of truth + non-destructive observed yield suggestions.
-- Additive, idempotent, backward-compatible. Never drops or mutates historical sales/expenses.

-- 1. Ensure menus.recipe_yield exists and has positive constraint
alter table public.menus
  add column if not exists recipe_yield numeric(12,4) not null default 1;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'menus_recipe_yield_check'
      and conrelid = 'public.menus'::regclass
  ) then
    alter table public.menus
      add constraint menus_recipe_yield_check check (recipe_yield > 0);
  end if;
end $$;

-- 2. Idempotently backfill menus.recipe_yield from legacy settings.menu_yields
--    ONLY where menus.recipe_yield is still the default (1) and legacy value is valid (> 0).
--    Never overwrites menus that already have a non-default recipe_yield.
update public.menus m
set recipe_yield = (s.value ->> m.id::text)::numeric(12,4)
from public.settings s
where s.owner_id = m.owner_id
  and s.key = 'menu_yields'
  and s.value ? m.id::text
  and (s.value ->> m.id::text) ~ '^[0-9]+(\.[0-9]{1,4})?$'
  and (s.value ->> m.id::text)::numeric > 0
  and m.recipe_yield = 1
  and (s.value ->> m.id::text)::numeric <> 1;

-- 3. Add non-destructive observed yield suggestion columns on ingredients
--    So sales-based observations NEVER silently overwrite units_per_purchase_unit.
alter table public.ingredients
  add column if not exists observed_yield_per_purchase_unit numeric(16,4),
  add column if not exists observed_yield_updated_at timestamptz;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'ingredients_observed_yield_check'
      and conrelid = 'public.ingredients'::regclass
  ) then
    alter table public.ingredients
      add constraint ingredients_observed_yield_check
      check (observed_yield_per_purchase_unit is null or observed_yield_per_purchase_unit > 0);
  end if;
end $$;

notify pgrst, 'reload schema';
