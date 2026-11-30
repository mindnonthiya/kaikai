"use client";

import { useEffect, useRef, useState } from "react";
import { StepperInput } from "@/components/stepper-input";
import { formatBaht, formatUnitCost, satangToBahtInput, tryBahtToSatang } from "@/lib/money";

export type PerUnitPurchaseItem = {
  id: string;
  name: string;
  /** e.g. กก., แผง, กระปุก */
  purchaseUnit: string;
  /** e.g. กรัม, มล., ฟอง, ชิ้น */
  baseUnit: string;
  unitsPerPurchaseUnit: number;
  /** Last price per purchase unit as a baht string ("" when never bought). */
  unitPrice: string;
};
export type PooledPurchaseItem = { id: string; name: string };

type State = {
  qty: Record<string, number>;
  unitPrice: Record<string, string>;
  totalPrice: Record<string, string>;
  lastEditedMode: Record<string, "unit" | "total">;
  amount: Record<string, string>;
};

function formatCleanBaht(satang: number): string {
  if (!Number.isFinite(satang) || satang <= 0) return "";
  const rounded = Math.round(satang);
  if (rounded % 100 === 0) return String(rounded / 100);
  return satangToBahtInput(rounded);
}

const initial = (perUnit: PerUnitPurchaseItem[]): State => ({
  qty: {},
  amount: {},
  unitPrice: Object.fromEntries(perUnit.map((i) => [i.id, i.unitPrice])),
  totalPrice: {},
  lastEditedMode: {},
});

/**
 * One form for a shopping trip.
 * Per-unit items support two-way calculation:
 * - Enter `qty` + `total_price_<id>` (e.g. bought 5 kg for 1,450 baht total) -> auto-computes `unit_price_<id>` (290 baht/kg)
 * - Or enter `qty` + `unit_price_<id>` -> auto-computes `total_price_<id>`
 * Pooled items: total price only (`amount_<id>`).
 */
export function IngredientPurchaseTable({
  perUnit,
  pooled,
}: {
  perUnit: PerUnitPurchaseItem[];
  pooled: PooledPurchaseItem[];
}) {
  const [state, setState] = useState(() => initial(perUnit));
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const onReset = () => setState(initial(perUnit));
    form.addEventListener("reset", onReset);
    return () => form.removeEventListener("reset", onReset);
  }, [perUnit]);

  const handleQtyChange = (id: string, nextQty: number) => {
    setState((current) => {
      const mode = current.lastEditedMode[id] ?? "unit";
      const rawUnit = current.unitPrice[id] ?? "";
      const rawTotal = current.totalPrice[id] ?? "";
      const nextUnitPrice = { ...current.unitPrice };
      const nextTotalPrice = { ...current.totalPrice };

      if (nextQty > 0) {
        if (mode === "total" && rawTotal.trim()) {
          const totalSatang = tryBahtToSatang(rawTotal);
          if (totalSatang !== null && totalSatang > 0) {
            nextUnitPrice[id] = formatCleanBaht(totalSatang / nextQty);
          }
        } else if (rawUnit.trim()) {
          const unitSatang = tryBahtToSatang(rawUnit);
          if (unitSatang !== null && unitSatang > 0) {
            nextTotalPrice[id] = formatCleanBaht(unitSatang * nextQty);
          }
        }
      } else {
        nextTotalPrice[id] = "";
      }

      return {
        ...current,
        qty: { ...current.qty, [id]: nextQty },
        unitPrice: nextUnitPrice,
        totalPrice: nextTotalPrice,
      };
    });
  };

  const handleTotalPriceChange = (id: string, rawTotal: string) => {
    setState((current) => {
      const qty = current.qty[id] ?? 0;
      const nextUnitPrice = { ...current.unitPrice };
      const totalSatang = rawTotal.trim() ? tryBahtToSatang(rawTotal) : null;
      if (qty > 0 && totalSatang !== null && totalSatang > 0) {
        nextUnitPrice[id] = formatCleanBaht(totalSatang / qty);
      } else if (!rawTotal.trim()) {
        nextUnitPrice[id] = "";
      }
      return {
        ...current,
        totalPrice: { ...current.totalPrice, [id]: rawTotal },
        unitPrice: nextUnitPrice,
        lastEditedMode: { ...current.lastEditedMode, [id]: "total" },
      };
    });
  };

  const handleUnitPriceChange = (id: string, rawUnit: string) => {
    setState((current) => {
      const qty = current.qty[id] ?? 0;
      const nextTotalPrice = { ...current.totalPrice };
      const unitSatang = rawUnit.trim() ? tryBahtToSatang(rawUnit) : null;
      if (qty > 0 && unitSatang !== null && unitSatang > 0) {
        nextTotalPrice[id] = formatCleanBaht(unitSatang * qty);
      } else if (!rawUnit.trim()) {
        nextTotalPrice[id] = "";
      }
      return {
        ...current,
        unitPrice: { ...current.unitPrice, [id]: rawUnit },
        totalPrice: nextTotalPrice,
        lastEditedMode: { ...current.lastEditedMode, [id]: "unit" },
      };
    });
  };

  const setPooledAmount = (id: string, value: string) =>
    setState((current) => ({ ...current, amount: { ...current.amount, [id]: value } }));

  let total = 0;
  let count = 0;
  for (const item of perUnit) {
    const qty = state.qty[item.id] ?? 0;
    const totalSatang = (state.totalPrice[item.id] ?? "").trim()
      ? tryBahtToSatang(state.totalPrice[item.id])
      : null;
    const unitSatang = tryBahtToSatang(state.unitPrice[item.id] ?? "");
    if (qty > 0) {
      count += 1;
      const line =
        totalSatang !== null && totalSatang > 0
          ? totalSatang
          : Math.round(qty * (unitSatang ?? 0));
      total += line;
    }
  }
  for (const item of pooled) {
    const amount = (state.amount[item.id] ?? "").trim()
      ? tryBahtToSatang(state.amount[item.id])
      : null;
    if (amount) {
      count += 1;
      total += amount;
    }
  }

  return (
    <div className="restock-table" ref={ref}>
      {perUnit.length > 0 && (
        <p className="picker-subhead">
          ระบุในสูตร (กรัม / มล. / เสิร์ฟ / ชิ้น) — กรอกจำนวนที่ซื้อ + กรอก{" "}
          <strong>“ราคารวมที่จ่าย”</strong> หรือ <strong>“ราคาต่อหน่วย”</strong> ช่องใดช่องหนึ่ง ระบบคำนวณให้อัตโนมัติ
        </p>
      )}
      {perUnit.map((item) => {
        const qty = state.qty[item.id] ?? 0;
        const rawUnit = state.unitPrice[item.id] ?? "";
        const rawTotal = state.totalPrice[item.id] ?? "";
        const unitSatang = tryBahtToSatang(rawUnit);
        const totalSatang = rawTotal.trim() ? tryBahtToSatang(rawTotal) : null;
        const lineSatang =
          qty > 0
            ? totalSatang !== null && totalSatang > 0
              ? totalSatang
              : unitSatang
                ? Math.round(qty * unitSatang)
                : null
            : null;
        const effectiveUnitSatang =
          qty > 0 && lineSatang !== null ? lineSatang / qty : unitSatang;

        return (
          <div key={item.id} className={`restock-row ${qty > 0 ? "is-active" : ""}`}>
            <div className="restock-name">
              <strong>{item.name}</strong>
              <small>
                1 {item.purchaseUnit} = {item.unitsPerPurchaseUnit.toLocaleString("th-TH")}{" "}
                {item.baseUnit}
                {effectiveUnitSatang
                  ? ` · ตก${item.baseUnit}ละ ${formatUnitCost(
                      effectiveUnitSatang / item.unitsPerPurchaseUnit,
                    )}`
                  : ""}
              </small>
            </div>
            <div
              className="restock-inputs is-ingredient"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(135px, 1fr))",
                gap: 8,
              }}
            >
              <label className="restock-packs">
                จำนวน ({item.purchaseUnit})
                <StepperInput
                  name={`qty_${item.id}`}
                  label={`จำนวน${item.purchaseUnit} ${item.name}`}
                  onChange={(value) => handleQtyChange(item.id, value)}
                />
              </label>
              <label>
                ราคารวมที่จ่าย (บาท)
                <input
                  name={`total_price_${item.id}`}
                  inputMode="decimal"
                  value={rawTotal}
                  placeholder={qty > 0 ? "เช่น 1450" : "กรอกยอดรวมบิล"}
                  onChange={(e) => handleTotalPriceChange(item.id, e.target.value)}
                  aria-invalid={rawTotal.trim() !== "" && totalSatang === null}
                />
              </label>
              <label>
                ราคาต่อ 1 {item.purchaseUnit} (บาท)
                <input
                  name={`unit_price_${item.id}`}
                  inputMode="decimal"
                  value={rawUnit}
                  required={qty > 0 && !rawTotal.trim()}
                  placeholder="หารอัตโนมัติ"
                  onChange={(e) => handleUnitPriceChange(item.id, e.target.value)}
                  aria-invalid={rawUnit.trim() !== "" && unitSatang === null}
                />
              </label>
            </div>
            <p className="restock-line">
              {lineSatang !== null && effectiveUnitSatang ? (
                <>
                  ซื้อ {qty.toLocaleString("th-TH")} {item.purchaseUnit} (รวม{" "}
                  {Math.round(qty * item.unitsPerPurchaseUnit).toLocaleString("th-TH")}{" "}
                  {item.baseUnit}) · จ่ายรวม <strong>{formatBaht(lineSatang)}</strong> · เฉลี่ย{" "}
                  {formatUnitCost(effectiveUnitSatang)}/{item.purchaseUnit} (ตก{item.baseUnit}ละ{" "}
                  <strong>
                    {formatUnitCost(effectiveUnitSatang / item.unitsPerPurchaseUnit)}
                  </strong>
                  )
                </>
              ) : qty > 0 ? (
                `กรอกราคารวมที่จ่าย หรือราคาต่อ 1 ${item.purchaseUnit}`
              ) : (
                "ไม่ได้ซื้อ"
              )}
            </p>
          </div>
        );
      })}
      {pooled.length > 0 && (
        <>
          <p className="picker-subhead">คิดเป็น % ของยอดขาย — กรอกแค่ราคารวมที่จ่ายจริง</p>
          <div className="amount-grid">
            {pooled.map((item) => {
              const raw = state.amount[item.id] ?? "";
              const invalid = raw.trim() !== "" && tryBahtToSatang(raw) === null;
              return (
                <label key={item.id} className={raw.trim() && !invalid ? "is-active" : ""}>
                  {item.name} (บาท)
                  <input
                    name={`amount_${item.id}`}
                    inputMode="decimal"
                    value={raw}
                    placeholder="0"
                    aria-invalid={invalid}
                    onChange={(e) => setPooledAmount(item.id, e.target.value)}
                  />
                </label>
              );
            })}
          </div>
        </>
      )}
      <p className={`restock-total ${count ? "is-ready" : ""}`} aria-live="polite">
        {count ? (
          <>
            ซื้อ {count} รายการ · รวมทั้งสิ้น <strong>{formatBaht(total)}</strong>
          </>
        ) : (
          "กรอกเฉพาะรายการที่ซื้อมา ที่เหลือปล่อยว่าง"
        )}
      </p>
    </div>
  );
}
