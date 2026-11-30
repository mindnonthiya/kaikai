import Link from "next/link";
import { Package, SlidersHorizontal } from "lucide-react";
import { PageTitle } from "@/components/page-title";
import { InventoryHubClient, type InventoryDisplayRow } from "@/components/inventory-hub-client";
import { QuickEnableStockButton } from "@/components/location-setup-card";
import { fetchIngredients, fetchMenus, fetchMenuYields, fetchPackaging, fetchRecipeItems, fetchSales, fetchSaleSettings } from "@/lib/data/queries";
import { fetchActiveLocation, fetchLocations, fetchStockBalances, fetchStockMovements, fetchStockTransfers } from "@/lib/data/inventory-queries";
import { hasSupabaseEnv } from "@/lib/env";
import { computeIngredientYieldEstimate, estimateRemainingServings } from "@/lib/inventory-math";
import { stripShopPrefix } from "@/lib/shop-scope";
import { createClient } from "@/lib/supabase/server";
import { resolveRange } from "@/lib/time";

export default async function InventoryPage() {
  const [activeLocation, locationsData, ingredients, packaging, menus, recipeItems, menuYields, saleSettings] = await Promise.all([
    fetchActiveLocation(),
    fetchLocations(),
    fetchIngredients(),
    fetchPackaging(),
    fetchMenus(),
    fetchRecipeItems(),
    fetchMenuYields(),
    fetchSaleSettings(),
  ]);

  if (!activeLocation.stockTrackingEnabled) {
    return (
      <>
        <PageTitle
          eyebrow="คลังสินค้า"
          title={`สต็อกคงเหลือ (${activeLocation.name})`}
          description="ติดตามยอดคงเหลือ แยกตามสถานที่ พร้อมการนับสต็อกและปรับยอด"
        />
        <section className="panel" style={{ display: "grid", placeItems: "center", gap: 12, padding: 32, textAlign: "center" }}>
          <Package size={32} aria-hidden="true" />
          <h2 style={{ margin: 0 }}>สถานที่นี้ยังไม่ได้เปิดติดตามสต็อก</h2>
          <p className="muted" style={{ margin: 0, maxWidth: 460 }}>
            เพื่อไม่ให้กระทบข้อมูลเก่า ระบบจะเริ่มนับสต็อกเมื่อคุณกดเปิดใช้งานและตั้งยอดคงเหลือเริ่มต้นเองเท่านั้น
          </p>
          <QuickEnableStockButton
            location={activeLocation}
            locationsCount={locationsData.locations.length}
          />
          <Link href="/settings#inventory-settings" className="secondary-button">
            <SlidersHorizontal size={16} aria-hidden="true" />
            <span>ปรับตัวเลือกเพิ่มเติมในหน้าตั้งค่า</span>
          </Link>
        </section>
      </>
    );
  }

  const range30d = resolveRange("month", new Date(), saleSettings.dayStartHour);
  const [balances, movements, transfers, recentSales] = await Promise.all([
    fetchStockBalances(activeLocation.shopId),
    fetchStockMovements({ locationShopId: activeLocation.shopId, limit: 60 }),
    fetchStockTransfers({ locationShopId: activeLocation.shopId, limit: 60 }),
    fetchSales(range30d.start, range30d.end),
  ]);

  const balMap = new Map(balances.map((b) => [`${b.itemType}:${b.itemId}`, b]));

  const rows: InventoryDisplayRow[] = [
    ...ingredients
      .filter((i) => i.costing === "per_unit" && i.isActive)
      .map((i) => {
        const bal = balMap.get(`ingredient:${i.id}`) ?? null;
        const est = computeIngredientYieldEstimate({
          ingredient: i,
          recipeItems,
          menus,
          sales: recentSales,
          menuYields,
        });
        return {
          itemType: "ingredient" as const,
          itemId: i.id,
          name: i.name,
          baseUnit: i.baseUnit,
          purchaseUnit: i.purchaseUnit,
          unitsPerPurchaseUnit: i.unitsPerPurchaseUnit,
          catalogUnitCost: i.unitCost,
          balance: bal,
          weightedAvgUsagePerItem: est?.weightedAvgUsagePerItem ?? null,
          estimatedRemainingItems: bal ? estimateRemainingServings(bal.quantityBase, est?.weightedAvgUsagePerItem) : null,
        };
      }),
    ...packaging
      .filter((p) => p.isActive)
      .map((p) => {
        const bal = balMap.get(`packaging:${p.id}`) ?? null;
        return {
          itemType: "packaging" as const,
          itemId: p.id,
          name: p.name,
          baseUnit: p.unit,
          purchaseUnit: p.unit,
          unitsPerPurchaseUnit: 1,
          catalogUnitCost: p.unitCost,
          balance: bal,
          weightedAvgUsagePerItem: null,
          estimatedRemainingItems: null,
        };
      }),
  ];

  // Ensure transferred cross-catalog or hidden items with active balance / in-transit stock never vanish from view
  const seenKeys = new Set(rows.map((r) => `${r.itemType}:${r.itemId}`));
  const extraBalances = balances.filter(
    (b) => !seenKeys.has(`${b.itemType}:${b.itemId}`) && (b.quantityBase !== 0 || b.inTransitQuantityBase !== 0),
  );
  if (extraBalances.length > 0) {
    const ingLookup = new Map(ingredients.map((i) => [i.id, i]));
    const packLookup = new Map(packaging.map((p) => [p.id, p]));
    const missingIngIds = extraBalances
      .filter((b) => b.itemType === "ingredient" && !ingLookup.has(b.itemId))
      .map((b) => b.itemId);
    const missingPackIds = extraBalances
      .filter((b) => b.itemType === "packaging" && !packLookup.has(b.itemId))
      .map((b) => b.itemId);

    const remoteIng = new Map<string, { name: string; baseUnit: string; purchaseUnit: string; unitsPerPurchaseUnit: number; unitCost: number }>();
    const remotePack = new Map<string, { name: string; unit: string; unitCost: number }>();

    if (hasSupabaseEnv && (missingIngIds.length > 0 || missingPackIds.length > 0)) {
      const supabase = await createClient();
      if (missingIngIds.length > 0) {
        const { data } = await supabase
          .from("ingredients")
          .select("id,name,base_unit,purchase_unit,units_per_purchase_unit,weighted_unit_cost_satang")
          .in("id", missingIngIds);
        for (const r of (data ?? []) as Array<Record<string, unknown>>) {
          remoteIng.set(String(r.id), {
            name: stripShopPrefix(String(r.name ?? "")),
            baseUnit: String(r.base_unit ?? "หน่วย"),
            purchaseUnit: String(r.purchase_unit ?? r.base_unit ?? "หน่วย"),
            unitsPerPurchaseUnit: Number(r.units_per_purchase_unit ?? 1) || 1,
            unitCost: Number(r.weighted_unit_cost_satang ?? 0),
          });
        }
      }
      if (missingPackIds.length > 0) {
        const { data } = await supabase
          .from("packaging_items")
          .select("id,name,unit,unit_cost_satang")
          .in("id", missingPackIds);
        for (const r of (data ?? []) as Array<Record<string, unknown>>) {
          remotePack.set(String(r.id), {
            name: stripShopPrefix(String(r.name ?? "")),
            unit: String(r.unit ?? "ชิ้น"),
            unitCost: Number(r.unit_cost_satang ?? 0),
          });
        }
      }
    }

    for (const bal of extraBalances) {
      if (bal.itemType === "ingredient") {
        const local = ingLookup.get(bal.itemId);
        const rem = remoteIng.get(bal.itemId);
        rows.push({
          itemType: "ingredient",
          itemId: bal.itemId,
          name: local ? `${local.name} (ซ่อนอยู่)` : rem ? `${rem.name} (โอนจากคลังอื่น)` : "วัตถุดิบจากคลังอื่น",
          baseUnit: local?.baseUnit ?? rem?.baseUnit ?? "หน่วย",
          purchaseUnit: local?.purchaseUnit ?? rem?.purchaseUnit ?? "หน่วย",
          unitsPerPurchaseUnit: local?.unitsPerPurchaseUnit ?? rem?.unitsPerPurchaseUnit ?? 1,
          catalogUnitCost: local?.unitCost ?? rem?.unitCost ?? bal.averageUnitCostSatang,
          balance: bal,
          weightedAvgUsagePerItem: null,
          estimatedRemainingItems: null,
        });
      } else {
        const local = packLookup.get(bal.itemId);
        const rem = remotePack.get(bal.itemId);
        rows.push({
          itemType: "packaging",
          itemId: bal.itemId,
          name: local ? `${local.name} (ซ่อนอยู่)` : rem ? `${rem.name} (โอนจากคลังอื่น)` : "บรรจุภัณฑ์จากคลังอื่น",
          baseUnit: local?.unit ?? rem?.unit ?? "ชิ้น",
          purchaseUnit: local?.unit ?? rem?.unit ?? "ชิ้น",
          unitsPerPurchaseUnit: 1,
          catalogUnitCost: local?.unitCost ?? rem?.unitCost ?? bal.averageUnitCostSatang,
          balance: bal,
          weightedAvgUsagePerItem: null,
          estimatedRemainingItems: null,
        });
      }
    }
  }

  const pendingInCount = transfers.filter(
    (t) =>
      t.toShopId === activeLocation.shopId &&
      ["requested", "approved", "partially_dispatched", "dispatched", "partially_received"].includes(t.status),
  ).length;
  const pendingOutCount = transfers.filter(
    (t) =>
      t.fromShopId === activeLocation.shopId &&
      ["requested", "approved", "partially_dispatched"].includes(t.status),
  ).length;

  return (
    <>
      <PageTitle
        eyebrow="คลังสินค้า"
        title={`สต็อกคงเหลือ (${activeLocation.name})`}
        description="ยอดคงเหลือแยกเฉพาะสถานที่นี้ พร้อมนับสต็อก ปรับยอด และตรวจสอบย้อนหลัง"
      />
      <InventoryHubClient
        location={activeLocation}
        locationsCount={locationsData.locations.length}
        rows={rows}
        movements={movements}
        pendingInCount={pendingInCount}
        pendingOutCount={pendingOutCount}
      />
    </>
  );
}
