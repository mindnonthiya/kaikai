// Pure domain calculations for theoretical yield, sales-mix yield estimates,
// physical unit conversion guards, stock usage/variance, and data confidence badges.
// Neutral business language — works for any food, cafe, bakery, or retail shop.

import type { IngredientRecord, MenuRecord, RecipeItemRecord, SaleRecord } from "@/lib/data/types";
import { countsAsRevenue } from "@/lib/analytics";

export type ConfidenceLevel = "theoretical" | "estimated" | "observed" | "verified" | "incomplete";

export type CalculationBasis =
  | "recipe_formula"
  | "sales_mix_estimate"
  | "current_recipe_fallback"
  | "snapshot_usage"
  | "partial_stock_count"
  | "verified_ledger"
  | "insufficient_data";

export const CONFIDENCE_BADGE_LABELS: Record<ConfidenceLevel, string> = {
  theoretical: "ตามสูตร",
  estimated: "ค่าประมาณ",
  observed: "จากยอดนับ",
  verified: "ตรวจสอบแล้ว",
  incomplete: "ข้อมูลไม่ครบ",
};

export const CONFIDENCE_BADGE_DESCRIPTIONS: Record<ConfidenceLevel, string> = {
  theoretical: "คำนวณจากปริมาณที่ระบุไว้ในสูตรและจำนวนผลผลิตต่อสูตร",
  estimated: "ประมาณจากสูตรปัจจุบันหรือสัดส่วนยอดขายในช่วงเวลาที่เลือก ไม่ใช่การใช้จริง",
  observed: "คำนวณจากความเคลื่อนไหวสต็อกหรือการนับสต็อกบางส่วน",
  verified: "มีข้อมูลยอดตั้งต้น ความเคลื่อนไหว และยอดนับปลายงวดครบถ้วน",
  incomplete: "ข้อมูลยังไม่เพียงพอสำหรับการคำนวณ กรุณาตั้งสูตรหรือบันทึกสต็อกเพิ่มเติม",
};

/**
 * Normalizes unit strings for equality comparison (e.g. "กรัม", "g", "มล.", "ml").
 */
export function normalizeUnitName(unit: string | null | undefined): string {
  const raw = (unit ?? "").normalize("NFKC").trim().toLowerCase().replace(/\.$/, "");
  if (raw === "g" || raw === "gm" || raw === "gram" || raw === "grams" || raw === "กรัม") return "g";
  if (raw === "kg" || raw === "กก" || raw === "กิโล" || raw === "กิโลกรัม") return "kg";
  if (raw === "ml" || raw === "มล" || raw === "มิลลิลิตร") return "ml";
  if (raw === "l" || raw === "lt" || raw === "liter" || raw === "litre" || raw === "ลิตร") return "l";
  return raw;
}

/**
 * Returns true if the purchase->base pair represents a fixed physical unit conversion
 * (such as kg -> g or liter -> ml) that must NEVER be overwritten by sales-based yield estimates.
 */
export function isPhysicalUnitConversion(purchaseUnit: string | null | undefined, baseUnit: string | null | undefined): boolean {
  const p = normalizeUnitName(purchaseUnit);
  const b = normalizeUnitName(baseUnit);
  if (!p || !b) return false;
  if (p === "kg" && b === "g") return true;
  if (p === "l" && b === "ml") return true;
  if (p === b && (p === "g" || p === "kg" || p === "ml" || p === "l")) return true;
  return false;
}

export function roundQty(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Theoretical sold items per 1 purchase unit for a single item's recipe:
 *   servings = (unitsPerPurchaseUnit * usableRatio) / perServingQty
 * Returns null for invalid/zero values.
 */
export function theoreticalServingsPerPurchaseUnit(
  unitsPerPurchaseUnit: number,
  perServingQty: number,
  usableRatio = 1,
): number | null {
  if (
    !Number.isFinite(unitsPerPurchaseUnit) ||
    unitsPerPurchaseUnit <= 0 ||
    !Number.isFinite(perServingQty) ||
    perServingQty <= 0 ||
    !Number.isFinite(usableRatio) ||
    usableRatio <= 0 ||
    usableRatio > 1
  ) {
    return null;
  }
  return (unitsPerPurchaseUnit * usableRatio) / perServingQty;
}

export type MenuYieldEntry = {
  menuId: string;
  menuName: string;
  perServingQty: number;
  theoreticalServingsPerPurchaseUnit: number;
  soldQty: number;
  salesShareBps: number;
};

export type IngredientYieldEstimate = {
  ingredientId: string;
  name: string;
  purchaseUnit: string;
  baseUnit: string;
  unitsPerPurchaseUnit: number;
  /** Distinct menu recipes using this ingredient (theoretical per menu). */
  menus: MenuYieldEntry[];
  /** Sales-mix weighted average usage in base units per sold item across linked menus. */
  weightedAvgUsagePerItem: number | null;
  /** Expected sold items per 1 purchase unit based on sales mix (without waste deduction). */
  salesMixServingsPerPurchaseUnit: number | null;
  /** Expected sold items per 1 purchase unit after usable/waste ratio (e.g. 0.95 = 5% waste). */
  usableRatio: number;
  adjustedServingsPerPurchaseUnit: number | null;
  totalLinkedItemsSold: number;
  basis: CalculationBasis;
  confidence: ConfidenceLevel;
};

/**
 * Computes theoretical per-menu yield ("1 purchase unit -> N sold items") AND
 * sales-mix weighted average yield over a window (e.g. 7 / 30 / 90 days).
 *
 * Pooled ingredients have no physical unit quantity, so this returns null for them.
 */
export function computeIngredientYieldEstimate(input: {
  ingredient: Pick<IngredientRecord, "id" | "name" | "costing" | "purchaseUnit" | "baseUnit" | "unitsPerPurchaseUnit">;
  recipeItems: RecipeItemRecord[];
  menus: Array<Pick<MenuRecord, "id" | "name" | "recipeYield">>;
  sales: SaleRecord[];
  menuYields?: Map<string, number>;
  usableRatio?: number;
}): IngredientYieldEstimate | null {
  const { ingredient, recipeItems, menus, sales, menuYields, usableRatio = 1 } = input;
  if (ingredient.costing === "pooled") return null;
  if (!Number.isFinite(ingredient.unitsPerPurchaseUnit) || ingredient.unitsPerPurchaseUnit <= 0) return null;

  const safeUsableRatio = Number.isFinite(usableRatio) && usableRatio > 0 && usableRatio <= 1 ? usableRatio : 1;
  const menuMap = new Map(menus.map((m) => [m.id, m]));

  // Aggregate recipe usage per menu for this ingredient
  const perMenuQty = new Map<string, number>();
  for (const r of recipeItems) {
    if (r.ingredientId !== ingredient.id || r.quantity <= 0) continue;
    const menu = menuMap.get(r.menuId);
    const yieldDivisor = resolveEffectiveRecipeYield(menu?.recipeYield, menuYields?.get(r.menuId));
    const perServing = r.quantity / yieldDivisor;
    perMenuQty.set(r.menuId, (perMenuQty.get(r.menuId) ?? 0) + perServing);
  }

  // Count confirmed sales quantities per linked menu
  const soldByMenu = new Map<string, number>();
  for (const sale of sales.filter(countsAsRevenue)) {
    for (const item of sale.items) {
      if (!item.menuId || item.quantity <= 0 || !perMenuQty.has(item.menuId)) continue;
      soldByMenu.set(item.menuId, (soldByMenu.get(item.menuId) ?? 0) + item.quantity);
    }
  }

  let totalLinkedItemsSold = 0;
  for (const qty of soldByMenu.values()) totalLinkedItemsSold += qty;

  const menuEntries: MenuYieldEntry[] = [];
  for (const [menuId, perServingQty] of perMenuQty.entries()) {
    const soldQty = soldByMenu.get(menuId) ?? 0;
    const theoretical = theoreticalServingsPerPurchaseUnit(ingredient.unitsPerPurchaseUnit, perServingQty, 1);
    if (theoretical === null) continue;
    menuEntries.push({
      menuId,
      menuName: menuMap.get(menuId)?.name ?? "รายการ",
      perServingQty: roundQty(perServingQty, 4),
      theoreticalServingsPerPurchaseUnit: roundQty(theoretical, 2),
      soldQty,
      salesShareBps: totalLinkedItemsSold > 0 ? Math.round((soldQty * 10_000) / totalLinkedItemsSold) : 0,
    });
  }
  menuEntries.sort((a, b) => b.soldQty - a.soldQty || a.menuName.localeCompare(b.menuName, "th"));

  if (menuEntries.length === 0) {
    return {
      ingredientId: ingredient.id,
      name: ingredient.name,
      purchaseUnit: ingredient.purchaseUnit,
      baseUnit: ingredient.baseUnit,
      unitsPerPurchaseUnit: ingredient.unitsPerPurchaseUnit,
      menus: [],
      weightedAvgUsagePerItem: null,
      salesMixServingsPerPurchaseUnit: null,
      usableRatio: safeUsableRatio,
      adjustedServingsPerPurchaseUnit: null,
      totalLinkedItemsSold: 0,
      basis: "insufficient_data",
      confidence: "incomplete",
    };
  }

  let weightedAvgUsage: number | null = null;
  let salesMixServings: number | null = null;
  let adjustedServings: number | null = null;
  let basis: CalculationBasis = "recipe_formula";
  let confidence: ConfidenceLevel = "theoretical";

  if (totalLinkedItemsSold > 0) {
    let weightedSum = 0;
    for (const entry of menuEntries) {
      const share = entry.soldQty / totalLinkedItemsSold;
      weightedSum += share * entry.perServingQty;
    }
    if (weightedSum > 0) {
      weightedAvgUsage = roundQty(weightedSum, 4);
      const rawExpected = ingredient.unitsPerPurchaseUnit / weightedSum;
      const adjExpected = (ingredient.unitsPerPurchaseUnit * safeUsableRatio) / weightedSum;
      salesMixServings = roundQty(rawExpected, 2);
      adjustedServings = roundQty(adjExpected, 2);
      basis = "sales_mix_estimate";
      confidence = "estimated";
    }
  } else if (menuEntries.length === 1) {
    const only = menuEntries[0];
    weightedAvgUsage = only.perServingQty;
    salesMixServings = only.theoreticalServingsPerPurchaseUnit;
    adjustedServings = roundQty(
      (ingredient.unitsPerPurchaseUnit * safeUsableRatio) / only.perServingQty,
      2,
    );
    basis = "recipe_formula";
    confidence = "theoretical";
  }

  return {
    ingredientId: ingredient.id,
    name: ingredient.name,
    purchaseUnit: ingredient.purchaseUnit,
    baseUnit: ingredient.baseUnit,
    unitsPerPurchaseUnit: ingredient.unitsPerPurchaseUnit,
    menus: menuEntries,
    weightedAvgUsagePerItem: weightedAvgUsage,
    salesMixServingsPerPurchaseUnit: salesMixServings,
    usableRatio: safeUsableRatio,
    adjustedServingsPerPurchaseUnit: adjustedServings,
    totalLinkedItemsSold,
    basis,
    confidence,
  };
}

/**
 * Resolves effective recipe yield with `menus.recipe_yield` as primary source of truth
 * and `settings.menu_yields` as legacy fallback when the column hasn't been backfilled yet.
 */
export function resolveEffectiveRecipeYield(
  columnYield: number | null | undefined,
  legacySettingYield?: number | null,
): number {
  const col = Number(columnYield);
  const leg = Number(legacySettingYield);
  if (Number.isFinite(col) && col > 0) {
    // If DB still has default 1 while legacy setting holds a non-1 value prior to backfill, honor legacy fallback
    if (col === 1 && Number.isFinite(leg) && leg > 0 && leg !== 1) {
      return leg;
    }
    return col;
  }
  if (Number.isFinite(leg) && leg > 0) {
    return leg;
  }
  return 1;
}

export type ActualUsageCalculationInput = {
  openingBase: number;
  purchaseInBase: number;
  transferInBase: number;
  closingBase: number;
  transferOutBase: number;
  returnOutBase: number;
  wasteOutBase: number;
  theoreticalUsedBase: number;
  hasOpeningCount: boolean;
  hasClosingCount: boolean;
  hasMovements: boolean;
};

export type ActualUsageCalculationResult = {
  /** actual = opening + purchaseIn + transferIn - closing - transferOut - returnOut - wasteOut */
  actualUsedBase: number;
  theoreticalUsedBase: number;
  wasteOutBase: number;
  /** Unexplained variance = actualUsedBase - theoreticalUsedBase (excludes logged waste). */
  unexplainedVarianceBase: number;
  /** Estimated remaining items supported by current closing stock if weighted usage is known. */
  basis: CalculationBasis;
  confidence: ConfidenceLevel;
};

/**
 * Computes actual material consumption from stock movements & counts, separating
 * theoretical recipe usage, logged waste, and unexplained variance.
 */
export function computeActualMaterialUsage(input: ActualUsageCalculationInput): ActualUsageCalculationResult {
  const actualUsed =
    input.openingBase +
    input.purchaseInBase +
    input.transferInBase -
    input.closingBase -
    input.transferOutBase -
    input.returnOutBase -
    input.wasteOutBase;

  const roundedActual = roundQty(actualUsed, 4);
  const roundedTheoretical = roundQty(input.theoreticalUsedBase, 4);
  const roundedWaste = roundQty(input.wasteOutBase, 4);
  const variance = roundQty(roundedActual - roundedTheoretical, 4);

  let basis: CalculationBasis;
  let confidence: ConfidenceLevel;
  if (input.hasOpeningCount && input.hasClosingCount && input.hasMovements) {
    basis = "verified_ledger";
    confidence = "verified";
  } else if (input.hasOpeningCount || input.hasClosingCount || input.hasMovements) {
    basis = "partial_stock_count";
    confidence = "observed";
  } else if (input.theoreticalUsedBase > 0) {
    basis = "current_recipe_fallback";
    confidence = "estimated";
  } else {
    basis = "insufficient_data";
    confidence = "incomplete";
  }

  return {
    actualUsedBase: roundedActual,
    theoreticalUsedBase: roundedTheoretical,
    wasteOutBase: roundedWaste,
    unexplainedVarianceBase: variance,
    basis,
    confidence,
  };
}

/**
 * Estimates how many sold items the current remaining stock can support, based on average usage per item.
 */
export function estimateRemainingServings(
  remainingStockBase: number,
  usagePerItemBase: number | null | undefined,
): number | null {
  if (
    !Number.isFinite(remainingStockBase) ||
    remainingStockBase <= 0 ||
    !usagePerItemBase ||
    !Number.isFinite(usagePerItemBase) ||
    usagePerItemBase <= 0
  ) {
    return null;
  }
  return Math.floor(remainingStockBase / usagePerItemBase);
}
