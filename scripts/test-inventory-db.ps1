$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$container = 'kaikai-inv-test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)

function Invoke-InvDocker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Database test command failed (exit $LASTEXITCODE)" }
}

$baseMigrations = @(
    '202610130001_initial_schema.sql',
    '202610130002_app_data.sql',
    '202610140001_packaging_delivery.sql',
    '202610150001_costing_v2.sql',
    '202610150005_sale_tips_and_custom_items.sql',
    '202610260001_keep_pooled_cost_in_cost_recalculation.sql',
    '202611010001_order_cost_consistency.sql',
    '202611010002_refresh_legacy_packaging_costs.sql',
    '202611080001_universal_restaurant_costing.sql',
    '202611100001_shared_catalog_integrity.sql',
    '202611100002_shared_shop_registry_cas.sql',
    '202611100003_delete_shop_transaction.sql',
    '202611100004_indexed_shop_scope.sql'
)

$newMigrations = @(
    '202611200001_recipe_yield_and_observed_yield.sql',
    '202611200002_sale_material_usage_snapshot.sql',
    '202611200003_locations_and_stock_ledger.sql',
    '202611200004_stock_transfers_and_settlements.sql',
    '202611200005_stock_rpcs_and_sale_integration.sql'
)

try {
    Invoke-InvDocker run --detach --name $container --env POSTGRES_HOST_AUTH_METHOD=trust postgres:16
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        & docker exec $container pg_isready -U postgres 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Milliseconds 1000
    }
    if (-not $ready) { throw 'Test PostgreSQL did not become ready' }

    Invoke-InvDocker cp "$root/scripts/fixtures/costing-bootstrap.sql" "${container}:/tmp/bootstrap.sql"
    Invoke-InvDocker cp "$root/supabase/migrations" "${container}:/tmp/migrations"
    Invoke-InvDocker cp "$root/scripts/fixtures/inventory-legacy-seed.sql" "${container}:/tmp/legacy-seed.sql"
    Invoke-InvDocker cp "$root/scripts/fixtures/inventory-system.sql" "${container}:/tmp/inventory-test.sql"
    Invoke-InvDocker cp "$root/scripts/fixtures/order-costing.sql" "${container}:/tmp/order-costing.sql"

    # Prepare base template database with all pre-inventory migrations
    Invoke-InvDocker exec $container psql -U postgres -v ON_ERROR_STOP=1 -q -c "create database kaikai_base;"
    Invoke-InvDocker exec $container psql -U postgres -d kaikai_base -v ON_ERROR_STOP=1 -q -f /tmp/bootstrap.sql
    foreach ($m in $baseMigrations) {
        Invoke-InvDocker exec $container psql -U postgres -d kaikai_base -v ON_ERROR_STOP=1 -q -f "/tmp/migrations/$m"
    }

    # -------------------------------------------------------------------------
    # SUITE 1: Empty database clean install + idempotent double run
    # -------------------------------------------------------------------------
    Invoke-InvDocker exec $container psql -U postgres -v ON_ERROR_STOP=1 -q -c "create database kaikai_empty template kaikai_base;"
    for ($pass = 1; $pass -le 2; $pass++) {
        foreach ($m in $newMigrations) {
            Invoke-InvDocker exec $container psql -U postgres -d kaikai_empty -v ON_ERROR_STOP=1 -q -f "/tmp/migrations/$m"
        }
    }
    Write-Output "PASS: Suite 1 (Empty DB clean install + idempotent re-run)"

    # -------------------------------------------------------------------------
    # SUITE 2: Legacy pre-populated DB -> migrate twice -> full verification
    # -------------------------------------------------------------------------
    Invoke-InvDocker exec $container psql -U postgres -v ON_ERROR_STOP=1 -q -c "create database kaikai_legacy template kaikai_base;"
    Invoke-InvDocker exec $container psql -U postgres -d kaikai_legacy -v ON_ERROR_STOP=1 -q -f /tmp/legacy-seed.sql
    for ($pass = 1; $pass -le 2; $pass++) {
        foreach ($m in $newMigrations) {
            Invoke-InvDocker exec $container psql -U postgres -d kaikai_legacy -v ON_ERROR_STOP=1 -q -f "/tmp/migrations/$m"
        }
    }
    Invoke-InvDocker exec $container psql -U postgres -d kaikai_legacy -v ON_ERROR_STOP=1 -f /tmp/inventory-test.sql
    Write-Output "PASS: Suite 2 (Legacy-seeded DB + idempotent re-run + full inventory/RLS assertions)"

    # -------------------------------------------------------------------------
    # SUITE 3: Legacy order-costing.sql compatibility on fully migrated DB
    # -------------------------------------------------------------------------
    Invoke-InvDocker exec $container psql -U postgres -d kaikai_empty -v ON_ERROR_STOP=1 -f /tmp/order-costing.sql
    Write-Output "PASS: Suite 3 (Legacy order-costing.sql 100% compatible with updated create_sale)"
} finally {
    # Only the isolated container created above is removed; no host database or volume is used.
    & docker rm --force $container | Out-Null
}
