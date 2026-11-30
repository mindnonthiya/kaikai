"use client";

import { useState } from "react";
import { formatBaht, formatUnitCost, satangToBahtInput, tryBahtToSatang } from "@/lib/money";

type UnitPreset = {
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  hint: string;
  purchaseUnit: string;
  baseUnit: string;
  unitsPerPurchase: string;
  yieldAuto: boolean;
  defaultBulkKg?: string;
};

const UNIT_PRESETS: UnitPreset[] = [
  {
    id: "kg-to-gram",
    badge: "กก. -> กรัม",
    title: "ชั่งเป็นกรัม (ซื้อเป็น กก.)",
    subtitle: "1 กก. = 1,000 กรัม",
    hint: "เหมาะกับ เนื้อสัตว์ แป้ง น้ำตาล นูเทลล่า ซอส หรือของที่ซื้อเป็นกิโล (ถ้าซื้อมา 5 โล กรอกจำนวน 5 โล + ราคารวมด้านล่าง ระบบหารให้เอง)",
    purchaseUnit: "กก.",
    baseUnit: "กรัม",
    unitsPerPurchase: "1000",
    yieldAuto: false,
  },
  {
    id: "tub-to-gram",
    badge: "ยกถัง/ถุงใหญ่",
    title: "ซื้อยกถัง / ถุงใหญ่หลายโล",
    subtitle: "เช่น 1 ถัง (5 กก.) = 5,000 กรัม",
    hint: "เหมาะกับ นูเทลล่าถังใหญ่ ซอสถุงใหญ่ แยม เนยถัง (ระบุน้ำหนักถังเป็น กก. ระบบแปลงเป็นกรัมและหารราคาต่อกรัมให้อัตโนมัติ)",
    purchaseUnit: "ถัง",
    baseUnit: "กรัม",
    unitsPerPurchase: "5000",
    yieldAuto: false,
    defaultBulkKg: "5",
  },
  {
    id: "serve-estimate",
    badge: "กะจำนวนเสิร์ฟ",
    title: "กะจำนวนเสิร์ฟ (ไม่ชั่งกรัม)",
    subtitle: "เช่น 1 กก. ใช้ได้ 40 เสิร์ฟ",
    hint: "เหมาะกับของที่ไม่อยากชั่งกรัมตอนทำขาย กะคร่าว ๆ ว่า 1 กก. (หรือ 1 ถัง) ทา/ตักได้กี่กล่อง และเปิดให้ระบบปรับเฉลี่ยอัตโนมัติจากยอดขายจริงได้",
    purchaseUnit: "กก.",
    baseUnit: "เสิร์ฟ",
    unitsPerPurchase: "40",
    yieldAuto: true,
  },
  {
    id: "liter-to-ml",
    badge: "ลิตร -> มล.",
    title: "ตวงเป็น มล. (ซื้อเป็นลิตร/ขวด)",
    subtitle: "1 ลิตร = 1,000 มล.",
    hint: "เหมาะกับ นมสด น้ำมันพืช ไซรัป น้ำเชื่อม กะทิ หรือของเหลวทุกชนิด",
    purchaseUnit: "ลิตร",
    baseUnit: "มล.",
    unitsPerPurchase: "1000",
    yieldAuto: false,
  },
  {
    id: "pack-to-piece",
    badge: "แผง/แพ็ก",
    title: "นับเป็นฟอง / แผ่น (แผง/แพ็ก)",
    subtitle: "1 แผง = 30 ฟอง (แก้ได้)",
    hint: "เหมาะกับ ไข่ไก่ (1 แผง = 30 ฟอง), ชีสแผ่น, แฮม, ไส้กรอก, ขนมปังแผ่น",
    purchaseUnit: "แผง",
    baseUnit: "ฟอง",
    unitsPerPurchase: "30",
    yieldAuto: false,
  },
  {
    id: "kg-to-piece",
    badge: "หั่นชิ้นจาก กก.",
    title: "นับเป็นชิ้น (หั่นจาก กก.)",
    subtitle: "1 กก. ≈ 27 ชิ้น (เฉลี่ยจากยอดขาย)",
    hint: "เหมาะกับ เนื้อสัตว์หั่นชิ้น ลูกชิ้น ของสดนับชิ้น (ปรับจำนวนชิ้น/กก. จากยอดขายจริงได้)",
    purchaseUnit: "กก.",
    baseUnit: "ชิ้น",
    unitsPerPurchase: "27",
    yieldAuto: true,
  },
];

function formatCleanDecimal(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "";
  return String(Math.round(val * 100) / 100);
}

/**
 * Fields of the "new ingredient" form.
 * Includes a built-in bulk purchase divider (e.g. "bought 5 kg for 1,450 baht total" -> 290 baht/kg -> 0.29 baht/g)
 * and a live per-serving cost simulator so the user never needs a separate calculator.
 */
export function IngredientKindFields() {
  const [costing, setCosting] = useState<"per_unit" | "pooled">("per_unit");
  const [selectedPresetId, setSelectedPresetId] = useState<string>("kg-to-gram");
  const [purchaseUnit, setPurchaseUnit] = useState("กก.");
  const [baseUnit, setBaseUnit] = useState("กรัม");
  const [unitsPerPurchase, setUnitsPerPurchase] = useState("1000");
  const [containerWeightKg, setContainerWeightKg] = useState("5");

  // Bulk price divider state:
  // User can enter `bulkBuyQty` (e.g. 5 kg) and `bulkTotalPrice` (e.g. 1450 baht),
  // which automatically computes `initialPrice` (290 baht per 1 kg), or enter `initialPrice` directly.
  const [bulkBuyQty, setBulkBuyQty] = useState("1");
  const [bulkTotalPrice, setBulkTotalPrice] = useState("");
  const [initialPrice, setInitialPrice] = useState("");
  const [yieldAuto, setYieldAuto] = useState(false);
  const [activeHint, setActiveHint] = useState(UNIT_PRESETS[0].hint);

  const applyPreset = (p: UnitPreset) => {
    setSelectedPresetId(p.id);
    setPurchaseUnit(p.purchaseUnit);
    setBaseUnit(p.baseUnit);
    setUnitsPerPurchase(p.unitsPerPurchase);
    setYieldAuto(p.yieldAuto);
    setActiveHint(p.hint);
    if (p.defaultBulkKg) {
      setContainerWeightKg(p.defaultBulkKg);
    }
  };

  const handleChangeContainerKg = (rawKg: string) => {
    setContainerWeightKg(rawKg);
    const kgNum = Number(rawKg.replace(/,/g, ""));
    if (Number.isFinite(kgNum) && kgNum > 0) {
      setUnitsPerPurchase(String(Math.round(kgNum * 1000)));
    }
  };

  const handleBulkQtyChange = (rawQty: string) => {
    setBulkBuyQty(rawQty);
    const qtyNum = Number(rawQty.replace(/,/g, ""));
    const totalSatang = bulkTotalPrice.trim() ? tryBahtToSatang(bulkTotalPrice) : null;
    if (Number.isFinite(qtyNum) && qtyNum > 0 && totalSatang !== null && totalSatang > 0) {
      const perUnitSatang = Math.round(totalSatang / qtyNum);
      setInitialPrice(satangToBahtInput(perUnitSatang));
    }
  };

  const handleBulkTotalChange = (rawTotal: string) => {
    setBulkTotalPrice(rawTotal);
    if (!rawTotal.trim()) {
      setInitialPrice("");
      return;
    }
    const totalSatang = tryBahtToSatang(rawTotal);
    const qtyNum = Number(bulkBuyQty.replace(/,/g, "")) || 1;
    if (totalSatang !== null && totalSatang > 0 && qtyNum > 0) {
      const perUnitSatang = Math.round(totalSatang / qtyNum);
      setInitialPrice(satangToBahtInput(perUnitSatang));
    }
  };

  const handleUnitPriceChange = (rawUnit: string) => {
    setInitialPrice(rawUnit);
    if (!rawUnit.trim()) {
      setBulkTotalPrice("");
      return;
    }
    const unitSatang = tryBahtToSatang(rawUnit);
    const qtyNum = Number(bulkBuyQty.replace(/,/g, "")) || 1;
    if (unitSatang !== null && unitSatang > 0 && qtyNum > 0) {
      setBulkTotalPrice(formatCleanDecimal((unitSatang * qtyNum) / 100));
    }
  };

  const priceSatang = initialPrice.trim() ? tryBahtToSatang(initialPrice) : null;
  const unitsNum = Number(unitsPerPurchase.replace(/,/g, ""));
  const validPreview =
    priceSatang !== null && priceSatang > 0 && Number.isFinite(unitsNum) && unitsNum > 0;
  const costPerBaseUnitSatang = validPreview ? priceSatang! / unitsNum : 0;
  const isWeightOrVolume =
    baseUnit === "กรัม" || baseUnit === "มล." || baseUnit === "g" || baseUnit === "ml";

  return (
    <>
      <label>
        วิธีคิดต้นทุน
        <select
          name="costing"
          value={costing}
          onChange={(e) => setCosting(e.target.value as "per_unit" | "pooled")}
        >
          <option value="per_unit">
            หารตามปริมาณที่ใช้ในสูตร — คิดเป็นกรัม / มล. / เสิร์ฟ / ชิ้น (เหมาะกับวัตถุดิบหลักและท็อปปิ้ง)
          </option>
          <option value="pooled">
            คิดเป็น % ของยอดขายอัตโนมัติ — ไม่ต้องชั่งตวงรายจาน (เหมาะกับของใช้รวม ซอส น้ำจิ้ม เครื่องปรุง)
          </option>
        </select>
      </label>

      {costing === "per_unit" ? (
        <>
          <div className="unit-preset-section">
            <div className="unit-preset-head">
              <strong>เลือกวิธีคำนวณสำเร็จรูป</strong>
              <span>กดเลือกตามลักษณะของที่ซื้อ ระบบตั้งค่าการแปลงหน่วยให้ทันที</span>
            </div>
            <div className="unit-preset-grid" role="group" aria-label="ตัวเลือกหน่วยสำเร็จรูป">
              {UNIT_PRESETS.map((p) => {
                const isSelected = selectedPresetId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`unit-preset-card ${isSelected ? "active" : ""}`}
                    onClick={() => applyPreset(p)}
                    aria-pressed={isSelected}
                  >
                    <span className="unit-preset-info">
                      <small
                        style={{
                          display: "inline-block",
                          fontWeight: 700,
                          color: "var(--accent, #c2410c)",
                          marginBottom: 2,
                        }}
                      >
                        {p.badge}
                      </small>
                      <strong>{p.title}</strong>
                      <small>{p.subtitle}</small>
                    </span>
                  </button>
                );
              })}
            </div>
            {activeHint && (
              <p className="unit-preset-hint">
                <span>คำแนะนำ: {activeHint}</span>
              </p>
            )}
          </div>

          {selectedPresetId === "tub-to-gram" && (
            <label className="wide">
              ขนาด 1 {purchaseUnit || "ถัง"} มีน้ำหนักกี่กิโลกรัม (เช่น นูเทลล่า 5 โล กรอก 5)
              <input
                type="text"
                inputMode="decimal"
                value={containerWeightKg}
                placeholder="เช่น 5"
                onChange={(e) => handleChangeContainerKg(e.target.value)}
              />
              <small className="field-hint">
                ระบบแปลงเป็น {Number(unitsPerPurchase || 0).toLocaleString("th-TH")} กรัม ต่อ 1{" "}
                {purchaseUnit || "ถัง"} ให้อัตโนมัติ
              </small>
            </label>
          )}

          <label>
            ซื้อเป็นหน่วย (เช่น กก., ถัง, กระปุก, แผง, ลิตร)
            <input
              name="purchase_unit"
              maxLength={30}
              required
              value={purchaseUnit}
              onChange={(e) => setPurchaseUnit(e.target.value)}
            />
          </label>
          <label>
            ใช้ในสูตรเป็นหน่วย (เช่น กรัม, เสิร์ฟ, มล., ฟอง, ชิ้น)
            <input
              name="base_unit"
              maxLength={30}
              required
              value={baseUnit}
              onChange={(e) => setBaseUnit(e.target.value)}
            />
          </label>
          <label>
            1 {purchaseUnit || "หน่วยที่ซื้อ"} ได้กี่ {baseUnit || "หน่วยในสูตร"}
            <input
              name="units_per_purchase_unit"
              inputMode="decimal"
              required
              value={unitsPerPurchase}
              onChange={(e) => setUnitsPerPurchase(e.target.value)}
            />
          </label>

          {/* Built-in Bulk Purchase Divider */}
          <div
            className="wide"
            style={{
              background: "var(--surface-subtle, rgba(0,0,0,0.025))",
              border: "1px solid var(--border, rgba(0,0,0,0.08))",
              borderRadius: 12,
              padding: "12px 14px",
              display: "grid",
              gap: 10,
            }}
          >
            <div>
              <strong style={{ fontSize: "0.9rem" }}>
                คำนวณราคาซื้อตั้งต้น (กรอกราคารวมที่ซื้อหลาย {purchaseUnit || "โล"} ให้ระบบหารให้เองได้)
              </strong>
              <small className="field-hint" style={{ display: "block", marginTop: 2 }}>
                เช่น ซื้อนูเทลล่ามา 5 กก. จ่ายรวม 1,450 บาท กรอกจำนวน 5 และราคารวม 1450 ระบบจะหารเป็นราคาต่อ 1{" "}
                {purchaseUnit || "กก."} ให้อัตโนมัติ (เว้นว่างได้หากค่อยกรอกตอนลงบิลซื้อจริง)
              </small>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                gap: 10,
              }}
            >
              <label>
                จำนวนที่ซื้อมาคำนวณ ({purchaseUnit || "หน่วย"})
                <input
                  type="text"
                  inputMode="decimal"
                  value={bulkBuyQty}
                  placeholder="เช่น 5"
                  onChange={(e) => handleBulkQtyChange(e.target.value)}
                />
              </label>

              <label>
                ราคารวมที่จ่าย (บาท)
                <input
                  type="text"
                  inputMode="decimal"
                  value={bulkTotalPrice}
                  placeholder="เช่น 1450 (เว้นว่างได้)"
                  onChange={(e) => handleBulkTotalChange(e.target.value)}
                />
              </label>

              <label>
                ราคาเฉลี่ยต่อ 1 {purchaseUnit || "หน่วย"} (บาท)
                <input
                  name="initial_price"
                  inputMode="decimal"
                  placeholder="คำนวณอัตโนมัติ หรือกรอกเอง"
                  value={initialPrice}
                  onChange={(e) => handleUnitPriceChange(e.target.value)}
                  aria-invalid={initialPrice.trim() !== "" && priceSatang === null}
                />
              </label>
            </div>

            {validPreview && (
              <div
                className="pack-preview is-ready"
                aria-live="polite"
                style={{ margin: 0, display: "grid", gap: 4 }}
              >
                <div>
                  ราคาเฉลี่ย <strong>{formatBaht(priceSatang!)}</strong> / 1 {purchaseUnit || "หน่วย"} · ตก
                  {baseUnit || "หน่วย"}ละ{" "}
                  <strong>{formatUnitCost(costPerBaseUnitSatang)}</strong>
                </div>
                {isWeightOrVolume ? (
                  <small style={{ color: "var(--muted)" }}>
                    ตัวอย่างต้นทุนต่อ 1 กล่อง: ใช้ 15 {baseUnit} ={" "}
                    <strong>{formatBaht(Math.round(costPerBaseUnitSatang * 15))}</strong> · ใช้ 20{" "}
                    {baseUnit} ={" "}
                    <strong>{formatBaht(Math.round(costPerBaseUnitSatang * 20))}</strong> · ใช้ 30{" "}
                    {baseUnit} ={" "}
                    <strong>{formatBaht(Math.round(costPerBaseUnitSatang * 30))}</strong> · ใช้ 50{" "}
                    {baseUnit} ={" "}
                    <strong>{formatBaht(Math.round(costPerBaseUnitSatang * 50))}</strong>
                  </small>
                ) : (
                  <small style={{ color: "var(--muted)" }}>
                    ตัวอย่างต้นทุนต่อกล่อง: ใช้ 1 {baseUnit} ={" "}
                    <strong>{formatBaht(Math.round(costPerBaseUnitSatang))}</strong> · ใช้ 2{" "}
                    {baseUnit} ={" "}
                    <strong>{formatBaht(Math.round(costPerBaseUnitSatang * 2))}</strong>
                  </small>
                )}
              </div>
            )}
          </div>

          <label className="check-label wide">
            <input
              type="checkbox"
              name="yield_auto"
              value="true"
              checked={yieldAuto}
              onChange={(e) => setYieldAuto(e.target.checked)}
            />
            ปรับจำนวน {baseUnit || "หน่วย"}/{purchaseUnit || "หน่วยซื้อ"} อัตโนมัติจากยอดขายจริง
            (เหมาะกับของสดหั่นชิ้น หรือของที่กะจำนวนเสิร์ฟต่อถัง/ต่อโล)
          </label>
          <p className="field-hint wide">
            การเพิ่มวัตถุดิบเป็นการตั้งค่าข้อมูลตั้งต้นของร้าน (ยังไม่ถูกหักเป็นค่าใช้จ่าย) · ตอนตั้งสูตรในหน้าเมนู
            กรอกแค่ว่าใช้กี่ <strong>{baseUnit || "หน่วย"}</strong> ระบบจะคำนวณต้นทุน (บาท) และสัดส่วน % ในสูตรให้อัตโนมัติ
          </p>
        </>
      ) : (
        <div
          className="wide"
          style={{
            background: "var(--surface-subtle, rgba(0,0,0,0.025))",
            border: "1px solid var(--border, rgba(0,0,0,0.08))",
            borderRadius: 12,
            padding: "12px 14px",
          }}
        >
          <strong style={{ fontSize: "0.9rem", display: "block", marginBottom: 4 }}>
            โหมดคิดเป็น % ของยอดขายอัตโนมัติ (ไม่ต้องชั่งตวงรายจาน)
          </strong>
          <p className="field-hint" style={{ margin: 0 }}>
            ไม่ต้องใส่หน่วยและไม่ต้องนำไปใส่ในสูตรเมนู — เวลาซื้อของจริง (เช่น ซื้อมา 5 โล 1,450 บาท)
            กรอกแค่ยอดเงินที่จ่าย ระบบจะนำยอดซื้อ 30 วัน ÷ ยอดขายอาหาร ออกมาเป็น % ต้นทุนและแสดงสัดส่วน % ของวัตถุดิบตัวนี้ให้ในตารางอัตโนมัติ
          </p>
        </div>
      )}
    </>
  );
}
