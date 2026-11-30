import { describe, expect, it } from "vitest";
import { recipeCostParts, recipeIngredientBreakdown } from "./analytics";
import {
  computeActualMaterialUsage,
  computeIngredientYieldEstimate,
  estimateRemainingServings,
  isPhysicalUnitConversion,
  resolveEffectiveRecipeYield,
  theoreticalServingsPerPurchaseUnit,
} from "./inventory-math";
import type { IngredientRecord, MenuRecord, RecipeItemRecord, SaleRecord } from "./data/types";

const makeIngredient = (over: Partial<IngredientRecord> = {}): IngredientRecord => ({
  id: "ing-a",
  name: "วัตถุดิบ A",
  category: "ระบุในสูตร",
  costing: "per_unit",
  baseUnit: "กรัม",
  purchaseUnit: "กก.",
  unitsPerPurchaseUnit: 1000,
  yieldAuto: false,
  yieldUpdatedAt: null,
  pricePerPurchaseUnit: 10000,
  unitCost: 10,
  isActive: true,
  ...over,
});

const makeSale = (items: SaleRecord["items"], over: Partial<SaleRecord> = {}): SaleRecord => ({
  id: "sale-1",
  saleNumber: 1,
  soldAt: "2026-11-10T05:00:00.000Z",
  status: "confirmed",
  paymentStatus: "paid",
  customerName: null,
  notes: null,
  fulfillment: "pickup",
  productRevenue: 10000,
  discount: 0,
  delivery: 0,
  fee: 0,
  packagingCost: 0,
  netRevenue: 10000,
  cogs: 4000,
  grossProfit: 6000,
  items,
  payments: [{ method: "transfer", amount: 10000 }],
  ...over,
});

describe("Phase 1: recipe yield, mixed units, and theoretical yield math", () => {
  it("Test 1: 1 กก. = 1,000 กรัม and usage 20 กรัม yields 50 items", () => {
    expect(theoreticalServingsPerPurchaseUnit(1000, 20)).toBe(50);
  });

  it("Test 2 & 3: batch recipe 1,000g yielding 30 items divides ingredient cost by 30 while packaging stays per 1 sold item", () => {
    const recipe: RecipeItemRecord[] = [
      { id: "r1", menuId: "item-a", ingredientId: "ing-a", packagingItemId: null, quantity: 1000 },
      { id: "r2", menuId: "item-a", ingredientId: null, packagingItemId: "pack-a", quantity: 1 },
    ];
    // 1000g * 9 satang/g = 9000 satang / 30 = 300 satang per item; packaging = 250 satang per item (NOT divided by 30)
    const parts = recipeCostParts(recipe, new Map([["ing-a", 9]]), new Map([["pack-a", 250]]), 30);
    expect(parts).toEqual({ ingredients: 300, packaging: 250 });
  });

  it("Test 4: mixed-unit recipe (grams + ml + eggs) never computes a bogus combined quantity percentage", () => {
    const ingredients: IngredientRecord[] = [
      makeIngredient({ id: "ing-1", name: "รายการ A", baseUnit: "กรัม", unitCost: 5 }),
      makeIngredient({ id: "ing-2", name: "รายการ B", baseUnit: "กรัม", unitCost: 3 }),
      makeIngredient({ id: "ing-3", name: "รายการ C", baseUnit: "มล.", unitCost: 4 }),
      makeIngredient({ id: "ing-4", name: "รายการ D", baseUnit: "ฟอง", unitCost: 400 }),
    ];
    const items: RecipeItemRecord[] = [
      { id: "1", menuId: "item-a", ingredientId: "ing-1", packagingItemId: null, quantity: 800 }, // 4000 satang
      { id: "2", menuId: "item-a", ingredientId: "ing-2", packagingItemId: null, quantity: 200 }, // 600 satang
      { id: "3", menuId: "item-a", ingredientId: "ing-3", packagingItemId: null, quantity: 500 }, // 2000 satang
      { id: "4", menuId: "item-a", ingredientId: "ing-4", packagingItemId: null, quantity: 2 },   // 800 satang
    ];
    const breakdown = recipeIngredientBreakdown(items, ingredients, 10);
    expect(breakdown.hasMixedUnits).toBe(true);
    expect(breakdown.totalRecipeQuantity).toBeNull();
    // Every row has null overall quantityShareBps, but valid costShareBps and perServingQuantity
    for (const row of breakdown.rows) {
      expect(row.quantityShareBps).toBeNull();
      expect(row.costShareBps).toBeGreaterThan(0);
    }
    const ing1 = breakdown.rows.find((r) => r.ingredientId === "ing-1")!;
    const ing2 = breakdown.rows.find((r) => r.ingredientId === "ing-2")!;
    const ing3 = breakdown.rows.find((r) => r.ingredientId === "ing-3")!;
    const ing4 = breakdown.rows.find((r) => r.ingredientId === "ing-4")!;
    expect(ing1.perServingQuantity).toBe(80);
    expect(ing1.sameUnitQuantityShareBps).toBe(8000); // 800 / (800+200) within grams
    expect(ing2.sameUnitQuantityShareBps).toBe(2000); // 200 / (800+200) within grams
    expect(ing3.sameUnitQuantityShareBps).toBeUndefined(); // sole ml item
    expect(ing4.sameUnitQuantityShareBps).toBeUndefined(); // sole egg item
    // Cost shares still sum to ~100%
    const costSum = breakdown.rows.reduce((s, r) => s + r.costShareBps, 0);
    expect(Math.abs(costSum - 10_000)).toBeLessThanOrEqual(2);
  });

  it("Acceptance case: sales-mix weighted average (70% * 20g + 30% * 30g = 23g -> 43.48/kg, 95% usable -> 41.30/kg)", () => {
    const ing = makeIngredient({ id: "ing-a", name: "วัตถุดิบ A", purchaseUnit: "กก.", baseUnit: "กรัม", unitsPerPurchaseUnit: 1000 });
    const menus: Array<Pick<MenuRecord, "id" | "name" | "recipeYield">> = [
      { id: "item-a", name: "สินค้า A", recipeYield: 1 },
      { id: "item-b", name: "สินค้า B", recipeYield: 1 },
    ];
    const recipeItems: RecipeItemRecord[] = [
      { id: "r1", menuId: "item-a", ingredientId: "ing-a", packagingItemId: null, quantity: 20 },
      { id: "r2", menuId: "item-b", ingredientId: "ing-a", packagingItemId: null, quantity: 30 },
    ];
    const sales: SaleRecord[] = [
      makeSale([
        { menuId: "item-a", name: "สินค้า A", category: "เมนูหลัก", quantity: 70, revenue: 70000, cost: 28000 },
        { menuId: "item-b", name: "สินค้า B", category: "เมนูหลัก", quantity: 30, revenue: 30000, cost: 12000 },
      ]),
    ];

    const est = computeIngredientYieldEstimate({
      ingredient: ing,
      recipeItems,
      menus,
      sales,
      usableRatio: 0.95,
    });

    expect(est).not.toBeNull();
    expect(est!.confidence).toBe("estimated");
    expect(est!.basis).toBe("sales_mix_estimate");
    expect(est!.weightedAvgUsagePerItem).toBe(23);
    expect(est!.salesMixServingsPerPurchaseUnit).toBe(43.48);
    expect(est!.adjustedServingsPerPurchaseUnit).toBe(41.3);
    expect(est!.menus.find((m) => m.menuId === "item-a")?.theoreticalServingsPerPurchaseUnit).toBe(50);
    expect(est!.menus.find((m) => m.menuId === "item-b")?.theoreticalServingsPerPurchaseUnit).toBe(33.33);
  });

  it("never produces theoretical item counts for pooled ingredients", () => {
    const pooled = makeIngredient({ id: "ing-pooled", costing: "pooled", baseUnit: "บาท", purchaseUnit: "บาท", unitsPerPurchaseUnit: 1 });
    expect(
      computeIngredientYieldEstimate({
        ingredient: pooled,
        recipeItems: [],
        menus: [],
        sales: [],
      }),
    ).toBeNull();
  });

  it("guards physical unit conversions from sales-based yield overwrite", () => {
    expect(isPhysicalUnitConversion("กก.", "กรัม")).toBe(true);
    expect(isPhysicalUnitConversion("kg", "g")).toBe(true);
    expect(isPhysicalUnitConversion("ลิตร", "มล.")).toBe(true);
    expect(isPhysicalUnitConversion("กก.", "ชิ้น")).toBe(false);
    expect(isPhysicalUnitConversion("ถัง", "เสิร์ฟ")).toBe(false);
    expect(isPhysicalUnitConversion("แผง", "ฟอง")).toBe(false);
  });

  it("resolves recipe_yield from column first with safe legacy fallback", () => {
    expect(resolveEffectiveRecipeYield(30, 10)).toBe(30);
    expect(resolveEffectiveRecipeYield(null, 20)).toBe(20);
    expect(resolveEffectiveRecipeYield(1, 25)).toBe(25); // legacy setting not yet backfilled
    expect(resolveEffectiveRecipeYield(1, undefined)).toBe(1);
    expect(resolveEffectiveRecipeYield(undefined, undefined)).toBe(1);
  });

  it("computes actual usage, waste, unexplained variance, and confidence levels", () => {
    const verified = computeActualMaterialUsage({
      openingBase: 1000,
      purchaseInBase: 2000,
      transferInBase: 500,
      closingBase: 800,
      transferOutBase: 300,
      returnOutBase: 100,
      wasteOutBase: 50,
      theoreticalUsedBase: 2200,
      hasOpeningCount: true,
      hasClosingCount: true,
      hasMovements: true,
    });
    // 1000 + 2000 + 500 - 800 - 300 - 100 - 50 = 2250
    expect(verified.actualUsedBase).toBe(2250);
    expect(verified.wasteOutBase).toBe(50);
    expect(verified.unexplainedVarianceBase).toBe(50);
    expect(verified.confidence).toBe("verified");
    expect(estimateRemainingServings(800, 23)).toBe(34);
  });
});
