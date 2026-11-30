// Domain types, neutral labels, and configuration presets for locations,
// stock ledger, inter-location transfers, settlements, and sale material snapshots.

export type TransferDispatchPolicy = "warn" | "block" | "allow";

export type LocationPresetKey =
  | "single_no_stock"
  | "single_with_stock"
  | "multi_isolated"
  | "hub_and_branch"
  | "central_kitchen"
  | "retail_goods";

export type LocationConfig = {
  shopId: string;
  name: string;
  unitLabel: string;
  /** Catalog owner ID (ingredients & packaging master list). Distinct from stock location! */
  catalogShopId: string;
  canSell: boolean;
  canStoreStock: boolean;
  canPurchase: boolean;
  canSupplyOthers: boolean;
  canProduce: boolean;
  stockTrackingEnabled: boolean;
  autoDeductOnSale: boolean;
  allowNegativeSaleStock: boolean;
  transferDispatchPolicy: TransferDispatchPolicy;
  stockActivatedAt: string | null;
  presetKey: LocationPresetKey | null;
  isActive: boolean;
};

export type LocationPresetDefinition = {
  key: LocationPresetKey;
  title: string;
  shortDescription: string;
  config: Pick<
    LocationConfig,
    | "canSell"
    | "canStoreStock"
    | "canPurchase"
    | "canSupplyOthers"
    | "canProduce"
    | "stockTrackingEnabled"
    | "autoDeductOnSale"
    | "allowNegativeSaleStock"
    | "transferDispatchPolicy"
  >;
};

/**
 * Presets only configure feature flags & capabilities — they never branch business logic.
 */
export const LOCATION_PRESETS: readonly LocationPresetDefinition[] = [
  {
    key: "single_no_stock",
    title: "ร้านเดียว ไม่ติดตามสต็อก",
    shortDescription: "บันทึกยอดขาย ต้นทุนสูตร และรายรับรายจ่ายแบบเรียบง่าย",
    config: {
      canSell: true,
      canStoreStock: false,
      canPurchase: true,
      canSupplyOthers: false,
      canProduce: false,
      stockTrackingEnabled: false,
      autoDeductOnSale: false,
      allowNegativeSaleStock: true,
      transferDispatchPolicy: "warn",
    },
  },
  {
    key: "single_with_stock",
    title: "ร้านเดียว มีสต็อก",
    shortDescription: "ติดตามยอดคงเหลือ รับเข้า นับสต็อก และตัดตามยอดขายได้",
    config: {
      canSell: true,
      canStoreStock: true,
      canPurchase: true,
      canSupplyOthers: false,
      canProduce: false,
      stockTrackingEnabled: true,
      autoDeductOnSale: true,
      allowNegativeSaleStock: true,
      transferDispatchPolicy: "warn",
    },
  },
  {
    key: "multi_isolated",
    title: "หลายสถานที่แยกกัน",
    shortDescription: "แต่ละสถานที่ดูแลรายการและสต็อกของตนเองอย่างอิสระ",
    config: {
      canSell: true,
      canStoreStock: true,
      canPurchase: true,
      canSupplyOthers: false,
      canProduce: false,
      stockTrackingEnabled: true,
      autoDeductOnSale: false,
      allowNegativeSaleStock: true,
      transferDispatchPolicy: "warn",
    },
  },
  {
    key: "hub_and_branch",
    title: "จุดขายและจ่ายสินค้าให้สถานที่อื่น",
    shortDescription: "ขายหน้าร้าน เก็บสต็อก และโอนสินค้าให้สถานที่อื่นได้พร้อมกัน",
    config: {
      canSell: true,
      canStoreStock: true,
      canPurchase: true,
      canSupplyOthers: true,
      canProduce: true,
      stockTrackingEnabled: true,
      autoDeductOnSale: true,
      allowNegativeSaleStock: true,
      transferDispatchPolicy: "warn",
    },
  },
  {
    key: "central_kitchen",
    title: "คลังหรือจุดเตรียมสินค้า",
    shortDescription: "เน้นรับเข้า เก็บสต็อก ผลิตเป็นชุด และจ่ายให้สถานที่ปลายทาง",
    config: {
      canSell: false,
      canStoreStock: true,
      canPurchase: true,
      canSupplyOthers: true,
      canProduce: true,
      stockTrackingEnabled: true,
      autoDeductOnSale: false,
      allowNegativeSaleStock: false,
      transferDispatchPolicy: "warn",
    },
  },
  {
    key: "retail_goods",
    title: "ร้านค้าปลีกสินค้าสำเร็จรูป",
    shortDescription: "ซื้อมาขายไป ตัดสต็อกตามจำนวนที่ขายโดยไม่ต้องตั้งสูตรซับซ้อน",
    config: {
      canSell: true,
      canStoreStock: true,
      canPurchase: true,
      canSupplyOthers: false,
      canProduce: false,
      stockTrackingEnabled: true,
      autoDeductOnSale: true,
      allowNegativeSaleStock: true,
      transferDispatchPolicy: "warn",
    },
  },
] as const;

export type StockMovementType =
  | "purchase_in"
  | "transfer_out"
  | "transfer_in"
  | "transfer_in_transit"
  | "sale_out"
  | "sale_cancel_in"
  | "production_consume"
  | "production_output"
  | "waste_out"
  | "return_out"
  | "return_in"
  | "count_adjustment"
  | "opening_balance"
  | "reversal";

export const STOCK_MOVEMENT_LABELS: Record<StockMovementType, string> = {
  purchase_in: "รับเข้าจากการซื้อ",
  transfer_out: "โอนออก",
  transfer_in: "รับโอนเข้า",
  transfer_in_transit: "ระหว่างขนส่ง",
  sale_out: "ตัดตามยอดขาย",
  sale_cancel_in: "คืนจากยกเลิกบิล",
  production_consume: "ใช้ในการผลิต",
  production_output: "รับเข้าจากการผลิต",
  waste_out: "ของเสีย / สูญเสีย",
  return_out: "ส่งคืนออก",
  return_in: "รับคืนเข้า",
  count_adjustment: "ปรับยอดนับสต็อก",
  opening_balance: "ตั้งยอดเริ่มต้น",
  reversal: "ยกเลิกรายการ (ย้อนกลับ)",
};

export type StockItemType = "ingredient" | "packaging";

export type StockBalanceRecord = {
  id: string;
  locationShopId: string;
  itemType: StockItemType;
  itemId: string;
  quantityBase: number;
  inTransitQuantityBase: number;
  inventoryValueSatang: number;
  averageUnitCostSatang: number;
  version: number;
  lastCountedAt: string | null;
  updatedAt: string;
};

export type StockMovementRecord = {
  id: string;
  locationShopId: string;
  itemType: StockItemType;
  itemId: string;
  ingredientId: string | null;
  packagingItemId: string | null;
  movementType: StockMovementType;
  quantityBase: number;
  unitCostSatang: number;
  inventoryValueSatang: number;
  referenceType: string;
  referenceId: string | null;
  referenceLineId: string | null;
  occurredAt: string;
  reversalOfId: string | null;
  reason: string | null;
  notes: string | null;
  idempotencyKey: string | null;
};

export type TransferStatus =
  | "draft"
  | "requested"
  | "approved"
  | "partially_dispatched"
  | "dispatched"
  | "partially_received"
  | "received"
  | "rejected"
  | "cancelled";

export const TRANSFER_STATUS_LABELS: Record<TransferStatus, string> = {
  draft: "ร่าง",
  requested: "รออนุมัติ",
  approved: "เตรียมส่ง",
  partially_dispatched: "ส่งบางส่วน",
  dispatched: "ระหว่างทาง",
  partially_received: "รับบางส่วน",
  received: "รับแล้ว",
  rejected: "ปฏิเสธ",
  cancelled: "ยกเลิก",
};

export type TransferMode = "standard" | "quick" | "return";
export type TransferType = "internal" | "external";
export type SettlementMode = "none" | "pending" | "transfer" | "cash";
export type SettlementStatus = "not_required" | "unsettled" | "partially_settled" | "settled";

export const SETTLEMENT_MODE_LABELS: Record<SettlementMode, string> = {
  none: "ไม่เคลื่อนเงิน (โอนภายใน)",
  pending: "รอเคลียร์ยอดภายหลัง",
  transfer: "โอนเงินระหว่างสถานที่",
  cash: "ชำระเงินสด",
};

export const SETTLEMENT_STATUS_LABELS: Record<SettlementStatus, string> = {
  not_required: "ไม่ต้องเคลียร์เงิน",
  unsettled: "รอเคลียร์ยอด",
  partially_settled: "เคลียร์บางส่วน",
  settled: "เคลียร์ยอดแล้ว",
};

export type StockTransferItemRecord = {
  id: string;
  transferId: string;
  ingredientId: string | null;
  packagingItemId: string | null;
  itemNameSnapshot: string;
  baseUnitSnapshot: string;
  requestedQuantityBase: number;
  dispatchedQuantityBase: number;
  receivedQuantityBase: number;
  returnedQuantityBase: number;
  carryingUnitCostSatang: number;
  chargeUnitCostSatang: number;
  carryingTotalSatang: number;
  chargeTotalSatang: number;
  notes: string | null;
};

export type StockTransferSettlementRecord = {
  id: string;
  transferId: string;
  payerShopId: string;
  receiverShopId: string;
  method: "transfer" | "cash";
  amountSatang: number;
  paidAt: string;
  receiptPath: string | null;
  referenceNumber: string | null;
  notes: string | null;
};

export type StockTransferRecord = {
  id: string;
  transferNumber: number;
  fromShopId: string;
  toShopId: string;
  mode: TransferMode;
  status: TransferStatus;
  transferType: TransferType;
  settlementMode: SettlementMode;
  settlementStatus: SettlementStatus;
  carryingCostTotalSatang: number;
  chargeTotalSatang: number;
  paidAmountSatang: number;
  paidAt: string | null;
  receiptPath: string | null;
  referenceNumber: string | null;
  notes: string | null;
  requestedAt: string | null;
  approvedAt: string | null;
  dispatchedAt: string | null;
  receivedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  items: StockTransferItemRecord[];
  settlements: StockTransferSettlementRecord[];
};

export type SaleMaterialUsageRecord = {
  id: string;
  saleId: string;
  saleItemId: string;
  menuId: string | null;
  ingredientId: string | null;
  ingredientNameSnapshot: string;
  quantityBase: number;
  baseUnitSnapshot: string;
  unitCostSatangSnapshot: number;
  totalCostSatang: number;
  recipeYieldSnapshot: number;
  recipeCalculatedAt: string | null;
  soldAt: string;
};

export type StockCountRecord = {
  id: string;
  locationShopId: string;
  countType: "opening" | "periodic" | "closing";
  countedAt: string;
  notes: string | null;
  items: Array<{
    id: string;
    ingredientId: string | null;
    packagingItemId: string | null;
    systemQuantityBase: number;
    countedQuantityBase: number;
    varianceQuantityBase: number;
    reason: string | null;
  }>;
};
