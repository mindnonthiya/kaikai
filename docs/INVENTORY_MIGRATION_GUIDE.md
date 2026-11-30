# Inventory, Recipe Yield, Snapshots & Inter-Location Transfers

## Migrations (Additive, Idempotent, Backward-Compatible)

Install these 5 migrations in order on a staging/local database first (never run against production without backup and verification):

1. `supabase/migrations/202611200001_recipe_yield_and_observed_yield.sql`
   - Ensures `menus.recipe_yield` exists (> 0) and idempotently backfills from `settings.menu_yields` only where `recipe_yield = 1`.
   - Adds `ingredients.observed_yield_per_purchase_unit` & `observed_yield_updated_at` so sales-based yield observations never overwrite `units_per_purchase_unit` automatically.
2. `supabase/migrations/202611200002_sale_material_usage_snapshot.sql`
   - Adds `sale_item_material_usage` with RLS and unique `(sale_item_id, ingredient_id)` so future recipe changes never mutate historical material usage.
   - Does not fabricate snapshots for historical sales.
3. `supabase/migrations/202611200003_locations_and_stock_ledger.sql`
   - Adds `locations` (dual-read compatible with `settings.shops_registry`), immutable `stock_movements` ledger (with immutability trigger preventing `UPDATE`/`DELETE`), materialized `stock_balances`, and `stock_counts`/`stock_count_items`.
   - Backfills existing shops with `stock_tracking_enabled = false` and `auto_deduct_on_sale = false`. Zero stock movements are created from historical purchases.
4. `supabase/migrations/202611200004_stock_transfers_and_settlements.sql`
   - Adds `stock_transfers`, `stock_transfer_items`, and `stock_transfer_settlements` with full RLS.
   - Keeps internal stock transfers completely separate from regular `sales` revenue, `expenses`, and `bank-check`.
5. `supabase/migrations/202611200005_stock_rpcs_and_sale_integration.sql`
   - Adds atomic RLS-safe RPCs (`apply_stock_movement`, `rebuild_stock_balances`, `reverse_stock_movement`, `record_purchase_stock_in`, `record_stock_adjustment`, `create_stock_transfer`, `transition_stock_transfer`, `cancel_sale_stock_reversal`) and extends `create_sale` backward-compatibly with material snapshots + optional stock deduction when `auto_deduct_on_sale = true`.

## Verification

- Application checks: `npm run typecheck`, `npm test`, `npm run lint`, `npm run build`.
- Isolated PostgreSQL 16 verification (requires Docker Desktop running) — runs 3 suites in a disposable container (empty DB + idempotent double run, legacy-seeded DB preservation/backfill/ledger/transfers/immutability/9-table RLS, and full `order-costing.sql` backward compatibility):
  ```powershell
  powershell -NoProfile -File scripts/test-inventory-db.ps1
  ```
- Existing costing DB check:
  ```powershell
  powershell -NoProfile -File scripts/test-costing-db.ps1
  ```

## Enabling Features Per Location

1. Open **ตั้งค่า** (`/settings#inventory-settings`).
2. Enable **เปิดติดตามจำนวนคงเหลือ (สต็อก)** and save (multi-location transfer options appear automatically when the account has more than 1 location).
3. Open **สต็อก** (`/inventory`) and set explicit **ตั้งยอดเริ่มต้น** (single item or **ตั้งยอดเริ่มต้นหลายรายการ / นับสต็อกหลายรายการ** batch table) — historical purchases are never auto-summed into stock.
4. For multi-location setups, open **โอนสินค้า** (`/transfers`) to use **โอนด่วน** or standard **ขอเบิก → อนุมัติ → ส่งครบ/ส่งบางส่วน → รับครบ/รับบางส่วน → คืนสินค้า**.
