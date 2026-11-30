// Server-side data queries for Locations, Stock Balances, Stock Movements,
// Inter-Location Transfers, Settlements, Stock Counts, and Sale Material Snapshots.
// All queries degrade gracefully to empty / stockTrackingEnabled=false if new migrations are not yet applied.

import { cache } from "react";
import { hasSupabaseEnv } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";
import {
  fetchShops,
  getActiveShopId,
  getCached,
  getRequestUserId,
  setCached,
} from "@/lib/data/queries";
import {
  DEFAULT_SHOP_ID,
  matchesSaleShop,
  matchesShopText,
  resolveInventoryShopId,
  stripShopPrefix,
} from "@/lib/shop-scope";
import type { ExpenseKind, ExpenseRecord, PaymentMethod, PaymentStatus, SaleRecord, SaleStatus, Fulfillment } from "@/lib/data/types";
import type {
  LocationConfig,
  LocationPresetKey,
  SaleMaterialUsageRecord,
  SettlementMode,
  SettlementStatus,
  StockBalanceRecord,
  StockCountRecord,
  StockItemType,
  StockMovementRecord,
  StockMovementType,
  StockTransferRecord,
  StockTransferSettlementRecord,
  TransferDispatchPolicy,
  TransferMode,
  TransferStatus,
  TransferType,
} from "@/lib/data/inventory-types";

type Row = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const rows = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
const one = (v: unknown) => (Array.isArray(v) ? v[0] : v) as Row | null | undefined;

function isMissingTableOrColError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.code === "42P01" || err.code === "42703" || err.code === "PGRST204" || err.code === "PGRST205") return true;
  const msg = String(err.message ?? "");
  return msg.includes("does not exist") || msg.includes("schema cache");
}

function defaultLocationFromShop(
  s: { id: string; shopName: string; unitLabel?: string },
  allShops: ReadonlyArray<{ id: string; sharedIngredientsFromShopId?: string | null }>,
): LocationConfig {
  return {
    shopId: s.id,
    name: s.shopName,
    unitLabel: s.unitLabel || "ชิ้น",
    catalogShopId: resolveInventoryShopId(s.id, allShops),
    canSell: true,
    canStoreStock: true,
    canPurchase: true,
    canSupplyOthers: false,
    canProduce: false,
    stockTrackingEnabled: false,
    autoDeductOnSale: false,
    allowNegativeSaleStock: true,
    transferDispatchPolicy: "warn",
    stockActivatedAt: null,
    presetKey: null,
    isActive: true,
  };
}

/**
 * Dual-reads `public.locations` merged with `fetchShops()` compatibility registry.
 * Never hardcodes `default` as the primary supplier; all new stock features default to OFF.
 */
export const fetchLocations = cache(async (): Promise<{ activeShopId: string; locations: LocationConfig[] }> => {
  const shopsData = await fetchShops();
  const fallbacks = shopsData.shops.map((s) => defaultLocationFromShop(s, shopsData.shops));
  if (!hasSupabaseEnv) {
    return { activeShopId: shopsData.activeShopId, locations: fallbacks };
  }

  const userId = await getRequestUserId();
  const cacheKey = `${userId}:locations_list`;
  const cached = getCached<LocationConfig[]>(cacheKey);
  if (cached) return { activeShopId: shopsData.activeShopId, locations: cached };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("locations")
    .select(
      "shop_id,name,unit_label,catalog_shop_id,can_sell,can_store_stock,can_purchase,can_supply_others,can_produce,stock_tracking_enabled,auto_deduct_on_sale,allow_negative_sale_stock,transfer_dispatch_policy,stock_activated_at,preset_key,is_active",
    )
    .order("created_at", { ascending: true });

  if (error) {
    if (isMissingTableOrColError(error)) {
      return { activeShopId: shopsData.activeShopId, locations: fallbacks };
    }
    console.error("fetchLocations error:", error);
    return { activeShopId: shopsData.activeShopId, locations: fallbacks };
  }

  const dbByShopId = new Map<string, Row>();
  for (const r of rows(data)) {
    dbByShopId.set(str(r.shop_id), r);
  }

  const merged: LocationConfig[] = shopsData.shops.map((s) => {
    const db = dbByShopId.get(s.id);
    const catalogShopId = resolveInventoryShopId(s.id, shopsData.shops);
    if (!db) return defaultLocationFromShop(s, shopsData.shops);
    return {
      shopId: s.id,
      name: s.shopName || str(db.name) || "สถานที่",
      unitLabel: s.unitLabel || str(db.unit_label) || "ชิ้น",
      catalogShopId: str(db.catalog_shop_id) || catalogShopId,
      canSell: db.can_sell !== false,
      canStoreStock: db.can_store_stock !== false,
      canPurchase: db.can_purchase !== false,
      canSupplyOthers: Boolean(db.can_supply_others),
      canProduce: Boolean(db.can_produce),
      stockTrackingEnabled: Boolean(db.stock_tracking_enabled),
      autoDeductOnSale: Boolean(db.auto_deduct_on_sale),
      allowNegativeSaleStock: db.allow_negative_sale_stock !== false,
      transferDispatchPolicy: (str(db.transfer_dispatch_policy) || "warn") as TransferDispatchPolicy,
      stockActivatedAt: strOrNull(db.stock_activated_at),
      presetKey: strOrNull(db.preset_key) as LocationPresetKey | null,
      isActive: db.is_active !== false,
    };
  });

  setCached(cacheKey, merged, 30_000);
  return { activeShopId: shopsData.activeShopId, locations: merged };
});

export const fetchActiveLocation = cache(async (): Promise<LocationConfig> => {
  const { activeShopId, locations } = await fetchLocations();
  return (
    locations.find((l) => l.shopId === activeShopId) ??
    locations[0] ?? {
      shopId: DEFAULT_SHOP_ID,
      name: "สถานที่ 1",
      unitLabel: "ชิ้น",
      catalogShopId: DEFAULT_SHOP_ID,
      canSell: true,
      canStoreStock: false,
      canPurchase: true,
      canSupplyOthers: false,
      canProduce: false,
      stockTrackingEnabled: false,
      autoDeductOnSale: false,
      allowNegativeSaleStock: true,
      transferDispatchPolicy: "warn",
      stockActivatedAt: null,
      presetKey: null,
      isActive: true,
    }
  );
});

/** Reads per-location stock balances (single location or all locations for owner). */
export async function fetchStockBalances(locationShopId?: string): Promise<StockBalanceRecord[]> {
  if (!hasSupabaseEnv) return [];
  const [userId, activeId] = await Promise.all([getRequestUserId(), getActiveShopId()]);
  const scope = locationShopId === "all" ? "all" : (locationShopId ?? activeId);
  const cacheKey = `${userId}:stock_balances:${scope}`;
  const cached = getCached<StockBalanceRecord[]>(cacheKey);
  if (cached) return cached;

  const supabase = await createClient();
  let q = supabase
    .from("stock_balances")
    .select("id,location_shop_id,item_type,item_id,quantity_base,in_transit_quantity_base,inventory_value_satang,average_unit_cost_satang,version,last_counted_at,updated_at");
  if (scope !== "all") {
    q = q.eq("location_shop_id", scope);
  }
  const { data, error } = await q.order("updated_at", { ascending: false }).limit(2000);
  if (error) {
    if (isMissingTableOrColError(error)) return [];
    console.error("fetchStockBalances error:", error);
    return [];
  }

  const mapped: StockBalanceRecord[] = rows(data).map((r) => ({
    id: str(r.id),
    locationShopId: str(r.location_shop_id),
    itemType: str(r.item_type) as StockItemType,
    itemId: str(r.item_id),
    quantityBase: num(r.quantity_base),
    inTransitQuantityBase: num(r.in_transit_quantity_base),
    inventoryValueSatang: num(r.inventory_value_satang),
    averageUnitCostSatang: num(r.average_unit_cost_satang),
    version: num(r.version),
    lastCountedAt: strOrNull(r.last_counted_at),
    updatedAt: str(r.updated_at),
  }));
  return setCached(cacheKey, mapped, 15_000);
}

/** Paginated stock movement ledger query. */
export async function fetchStockMovements(options?: {
  locationShopId?: string;
  start?: Date;
  end?: Date;
  limit?: number;
  offset?: number;
}): Promise<StockMovementRecord[]> {
  if (!hasSupabaseEnv) return [];
  const activeId = await getActiveShopId();
  const scope = options?.locationShopId === "all" ? "all" : (options?.locationShopId ?? activeId);
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
  const offset = Math.max(options?.offset ?? 0, 0);

  const supabase = await createClient();
  let q = supabase
    .from("stock_movements")
    .select(
      "id,location_shop_id,item_type,item_id,ingredient_id,packaging_item_id,movement_type,quantity_base,unit_cost_satang,inventory_value_satang,reference_type,reference_id,reference_line_id,occurred_at,reversal_of_id,reason,notes,idempotency_key",
    );
  if (scope !== "all") q = q.eq("location_shop_id", scope);
  if (options?.start) q = q.gte("occurred_at", options.start.toISOString());
  if (options?.end) q = q.lt("occurred_at", options.end.toISOString());

  const { data, error } = await q
    .order("occurred_at", { ascending: false })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    if (isMissingTableOrColError(error)) return [];
    console.error("fetchStockMovements error:", error);
    return [];
  }

  return rows(data).map((r) => ({
    id: str(r.id),
    locationShopId: str(r.location_shop_id),
    itemType: str(r.item_type) as StockItemType,
    itemId: str(r.item_id),
    ingredientId: strOrNull(r.ingredient_id),
    packagingItemId: strOrNull(r.packaging_item_id),
    movementType: str(r.movement_type) as StockMovementType,
    quantityBase: num(r.quantity_base),
    unitCostSatang: num(r.unit_cost_satang),
    inventoryValueSatang: num(r.inventory_value_satang),
    referenceType: str(r.reference_type),
    referenceId: strOrNull(r.reference_id),
    referenceLineId: strOrNull(r.reference_line_id),
    occurredAt: str(r.occurred_at),
    reversalOfId: strOrNull(r.reversal_of_id),
    reason: strOrNull(r.reason),
    notes: strOrNull(r.notes),
    idempotencyKey: strOrNull(r.idempotency_key),
  }));
}

/** Reads stock transfers with nested items and settlements in a single query (no N+1). */
export async function fetchStockTransfers(options?: {
  locationShopId?: string;
  start?: Date;
  end?: Date;
  limit?: number;
}): Promise<StockTransferRecord[]> {
  if (!hasSupabaseEnv) return [];
  const activeId = await getActiveShopId();
  const scope = options?.locationShopId === "all" ? "all" : (options?.locationShopId ?? activeId);
  const limit = Math.min(Math.max(options?.limit ?? 80, 1), 300);

  const supabase = await createClient();
  let q = supabase
    .from("stock_transfers")
    .select(
      "id,transfer_number,from_shop_id,to_shop_id,mode,status,transfer_type,settlement_mode,settlement_status,carrying_cost_total_satang,charge_total_satang,paid_amount_satang,paid_at,receipt_path,reference_number,notes,requested_at,approved_at,dispatched_at,received_at,cancelled_at,created_at,stock_transfer_items(id,transfer_id,ingredient_id,packaging_item_id,item_name_snapshot,base_unit_snapshot,requested_quantity_base,dispatched_quantity_base,received_quantity_base,returned_quantity_base,carrying_unit_cost_satang,charge_unit_cost_satang,carrying_total_satang,charge_total_satang,notes),stock_transfer_settlements(id,transfer_id,payer_shop_id,receiver_shop_id,method,amount_satang,paid_at,receipt_path,reference_number,notes)",
    );

  if (scope !== "all") {
    q = q.or(`from_shop_id.eq.${scope},to_shop_id.eq.${scope}`);
  }
  if (options?.start) q = q.gte("created_at", options.start.toISOString());
  if (options?.end) q = q.lt("created_at", options.end.toISOString());

  const { data, error } = await q.order("created_at", { ascending: false }).limit(limit);
  if (error) {
    if (isMissingTableOrColError(error)) return [];
    console.error("fetchStockTransfers error:", error);
    return [];
  }

  return rows(data).map((r) => ({
    id: str(r.id),
    transferNumber: num(r.transfer_number),
    fromShopId: str(r.from_shop_id),
    toShopId: str(r.to_shop_id),
    mode: (str(r.mode) || "standard") as TransferMode,
    status: (str(r.status) || "draft") as TransferStatus,
    transferType: (str(r.transfer_type) || "internal") as TransferType,
    settlementMode: (str(r.settlement_mode) || "none") as SettlementMode,
    settlementStatus: (str(r.settlement_status) || "not_required") as SettlementStatus,
    carryingCostTotalSatang: num(r.carrying_cost_total_satang),
    chargeTotalSatang: num(r.charge_total_satang),
    paidAmountSatang: num(r.paid_amount_satang),
    paidAt: strOrNull(r.paid_at),
    receiptPath: strOrNull(r.receipt_path),
    referenceNumber: strOrNull(r.reference_number),
    notes: strOrNull(r.notes),
    requestedAt: strOrNull(r.requested_at),
    approvedAt: strOrNull(r.approved_at),
    dispatchedAt: strOrNull(r.dispatched_at),
    receivedAt: strOrNull(r.received_at),
    cancelledAt: strOrNull(r.cancelled_at),
    createdAt: str(r.created_at),
    items: rows(r.stock_transfer_items).map((it) => ({
      id: str(it.id),
      transferId: str(it.transfer_id),
      ingredientId: strOrNull(it.ingredient_id),
      packagingItemId: strOrNull(it.packaging_item_id),
      itemNameSnapshot: str(it.item_name_snapshot),
      baseUnitSnapshot: str(it.base_unit_snapshot),
      requestedQuantityBase: num(it.requested_quantity_base),
      dispatchedQuantityBase: num(it.dispatched_quantity_base),
      receivedQuantityBase: num(it.received_quantity_base),
      returnedQuantityBase: num(it.returned_quantity_base),
      carryingUnitCostSatang: num(it.carrying_unit_cost_satang),
      chargeUnitCostSatang: num(it.charge_unit_cost_satang),
      carryingTotalSatang: num(it.carrying_total_satang),
      chargeTotalSatang: num(it.charge_total_satang),
      notes: strOrNull(it.notes),
    })),
    settlements: rows(r.stock_transfer_settlements).map((st) => ({
      id: str(st.id),
      transferId: str(st.transfer_id),
      payerShopId: str(st.payer_shop_id),
      receiverShopId: str(st.receiver_shop_id),
      method: (str(st.method) === "cash" ? "cash" : "transfer") as "transfer" | "cash",
      amountSatang: num(st.amount_satang),
      paidAt: str(st.paid_at),
      receiptPath: strOrNull(st.receipt_path),
      referenceNumber: strOrNull(st.reference_number),
      notes: strOrNull(st.notes),
    })),
  }));
}

/** Reads real-money transfer settlements in [start, end) for bank-check & consolidated reporting. */
export async function fetchTransferSettlements(
  start: Date,
  end: Date,
  locationShopId?: string,
): Promise<StockTransferSettlementRecord[]> {
  if (!hasSupabaseEnv) return [];
  const supabase = await createClient();
  let q = supabase
    .from("stock_transfer_settlements")
    .select("id,transfer_id,payer_shop_id,receiver_shop_id,method,amount_satang,paid_at,receipt_path,reference_number,notes")
    .gte("paid_at", start.toISOString())
    .lt("paid_at", end.toISOString());

  if (locationShopId && locationShopId !== "all") {
    q = q.or(`payer_shop_id.eq.${locationShopId},receiver_shop_id.eq.${locationShopId}`);
  }
  const { data, error } = await q.order("paid_at", { ascending: false }).limit(500);
  if (error) {
    if (isMissingTableOrColError(error)) return [];
    console.error("fetchTransferSettlements error:", error);
    return [];
  }
  return rows(data).map((st) => ({
    id: str(st.id),
    transferId: str(st.transfer_id),
    payerShopId: str(st.payer_shop_id),
    receiverShopId: str(st.receiver_shop_id),
    method: (str(st.method) === "cash" ? "cash" : "transfer") as "transfer" | "cash",
    amountSatang: num(st.amount_satang),
    paidAt: str(st.paid_at),
    receiptPath: strOrNull(st.receipt_path),
    referenceNumber: strOrNull(st.reference_number),
    notes: strOrNull(st.notes),
  }));
}

/** Reads immutable per-sale material usage snapshots for confirmed sales in [start, end). */
export async function fetchSaleMaterialUsage(
  start: Date,
  end: Date,
  locationShopId?: string,
): Promise<SaleMaterialUsageRecord[]> {
  if (!hasSupabaseEnv) return [];
  const activeId = await getActiveShopId();
  const scope = locationShopId === "all" ? "all" : (locationShopId ?? activeId);

  const supabase = await createClient();
  const all: SaleMaterialUsageRecord[] = [];
  for (let from = 0; ; from += 1000) {
    const q = supabase
      .from("sale_item_material_usage")
      .select(
        "id,sale_id,sale_item_id,menu_id,ingredient_id,ingredient_name_snapshot,quantity_base,base_unit_snapshot,unit_cost_satang_snapshot,total_cost_satang,recipe_yield_snapshot,recipe_calculated_at,sales!inner(sold_at,status,notes)",
      )
      .eq("sales.status", "confirmed")
      .gte("sales.sold_at", start.toISOString())
      .lt("sales.sold_at", end.toISOString())
      .range(from, from + 999);

    const { data, error } = await q;
    if (error) {
      if (isMissingTableOrColError(error)) return [];
      console.error("fetchSaleMaterialUsage error:", error);
      return [];
    }
    const page = rows(data);
    for (const r of page) {
      const sale = one(r.sales);
      if (scope !== "all" && !matchesSaleShop({ notes: sale?.notes }, scope)) continue;
      all.push({
        id: str(r.id),
        saleId: str(r.sale_id),
        saleItemId: str(r.sale_item_id),
        menuId: strOrNull(r.menu_id),
        ingredientId: strOrNull(r.ingredient_id),
        ingredientNameSnapshot: str(r.ingredient_name_snapshot),
        quantityBase: num(r.quantity_base),
        baseUnitSnapshot: str(r.base_unit_snapshot),
        unitCostSatangSnapshot: num(r.unit_cost_satang_snapshot),
        totalCostSatang: num(r.total_cost_satang),
        recipeYieldSnapshot: num(r.recipe_yield_snapshot) || 1,
        recipeCalculatedAt: strOrNull(r.recipe_calculated_at),
        soldAt: str(sale?.sold_at),
      });
    }
    if (page.length < 1000) break;
  }
  return all;
}

/** Reads stock counts in [start, end) for confidence classification. */
export async function fetchStockCounts(
  start: Date,
  end: Date,
  locationShopId?: string,
): Promise<StockCountRecord[]> {
  if (!hasSupabaseEnv) return [];
  const activeId = await getActiveShopId();
  const scope = locationShopId === "all" ? "all" : (locationShopId ?? activeId);

  const supabase = await createClient();
  let q = supabase
    .from("stock_counts")
    .select(
      "id,location_shop_id,count_type,counted_at,notes,stock_count_items(id,ingredient_id,packaging_item_id,system_quantity_base,counted_quantity_base,variance_quantity_base,reason)",
    )
    .gte("counted_at", start.toISOString())
    .lt("counted_at", end.toISOString());

  if (scope !== "all") q = q.eq("location_shop_id", scope);
  const { data, error } = await q.order("counted_at", { ascending: false }).limit(200);
  if (error) {
    if (isMissingTableOrColError(error)) return [];
    console.error("fetchStockCounts error:", error);
    return [];
  }

  return rows(data).map((r) => ({
    id: str(r.id),
    locationShopId: str(r.location_shop_id),
    countType: (str(r.count_type) || "periodic") as "opening" | "periodic" | "closing",
    countedAt: str(r.counted_at),
    notes: strOrNull(r.notes),
    items: rows(r.stock_count_items).map((it) => ({
      id: str(it.id),
      ingredientId: strOrNull(it.ingredient_id),
      packagingItemId: strOrNull(it.packaging_item_id),
      systemQuantityBase: num(it.system_quantity_base),
      countedQuantityBase: num(it.counted_quantity_base),
      varianceQuantityBase: num(it.variance_quantity_base),
      reason: strOrNull(it.reason),
    })),
  }));
}

/**
 * Fetches sales and expenses for ANY specific location or ALL locations (used for consolidated / cross-location reports).
 */
export async function fetchSalesAndExpensesByLocations(
  start: Date,
  end: Date,
  locations: LocationConfig[],
): Promise<Map<string, { sales: SaleRecord[]; expenses: ExpenseRecord[] }>> {
  const result = new Map<string, { sales: SaleRecord[]; expenses: ExpenseRecord[] }>();
  for (const loc of locations) result.set(loc.shopId, { sales: [], expenses: [] });
  if (!hasSupabaseEnv || locations.length === 0) return result;

  const supabase = await createClient();
  const startIso = start.toISOString();
  const endIso = end.toISOString();

  const saleRows: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("sales")
      .select(
        "id,sale_number,sold_at,status,payment_status,customer_name,notes,fulfillment,product_revenue_satang,discount_satang,delivery_charged_satang,tip_satang,payment_fee_satang,packaging_cost_satang,net_revenue_satang,cogs_satang,gross_profit_satang,sale_items(menu_id,menu_name_snapshot,menu_category_snapshot,quantity,line_revenue_satang,line_cost_satang,packaging_cost_satang),payments(method,amount_satang)",
      )
      .gte("sold_at", startIso)
      .lt("sold_at", endIso)
      .order("sold_at", { ascending: false })
      .range(from, from + 999);
    if (error) break;
    const page = rows(data);
    saleRows.push(...page);
    if (page.length < 1000) break;
  }

  const expenseRows: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("expenses")
      .select("id,spent_at,category,kind,amount_satang,description,payee,payment_method,receipt_path,notes")
      .gte("spent_at", startIso)
      .lt("spent_at", endIso)
      .order("spent_at", { ascending: false })
      .range(from, from + 999);
    if (error) break;
    const page = rows(data);
    expenseRows.push(...page);
    if (page.length < 1000) break;
  }

  for (const r of saleRows) {
    const ownerLoc = locations.find((l) => matchesSaleShop(r, l.shopId));
    if (!ownerLoc) continue;
    const productRev = num(r.product_revenue_satang);
    const discount = num(r.discount_satang);
    const delivery = num(r.delivery_charged_satang);
    const fee = num(r.payment_fee_satang);
    const netRevenue = num(r.net_revenue_satang);
    const tip = r.tip_satang !== undefined && r.tip_satang !== null
      ? num(r.tip_satang)
      : Math.max(0, netRevenue - (productRev - discount + delivery - fee));

    result.get(ownerLoc.shopId)!.sales.push({
      id: str(r.id),
      saleNumber: num(r.sale_number),
      soldAt: str(r.sold_at),
      status: str(r.status) as SaleStatus,
      paymentStatus: str(r.payment_status) as PaymentStatus,
      customerName: strOrNull(r.customer_name),
      notes: stripShopPrefix(strOrNull(r.notes)).trim() || null,
      fulfillment: (str(r.fulfillment) || "pickup") as Fulfillment,
      productRevenue: productRev,
      discount,
      delivery,
      tip,
      fee,
      packagingCost: num(r.packaging_cost_satang),
      netRevenue,
      cogs: num(r.cogs_satang),
      grossProfit: netRevenue - num(r.cogs_satang),
      items: rows(r.sale_items).map((item) => ({
        menuId: str(item.menu_id),
        name: stripShopPrefix(str(item.menu_name_snapshot)),
        category: strOrNull(item.menu_category_snapshot),
        quantity: num(item.quantity),
        revenue: num(item.line_revenue_satang),
        cost: num(item.line_cost_satang),
        packagingCost: num(item.packaging_cost_satang),
      })),
      payments: rows(r.payments).map((p) => ({
        method: str(p.method) as PaymentMethod,
        amount: num(p.amount_satang),
      })),
    });
  }

  for (const r of expenseRows) {
    const ownerLoc = locations.find((l) => matchesShopText(str(r.description), l.shopId));
    if (!ownerLoc) continue;
    result.get(ownerLoc.shopId)!.expenses.push({
      id: str(r.id),
      spentAt: str(r.spent_at),
      category: str(r.category),
      kind: str(r.kind) as ExpenseKind,
      amount: num(r.amount_satang),
      description: stripShopPrefix(str(r.description)),
      payee: strOrNull(r.payee),
      paymentMethod: strOrNull(r.payment_method) as PaymentMethod | null,
      receiptPath: strOrNull(r.receipt_path),
      notes: strOrNull(r.notes),
    });
  }

  return result;
}
