import { PageTitle } from "@/components/page-title";
import { TransfersClient, type TransferCatalogItem } from "@/components/transfers-client";
import { fetchIngredients, fetchPackaging } from "@/lib/data/queries";
import { fetchLocations, fetchStockBalances, fetchStockTransfers } from "@/lib/data/inventory-queries";

export default async function TransfersPage() {
  const [locationsData, ingredients, packaging, balances, transfers] = await Promise.all([
    fetchLocations(),
    fetchIngredients(),
    fetchPackaging(),
    fetchStockBalances("all"),
    fetchStockTransfers({ locationShopId: "all", limit: 100 }),
  ]);

  const catalogItems: TransferCatalogItem[] = [
    ...ingredients
      .filter((i) => i.costing === "per_unit" && i.isActive)
      .map((i) => ({
        itemType: "ingredient" as const,
        itemId: i.id,
        name: i.name,
        baseUnit: i.baseUnit,
        purchaseUnit: i.purchaseUnit,
        unitsPerPurchaseUnit: i.unitsPerPurchaseUnit,
        unitCostSatang: i.unitCost,
      })),
    ...packaging
      .filter((p) => p.isActive)
      .map((p) => ({
        itemType: "packaging" as const,
        itemId: p.id,
        name: p.name,
        baseUnit: p.unit,
        purchaseUnit: p.unit,
        unitsPerPurchaseUnit: 1,
        unitCostSatang: p.unitCost,
      })),
  ];

  return (
    <>
      <PageTitle
        eyebrow="การเคลื่อนย้ายสินค้า"
        title="โอนสินค้าระหว่างสถานที่"
        description="ขอเบิก ส่งออก รับเข้า หรือโอนด่วนระหว่างสถานที่ โดยแยกจากการเงินและบัญชีรายรับรายจ่ายชัดเจน"
      />
      <TransfersClient
        activeShopId={locationsData.activeShopId}
        locations={locationsData.locations}
        catalogItems={catalogItems}
        balances={balances}
        transfers={transfers}
      />
    </>
  );
}
