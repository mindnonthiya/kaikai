// Pure domain engine for stock ledger simulation, inter-location settlement bank flow,
// consolidated reporting (with internal transfer elimination), and Phase 7 material/yield reporting.

import { countsAsRevenue, summarize, type Summary } from "@/lib/analytics";
import type {
  ExpenseRecord,
  IngredientRecord,
  MenuRecord,
  PurchaseRecord,
  RecipeItemRecord,
  SaleRecord,
} from "@/lib/data/types";
import type {
  SaleMaterialUsageRecord,
  StockBalanceRecord,
  StockCountRecord,
  StockMovementRecord,
  StockMovementType,
  StockTransferRecord,
  StockTransferSettlementRecord,
} from "@/lib/data/inventory-types";
import {
  computeActualMaterialUsage,
  computeIngredientYieldEstimate,
  estimateRemainingServings,
  resolveEffectiveRecipeYield,
  roundQty,
  type CalculationBasis,
  type ConfidenceLevel,
  type MenuYieldEntry,
} from "@/lib/inventory-math";
import { roundedMaterialCost } from "@/lib/money";

export type BalanceState = {
  quantityBase: number;
  inTransitQuantityBase: number;
  inventoryValueSatang: number;
  averageUnitCostSatang: number;
};

/**
 * Pure moving-weighted-average transition matching `public.apply_stock_movement` in PostgreSQL.
 */
export function applyMovementToBalanceState(
  current: BalanceState,
  movement: {
    movementType: StockMovementType;
    quantityBase: number;
    unitCostSatang?: number | null;
    inventoryValueSatang?: number | null;
    catalogUnitCostSatang?: number;
  },
): { next: BalanceState; appliedUnitCostSatang: number; appliedValueSatang: number } {
  const unitCost =
    movement.unitCostSatang !== undefined && movement.unitCostSatang !== null
      ? movement.unitCostSatang
      : current.averageUnitCostSatang > 0
        ? current.averageUnitCostSatang
        : (movement.catalogUnitCostSatang ?? 0);
  const valueDelta =
    movement.inventoryValueSatang !== undefined && movement.inventoryValueSatang !== null
      ? movement.inventoryValueSatang
      : Math.round(movement.quantityBase * unitCost);

  if (movement.movementType === "transfer_in_transit") {
    return {
      next: {
        ...current,
        inTransitQuantityBase: Math.max(0, roundQty(current.inTransitQuantityBase + movement.quantityBase, 4)),
      },
      appliedUnitCostSatang: unitCost,
      appliedValueSatang: valueDelta,
    };
  }

  const newQty = roundQty(current.quantityBase + movement.quantityBase, 4);
  let newAvg: number;
  let newVal: number;
  if (newQty > 0) {
    if (movement.quantityBase > 0) {
      if (current.quantityBase <= 0) {
        newAvg = unitCost;
        newVal = Math.round(newQty * newAvg);
      } else {
        newVal = Math.max(0, current.inventoryValueSatang + valueDelta);
        newAvg = roundQty(newVal / newQty, 6);
      }
    } else {
      newAvg = current.averageUnitCostSatang > 0 ? current.averageUnitCostSatang : unitCost;
      newVal = Math.round(newQty * newAvg);
    }
  } else {
    newAvg = current.averageUnitCostSatang > 0 ? current.averageUnitCostSatang : unitCost;
    newVal = Math.round(newQty * newAvg);
  }

  return {
    next: {
      quantityBase: newQty,
      inTransitQuantityBase: current.inTransitQuantityBase,
      inventoryValueSatang: newVal,
      averageUnitCostSatang: Math.max(0, newAvg),
    },
    appliedUnitCostSatang: unitCost,
    appliedValueSatang: valueDelta,
  };
}

export type LocationFinanceBreakdown = {
  shopId: string;
  name: string;
  summary: Summary;
  /** Value of internal stock transfers received by this location (informational; NOT operating expense or revenue). */
  internalTransferInCostSatang: number;
  /** Value of internal stock transfers sent out from this location. */
  internalTransferOutCostSatang: number;
  /** Actual transfer-settlement cash/bank outflow paid by this location. */
  settlementPaidSatang: number;
  /** Actual transfer-settlement cash/bank inflow received by this location. */
  settlementReceivedSatang: number;
};

export type ConsolidatedReport = {
  locations: LocationFinanceBreakdown[];
  /** Consolidated totals across all included locations with internal transfers & settlements eliminated. */
  consolidated: Summary;
  /** Sum of internal transfer carrying values eliminated between included locations. */
  eliminatedInternalTransferValueSatang: number;
  /** Sum of internal settlement money flows eliminated between included locations. */
  eliminatedInternalSettlementSatang: number;
};

/**
 * Builds per-location and consolidated summaries across multiple locations.
 *
 * Accounting guarantees:
 * - Internal stock transfers NEVER add to revenue, operating expenses, COGS, or net profit.
 * - Settlements between locations included in the consolidated set eliminate to 0.
 * - Existing single-shop numbers remain 100% identical to `summarize(sales, expenses)`.
 */
export function buildConsolidatedReport(input: {
  locations: Array<{ shopId: string; name: string; sales: SaleRecord[]; expenses: ExpenseRecord[] }>;
  transfers: StockTransferRecord[];
  settlements: StockTransferSettlementRecord[];
}): ConsolidatedReport {
  const includedIds = new Set(input.locations.map((l) => l.shopId));
  const activeTransfers = input.transfers.filter(
    (t) => t.status !== "cancelled" && t.status !== "rejected" && t.status !== "draft",
  );

  let eliminatedInternalTransferValueSatang = 0;
  let eliminatedInternalSettlementSatang = 0;

  const perLocation: LocationFinanceBreakdown[] = input.locations.map((loc) => {
    const summary = summarize(loc.sales, loc.expenses);
    let inCost = 0;
    let outCost = 0;
    for (const t of activeTransfers) {
      if (t.transferType !== "internal") continue;
      // Only count value actually dispatched/received
      const movedValue = t.items.reduce((sum, item) => {
        const qty = t.toShopId === loc.shopId ? item.receivedQuantityBase : item.dispatchedQuantityBase;
        return sum + Math.round(qty * item.carryingUnitCostSatang);
      }, 0);
      if (t.toShopId === loc.shopId) inCost += movedValue;
      if (t.fromShopId === loc.shopId) outCost += movedValue;
    }

    let paid = 0;
    let received = 0;
    for (const s of input.settlements) {
      if (s.payerShopId === loc.shopId) paid += s.amountSatang;
      if (s.receiverShopId === loc.shopId) received += s.amountSatang;
    }

    return {
      shopId: loc.shopId,
      name: loc.name,
      summary,
      internalTransferInCostSatang: inCost,
      internalTransferOutCostSatang: outCost,
      settlementPaidSatang: paid,
      settlementReceivedSatang: received,
    };
  });

  for (const t of activeTransfers) {
    if (t.transferType === "internal" && includedIds.has(t.fromShopId) && includedIds.has(t.toShopId)) {
      const movedValue = t.items.reduce(
        (sum, item) => sum + Math.round(item.receivedQuantityBase * item.carryingUnitCostSatang),
        0,
      );
      eliminatedInternalTransferValueSatang += movedValue;
    }
  }
  for (const s of input.settlements) {
    if (includedIds.has(s.payerShopId) && includedIds.has(s.receiverShopId)) {
      eliminatedInternalSettlementSatang += s.amountSatang;
    }
  }

  const allSales = input.locations.flatMap((l) => l.sales);
  const allExpenses = input.locations.flatMap((l) => l.expenses);
  const consolidated = summarize(allSales, allExpenses);

  return {
    locations: perLocation,
    consolidated,
    eliminatedInternalTransferValueSatang,
    eliminatedInternalSettlementSatang,
  };
}

export type MaterialYieldReportRow = {
  ingredientId: string;
  name: string;
  purchaseUnit: string;
  baseUnit: string;
  unitsPerPurchaseUnit: number;
  unitCost: number;
  /** Number of recipes using this ingredient. */
  menusCount: number;
  /** Per-menu theoretical breakdown (1 purchase unit -> N sold items). */
  menus: MenuYieldEntry[];
  /** Weighted average usage per sold item based on sales mix. */
  weightedAvgUsagePerItem: number | null;
  /** Expected sold items per 1 purchase unit based on sales mix (or single recipe). */
  expectedItemsPerPurchaseUnit: number | null;
  /** Related confirmed sold items count in the selected period. */
  relatedSoldItemsCount: number;
  /** Theoretical usage in base units (uses sale snapshots when available, falls back to current recipe). */
  theoreticalUsedBase: number;
  /** How many of the confirmed sales lines came from immutable snapshots vs current-recipe fallback. */
  snapshotCoverageRatio: number;
  /** Theoretical cost in satang. */
  theoreticalCostSatang: number;
  /** Actual usage from stock movements & counts (null if stock tracking is OFF or no stock data). */
  actualUsedBase: number | null;
  /** Realized yield (relatedSoldItemsCount / (actualUsedBase / unitsPerPurchaseUnit)) when actual usage > 0. */
  actualYieldPerPurchaseUnit: number | null;
  /** Logged waste in base units. */
  wasteOutBase: number;
  /** Unexplained variance (actualUsedBase - theoreticalUsedBase) when actual usage is known. */
  varianceBase: number | null;
  /** Current on-hand stock balance in base units (null if stock tracking is OFF). */
  onHandBase: number | null;
  /** Quantity currently in transit into this location (base units). */
  inTransitBase: number;
  /** Estimated remaining sold items supported by current on-hand stock. */
  estimatedRemainingItems: number | null;
  /** Actual purchases recorded in the period. */
  purchasedQuantity: number;
  purchasedAmountSatang: number;
  /** Transfers in/out (base units) in the period. */
  transferInBase: number;
  transferOutBase: number;
  /** Basis & confidence level of the reported usage/yield figures. */
  usageBasis: CalculationBasis;
  usageConfidence: ConfidenceLevel;
  yieldConfidence: ConfidenceLevel;
};

/**
 * Builds the Phase 7 ingredient yield, usage, stock, variance, and confidence report.
 *
 * Rules:
 * - Never fabricates actual usage when stock tracking is OFF.
 * - Uses `sale_item_material_usage` snapshots first; falls back to current recipe ONLY for legacy sales
 *   without snapshots and explicitly marks them as `estimated`.
 * - Pooled ingredients are excluded (no physical units).
 */
export function buildMaterialYieldReport(input: {
  ingredients: IngredientRecord[];
  menus: MenuRecord[];
  recipeItems: RecipeItemRecord[];
  sales: SaleRecord[];
  purchases: PurchaseRecord[];
  snapshots: SaleMaterialUsageRecord[];
  movements: StockMovementRecord[];
  balances: StockBalanceRecord[];
  counts: StockCountRecord[];
  stockTrackingEnabled: boolean;
  stockActivatedAt?: string | null;
  menuYields?: Map<string, number>;
}): MaterialYieldReportRow[] {
  const {
    ingredients,
    menus,
    recipeItems,
    sales,
    purchases,
    snapshots,
    movements,
    balances,
    counts,
    stockTrackingEnabled,
    menuYields,
  } = input;

  const perUnitIngs = ingredients.filter((i) => i.costing === "per_unit");
  const confirmedSales = sales.filter(countsAsRevenue);
  const confirmedSaleIds = new Set(confirmedSales.map((s) => s.id));
  const menuMap = new Map(menus.map((m) => [m.id, m]));

  // Index snapshots by saleId & ingredientId
  const snapshotSaleIds = new Set<string>();
  const snapshotUsedByIng = new Map<string, number>();
  const snapshotCostByIng = new Map<string, number>();
  for (const snap of snapshots) {
    if (!confirmedSaleIds.has(snap.saleId) || !snap.ingredientId) continue;
    snapshotSaleIds.add(snap.saleId);
    snapshotUsedByIng.set(snap.ingredientId, (snapshotUsedByIng.get(snap.ingredientId) ?? 0) + snap.quantityBase);
    snapshotCostByIng.set(snap.ingredientId, (snapshotCostByIng.get(snap.ingredientId) ?? 0) + snap.totalCostSatang);
  }

  // Fallback recipe map for legacy sales that have no snapshot
  const menuRecipePerServing = new Map<string, Array<{ ingredientId: string; perServingQty: number }>>();
  for (const r of recipeItems) {
    if (!r.ingredientId || r.quantity <= 0) continue;
    const menu = menuMap.get(r.menuId);
    const divisor = resolveEffectiveRecipeYield(menu?.recipeYield, menuYields?.get(r.menuId));
    const list = menuRecipePerServing.get(r.menuId) ?? [];
    list.push({ ingredientId: r.ingredientId, perServingQty: r.quantity / divisor });
    menuRecipePerServing.set(r.menuId, list);
  }

  const fallbackUsedByIng = new Map<string, number>();
  let totalRecipeLinesCount = 0;
  let snapshotRecipeLinesCount = 0;
  for (const sale of confirmedSales) {
    const hasSnap = snapshotSaleIds.has(sale.id);
    for (const item of sale.items) {
      if (!item.menuId || item.quantity <= 0) continue;
      const lines = menuRecipePerServing.get(item.menuId);
      if (!lines || lines.length === 0) continue;
      totalRecipeLinesCount += 1;
      if (hasSnap) {
        snapshotRecipeLinesCount += 1;
        continue;
      }
      for (const line of lines) {
        fallbackUsedByIng.set(
          line.ingredientId,
          (fallbackUsedByIng.get(line.ingredientId) ?? 0) + line.perServingQty * item.quantity,
        );
      }
    }
  }
  const snapshotCoverageRatio =
    totalRecipeLinesCount > 0 ? roundQty(snapshotRecipeLinesCount / totalRecipeLinesCount, 4) : 0;

  // Purchases by ingredient
  const boughtQtyByIng = new Map<string, number>();
  const boughtAmtByIng = new Map<string, number>();
  for (const p of purchases) {
    boughtAmtByIng.set(p.ingredientId, (boughtAmtByIng.get(p.ingredientId) ?? 0) + p.price);
    if (p.purchasedQuantity && p.purchasedQuantity > 0) {
      boughtQtyByIng.set(p.ingredientId, (boughtQtyByIng.get(p.ingredientId) ?? 0) + p.purchasedQuantity);
    }
  }

  // Balances by ingredient (summed if consolidated across multiple locations)
  const balanceByIng = new Map<string, { onHand: number; inTransit: number }>();
  for (const b of balances) {
    if (b.itemType !== "ingredient") continue;
    const prev = balanceByIng.get(b.itemId) ?? { onHand: 0, inTransit: 0 };
    balanceByIng.set(b.itemId, {
      onHand: roundQty(prev.onHand + b.quantityBase, 4),
      inTransit: roundQty(prev.inTransit + b.inTransitQuantityBase, 4),
    });
  }

  // Movement aggregates in period by ingredient
  const movByIng = new Map<
    string,
    {
      opening: number;
      purchaseIn: number;
      transferIn: number;
      transferOut: number;
      returnOut: number;
      wasteOut: number;
      saleOut: number;
      count: number;
    }
  >();
  for (const m of movements) {
    if (m.itemType !== "ingredient" || m.movementType === "transfer_in_transit") continue;
    const acc = movByIng.get(m.itemId) ?? {
      opening: 0,
      purchaseIn: 0,
      transferIn: 0,
      transferOut: 0,
      returnOut: 0,
      wasteOut: 0,
      saleOut: 0,
      count: 0,
    };
    acc.count += 1;
    if (m.movementType === "opening_balance") acc.opening += m.quantityBase;
    else if (m.movementType === "purchase_in") acc.purchaseIn += m.quantityBase;
    else if (m.movementType === "transfer_in") acc.transferIn += m.quantityBase;
    else if (m.movementType === "transfer_out") acc.transferOut += Math.abs(m.quantityBase);
    else if (m.movementType === "return_out") acc.returnOut += Math.abs(m.quantityBase);
    else if (m.movementType === "waste_out") acc.wasteOut += Math.abs(m.quantityBase);
    else if (m.movementType === "sale_out") acc.saleOut += Math.abs(m.quantityBase);
    else if (m.movementType === "sale_cancel_in") acc.saleOut = Math.max(0, acc.saleOut - Math.abs(m.quantityBase));
    movByIng.set(m.itemId, acc);
  }

  // Count records per ingredient for verified/observed classification
  const countTypesByIng = new Map<string, Set<string>>();
  for (const c of counts) {
    for (const item of c.items) {
      if (!item.ingredientId) continue;
      const set = countTypesByIng.get(item.ingredientId) ?? new Set<string>();
      set.add(c.countType);
      countTypesByIng.set(item.ingredientId, set);
    }
  }

  const rows: MaterialYieldReportRow[] = [];

  for (const ing of perUnitIngs) {
    const yieldEst = computeIngredientYieldEstimate({
      ingredient: ing,
      recipeItems,
      menus,
      sales: confirmedSales,
      menuYields,
    });

    const snapUsed = snapshotUsedByIng.get(ing.id) ?? 0;
    const fallbackUsed = fallbackUsedByIng.get(ing.id) ?? 0;
    const theoreticalUsedBase = roundQty(snapUsed + fallbackUsed, 4);
    const snapCost = snapshotCostByIng.get(ing.id) ?? 0;
    const fallbackCost = fallbackUsed > 0 ? roundedMaterialCost([{ unitCost: ing.unitCost, quantity: fallbackUsed }]) : 0;
    const theoreticalCostSatang = snapCost + fallbackCost;

    const purchasedQty = roundQty(boughtQtyByIng.get(ing.id) ?? 0, 2);
    const purchasedAmt = boughtAmtByIng.get(ing.id) ?? 0;
    const bal = balanceByIng.get(ing.id);
    const mov = movByIng.get(ing.id);
    const countTypes = countTypesByIng.get(ing.id);
    const hasOpeningCount = Boolean(countTypes?.has("opening") || (mov && mov.opening > 0));
    const hasClosingCount = Boolean(countTypes?.has("closing") || countTypes?.has("periodic"));
    const hasMovements = Boolean(mov && mov.count > 0);

    if (
      !ing.isActive &&
      theoreticalUsedBase === 0 &&
      purchasedAmt === 0 &&
      (yieldEst?.menus.length ?? 0) === 0 &&
      !bal
    ) {
      continue;
    }

    let actualUsedBase: number | null = null;
    let varianceBase: number | null = null;
    let actualYieldPerPurchaseUnit: number | null = null;
    let usageBasis: CalculationBasis;
    let usageConfidence: ConfidenceLevel;

    if (stockTrackingEnabled && (hasMovements || hasOpeningCount || hasClosingCount)) {
      const calc = computeActualMaterialUsage({
        openingBase: mov?.opening ?? 0,
        purchaseInBase: mov?.purchaseIn ?? 0,
        transferInBase: mov?.transferIn ?? 0,
        closingBase: bal?.onHand ?? 0,
        transferOutBase: mov?.transferOut ?? 0,
        returnOutBase: mov?.returnOut ?? 0,
        wasteOutBase: mov?.wasteOut ?? 0,
        theoreticalUsedBase,
        hasOpeningCount,
        hasClosingCount,
        hasMovements,
      });
      actualUsedBase = calc.actualUsedBase;
      varianceBase = calc.unexplainedVarianceBase;
      usageBasis = calc.basis;
      usageConfidence = calc.confidence;

      const linkedSold = yieldEst?.totalLinkedItemsSold ?? 0;
      if (linkedSold > 0 && actualUsedBase > 0 && ing.unitsPerPurchaseUnit > 0) {
        const purchaseUnitsConsumed = actualUsedBase / ing.unitsPerPurchaseUnit;
        actualYieldPerPurchaseUnit = purchaseUnitsConsumed > 0 ? roundQty(linkedSold / purchaseUnitsConsumed, 2) : null;
      }
    } else if (theoreticalUsedBase > 0) {
      usageBasis = snapUsed > 0 && fallbackUsed === 0 ? "snapshot_usage" : "current_recipe_fallback";
      usageConfidence = snapUsed > 0 && fallbackUsed === 0 ? "theoretical" : "estimated";
    } else {
      usageBasis = "insufficient_data";
      usageConfidence = "incomplete";
    }

    const onHandBase = stockTrackingEnabled && bal ? bal.onHand : null;
    const inTransitBase = stockTrackingEnabled && bal ? bal.inTransit : 0;
    const estimatedRemainingItems =
      onHandBase !== null
        ? estimateRemainingServings(onHandBase, yieldEst?.weightedAvgUsagePerItem)
        : null;

    rows.push({
      ingredientId: ing.id,
      name: ing.name,
      purchaseUnit: ing.purchaseUnit,
      baseUnit: ing.baseUnit,
      unitsPerPurchaseUnit: ing.unitsPerPurchaseUnit,
      unitCost: ing.unitCost,
      menusCount: yieldEst?.menus.length ?? 0,
      menus: yieldEst?.menus ?? [],
      weightedAvgUsagePerItem: yieldEst?.weightedAvgUsagePerItem ?? null,
      expectedItemsPerPurchaseUnit: yieldEst?.salesMixServingsPerPurchaseUnit ?? null,
      relatedSoldItemsCount: yieldEst?.totalLinkedItemsSold ?? 0,
      theoreticalUsedBase,
      snapshotCoverageRatio,
      theoreticalCostSatang,
      actualUsedBase,
      actualYieldPerPurchaseUnit,
      wasteOutBase: roundQty(mov?.wasteOut ?? 0, 4),
      varianceBase,
      onHandBase,
      inTransitBase,
      estimatedRemainingItems,
      purchasedQuantity: purchasedQty,
      purchasedAmountSatang: purchasedAmt,
      transferInBase: roundQty(mov?.transferIn ?? 0, 4),
      transferOutBase: roundQty(mov?.transferOut ?? 0, 4),
      usageBasis,
      usageConfidence,
      yieldConfidence: yieldEst?.confidence ?? "incomplete",
    });
  }

  return rows.sort(
    (a, b) =>
      b.theoreticalCostSatang - a.theoreticalCostSatang ||
      b.purchasedAmountSatang - a.purchasedAmountSatang ||
      a.name.localeCompare(b.name, "th"),
  );
}
