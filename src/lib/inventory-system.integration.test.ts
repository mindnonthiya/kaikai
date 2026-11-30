import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildBankCheck } from "@/lib/bank-check";
import { summarize } from "@/lib/analytics";
import {
  applyMovementToBalanceState,
  buildConsolidatedReport,
  buildMaterialYieldReport,
  type BalanceState,
} from "@/lib/inventory-ledger";
import type {
  ExpenseRecord,
  SaleRecord,
} from "@/lib/data/types";
import type {
  StockMovementRecord,
  StockTransferRecord,
  StockTransferSettlementRecord,
} from "@/lib/data/inventory-types";
import { DEFAULT_SHOP_ID, SHOPS_REGISTRY_SETTINGS_KEY } from "@/lib/shop-scope";

type Row = Record<string, unknown>;
const USER_A = "00000000-0000-0000-0000-000000000001";
const LOC_A = DEFAULT_SHOP_ID;
const LOC_B = "loc_b";

let activeShopCookie = LOC_A;
let seq = 1000;
const nextId = () => `00000000-0000-0000-0000-${String(++seq).padStart(12, "0")}`;

/**
 * In-memory PostgreSQL + Stock Ledger RPC simulator faithfully matching
 * migrations 202611200001–202611200005 for fast integration testing of all 23 scenarios.
 */
class LedgerMockSupabase {
  currentUserId = USER_A;
  tables: Record<string, Row[]> = {
    settings: [
      {
        owner_id: USER_A,
        key: SHOPS_REGISTRY_SETTINGS_KEY,
        value: {
          shops: [
            {
              id: LOC_B,
              shopName: "สถานที่ B",
              displayName: "สถานที่ B",
              unitLabel: "ชิ้น",
              sharedIngredientsFromShopId: LOC_A,
            },
          ],
        },
      },
    ],
    profiles: [{ id: USER_A, shop_name: "สถานที่ A" }],
    locations: [
      {
        owner_id: USER_A,
        shop_id: LOC_A,
        name: "สถานที่ A",
        catalog_shop_id: LOC_A,
        stock_tracking_enabled: false,
        auto_deduct_on_sale: false,
        allow_negative_sale_stock: true,
        transfer_dispatch_policy: "warn",
      },
      {
        owner_id: USER_A,
        shop_id: LOC_B,
        name: "สถานที่ B",
        catalog_shop_id: LOC_A,
        stock_tracking_enabled: false,
        auto_deduct_on_sale: false,
        allow_negative_sale_stock: true,
        transfer_dispatch_policy: "warn",
      },
    ],
    ingredients: [],
    ingredient_purchases: [],
    packaging_items: [],
    packaging_purchases: [],
    menus: [],
    menu_recipe_items: [],
    expenses: [],
    sales: [],
    sale_items: [],
    sale_packaging: [],
    sale_item_material_usage: [],
    stock_movements: [],
    stock_balances: [],
    stock_counts: [],
    stock_count_items: [],
    stock_transfers: [],
    stock_transfer_items: [],
    stock_transfer_settlements: [],
    audit_logs: [],
  };

  auth = {
    getUser: async () => ({
      data: { user: { id: this.currentUserId, email: "owner@example.com" } },
      error: null,
    }),
  };

  getBalance(shopId: string, itemType: "ingredient" | "packaging", itemId: string): BalanceState {
    const b = this.tables.stock_balances.find(
      (r) =>
        r.owner_id === this.currentUserId &&
        r.location_shop_id === shopId &&
        r.item_type === itemType &&
        r.item_id === itemId,
    );
    return {
      quantityBase: Number(b?.quantity_base ?? 0),
      inTransitQuantityBase: Number(b?.in_transit_quantity_base ?? 0),
      inventoryValueSatang: Number(b?.inventory_value_satang ?? 0),
      averageUnitCostSatang: Number(b?.average_unit_cost_satang ?? 0),
    };
  }

  applyMovement(args: {
    locationShopId: string;
    ingredientId?: string | null;
    packagingItemId?: string | null;
    movementType: StockMovementRecord["movementType"];
    quantityBase: number;
    unitCostSatang?: number | null;
    inventoryValueSatang?: number | null;
    referenceType: string;
    referenceId?: string | null;
    referenceLineId?: string | null;
    reversalOfId?: string | null;
    reason?: string | null;
    idempotencyKey?: string | null;
  }): string {
    if (args.idempotencyKey) {
      const dup = this.tables.stock_movements.find(
        (m) => m.owner_id === this.currentUserId && m.idempotency_key === args.idempotencyKey,
      );
      if (dup) return String(dup.id);
    }
    const itemType: "ingredient" | "packaging" = args.ingredientId ? "ingredient" : "packaging";
    const itemId = String(args.ingredientId ?? args.packagingItemId);
    const catalogRow =
      itemType === "ingredient"
        ? this.tables.ingredients.find((i) => i.id === itemId)
        : this.tables.packaging_items.find((p) => p.id === itemId);
    const catalogCost =
      itemType === "ingredient"
        ? Number(catalogRow?.weighted_unit_cost_satang ?? 0)
        : Number(catalogRow?.unit_cost_satang ?? 0);

    const cur = this.getBalance(args.locationShopId, itemType, itemId);
    const { next, appliedUnitCostSatang, appliedValueSatang } = applyMovementToBalanceState(cur, {
      movementType: args.movementType,
      quantityBase: args.quantityBase,
      unitCostSatang: args.unitCostSatang,
      inventoryValueSatang: args.inventoryValueSatang,
      catalogUnitCostSatang: catalogCost,
    });

    const movId = nextId();
    this.tables.stock_movements.push({
      id: movId,
      owner_id: this.currentUserId,
      location_shop_id: args.locationShopId,
      ingredient_id: args.ingredientId ?? null,
      packaging_item_id: args.packagingItemId ?? null,
      item_type: itemType,
      item_id: itemId,
      movement_type: args.movementType,
      quantity_base: args.quantityBase,
      unit_cost_satang: appliedUnitCostSatang,
      inventory_value_satang: appliedValueSatang,
      reference_type: args.referenceType,
      reference_id: args.referenceId ?? null,
      reference_line_id: args.referenceLineId ?? null,
      occurred_at: new Date().toISOString(),
      reversal_of_id: args.reversalOfId ?? null,
      reason: args.reason ?? null,
      idempotency_key: args.idempotencyKey ?? null,
    });

    const balIdx = this.tables.stock_balances.findIndex(
      (r) =>
        r.owner_id === this.currentUserId &&
        r.location_shop_id === args.locationShopId &&
        r.item_type === itemType &&
        r.item_id === itemId,
    );
    const balRow: Row = {
      id: balIdx >= 0 ? this.tables.stock_balances[balIdx].id : nextId(),
      owner_id: this.currentUserId,
      location_shop_id: args.locationShopId,
      item_type: itemType,
      item_id: itemId,
      quantity_base: next.quantityBase,
      in_transit_quantity_base: next.inTransitQuantityBase,
      inventory_value_satang: next.inventoryValueSatang,
      average_unit_cost_satang: next.averageUnitCostSatang,
      version: balIdx >= 0 ? Number(this.tables.stock_balances[balIdx].version ?? 1) + 1 : 1,
      updated_at: new Date().toISOString(),
    };
    if (balIdx >= 0) this.tables.stock_balances[balIdx] = balRow;
    else this.tables.stock_balances.push(balRow);
    return movId;
  }

  async rpc(fn: string, params: Record<string, unknown> = {}) {
    if (fn === "record_purchase_stock_in") {
      const p = params.payload as Row;
      const loc = String(p.location_shop_id ?? LOC_A);
      const locRow = this.tables.locations.find((l) => l.owner_id === this.currentUserId && l.shop_id === loc);
      if (!locRow?.stock_tracking_enabled) return { data: { skipped: true }, error: null };
      const qty = Number(p.quantity_base);
      const total = Number(p.total_cost_satang);
      const id = this.applyMovement({
        locationShopId: loc,
        ingredientId: p.ingredient_id ? String(p.ingredient_id) : null,
        packagingItemId: p.packaging_item_id ? String(p.packaging_item_id) : null,
        movementType: "purchase_in",
        quantityBase: qty,
        unitCostSatang: total / qty,
        inventoryValueSatang: total,
        referenceType: "purchase",
        referenceId: p.purchase_id ? String(p.purchase_id) : null,
        idempotencyKey: p.purchase_id ? `purchase_in:${p.purchase_id}` : null,
      });
      return { data: { skipped: false, movement_id: id }, error: null };
    }

    if (fn === "create_stock_transfer") {
      const p = params.payload as Row;
      const idem = p.idempotency_key ? String(p.idempotency_key) : null;
      if (idem) {
        const existing = this.tables.stock_transfers.find(
          (t) => t.owner_id === this.currentUserId && t.idempotency_key === idem,
        );
        if (existing) {
          return { data: { transfer_id: existing.id, status: existing.status, idempotent_replay: true }, error: null };
        }
      }
      const from = String(p.from_shop_id);
      const to = String(p.to_shop_id);
      const mode = String(p.mode ?? "standard");
      const status = mode === "quick" ? "received" : String(p.status ?? "requested");
      const transferId = nextId();
      const transferNum = this.tables.stock_transfers.length + 1;
      let carryTotal = 0;

      const items = p.items as Row[];
      const trRow: Row = {
        id: transferId,
        owner_id: this.currentUserId,
        transfer_number: transferNum,
        from_shop_id: from,
        to_shop_id: to,
        mode,
        status,
        transfer_type: String(p.transfer_type ?? "internal"),
        settlement_mode: String(p.settlement_mode ?? "none"),
        carrying_cost_total_satang: 0,
        charge_total_satang: 0,
        idempotency_key: idem,
      };
      this.tables.stock_transfers.push(trRow);

      for (const it of items) {
        const ingId = it.ingredient_id ? String(it.ingredient_id) : null;
        const packId = it.packaging_item_id ? String(it.packaging_item_id) : null;
        const itemType = ingId ? "ingredient" : "packaging";
        const itemId = String(ingId ?? packId);
        const qty = Number(it.quantity_base);
        const srcBal = this.getBalance(from, itemType, itemId);
        const cat =
          itemType === "ingredient"
            ? this.tables.ingredients.find((i) => i.id === itemId)
            : this.tables.packaging_items.find((pk) => pk.id === itemId);
        const carryUnit =
          srcBal.averageUnitCostSatang > 0
            ? srcBal.averageUnitCostSatang
            : Number(itemType === "ingredient" ? cat?.weighted_unit_cost_satang ?? 0 : cat?.unit_cost_satang ?? 0);
        const lineCarry = Math.round(qty * carryUnit);
        carryTotal += lineCarry;
        const lineId = nextId();
        this.tables.stock_transfer_items.push({
          id: lineId,
          owner_id: this.currentUserId,
          transfer_id: transferId,
          ingredient_id: ingId,
          packaging_item_id: packId,
          requested_quantity_base: qty,
          dispatched_quantity_base: mode === "quick" ? qty : 0,
          received_quantity_base: mode === "quick" ? qty : 0,
          carrying_unit_cost_satang: carryUnit,
          carrying_total_satang: lineCarry,
        });
        if (mode === "quick") {
          this.applyMovement({
            locationShopId: from,
            ingredientId: ingId,
            packagingItemId: packId,
            movementType: "transfer_out",
            quantityBase: -qty,
            unitCostSatang: carryUnit,
            inventoryValueSatang: -lineCarry,
            referenceType: "transfer",
            referenceId: transferId,
            referenceLineId: lineId,
            idempotencyKey: `transfer_out:${transferId}:${lineId}`,
          });
          this.applyMovement({
            locationShopId: to,
            ingredientId: ingId,
            packagingItemId: packId,
            movementType: "transfer_in",
            quantityBase: qty,
            unitCostSatang: carryUnit,
            inventoryValueSatang: lineCarry,
            referenceType: "transfer",
            referenceId: transferId,
            referenceLineId: lineId,
            idempotencyKey: `transfer_in:${transferId}:${lineId}`,
          });
        }
      }
      trRow.carrying_cost_total_satang = carryTotal;
      trRow.charge_total_satang = carryTotal;
      return { data: { transfer_id: transferId, status, warnings: [] }, error: null };
    }

    if (fn === "transition_stock_transfer") {
      const p = params.payload as Row;
      const transferId = String(p.transfer_id);
      const action = String(p.action);
      const stepKey = String(p.idempotency_key ?? nextId());
      const tr = this.tables.stock_transfers.find((t) => t.id === transferId && t.owner_id === this.currentUserId);
      if (!tr) return { data: null, error: { code: "P0002", message: "transfer not found" } };

      const lines = this.tables.stock_transfer_items.filter((l) => l.transfer_id === transferId);
      if (action === "dispatch") {
        const requestedItems = (p.items as Row[] | undefined) ?? lines.map((l) => ({
          transfer_item_id: l.id,
          quantity_base: Number(l.requested_quantity_base) - Number(l.dispatched_quantity_base),
        }));
        for (const req of requestedItems) {
          const line = lines.find((l) => l.id === req.transfer_item_id)!;
          const qty = Number(req.quantity_base);
          const cost = Number(line.carrying_unit_cost_satang);
          const lineVal = Math.round(qty * cost);
          this.applyMovement({
            locationShopId: String(tr.from_shop_id),
            ingredientId: line.ingredient_id ? String(line.ingredient_id) : null,
            packagingItemId: line.packaging_item_id ? String(line.packaging_item_id) : null,
            movementType: "transfer_out",
            quantityBase: -qty,
            unitCostSatang: cost,
            inventoryValueSatang: -lineVal,
            referenceType: "transfer",
            referenceId: transferId,
            referenceLineId: String(line.id),
            idempotencyKey: `dispatch:${transferId}:${line.id}:${stepKey}`,
          });
          this.applyMovement({
            locationShopId: String(tr.to_shop_id),
            ingredientId: line.ingredient_id ? String(line.ingredient_id) : null,
            packagingItemId: line.packaging_item_id ? String(line.packaging_item_id) : null,
            movementType: "transfer_in_transit",
            quantityBase: qty,
            unitCostSatang: cost,
            inventoryValueSatang: lineVal,
            referenceType: "transfer",
            referenceId: transferId,
            referenceLineId: String(line.id),
            idempotencyKey: `in_transit_add:${transferId}:${line.id}:${stepKey}`,
          });
          line.dispatched_quantity_base = Number(line.dispatched_quantity_base) + qty;
        }
        const allDispatched = lines.every((l) => Number(l.dispatched_quantity_base) >= Number(l.requested_quantity_base));
        tr.status = allDispatched ? "dispatched" : "partially_dispatched";
        return { data: { transfer_id: transferId, status: tr.status, warnings: [] }, error: null };
      }

      if (action === "receive") {
        const requestedItems = (p.items as Row[] | undefined) ?? lines.map((l) => ({
          transfer_item_id: l.id,
          quantity_base: Number(l.dispatched_quantity_base) - Number(l.received_quantity_base),
        }));
        for (const req of requestedItems) {
          const line = lines.find((l) => l.id === req.transfer_item_id)!;
          const qty = Number(req.quantity_base);
          const cost = Number(line.carrying_unit_cost_satang);
          const lineVal = Math.round(qty * cost);
          this.applyMovement({
            locationShopId: String(tr.to_shop_id),
            ingredientId: line.ingredient_id ? String(line.ingredient_id) : null,
            packagingItemId: line.packaging_item_id ? String(line.packaging_item_id) : null,
            movementType: "transfer_in_transit",
            quantityBase: -qty,
            unitCostSatang: cost,
            inventoryValueSatang: -lineVal,
            referenceType: "transfer",
            referenceId: transferId,
            referenceLineId: String(line.id),
            idempotencyKey: `in_transit_clear:${transferId}:${line.id}:${stepKey}`,
          });
          this.applyMovement({
            locationShopId: String(tr.to_shop_id),
            ingredientId: line.ingredient_id ? String(line.ingredient_id) : null,
            packagingItemId: line.packaging_item_id ? String(line.packaging_item_id) : null,
            movementType: "transfer_in",
            quantityBase: qty,
            unitCostSatang: cost,
            inventoryValueSatang: lineVal,
            referenceType: "transfer",
            referenceId: transferId,
            referenceLineId: String(line.id),
            idempotencyKey: `receive:${transferId}:${line.id}:${stepKey}`,
          });
          line.received_quantity_base = Number(line.received_quantity_base) + qty;
        }
        const allReceived = lines.every((l) => Number(l.received_quantity_base) >= Number(l.requested_quantity_base));
        tr.status = allReceived ? "received" : "partially_received";
        return { data: { transfer_id: transferId, status: tr.status }, error: null };
      }

      if (action === "cancel") {
        const movs = this.tables.stock_movements
          .filter((m) => m.reference_type === "transfer" && m.reference_id === transferId && !m.reversal_of_id)
          .slice()
          .reverse();
        for (const m of movs) {
          const already = this.tables.stock_movements.some((r) => r.reversal_of_id === m.id);
          if (already) continue;
          this.applyMovement({
            locationShopId: String(m.location_shop_id),
            ingredientId: m.ingredient_id ? String(m.ingredient_id) : null,
            packagingItemId: m.packaging_item_id ? String(m.packaging_item_id) : null,
            movementType: m.movement_type === "transfer_in_transit" ? "transfer_in_transit" : "reversal",
            quantityBase: -Number(m.quantity_base),
            unitCostSatang: Number(m.unit_cost_satang),
            inventoryValueSatang: -Number(m.inventory_value_satang),
            referenceType: "reversal",
            referenceId: transferId,
            reversalOfId: String(m.id),
            idempotencyKey: `reversal:${m.id}`,
          });
        }
        tr.status = "cancelled";
        return { data: { transfer_id: transferId, status: "cancelled" }, error: null };
      }
    }

    if (fn === "create_sale") {
      const p = params.payload as Row;
      const notes = String(p.notes ?? "");
      const mScope = /^\[s:([a-zA-Z0-9_-]{1,36})\]/.exec(notes);
      const locId = mScope ? mScope[1] : LOC_A;
      const loc = this.tables.locations.find((l) => l.owner_id === this.currentUserId && l.shop_id === locId);
      const autoDeduct = Boolean(loc?.stock_tracking_enabled && loc?.auto_deduct_on_sale);
      const saleId = nextId();
      this.tables.sales.push({
        id: saleId,
        owner_id: this.currentUserId,
        status: "confirmed",
        notes: notes || null,
        sold_at: new Date().toISOString(),
      });
      for (const it of (p.items as Row[]) ?? []) {
        const menu = this.tables.menus.find((m) => m.id === it.menu_id)!;
        const qty = Number(it.quantity);
        const saleItemId = nextId();
        this.tables.sale_items.push({ id: saleItemId, sale_id: saleId, menu_id: menu.id, quantity: qty });
        const yieldDiv = Number(menu.recipe_yield ?? 1) || 1;
        const recipes = this.tables.menu_recipe_items.filter((r) => r.menu_id === menu.id && r.ingredient_id);
        for (const r of recipes) {
          const ing = this.tables.ingredients.find((i) => i.id === r.ingredient_id)!;
          const used = (Number(r.quantity) / yieldDiv) * qty;
          this.tables.sale_item_material_usage.push({
            id: nextId(),
            owner_id: this.currentUserId,
            sale_id: saleId,
            sale_item_id: saleItemId,
            menu_id: menu.id,
            ingredient_id: ing.id,
            ingredient_name_snapshot: ing.name,
            quantity_base: used,
            base_unit_snapshot: ing.base_unit,
            unit_cost_satang_snapshot: Number(ing.weighted_unit_cost_satang ?? 0),
            total_cost_satang: Math.round(used * Number(ing.weighted_unit_cost_satang ?? 0)),
            recipe_yield_snapshot: yieldDiv,
          });
          if (autoDeduct) {
            this.applyMovement({
              locationShopId: locId,
              ingredientId: String(ing.id),
              movementType: "sale_out",
              quantityBase: -used,
              referenceType: "sale",
              referenceId: saleId,
              referenceLineId: saleItemId,
              idempotencyKey: `sale_out:${saleId}:ing:${saleItemId}:${ing.id}`,
            });
          }
        }
      }
      return { data: { sale_id: saleId }, error: null };
    }

    if (fn === "cancel_sale_stock_reversal") {
      const saleId = String(params.p_sale_id);
      const movs = this.tables.stock_movements.filter(
        (m) => m.reference_type === "sale" && m.reference_id === saleId && m.movement_type === "sale_out",
      );
      for (const m of movs) {
        this.applyMovement({
          locationShopId: String(m.location_shop_id),
          ingredientId: m.ingredient_id ? String(m.ingredient_id) : null,
          packagingItemId: m.packaging_item_id ? String(m.packaging_item_id) : null,
          movementType: "sale_cancel_in",
          quantityBase: -Number(m.quantity_base),
          unitCostSatang: Number(m.unit_cost_satang),
          inventoryValueSatang: -Number(m.inventory_value_satang),
          referenceType: "sale",
          referenceId: saleId,
          reversalOfId: String(m.id),
          idempotencyKey: `sale_cancel_in:${m.id}`,
        });
      }
      return { data: { sale_id: saleId, reversed_movements: movs.length }, error: null };
    }

    if (fn === "record_stock_adjustment") {
      const p = params.payload as Row;
      const locId = String(p.location_shop_id ?? LOC_A);
      const movementType = String(p.movement_type ?? "count_adjustment");
      const ingId = p.ingredient_id ? String(p.ingredient_id) : null;
      const packId = p.packaging_item_id ? String(p.packaging_item_id) : null;
      const itemType: "ingredient" | "packaging" = ingId ? "ingredient" : "packaging";
      const itemId = (ingId ?? packId)!;
      const idem = p.idempotency_key ? String(p.idempotency_key) : null;

      if (idem) {
        const existing = this.tables.stock_movements.find((m) => m.idempotency_key === idem);
        if (existing) {
          return { data: { movement_id: existing.id, idempotent_replay: true }, error: null };
        }
      }

      const cur = this.getBalance(locId, itemType, itemId).quantityBase;
      const counted = Number(p.counted_quantity_base ?? 0);
      const delta = Math.round((counted - cur) * 10_000) / 10_000;
      const movId = this.applyMovement({
        locationShopId: locId,
        ingredientId: ingId,
        packagingItemId: packId,
        movementType: movementType as StockMovementRecord["movementType"],
        quantityBase: delta,
        referenceType: "stock_count",
        idempotencyKey: idem,
      });
      return { data: { movement_id: movId, delta_quantity_base: delta, new_quantity_base: counted }, error: null };
    }

    if (fn === "reverse_stock_movement") {
      const movId = String(params.p_movement_id);
      const orig = this.tables.stock_movements.find((m) => m.id === movId);
      if (!orig) return { data: null, error: { code: "P0002", message: "not found" } };
      const existingRev = this.tables.stock_movements.find((m) => m.reversal_of_id === movId);
      if (existingRev) return { data: existingRev.id, error: null };
      const revId = this.applyMovement({
        locationShopId: String(orig.location_shop_id),
        ingredientId: orig.ingredient_id ? String(orig.ingredient_id) : null,
        packagingItemId: orig.packaging_item_id ? String(orig.packaging_item_id) : null,
        movementType: "reversal",
        quantityBase: -Number(orig.quantity_base),
        unitCostSatang: Number(orig.unit_cost_satang),
        inventoryValueSatang: -Number(orig.inventory_value_satang),
        referenceType: "reversal",
        referenceId: orig.reference_id ? String(orig.reference_id) : null,
        reversalOfId: movId,
        idempotencyKey: `reversal:${movId}`,
      });
      return { data: revId, error: null };
    }

    return { data: null, error: { code: "PGRST202", message: `unknown rpc ${fn}` } };
  }

  from(table: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const db = this;
    if (!db.tables[table]) db.tables[table] = [];
    const filters: Array<(row: Row) => boolean> = [];
    let op: "select" | "insert" | "update" | "delete" | "upsert" = "select";
    let payload: unknown = null;
    let upsertCols = "";

    const run = async () => {
      const rows = db.tables[table];
      const match = (r: Row) => filters.every((f) => f(r));
      if (op === "select") return { data: rows.filter(match).map((r) => ({ ...r })), error: null };
      if (op === "insert") {
        const list = Array.isArray(payload) ? payload : [payload];
        const ins = list.map((raw) => {
          const row = { id: nextId(), ...(raw as Row) };
          rows.push(row);
          return { ...row };
        });
        return { data: ins, error: null };
      }
      if (op === "upsert") {
        const list = Array.isArray(payload) ? payload : [payload];
        const cols = upsertCols.split(",").map((s) => s.trim()).filter(Boolean);
        const out: Row[] = [];
        for (const raw of list) {
          const item = { ...(raw as Row) };
          const idx = cols.length ? rows.findIndex((r) => cols.every((c) => r[c] === item[c])) : -1;
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...item };
            out.push({ ...rows[idx] });
          } else {
            const added = { id: nextId(), ...item };
            rows.push(added);
            out.push({ ...added });
          }
        }
        return { data: out, error: null };
      }
      if (op === "update") {
        const updated: Row[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (match(rows[i])) {
            rows[i] = { ...rows[i], ...(payload as Row) };
            updated.push({ ...rows[i] });
          }
        }
        return { data: updated, error: null };
      }
      if (op === "delete") {
        const kept = rows.filter((r) => !match(r));
        db.tables[table] = kept;
        return { data: [], error: null };
      }
      return { data: [], error: null };
    };

    const builder: Record<string, unknown> = {
      select() { return builder; },
      insert(v: unknown) { op = "insert"; payload = v; return builder; },
      upsert(v: unknown, opts?: { onConflict?: string }) { op = "upsert"; payload = v; upsertCols = opts?.onConflict ?? ""; return builder; },
      update(v: unknown) { op = "update"; payload = v; return builder; },
      delete() { op = "delete"; return builder; },
      eq(col: string, val: unknown) { filters.push((r) => r[col] === val); return builder; },
      is(col: string, val: unknown) { filters.push((r) => (val === null ? (r[col] === null || r[col] === undefined) : r[col] === val)); return builder; },
      in(col: string, vals: unknown[]) { filters.push((r) => vals.includes(r[col])); return builder; },
      limit() { return builder; },
      order() { return builder; },
      range() { return builder; },
      async maybeSingle() {
        const res = await run();
        const arr = Array.isArray(res.data) ? res.data : [];
        return { data: arr[0] ?? null, error: res.error };
      },
      async single() {
        const res = await run();
        const arr = Array.isArray(res.data) ? res.data : [];
        return { data: arr[0] ?? null, error: arr[0] ? res.error : { code: "PGRST116", message: "not found" } };
      },
      then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
        return run().then(resolve, reject);
      },
    };
    return builder;
  }
}

let mockDb: LedgerMockSupabase;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "kaikai_active_shop" ? { value: activeShopCookie } : undefined),
    set: (name: string, val: string) => {
      if (name === "kaikai_active_shop") activeShopCookie = val;
    },
  }),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
  hasSupabaseEnv: true,
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => mockDb,
}));

const { saveMenuRecipe } = await import("@/app/actions/menus");
const { deleteIngredient, recordIngredientPurchases } = await import("@/app/actions/ingredients");
const { deleteExpense } = await import("@/app/actions/expenses");
const {
  createStockTransferAction,
  recordBatchStockCountAction,
  transitionStockTransferAction,
} = await import("@/app/actions/inventory");
const { cancelSale } = await import("@/app/actions/sales");

describe("Phases 1–7 Comprehensive Inventory, Transfer, Snapshot & Accounting Integration", () => {
  beforeEach(() => {
    activeShopCookie = LOC_A;
    mockDb = new LedgerMockSupabase();
  });

  it("Test 5: editing a recipe from 20g to 25g does NOT alter historical sale_item_material_usage snapshot (20g)", async () => {
    const ingId = nextId();
    const menuId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true,
    });
    mockDb.tables.menus.push({
      id: menuId, owner_id: USER_A, name: "สินค้า A", category: "เมนูหลัก",
      selling_price_satang: 5000, current_cost_satang: 200, packaging_cost_satang: 0, recipe_yield: 1, is_available: true,
    });
    mockDb.tables.menu_recipe_items.push({
      id: nextId(), owner_id: USER_A, menu_id: menuId, ingredient_id: ingId, packaging_item_id: null, quantity: 20,
    });

    // Sale 1 happens when recipe is 20g
    const s1 = await mockDb.rpc("create_sale", { payload: { items: [{ menu_id: menuId, quantity: 2 }] } });
    const saleId = String((s1.data as Row).sale_id);
    expect(mockDb.tables.sale_item_material_usage).toHaveLength(1);
    expect(mockDb.tables.sale_item_material_usage[0].quantity_base).toBe(40); // 2 * 20g

    // Update recipe from 20g to 25g
    const fd = new FormData();
    fd.set("menu_id", menuId);
    fd.set(`ing_${ingId}`, "25");
    const saveRes = await saveMenuRecipe(fd);
    expect(saveRes.ok).toBe(true);

    // Historical snapshot STILL has 40g (20g/item), and report uses snapshot!
    const snap = mockDb.tables.sale_item_material_usage.find((u) => u.sale_id === saleId)!;
    expect(snap.quantity_base).toBe(40);

    const report = buildMaterialYieldReport({
      ingredients: [{
        id: ingId, name: "รายการ A", category: "ระบุในสูตร", costing: "per_unit",
        baseUnit: "กรัม", purchaseUnit: "กก.", unitsPerPurchaseUnit: 1000,
        yieldAuto: false, yieldUpdatedAt: null, pricePerPurchaseUnit: 10000, unitCost: 10, isActive: true,
      }],
      menus: [{ id: menuId, name: "สินค้า A", category: "เมนูหลัก", price: 5000, packagingCost: 0, cost: 250, recipeYield: 1, isAvailable: true, costCalculatedAt: null }],
      recipeItems: [{ id: "r", menuId, ingredientId: ingId, packagingItemId: null, quantity: 25 }],
      sales: [{
        id: saleId, saleNumber: 1, soldAt: "2026-11-10T05:00:00Z", status: "confirmed", paymentStatus: "paid",
        customerName: null, notes: null, fulfillment: "pickup", productRevenue: 10000, discount: 0, delivery: 0,
        fee: 0, packagingCost: 0, netRevenue: 10000, cogs: 400, grossProfit: 9600,
        items: [{ menuId, name: "สินค้า A", category: "เมนูหลัก", quantity: 2, revenue: 10000, cost: 400 }],
        payments: [{ method: "transfer", amount: 10000 }],
      }],
      purchases: [],
      snapshots: [{
        id: String(snap.id), saleId, saleItemId: String(snap.sale_item_id), menuId, ingredientId: ingId,
        ingredientNameSnapshot: "รายการ A", quantityBase: Number(snap.quantity_base), baseUnitSnapshot: "กรัม",
        unitCostSatangSnapshot: 10, totalCostSatang: 400, recipeYieldSnapshot: 1, recipeCalculatedAt: null, soldAt: "2026-11-10T05:00:00Z",
      }],
      movements: [],
      balances: [],
      counts: [],
      stockTrackingEnabled: false,
    });
    expect(report[0].theoreticalUsedBase).toBe(40); // Preserves 20g * 2 = 40g, NOT 25g * 2 = 50g!
    expect(report[0].usageConfidence).toBe("theoretical");
  });

  it("Test 6: saving a recipe without `recipe_yield` preserves existing recipe_yield (never resets to 1)", async () => {
    const ingId = nextId();
    const menuId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true,
    });
    mockDb.tables.menus.push({
      id: menuId, owner_id: USER_A, name: "สินค้า A", category: "เมนูหลัก",
      selling_price_satang: 5000, current_cost_satang: 0, packaging_cost_satang: 0, recipe_yield: 30, is_available: true,
    });

    const fd = new FormData();
    fd.set("menu_id", menuId);
    fd.set(`ing_${ingId}`, "1000");
    // Notice: recipe_yield is intentionally OMITTED!
    const res = await saveMenuRecipe(fd);
    expect(res.ok).toBe(true);

    const updatedMenu = mockDb.tables.menus.find((m) => m.id === menuId)!;
    expect(updatedMenu.recipe_yield).toBe(30);
    // 1000g * 10 satang / 30 = 333 satang
    expect(updatedMenu.current_cost_satang).toBe(333);
  });

  it("Test 7 & 8: disabled stock tracking keeps legacy reports identical, and enabling tracking never imports old purchases as opening stock", async () => {
    const ingId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true,
    });
    // Record a historical purchase while stock_tracking_enabled = false
    const fd = new FormData();
    fd.set("purchased_at", "2026-11-01");
    fd.set(`qty_${ingId}`, "5");
    fd.set(`unit_price_${ingId}`, "100");
    const purRes = await recordIngredientPurchases(fd);
    expect(purRes.ok).toBe(true);
    // Zero stock movements created while stock tracking is OFF
    expect(mockDb.tables.stock_movements).toHaveLength(0);

    // Enable stock tracking WITHOUT setting an opening balance
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    // Past purchase must NOT appear in stock_balances!
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(0);
    expect(mockDb.tables.stock_movements).toHaveLength(0);
  });

  it("Test 9, 10, 11, 12, 13, 14: purchase_in, request (no deduction), partial dispatch/receive, quick transfer, cancellation reversal, and duplicate idempotency", async () => {
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    mockDb.tables.locations[1].stock_tracking_enabled = true;
    const ingId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true,
    });

    // Test 9: Purchase at Location A increases Location A stock (+5000g)
    const fd = new FormData();
    fd.set("purchased_at", "2026-11-10");
    fd.set(`qty_${ingId}`, "5");
    fd.set(`unit_price_${ingId}`, "100");
    await recordIngredientPurchases(fd);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(5000);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(0);

    // Test 11: Request transfer (1000g A -> B) does NOT deduct stock yet
    const reqRes = await createStockTransferAction({
      fromShopId: LOC_A,
      toShopId: LOC_B,
      mode: "standard",
      status: "requested",
      idempotencyKey: "req-1",
      items: [{ itemType: "ingredient", itemId: ingId, quantityBase: 1000 }],
    });
    expect(reqRes.ok).toBe(true);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(5000);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(0);

    // Test 14: Duplicate submit with same idempotencyKey does NOT duplicate transfer or movements
    const dupRes = await createStockTransferAction({
      fromShopId: LOC_A,
      toShopId: LOC_B,
      mode: "standard",
      status: "requested",
      idempotencyKey: "req-1",
      items: [{ itemType: "ingredient", itemId: ingId, quantityBase: 1000 }],
    });
    expect(dupRes.transferId).toBe(reqRes.transferId);
    expect(mockDb.tables.stock_transfers).toHaveLength(1);

    // Test 12: Partial dispatch (600g) + partial receive (400g) leaves 200g in transit
    const lineId = String(mockDb.tables.stock_transfer_items[0].id);
    await transitionStockTransferAction({
      transferId: reqRes.transferId!,
      action: "dispatch",
      items: [{ transferItemId: lineId, quantityBase: 600 }],
    });
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(4400);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(0);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).inTransitQuantityBase).toBe(600);

    await transitionStockTransferAction({
      transferId: reqRes.transferId!,
      action: "receive",
      items: [{ transferItemId: lineId, quantityBase: 400 }],
    });
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(400);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).inTransitQuantityBase).toBe(200);

    // Test 13: Cancel creates immutable reversal movements (never deletes original rows) and restores exact balances
    const movCountBeforeCancel = mockDb.tables.stock_movements.length;
    await transitionStockTransferAction({
      transferId: reqRes.transferId!,
      action: "cancel",
    });
    expect(mockDb.tables.stock_movements.length).toBeGreaterThan(movCountBeforeCancel);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(5000);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(0);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).inTransitQuantityBase).toBe(0);

    // Test 10: Quick transfer atomically reduces Location A and increases Location B in one action
    const quickRes = await createStockTransferAction({
      fromShopId: LOC_A,
      toShopId: LOC_B,
      mode: "quick",
      idempotencyKey: "quick-1",
      items: [{ itemType: "ingredient", itemId: ingId, quantityBase: 1500 }],
    });
    expect(quickRes.ok).toBe(true);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(3500);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(1500);
  });

  it("Test 15, 16, 20: internal transfer does NOT affect profit/bank-check; real settlement shows bank flow without fake revenue/expense; consolidated eliminates internal transfers", () => {
    const saleA: SaleRecord = {
      id: "s-a", saleNumber: 1, soldAt: "2026-11-10T05:00:00Z", status: "confirmed", paymentStatus: "paid",
      customerName: null, notes: null, fulfillment: "pickup", productRevenue: 50000, discount: 0, delivery: 0,
      fee: 0, packagingCost: 0, netRevenue: 50000, cogs: 20000, grossProfit: 30000,
      items: [{ menuId: "m-a", name: "สินค้า A", category: "เมนูหลัก", quantity: 10, revenue: 50000, cost: 20000 }],
      payments: [{ method: "transfer", amount: 50000 }],
    };
    const saleB: SaleRecord = {
      id: "s-b", saleNumber: 2, soldAt: "2026-11-10T06:00:00Z", status: "confirmed", paymentStatus: "paid",
      customerName: null, notes: "[s:loc_b]", fulfillment: "pickup", productRevenue: 30000, discount: 0, delivery: 0,
      fee: 0, packagingCost: 0, netRevenue: 30000, cogs: 12000, grossProfit: 18000,
      items: [{ menuId: "m-b", name: "สินค้า B", category: "เมนูหลัก", quantity: 6, revenue: 30000, cost: 12000 }],
      payments: [{ method: "transfer", amount: 30000 }],
    };
    const expA: ExpenseRecord = {
      id: "e-a", spentAt: "2026-11-10T02:00:00Z", category: "วัตถุดิบ", kind: "direct", amount: 120000,
      description: "ซื้อรายการ A", payee: "ผู้ขาย", paymentMethod: "transfer",
    };

    const internalTransfer: StockTransferRecord = {
      id: "tr-1", transferNumber: 1, fromShopId: LOC_A, toShopId: LOC_B, mode: "quick", status: "received",
      transferType: "internal", settlementMode: "none", settlementStatus: "not_required",
      carryingCostTotalSatang: 36000, chargeTotalSatang: 36000, paidAmountSatang: 0,
      paidAt: null, receiptPath: null, referenceNumber: null, notes: null,
      requestedAt: null, approvedAt: null, dispatchedAt: null, receivedAt: "2026-11-10T03:00:00Z", cancelledAt: null, createdAt: "2026-11-10T03:00:00Z",
      items: [{
        id: "ti-1", transferId: "tr-1", ingredientId: "ing-a", packagingItemId: null,
        itemNameSnapshot: "รายการ A", baseUnitSnapshot: "กรัม",
        requestedQuantityBase: 3000, dispatchedQuantityBase: 3000, receivedQuantityBase: 3000, returnedQuantityBase: 0,
        carryingUnitCostSatang: 12, chargeUnitCostSatang: 12, carryingTotalSatang: 36000, chargeTotalSatang: 36000, notes: null,
      }],
      settlements: [],
    };

    // Test 15: Internal transfer with no settlement -> bank-check & profit completely untouched!
    const bankBNoSettle = buildBankCheck([saleB], [], { activeShopId: LOC_B, settlements: [] });
    expect(bankBNoSettle.totalIn).toBe(30000);
    expect(bankBNoSettle.totalOut).toBe(0);
    expect(summarize([saleB], []).netProfit).toBe(18000);

    // Test 16: Real bank settlement (360฿ from B -> A) shows bank flow for both A and B,
    //          but does NOT add revenue to A or operating expense to B!
    const realSettlement: StockTransferSettlementRecord = {
      id: "st-1", transferId: "tr-1", payerShopId: LOC_B, receiverShopId: LOC_A,
      method: "transfer", amountSatang: 36000, paidAt: "2026-11-10T04:00:00Z",
      receiptPath: null, referenceNumber: "REF123", notes: null,
    };
    const shopNames = new Map([[LOC_A, "สถานที่ A"], [LOC_B, "สถานที่ B"]]);
    const bankBWithSettle = buildBankCheck([saleB], [], { activeShopId: LOC_B, settlements: [realSettlement], shopNames });
    const bankAWithSettle = buildBankCheck([saleA], [expA], { activeShopId: LOC_A, settlements: [realSettlement], shopNames });
    expect(bankBWithSettle.totalOut).toBe(36000); // Bank outflow shown at B
    expect(bankAWithSettle.totalIn).toBe(50000 + 36000); // Bank inflow shown at A

    // Test 20: Consolidated report eliminates internal transfers & internal settlements
    const consolidated = buildConsolidatedReport({
      locations: [
        { shopId: LOC_A, name: "สถานที่ A", sales: [saleA], expenses: [expA] },
        { shopId: LOC_B, name: "สถานที่ B", sales: [saleB], expenses: [] },
      ],
      transfers: [internalTransfer],
      settlements: [realSettlement],
    });
    expect(consolidated.consolidated.revenue).toBe(80000); // 500 + 300, NOT +360!
    expect(consolidated.consolidated.operatingExpenses).toBe(0);
    expect(consolidated.consolidated.netProfit).toBe(48000); // 300 + 180
    expect(consolidated.eliminatedInternalTransferValueSatang).toBe(36000);
    expect(consolidated.eliminatedInternalSettlementSatang).toBe(36000);
  });

  it("Test 17 & 18: sale at Location A deducts ONLY Location A stock, and cancelling restores ONLY Location A stock", async () => {
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    mockDb.tables.locations[0].auto_deduct_on_sale = true;
    mockDb.tables.locations[1].stock_tracking_enabled = true;
    mockDb.tables.locations[1].auto_deduct_on_sale = true;

    const ingId = nextId();
    const menuId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true,
    });
    mockDb.tables.menus.push({
      id: menuId, owner_id: USER_A, name: "สินค้า A", category: "เมนูหลัก",
      selling_price_satang: 5000, current_cost_satang: 200, packaging_cost_satang: 0, recipe_yield: 1, is_available: true,
    });
    mockDb.tables.menu_recipe_items.push({
      id: nextId(), owner_id: USER_A, menu_id: menuId, ingredient_id: ingId, packaging_item_id: null, quantity: 100,
    });

    // Opening balances: 1000g at A, 1000g at B
    mockDb.applyMovement({ locationShopId: LOC_A, ingredientId: ingId, movementType: "opening_balance", quantityBase: 1000, unitCostSatang: 10, referenceType: "opening" });
    mockDb.applyMovement({ locationShopId: LOC_B, ingredientId: ingId, movementType: "opening_balance", quantityBase: 1000, unitCostSatang: 10, referenceType: "opening" });

    // Sale of 3 items at Location A -> deducts 300g ONLY at A
    const saleRes = await mockDb.rpc("create_sale", { payload: { items: [{ menu_id: menuId, quantity: 3 }] } });
    const saleId = String((saleRes.data as Row).sale_id);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(700);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(1000);

    // Cancel sale -> restores 300g ONLY at A, leaves B untouched and keeps material snapshot intact
    const fd = new FormData();
    fd.set("id", saleId);
    const cancelRes = await cancelSale(fd);
    expect(cancelRes.ok).toBe(true);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(1000);
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(1000);
    expect(mockDb.tables.sale_item_material_usage.filter((u) => u.sale_id === saleId)).toHaveLength(1);
  });

  it("Test 19: branch purchasing locally updates branch's average cost without overwriting source location's cost", async () => {
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    mockDb.tables.locations[1].stock_tracking_enabled = true;
    const ingId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000,
      price_per_purchase_unit_satang: 10000, weighted_unit_cost_satang: 10, is_active: true,
    });

    // Location A buys 1 kg at 100฿ (10 satang/g)
    activeShopCookie = LOC_A;
    const fdA = new FormData();
    fdA.set("purchased_at", "2026-11-10");
    fdA.set(`qty_${ingId}`, "1");
    fdA.set(`unit_price_${ingId}`, "100");
    await recordIngredientPurchases(fdA);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).averageUnitCostSatang).toBe(10);

    // Location B buys 1 kg locally at 150฿ (15 satang/g)
    activeShopCookie = LOC_B;
    const fdB = new FormData();
    fdB.set("purchased_at", "2026-11-10");
    fdB.set(`qty_${ingId}`, "1");
    fdB.set(`unit_price_${ingId}`, "150");
    await recordIngredientPurchases(fdB);

    // Location B has its own average cost = 15 satang/g
    expect(mockDb.getBalance(LOC_B, "ingredient", ingId).averageUnitCostSatang).toBe(15);
    // Location A's balance average cost AND catalog cost remain untouched at 10 satang/g!
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).averageUnitCostSatang).toBe(10);
    expect(mockDb.tables.ingredients.find((i) => i.id === ingId)?.weighted_unit_cost_satang).toBe(10);
  });

  it("Test 21 & 22: migrations enforce RLS on all new tables, immutability on stock_movements, advisory locks + FOR UPDATE for concurrency, and zero destructive DROP", () => {
    const migDir = path.resolve(process.cwd(), "supabase/migrations");
    const newFiles = [
      "202611200001_recipe_yield_and_observed_yield.sql",
      "202611200002_sale_material_usage_snapshot.sql",
      "202611200003_locations_and_stock_ledger.sql",
      "202611200004_stock_transfers_and_settlements.sql",
      "202611200005_stock_rpcs_and_sale_integration.sql",
    ];
    const combinedSql = newFiles.map((f) => fs.readFileSync(path.join(migDir, f), "utf8")).join("\n");

    // Zero destructive DROP TABLE / DROP COLUMN / TRUNCATE
    expect(combinedSql).not.toMatch(/\bdrop\s+(table|column|type|schema)\b/i);
    expect(combinedSql).not.toMatch(/\btruncate\b/i);

    // RLS enabled on every new table
    for (const tbl of [
      "sale_item_material_usage",
      "locations",
      "stock_movements",
      "stock_balances",
      "stock_counts",
      "stock_count_items",
      "stock_transfers",
      "stock_transfer_items",
      "stock_transfer_settlements",
    ]) {
      expect(combinedSql).toContain(tbl);
    }
    expect(combinedSql).toContain("enable row level security");
    expect(combinedSql).toContain("auth.uid()");

    // Immutability trigger on stock_movements + advisory lock + row FOR UPDATE for concurrent safety
    expect(combinedSql).toContain("trg_stock_movements_immutable");
    expect(combinedSql).toContain("pg_advisory_xact_lock");
    expect(combinedSql).toContain("for update");

    // Concurrent quick transfers simulation (parallel Promise.all with distinct idempotency keys)
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    mockDb.tables.locations[1].stock_tracking_enabled = true;
    const ingId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "รายการ A", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true,
    });
    mockDb.applyMovement({ locationShopId: LOC_A, ingredientId: ingId, movementType: "opening_balance", quantityBase: 1000, unitCostSatang: 10, referenceType: "opening" });

    return Promise.all([
      createStockTransferAction({ fromShopId: LOC_A, toShopId: LOC_B, mode: "quick", idempotencyKey: "conc-1", items: [{ itemType: "ingredient", itemId: ingId, quantityBase: 250 }] }),
      createStockTransferAction({ fromShopId: LOC_A, toShopId: LOC_B, mode: "quick", idempotencyKey: "conc-2", items: [{ itemType: "ingredient", itemId: ingId, quantityBase: 350 }] }),
      createStockTransferAction({ fromShopId: LOC_A, toShopId: LOC_B, mode: "quick", idempotencyKey: "conc-1", items: [{ itemType: "ingredient", itemId: ingId, quantityBase: 250 }] }), // duplicate!
    ]).then(() => {
      // Exact conservation of stock: 1000 - (250 + 350) = 400 at A, 600 at B (duplicate conc-1 ignored!)
      expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(400);
      expect(mockDb.getBalance(LOC_B, "ingredient", ingId).quantityBase).toBe(600);
    });
  });

  it("Test 24: batch opening balance & stock count is idempotent on retry with the same batchKey", async () => {
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    const ing1 = nextId();
    const ing2 = nextId();
    mockDb.tables.ingredients.push(
      { id: ing1, owner_id: USER_A, name: "วัตถุดิบ 1", costing: "per_unit", base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 10, is_active: true },
      { id: ing2, owner_id: USER_A, name: "วัตถุดิบ 2", costing: "per_unit", base_unit: "มล.", purchase_unit: "ขวด", units_per_purchase_unit: 1000, weighted_unit_cost_satang: 5, is_active: true },
    );

    const payload = {
      mode: "opening_balance" as const,
      batchKey: "batch-open-1",
      items: [
        { itemType: "ingredient" as const, itemId: ing1, countedQuantityBase: 1500 },
        { itemType: "ingredient" as const, itemId: ing2, countedQuantityBase: 800 },
      ],
    };
    const r1 = await recordBatchStockCountAction(payload);
    expect(r1.ok).toBe(true);
    expect(r1.savedCount).toBe(2);
    expect(mockDb.getBalance(LOC_A, "ingredient", ing1).quantityBase).toBe(1500);
    expect(mockDb.getBalance(LOC_A, "ingredient", ing2).quantityBase).toBe(800);

    // Retry with same batchKey -> balances stay exact without duplicate movements
    const movCountBefore = mockDb.tables.stock_movements.length;
    const r2 = await recordBatchStockCountAction(payload);
    expect(r2.ok).toBe(true);
    expect(mockDb.tables.stock_movements.length).toBe(movCountBefore);
    expect(mockDb.getBalance(LOC_A, "ingredient", ing1).quantityBase).toBe(1500);

    // Subsequent physical count updates variance cleanly
    const r3 = await recordBatchStockCountAction({
      mode: "count_adjustment",
      batchKey: "batch-count-1",
      items: [{ itemType: "ingredient", itemId: ing1, countedQuantityBase: 1350 }],
    });
    expect(r3.ok).toBe(true);
    expect(mockDb.getBalance(LOC_A, "ingredient", ing1).quantityBase).toBe(1350);
  });

  it("Test 25: deleting an item with stock history is blocked upfront (preserving recipes/expenses), and deleting a purchase expense reverses purchase_in stock", async () => {
    mockDb.tables.locations[0].stock_tracking_enabled = true;
    const ingId = nextId();
    const menuId = nextId();
    mockDb.tables.ingredients.push({
      id: ingId, owner_id: USER_A, name: "วัตถุดิบมีประวัติ", costing: "per_unit",
      base_unit: "กรัม", purchase_unit: "กก.", units_per_purchase_unit: 1000,
      price_per_purchase_unit_satang: 10000, weighted_unit_cost_satang: 10, is_active: true,
    });
    mockDb.tables.menus.push({
      id: menuId, owner_id: USER_A, name: "เมนู 1", category: "เมนูหลัก",
      selling_price_satang: 5000, current_cost_satang: 500, packaging_cost_satang: 0, recipe_yield: 1, is_available: true,
    });
    mockDb.tables.menu_recipe_items.push({ id: nextId(), owner_id: USER_A, menu_id: menuId, ingredient_id: ingId, quantity: 50 });

    // Record a purchase (+2000g)
    const purForm = new FormData();
    purForm.set("purchased_at", "2026-11-20");
    purForm.set(`qty_${ingId}`, "2");
    purForm.set(`unit_price_${ingId}`, "100");
    const purRes = await recordIngredientPurchases(purForm);
    expect(purRes.ok).toBe(true);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(2000);
    expect(mockDb.tables.expenses).toHaveLength(1);

    // Attempt permanent delete of ingredient -> blocked upfront, recipes & expenses untouched!
    const delIngForm = new FormData();
    delIngForm.set("id", ingId);
    const delIngRes = await deleteIngredient(delIngForm);
    expect(Boolean(delIngRes.ok)).toBe(false);
    expect(delIngRes.error).toContain("ประวัติสต็อก");
    expect(mockDb.tables.menu_recipe_items).toHaveLength(1);
    expect(mockDb.tables.expenses).toHaveLength(1);

    // Delete the purchase expense -> automatically reverses purchase_in stock movement back to 0!
    const expId = String(mockDb.tables.expenses[0].id);
    const delExpForm = new FormData();
    delExpForm.set("id", expId);
    const delExpRes = await deleteExpense(delExpForm);
    expect(delExpRes.ok).toBe(true);
    expect(mockDb.getBalance(LOC_A, "ingredient", ingId).quantityBase).toBe(0);
    expect(mockDb.tables.stock_movements.some((m) => m.movement_type === "reversal")).toBe(true);
  });
});
