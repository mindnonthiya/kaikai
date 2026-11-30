"use server";

import { revalidatePath } from "next/cache";
import type { ActionState } from "@/lib/action-state";
import { invalidateQueryCache } from "@/lib/data/queries";
import { LOCATION_PRESETS, type LocationPresetKey, type TransferDispatchPolicy } from "@/lib/data/inventory-types";
import { InputError, amountOrZero, dbError, money, oneOf, optionalText, quantity, runAction } from "@/lib/server-action";
import { normalizeShopId } from "@/lib/shop-scope";

const UUID = /^[0-9a-f-]{36}$/i;

function revalidateInventory() {
  invalidateQueryCache("locations");
  invalidateQueryCache("stock_balances");
  invalidateQueryCache("settings");
  revalidatePath("/inventory");
  revalidatePath("/transfers");
  revalidatePath("/ingredients");
  revalidatePath("/menus");
  revalidatePath("/sales/new");
  revalidatePath("/expenses");
  revalidatePath("/reports");
  revalidatePath("/bank-check");
  revalidatePath("/settings");
  revalidatePath("/dashboard");
  revalidatePath("/", "layout");
}

function boolField(form: FormData, name: string, fallback = false) {
  if (!form.has(name)) return fallback;
  const val = String(form.get(name) ?? "").trim().toLowerCase();
  return val === "true" || val === "on" || val === "1";
}

/**
 * Updates per-location capabilities and stock tracking feature flags.
 * Preserves existing data and NEVER fabricates opening stock from past purchases.
 */
export async function saveLocationStockSettingsAction(form: FormData): Promise<ActionState> {
  return runAction(async ({ supabase, user, shopId, catalogShopId }) => {
    const targetShopId = form.has("shop_id")
      ? normalizeShopId(String(form.get("shop_id") ?? shopId))
      : shopId;
    const stockTrackingEnabled = boolField(form, "stock_tracking_enabled", false);
    const autoDeductOnSale = stockTrackingEnabled && boolField(form, "auto_deduct_on_sale", false);
    const allowNegativeSaleStock = boolField(form, "allow_negative_sale_stock", true);
    const canSell = boolField(form, "can_sell", true);
    const canStoreStock = boolField(form, "can_store_stock", stockTrackingEnabled);
    const canPurchase = boolField(form, "can_purchase", true);
    const canSupplyOthers = boolField(form, "can_supply_others", false);
    const canProduce = boolField(form, "can_produce", false);
    const policyRaw = String(form.get("transfer_dispatch_policy") ?? "warn");
    const transferDispatchPolicy: TransferDispatchPolicy =
      policyRaw === "block" || policyRaw === "allow" ? policyRaw : "warn";
    const locationName = optionalText(form, "location_name", "ชื่อสถานที่", 80) ?? targetShopId;
    const unitLabel = optionalText(form, "unit_label", "หน่วยขายหลัก", 20) ?? "ชิ้น";

    const { data: existing } = await supabase
      .from("locations")
      .select("stock_activated_at,name,unit_label,catalog_shop_id")
      .eq("owner_id", user.id)
      .eq("shop_id", targetShopId)
      .maybeSingle();

    const now = new Date().toISOString();
    const activatedAt = stockTrackingEnabled
      ? (existing?.stock_activated_at ? String(existing.stock_activated_at) : now)
      : (existing?.stock_activated_at ? String(existing.stock_activated_at) : null);

    const { error } = await supabase.from("locations").upsert(
      {
        owner_id: user.id,
        shop_id: targetShopId,
        name: String(existing?.name ?? locationName),
        unit_label: String(existing?.unit_label ?? unitLabel),
        catalog_shop_id: String(existing?.catalog_shop_id ?? catalogShopId),
        can_sell: canSell,
        can_store_stock: canStoreStock,
        can_purchase: canPurchase,
        can_supply_others: canSupplyOthers,
        can_produce: canProduce,
        stock_tracking_enabled: stockTrackingEnabled,
        auto_deduct_on_sale: autoDeductOnSale,
        allow_negative_sale_stock: allowNegativeSaleStock,
        transfer_dispatch_policy: transferDispatchPolicy,
        stock_activated_at: activatedAt,
        updated_at: now,
      },
      { onConflict: "owner_id,shop_id" },
    );
    if (error) dbError(error);

    await supabase.from("audit_logs").insert({
      owner_id: user.id,
      entity_type: "location",
      action: "settings_updated",
      new_data: {
        shop_id: targetShopId,
        stock_tracking_enabled: stockTrackingEnabled,
        auto_deduct_on_sale: autoDeductOnSale,
        allow_negative_sale_stock: allowNegativeSaleStock,
        can_supply_others: canSupplyOthers,
      },
    });

    revalidateInventory();
    return {
      ok: true,
      message: stockTrackingEnabled
        ? "บันทึกการตั้งค่าสต็อกแล้ว (ตั้งยอดคงเหลือเริ่มต้นได้ที่หน้าสต็อก — ระบบไม่ได้นำประวัติซื้อเก่ามาบวกอัตโนมัติ)"
        : "บันทึกการตั้งค่าสถานที่แล้ว",
    };
  });
}

/**
 * Applies a configuration preset (from the 3-question setup wizard or preset picker).
 * Presets only set feature flags & capabilities — no separate business logic paths.
 */
export async function applyLocationPresetAction(form: FormData): Promise<ActionState> {
  return runAction(async ({ supabase, user, shopId, catalogShopId }) => {
    const presetKey = oneOf(
      form,
      "preset_key",
      LOCATION_PRESETS.map((p) => p.key) as [LocationPresetKey, ...LocationPresetKey[]],
      "รูปแบบการใช้งาน",
    );
    const preset = LOCATION_PRESETS.find((p) => p.key === presetKey)!;
    const { data: existing } = await supabase
      .from("locations")
      .select("name,unit_label,catalog_shop_id,stock_activated_at")
      .eq("owner_id", user.id)
      .eq("shop_id", shopId)
      .maybeSingle();

    const now = new Date().toISOString();
    const { error } = await supabase.from("locations").upsert(
      {
        owner_id: user.id,
        shop_id: shopId,
        name: String(existing?.name ?? "สถานที่ปัจจุบัน"),
        unit_label: String(existing?.unit_label ?? "ชิ้น"),
        catalog_shop_id: String(existing?.catalog_shop_id ?? catalogShopId),
        can_sell: preset.config.canSell,
        can_store_stock: preset.config.canStoreStock,
        can_purchase: preset.config.canPurchase,
        can_supply_others: preset.config.canSupplyOthers,
        can_produce: preset.config.canProduce,
        stock_tracking_enabled: preset.config.stockTrackingEnabled,
        auto_deduct_on_sale: preset.config.autoDeductOnSale,
        allow_negative_sale_stock: preset.config.allowNegativeSaleStock,
        transfer_dispatch_policy: preset.config.transferDispatchPolicy,
        stock_activated_at: preset.config.stockTrackingEnabled
          ? (existing?.stock_activated_at ? String(existing.stock_activated_at) : now)
          : (existing?.stock_activated_at ? String(existing.stock_activated_at) : null),
        preset_key: presetKey,
        updated_at: now,
      },
      { onConflict: "owner_id,shop_id" },
    );
    if (error) dbError(error);

    revalidateInventory();
    return { ok: true, message: `ตั้งค่ารูปแบบ “${preset.title}” เรียบร้อยแล้ว` };
  });
}

/**
 * Records opening balance, physical stock count, waste, return, production, or manual adjustment via RPC.
 */
export async function recordStockAdjustmentAction(form: FormData): Promise<ActionState> {
  return runAction(async ({ supabase, shopId }) => {
    const movementType = oneOf(
      form,
      "movement_type",
      [
        "opening_balance",
        "count_adjustment",
        "waste_out",
        "return_out",
        "return_in",
        "production_consume",
        "production_output",
      ] as const,
      "ประเภทรายการสต็อก",
    );
    const itemType = oneOf(form, "item_type", ["ingredient", "packaging"] as const, "ชนิดรายการ");
    const itemId = String(form.get("item_id") ?? "").trim();
    if (!UUID.test(itemId)) throw new InputError("ไม่พบรายการที่เลือก");

    const unitMode = String(form.get("unit_mode") ?? "base");
    const multiplier = Math.max(0.0001, Number(form.get("unit_multiplier") ?? "1") || 1);
    const reason = optionalText(form, "reason", "เหตุผล", 160);
    const notes = optionalText(form, "notes", "หมายเหตุ", 300);
    const idempotencyKey = optionalText(form, "idempotency_key", "รหัสกันซ้ำ", 120);
    const countType = String(form.get("count_type") ?? "periodic");

    const payload: Record<string, unknown> = {
      location_shop_id: shopId,
      movement_type: movementType,
      ingredient_id: itemType === "ingredient" ? itemId : null,
      packaging_item_id: itemType === "packaging" ? itemId : null,
      reason,
      notes,
      count_type: countType === "opening" || countType === "closing" ? countType : "periodic",
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    };

    if (movementType === "opening_balance" || movementType === "count_adjustment") {
      const rawCounted = amountOrZero(form, "counted_quantity", "จำนวนที่นับได้");
      payload.counted_quantity_base = Math.round(rawCounted * (unitMode === "purchase" ? multiplier : 1) * 10_000) / 10_000;
    } else {
      const rawQty = quantity(form, "quantity", "จำนวน")!;
      payload.quantity_base = Math.round(rawQty * (unitMode === "purchase" ? multiplier : 1) * 10_000) / 10_000;
    }

    const rawUnitCost = String(form.get("unit_cost_baht") ?? "").trim();
    if (rawUnitCost !== "") {
      const costSatang = money(form, "unit_cost_baht", "ต้นทุนต่อหน่วย");
      payload.unit_cost_satang = unitMode === "purchase" ? costSatang / multiplier : costSatang;
    }

    const { error } = await supabase.rpc("record_stock_adjustment", { payload });
    if (error) dbError(error);

    revalidateInventory();
    return {
      ok: true,
      message:
        movementType === "opening_balance"
          ? "ตั้งยอดคงเหลือเริ่มต้นและบันทึกในบัญชีสต็อกแล้ว"
          : movementType === "count_adjustment"
            ? "บันทึกยอดนับสต็อกและปรับยอดเรียบร้อยแล้ว"
            : "บันทึกความเคลื่อนไหวสต็อกแล้ว",
    };
  });
}

export type BatchStockCountPayload = {
  mode: "opening_balance" | "count_adjustment";
  countType?: "opening" | "periodic" | "closing";
  reason?: string | null;
  batchKey?: string;
  items: Array<{
    itemType: "ingredient" | "packaging";
    itemId: string;
    countedQuantityBase: number;
  }>;
};

/**
 * Records opening balances or physical stock counts for multiple items in one action.
 * Each item uses a deterministic idempotency key (`batch:<batchKey>:<type>:<id>`) so retries never double-apply.
 */
export async function recordBatchStockCountAction(
  input: BatchStockCountPayload,
): Promise<ActionState & { savedCount?: number }> {
  return runAction(async ({ supabase, shopId }) => {
    const mode = input.mode === "opening_balance" ? "opening_balance" : "count_adjustment";
    const countType =
      mode === "opening_balance"
        ? "opening"
        : input.countType === "closing"
          ? "closing"
          : "periodic";
    const reason =
      input.reason?.trim().slice(0, 160) ||
      (mode === "opening_balance" ? "ตั้งยอดคงเหลือเริ่มต้น (แบบกลุ่ม)" : "นับสต็อกจริง (แบบกลุ่ม)");
    const batchKey = input.batchKey?.trim().slice(0, 80) || crypto.randomUUID();

    const deduped = new Map<string, { itemType: "ingredient" | "packaging"; itemId: string; countedQuantityBase: number }>();
    for (const raw of input.items ?? []) {
      const itemType = raw.itemType === "packaging" ? "packaging" : "ingredient";
      const itemId = String(raw.itemId ?? "").trim();
      if (!UUID.test(itemId)) continue;
      if (!Number.isFinite(raw.countedQuantityBase) || raw.countedQuantityBase < 0) {
        throw new InputError("จำนวนที่นับได้ต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป");
      }
      deduped.set(`${itemType}:${itemId}`, {
        itemType,
        itemId,
        countedQuantityBase: Math.round(raw.countedQuantityBase * 10_000) / 10_000,
      });
    }

    const cleanItems = Array.from(deduped.values());
    if (cleanItems.length === 0) {
      throw new InputError("กรุณากรอกจำนวนอย่างน้อย 1 รายการก่อนบันทึก");
    }

    let savedCount = 0;
    const failedErrors: string[] = [];
    for (const it of cleanItems) {
      const payload: Record<string, unknown> = {
        location_shop_id: shopId,
        movement_type: mode,
        ingredient_id: it.itemType === "ingredient" ? it.itemId : null,
        packaging_item_id: it.itemType === "packaging" ? it.itemId : null,
        counted_quantity_base: it.countedQuantityBase,
        count_type: countType,
        reason,
        idempotency_key: `batch:${batchKey}:${it.itemType}:${it.itemId}`,
      };
      const { error } = await supabase.rpc("record_stock_adjustment", { payload });
      if (error) {
        failedErrors.push(error.message);
      } else {
        savedCount += 1;
      }
    }

    revalidateInventory();
    if (failedErrors.length > 0 && savedCount === 0) {
      throw new InputError(`บันทึกไม่สำเร็จ: ${failedErrors[0]}`);
    }
    if (failedErrors.length > 0) {
      return {
        ok: true,
        savedCount,
        message: `บันทึกสำเร็จ ${savedCount} รายการ (ไม่สำเร็จ ${failedErrors.length} รายการ: ${failedErrors[0]})`,
      };
    }
    return {
      ok: true,
      savedCount,
      message:
        mode === "opening_balance"
          ? `ตั้งยอดเริ่มต้นเรียบร้อยแล้ว ${savedCount} รายการ`
          : `บันทึกยอดนับสต็อกและปรับยอดเรียบร้อยแล้ว ${savedCount} รายการ`,
    };
  });
}

/**
 * Reverses an existing stock movement immutably (never deletes the original ledger entry).
 */
export async function reverseStockMovementAction(form: FormData): Promise<ActionState> {
  return runAction(async ({ supabase }) => {
    const movementId = String(form.get("movement_id") ?? "").trim();
    if (!UUID.test(movementId)) throw new InputError("ไม่พบรายการเคลื่อนไหวสต็อก");
    const reason = optionalText(form, "reason", "เหตุผลการยกเลิก", 160) ?? "ยกเลิกรายการ";

    const { error } = await supabase.rpc("reverse_stock_movement", {
      p_movement_id: movementId,
      p_reason: reason,
    });
    if (error) dbError(error);

    revalidateInventory();
    return { ok: true, message: "ยกเลิกรายการด้วยรายการย้อนกลับ (reversal) เรียบร้อยแล้ว" };
  });
}

export type CreateTransferPayload = {
  fromShopId: string;
  toShopId: string;
  mode: "standard" | "quick" | "return";
  status?: "draft" | "requested";
  transferType?: "internal" | "external";
  settlementMode?: "none" | "pending" | "transfer" | "cash";
  notes?: string | null;
  idempotencyKey?: string;
  items: Array<{
    itemType: "ingredient" | "packaging";
    itemId: string;
    quantityBase: number;
    chargeUnitCostSatang?: number | null;
    notes?: string | null;
  }>;
};

/**
 * Creates a draft, requested, or quick inter-location transfer atomically via RPC.
 */
export async function createStockTransferAction(input: CreateTransferPayload): Promise<ActionState & { transferId?: string; warnings?: unknown[] }> {
  return runAction(async ({ supabase }) => {
    const fromShopId = normalizeShopId(input.fromShopId);
    const toShopId = normalizeShopId(input.toShopId);
    if (fromShopId === toShopId) {
      throw new InputError("สถานที่ต้นทางและปลายทางต้องเป็นคนละแห่ง");
    }
    const cleanItems = (input.items ?? []).filter((it) => UUID.test(it.itemId) && Number.isFinite(it.quantityBase) && it.quantityBase > 0);
    if (cleanItems.length === 0) {
      throw new InputError("กรุณาเลือกอย่างน้อย 1 รายการและระบุจำนวนมากกว่า 0");
    }

    const { data, error } = await supabase.rpc("create_stock_transfer", {
      payload: {
        from_shop_id: fromShopId,
        to_shop_id: toShopId,
        mode: input.mode,
        status: input.status ?? "requested",
        transfer_type: input.transferType ?? "internal",
        settlement_mode: input.settlementMode ?? "none",
        notes: input.notes?.trim() || null,
        idempotency_key: input.idempotencyKey || crypto.randomUUID(),
        items: cleanItems.map((it) => ({
          ingredient_id: it.itemType === "ingredient" ? it.itemId : null,
          packaging_item_id: it.itemType === "packaging" ? it.itemId : null,
          quantity_base: Math.round(it.quantityBase * 10_000) / 10_000,
          ...(it.chargeUnitCostSatang !== undefined && it.chargeUnitCostSatang !== null
            ? { charge_unit_cost_satang: it.chargeUnitCostSatang }
            : {}),
          notes: it.notes?.trim() || null,
        })),
      },
    });
    if (error) dbError(error);

    revalidateInventory();
    const res = (data ?? {}) as Record<string, unknown>;
    const warnings = Array.isArray(res.warnings) ? res.warnings : [];
    const warningSuffix =
      warnings.length > 0 ? ` (คำเตือน: สต็อกต้นทางไม่พอ ${warnings.length} รายการ)` : "";

    return {
      ok: true,
      transferId: res.transfer_id ? String(res.transfer_id) : undefined,
      warnings,
      message:
        input.mode === "quick"
          ? `โอนสินค้าเสร็จสมบูรณ์แล้ว${warningSuffix}`
          : input.status === "draft"
            ? "บันทึกร่างใบโอนแล้ว"
            : "ส่งคำขอโอนสินค้าแล้ว (ยังไม่ตัดสต็อกจนกว่าจะยืนยันส่งของ)",
    };
  });
}

export type TransitionTransferPayload = {
  transferId: string;
  action: "approve" | "dispatch" | "receive" | "return" | "reject" | "cancel" | "settle";
  reason?: string | null;
  idempotencyKey?: string;
  items?: Array<{ transferItemId: string; quantityBase: number }>;
  amountSatang?: number;
  method?: "transfer" | "cash";
  referenceNumber?: string | null;
  receiptPath?: string | null;
};

/**
 * Transitions an inter-location stock transfer atomically (approve/dispatch/receive/return/reject/cancel/settle).
 */
export async function transitionStockTransferAction(input: TransitionTransferPayload): Promise<ActionState & { warnings?: unknown[] }> {
  return runAction(async ({ supabase }) => {
    if (!UUID.test(input.transferId)) throw new InputError("ไม่พบรายการโอนสินค้า");

    const payload: Record<string, unknown> = {
      transfer_id: input.transferId,
      action: input.action,
      reason: input.reason?.trim() || null,
      idempotency_key: input.idempotencyKey || crypto.randomUUID(),
    };
    if (input.items && input.items.length > 0) {
      payload.items = input.items
        .filter((i) => UUID.test(i.transferItemId) && i.quantityBase > 0)
        .map((i) => ({
          transfer_item_id: i.transferItemId,
          quantity_base: Math.round(i.quantityBase * 10_000) / 10_000,
        }));
    }
    if (input.action === "settle") {
      payload.amount_satang = Math.round(Number(input.amountSatang ?? 0));
      payload.method = input.method === "cash" ? "cash" : "transfer";
      payload.reference_number = input.referenceNumber?.trim() || null;
      payload.receipt_path = input.receiptPath?.trim() || null;
    }

    const { data, error } = await supabase.rpc("transition_stock_transfer", { payload });
    if (error) dbError(error);

    revalidateInventory();
    const res = (data ?? {}) as Record<string, unknown>;
    const warnings = Array.isArray(res.warnings) ? res.warnings : [];
    const labels: Record<TransitionTransferPayload["action"], string> = {
      approve: "อนุมัติใบโอนแล้ว",
      dispatch: warnings.length > 0 ? `บันทึกส่งออกแล้ว (คำเตือน: สต็อกต้นทางติดลบ ${warnings.length} รายการ)` : "บันทึกการส่งสินค้าแล้ว (อยู่ระหว่างขนส่ง)",
      receive: "บันทึกรับสินค้าเข้าสต็อกปลายทางแล้ว",
      return: "บันทึกการส่งคืนสินค้าเรียบร้อยแล้ว",
      reject: "ปฏิเสธคำขอโอนแล้ว",
      cancel: "ยกเลิกรายการและสร้างรายการย้อนกลับ (reversal) เรียบร้อยแล้ว",
      settle: "บันทึกการเคลียร์ยอดเงินระหว่างสถานที่แล้ว",
    };
    return { ok: true, warnings, message: labels[input.action] };
  });
}

/** Rebuilds stock_balances from the immutable stock_movements ledger for auditing/repair. */
export async function rebuildStockBalancesAction(): Promise<ActionState> {
  return runAction(async ({ supabase, shopId }) => {
    const { data, error } = await supabase.rpc("rebuild_stock_balances", {
      p_location_shop_id: shopId,
    });
    if (error) dbError(error);
    revalidateInventory();
    const count = Number((data as Record<string, unknown> | null)?.replayed_movements ?? 0);
    return { ok: true, message: `คำนวณยอดคงเหลือใหม่จากบัญชีสต็อกแล้ว (${count} รายการ)` };
  });
}
