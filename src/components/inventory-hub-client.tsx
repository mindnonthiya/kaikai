"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  ClipboardCheck,
  Package,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import {
  rebuildStockBalancesAction,
  recordBatchStockCountAction,
  recordStockAdjustmentAction,
  reverseStockMovementAction,
} from "@/app/actions/inventory";
import { ConfidenceBadge } from "@/components/confidence-badge";
import {
  STOCK_MOVEMENT_LABELS,
  type LocationConfig,
  type StockBalanceRecord,
  type StockMovementRecord,
} from "@/lib/data/inventory-types";
import { roundQty } from "@/lib/inventory-math";
import { formatBaht, formatUnitCost } from "@/lib/money";
import { formatThaiDateTime } from "@/lib/time";

export type InventoryDisplayRow = {
  itemType: "ingredient" | "packaging";
  itemId: string;
  name: string;
  baseUnit: string;
  purchaseUnit: string;
  unitsPerPurchaseUnit: number;
  catalogUnitCost: number;
  balance: StockBalanceRecord | null;
  estimatedRemainingItems: number | null;
  weightedAvgUsagePerItem: number | null;
};

export function InventoryHubClient({
  location,
  locationsCount,
  rows,
  movements,
  pendingInCount,
  pendingOutCount,
}: {
  location: LocationConfig;
  locationsCount: number;
  rows: InventoryDisplayRow[];
  movements: StockMovementRecord[];
  pendingInCount: number;
  pendingOutCount: number;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [query, setQuery] = useState("");
  const [filterStatus, setFilterStatus] = useState<"all" | "low" | "in_transit" | "uncounted">("all");
  const [activeModal, setActiveModal] = useState<{
    mode: "opening_balance" | "count_adjustment" | "waste_out" | "return_out";
    row: InventoryDisplayRow;
  } | null>(null);
  const [unitMode, setUnitMode] = useState<"base" | "purchase">("base");
  const [qtyValue, setQtyValue] = useState("");
  const [unitCostBaht, setUnitCostBaht] = useState("");
  const [reason, setReason] = useState("");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Batch opening balance / physical stock count state
  const [batchMode, setBatchMode] = useState<"opening_balance" | "count_adjustment" | null>(null);
  const [batchReason, setBatchReason] = useState("");
  const [batchKey, setBatchKey] = useState("");
  const [batchSearch, setBatchSearch] = useState("");
  const [batchValues, setBatchValues] = useState<Record<string, string>>({});
  const [batchUnits, setBatchUnits] = useState<Record<string, "base" | "purchase">>({});

  const totalInventoryValue = rows.reduce((sum, r) => sum + Math.max(0, r.balance?.inventoryValueSatang ?? 0), 0);
  const lowOrNegativeCount = rows.filter((r) => r.balance && r.balance.quantityBase <= 0).length;
  const uncountedCount = rows.filter((r) => !r.balance).length;
  const itemNameById = new Map(rows.map((r) => [`${r.itemType}:${r.itemId}`, { name: r.name, unit: r.baseUnit }]));

  function openBatchCount(mode: "opening_balance" | "count_adjustment") {
    setActiveModal(null);
    setFeedback(null);
    setBatchMode(mode);
    setBatchKey(`${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    setBatchReason(mode === "opening_balance" ? "ตั้งยอดคงเหลือเริ่มต้น" : "นับสต็อกจริง");
    setBatchSearch("");
    setBatchValues({});
    setBatchUnits({});
  }

  const batchEntries = rows
    .map((r) => {
      const key = `${r.itemType}:${r.itemId}`;
      const raw = (batchValues[key] ?? "").replace(/,/g, "").trim();
      if (raw === "") return null;
      const num = Number(raw);
      if (!Number.isFinite(num) || num < 0) return null;
      const uMode = batchUnits[key] ?? "base";
      const mult = uMode === "purchase" ? Math.max(0.0001, r.unitsPerPurchaseUnit) : 1;
      return {
        itemType: r.itemType,
        itemId: r.itemId,
        countedQuantityBase: roundQty(num * mult, 4),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  function submitBatchCount(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!batchMode || isPending) return;
    if (batchEntries.length === 0) {
      setFeedback({ ok: false, text: "กรุณากรอกจำนวนอย่างน้อย 1 รายการก่อนบันทึก" });
      return;
    }
    setFeedback(null);
    startTransition(async () => {
      const res = await recordBatchStockCountAction({
        mode: batchMode,
        countType: batchMode === "opening_balance" ? "opening" : "periodic",
        reason: batchReason.trim() || null,
        batchKey,
        items: batchEntries,
      });
      if (res.ok) {
        setBatchMode(null);
        setBatchValues({});
        setFeedback({ ok: true, text: res.message ?? "บันทึกยอดนับสต็อกแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "บันทึกไม่สำเร็จ กรุณาตรวจสอบตัวเลขแล้วลองใหม่" });
      }
    });
  }

  const filtered = rows.filter((r) => {
    if (query.trim() && !r.name.toLowerCase().includes(query.trim().toLowerCase())) return false;
    if (filterStatus === "low") return Boolean(r.balance && r.balance.quantityBase <= 0);
    if (filterStatus === "in_transit") return Boolean(r.balance && r.balance.inTransitQuantityBase > 0);
    if (filterStatus === "uncounted") return !r.balance;
    return true;
  });

  function openAction(mode: "opening_balance" | "count_adjustment" | "waste_out" | "return_out", row: InventoryDisplayRow) {
    setFeedback(null);
    setActiveModal({ mode, row });
    setUnitMode("base");
    setQtyValue(
      mode === "count_adjustment" && row.balance
        ? String(roundQty(Math.max(0, row.balance.quantityBase), 4))
        : "",
    );
    setUnitCostBaht("");
    setReason(
      mode === "opening_balance"
        ? "ตั้งยอดคงเหลือเริ่มต้น"
        : mode === "count_adjustment"
          ? "นับสต็อกจริง"
          : mode === "waste_out"
            ? "ของเสีย / สูญเสีย"
            : "ส่งคืนผู้ขาย",
    );
  }

  function submitAdjustment(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!activeModal || isPending) return;
    setFeedback(null);
    startTransition(async () => {
      const fd = new FormData();
      fd.set("movement_type", activeModal.mode);
      fd.set("item_type", activeModal.row.itemType);
      fd.set("item_id", activeModal.row.itemId);
      fd.set("unit_mode", unitMode);
      fd.set("unit_multiplier", String(activeModal.row.unitsPerPurchaseUnit || 1));
      if (activeModal.mode === "opening_balance" || activeModal.mode === "count_adjustment") {
        fd.set("counted_quantity", qtyValue || "0");
        fd.set("count_type", activeModal.mode === "opening_balance" ? "opening" : "periodic");
      } else {
        fd.set("quantity", qtyValue);
      }
      if (unitCostBaht.trim()) fd.set("unit_cost_baht", unitCostBaht.trim());
      if (reason.trim()) fd.set("reason", reason.trim());
      fd.set("idempotency_key", `adj:${activeModal.row.itemId}:${Date.now()}`);

      const res = await recordStockAdjustmentAction(fd);
      if (res.ok) {
        setActiveModal(null);
        setFeedback({ ok: true, text: res.message ?? "บันทึกแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "บันทึกไม่สำเร็จ กรุณาตรวจสอบจำนวนแล้วลองใหม่" });
      }
    });
  }

  function handleReverse(movementId: string) {
    if (!window.confirm("ยืนยันยกเลิกรายการนี้ด้วยการสร้างรายการย้อนกลับ (reversal) หรือไม่?")) return;
    setFeedback(null);
    startTransition(async () => {
      const fd = new FormData();
      fd.set("movement_id", movementId);
      fd.set("reason", "ยกเลิกรายการจากหน้าสต็อก");
      const res = await reverseStockMovementAction(fd);
      if (res.ok) {
        setFeedback({ ok: true, text: res.message ?? "สร้างรายการย้อนกลับแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "ยกเลิกไม่สำเร็จ" });
      }
    });
  }

  function handleRebuild() {
    setFeedback(null);
    startTransition(async () => {
      const res = await rebuildStockBalancesAction();
      if (res.ok) {
        setFeedback({ ok: true, text: res.message ?? "คำนวณยอดคงเหลือใหม่แล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "คำนวณไม่สำเร็จ" });
      }
    });
  }

  const reversedOriginalIds = new Set(movements.map((m) => m.reversalOfId).filter(Boolean));

  return (
    <>
      {/* 1. Concise Location Summary Strip */}
      <div className="stat-grid mini-stats" style={{ marginTop: 0 }}>
        <article className="stat-card tone-green">
          <div className="stat-label"><Package size={15} aria-hidden="true" /> คงเหลือในสถานที่นี้</div>
          <strong>{rows.filter((r) => r.balance && r.balance.quantityBase > 0).length} / {rows.length} รายการ</strong>
          <small>มูลค่าตามบัญชี {formatBaht(totalInventoryValue)}</small>
        </article>
        <article className="stat-card tone-amber">
          <div className="stat-label"><AlertTriangle size={15} aria-hidden="true" /> หมด / ติดลบ</div>
          <strong>{lowOrNegativeCount} รายการ</strong>
          <small>{lowOrNegativeCount > 0 ? "ควรตรวจสอบหรือบันทึกรับเข้า" : "ยังไม่พบรายการติดลบ"}</small>
        </article>
        <article className="stat-card tone-blue">
          <div className="stat-label"><ArrowDownToLine size={15} aria-hidden="true" /> รอรับ / ระหว่างทาง</div>
          <strong>{pendingInCount} ใบ</strong>
          <small>{locationsCount > 1 ? "รายการโอนเข้าที่ยังไม่รับครบ" : "ใช้งานสถานที่เดียว"}</small>
        </article>
        <article className="stat-card">
          <div className="stat-label"><ArrowUpFromLine size={15} aria-hidden="true" /> รอส่ง</div>
          <strong>{pendingOutCount} ใบ</strong>
          <small>{locationsCount > 1 ? "คำขอเบิกจากสถานที่อื่น" : "ไม่มีการส่งออก"}</small>
        </article>
      </div>

      {/* 2. Primary Action Toolbar (Icon + Short Label) */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
        <Link href="/ingredients" className="primary-button">
          <ArrowDownToLine size={16} aria-hidden="true" />
          <span>รับเข้า</span>
        </Link>
        {rows.length > 0 && (
          <button
            type="button"
            className="secondary-button"
            onClick={() => openBatchCount(uncountedCount > 0 ? "opening_balance" : "count_adjustment")}
          >
            <ClipboardCheck size={16} aria-hidden="true" />
            <span>{uncountedCount > 0 ? "ตั้งยอดเริ่มต้นหลายรายการ" : "นับสต็อกหลายรายการ"}</span>
          </button>
        )}
        {locationsCount > 1 && (
          <Link href="/transfers" className="secondary-button">
            <ArrowLeftRight size={16} aria-hidden="true" />
            <span>โอนสินค้า</span>
          </Link>
        )}
        <Link href="/reports" className="secondary-button">
          <ClipboardCheck size={16} aria-hidden="true" />
          <span>ดูรายงาน</span>
        </Link>
        <Link href="/settings#inventory-settings" className="secondary-button">
          <SlidersHorizontal size={16} aria-hidden="true" />
          <span>ตั้งค่าสต็อก</span>
        </Link>
      </div>

      {feedback && (
        <div className={`form-notice ${feedback.ok ? "ok" : "err"}`} role="status" style={{ marginTop: 12 }}>
          {feedback.text}
        </div>
      )}

      {/* Batch Opening Balance / Physical Count Panel */}
      {batchMode && (
        <section className="panel spaced" aria-label="ตั้งยอดเริ่มต้นหรือนับสต็อกหลายรายการพร้อมกัน">
          <div className="panel-head" style={{ flexWrap: "wrap", gap: 10 }}>
            <div>
              <h2>
                {batchMode === "opening_balance"
                  ? "ตั้งยอดคงเหลือเริ่มต้นหลายรายการ"
                  : "นับสต็อกจริงหลายรายการพร้อมกัน"}
              </h2>
              <p>กรอกเฉพาะรายการที่นับได้จริง ช่องที่เว้นว่างระบบจะข้ามให้โดยไม่เปลี่ยนยอดเดิม</p>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className={`secondary-button ${batchMode === "opening_balance" ? "active" : ""}`}
                style={{ minHeight: 34, padding: "0 10px", fontSize: 12 }}
                onClick={() => {
                  setBatchMode("opening_balance");
                  setBatchReason("ตั้งยอดคงเหลือเริ่มต้น");
                }}
              >
                ตั้งยอดเริ่มต้น
              </button>
              <button
                type="button"
                className={`secondary-button ${batchMode === "count_adjustment" ? "active" : ""}`}
                style={{ minHeight: 34, padding: "0 10px", fontSize: 12 }}
                onClick={() => {
                  setBatchMode("count_adjustment");
                  setBatchReason("นับสต็อกจริง");
                }}
              >
                นับสต็อกจริง
              </button>
              <button type="button" className="secondary-button" style={{ minHeight: 34, padding: "0 10px", fontSize: 12 }} onClick={() => setBatchMode(null)}>
                ปิด
              </button>
            </div>
          </div>

          <form onSubmit={submitBatchCount} style={{ marginTop: 12, display: "grid", gap: 12 }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input
                className="search-box"
                value={batchSearch}
                onChange={(e) => setBatchSearch(e.target.value)}
                placeholder="ค้นหารายการที่จะกรอก…"
                aria-label="ค้นหารายการในโหมดนับแบบกลุ่ม"
                style={{ flex: "1 1 200px" }}
              />
              <input
                value={batchReason}
                onChange={(e) => setBatchReason(e.target.value)}
                placeholder="เหตุผล / รอบนับ เช่น นับปิดร้าน"
                maxLength={160}
                aria-label="เหตุผลการนับสต็อก"
                style={{ flex: "1 1 200px", minHeight: 42, borderRadius: 11, border: "1px solid var(--line)", padding: "0 12px" }}
              />
            </div>

            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>รายการ</th>
                    <th className="num">ในระบบ</th>
                    <th>จำนวนที่นับได้จริง</th>
                    <th>หน่วย</th>
                    <th className="num">ส่วนต่าง</th>
                  </tr>
                </thead>
                <tbody>
                  {rows
                    .filter((r) => !batchSearch.trim() || r.name.toLowerCase().includes(batchSearch.trim().toLowerCase()))
                    .map((r) => {
                      const key = `${r.itemType}:${r.itemId}`;
                      const uMode = batchUnits[key] ?? "base";
                      const mult = uMode === "purchase" ? Math.max(0.0001, r.unitsPerPurchaseUnit) : 1;
                      const raw = (batchValues[key] ?? "").replace(/,/g, "").trim();
                      const parsed = raw !== "" && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) * mult : null;
                      const sysQty = r.balance?.quantityBase ?? 0;
                      const variance = parsed !== null ? roundQty(parsed - sysQty, 2) : null;

                      return (
                        <tr key={key}>
                          <td>
                            <strong>{r.name}</strong>
                            <br />
                            <small className="muted">
                              {r.itemType === "packaging" ? "บรรจุภัณฑ์" : "วัตถุดิบ"}
                              {!r.balance ? " · ยังไม่ตั้งยอด" : ""}
                            </small>
                          </td>
                          <td className="num">
                            {r.balance
                              ? `${roundQty(r.balance.quantityBase, 2).toLocaleString("th-TH")} ${r.baseUnit}`
                              : <small className="muted">ยังไม่ตั้งยอด</small>}
                          </td>
                          <td style={{ minWidth: 120 }}>
                            <input
                              inputMode="decimal"
                              value={batchValues[key] ?? ""}
                              onChange={(e) =>
                                setBatchValues((prev) => ({ ...prev, [key]: e.target.value }))
                              }
                              placeholder="เว้นว่าง = ข้าม"
                              aria-label={`จำนวนที่นับได้ของ ${r.name}`}
                              style={{ width: "100%", minHeight: 36, borderRadius: 9, border: "1px solid var(--line)", padding: "0 10px" }}
                            />
                          </td>
                          <td style={{ minWidth: 110 }}>
                            <select
                              value={uMode}
                              onChange={(e) =>
                                setBatchUnits((prev) => ({ ...prev, [key]: e.target.value as "base" | "purchase" }))
                              }
                              aria-label={`หน่วยของ ${r.name}`}
                              style={{ width: "100%", minHeight: 36, borderRadius: 9, border: "1px solid var(--line)", padding: "0 8px" }}
                            >
                              <option value="base">{r.baseUnit}</option>
                              {r.purchaseUnit !== r.baseUnit && (
                                <option value="purchase">{r.purchaseUnit}</option>
                              )}
                            </select>
                          </td>
                          <td className="num">
                            {variance === null ? (
                              <small className="muted">—</small>
                            ) : variance === 0 ? (
                              <small style={{ color: "var(--green, #2a7b4f)" }}>ตรงกัน</small>
                            ) : (
                              <strong style={{ color: variance > 0 ? "var(--green, #2a7b4f)" : "var(--amber)" }}>
                                {variance > 0 ? "+" : ""}{variance.toLocaleString("th-TH")} {r.baseUnit}
                              </strong>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>

            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button type="submit" className="primary-button" disabled={isPending || batchEntries.length === 0}>
                <ClipboardCheck size={16} aria-hidden="true" />
                <span>
                  {isPending
                    ? "กำลังบันทึก…"
                    : `บันทึกทั้งหมด (${batchEntries.length} รายการ)`}
                </span>
              </button>
              <button type="button" className="secondary-button" onClick={() => setBatchMode(null)}>
                ยกเลิก
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Active Adjustment / Count Panel (inline, no nested modals) */}
      {activeModal && (
        <section className="panel spaced" aria-label="บันทึกการนับหรือปรับยอดสต็อก">
          <div className="panel-head">
            <div>
              <h2>
                {activeModal.mode === "opening_balance"
                  ? `ตั้งยอดเริ่มต้น: ${activeModal.row.name}`
                  : activeModal.mode === "count_adjustment"
                    ? `นับสต็อก: ${activeModal.row.name}`
                    : activeModal.mode === "waste_out"
                      ? `บันทึกของเสีย: ${activeModal.row.name}`
                      : `ส่งคืนผู้ขาย: ${activeModal.row.name}`}
              </h2>
              <p>
                ยอดในระบบปัจจุบัน:{" "}
                <strong>
                  {activeModal.row.balance
                    ? `${roundQty(activeModal.row.balance.quantityBase, 2).toLocaleString("th-TH")} ${activeModal.row.baseUnit}`
                    : "ยังไม่ได้ตั้งยอดเริ่มต้น"}
                </strong>
              </p>
            </div>
            <button type="button" className="secondary-button" onClick={() => setActiveModal(null)}>
              ปิด
            </button>
          </div>

          <form onSubmit={submitAdjustment} className="form-grid" style={{ marginTop: 12 }}>
            <label>
              หน่วยที่กรอก
              <select
                value={unitMode}
                onChange={(e) => setUnitMode(e.target.value as "base" | "purchase")}
              >
                <option value="base">หน่วยใช้งาน ({activeModal.row.baseUnit})</option>
                {activeModal.row.purchaseUnit !== activeModal.row.baseUnit && (
                  <option value="purchase">
                    หน่วยซื้อ ({activeModal.row.purchaseUnit} = {activeModal.row.unitsPerPurchaseUnit.toLocaleString("th-TH")} {activeModal.row.baseUnit})
                  </option>
                )}
              </select>
            </label>

            <label>
              {activeModal.mode === "opening_balance" || activeModal.mode === "count_adjustment"
                ? `จำนวนคงเหลือที่นับได้จริง (${unitMode === "purchase" ? activeModal.row.purchaseUnit : activeModal.row.baseUnit})`
                : `จำนวนที่นำออก (${unitMode === "purchase" ? activeModal.row.purchaseUnit : activeModal.row.baseUnit})`}
              <input
                inputMode="decimal"
                value={qtyValue}
                onChange={(e) => setQtyValue(e.target.value)}
                required
                placeholder="0"
                autoFocus
              />
            </label>

            {activeModal.mode === "opening_balance" && (
              <label>
                ต้นทุนต่อ 1 {unitMode === "purchase" ? activeModal.row.purchaseUnit : activeModal.row.baseUnit} (บาท · เว้นว่างเพื่อใช้ราคาปัจจุบัน)
                <input
                  inputMode="decimal"
                  value={unitCostBaht}
                  onChange={(e) => setUnitCostBaht(e.target.value)}
                  placeholder="อัตโนมัติจากราคาตั้งต้น"
                />
              </label>
            )}

            <label>
              เหตุผล / หมายเหตุ
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={160} />
            </label>

            <div className="wide" style={{ display: "flex", gap: 8 }}>
              <button type="submit" className="primary-button" disabled={isPending}>
                <ClipboardCheck size={16} aria-hidden="true" />
                <span>{isPending ? "กำลังบันทึก…" : "ยืนยันบันทึก"}</span>
              </button>
              <button type="button" className="secondary-button" onClick={() => setActiveModal(null)}>
                ยกเลิก
              </button>
            </div>
          </form>
        </section>
      )}

      {/* 3. Main Item Inventory Table (Concise columns + Progressive Disclosure) */}
      <section className="panel table-panel spaced">
        <div className="table-toolbar" style={{ flexWrap: "wrap" }}>
          <input
            className="search-box"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="ค้นหารายการสินค้าหรือวัตถุดิบ…"
            aria-label="ค้นหารายการสินค้า"
          />
          <select
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value as typeof filterStatus)}
            aria-label="กรองสถานะสต็อก"
            style={{ minHeight: 42, borderRadius: 11, border: "1px solid var(--line)", padding: "0 12px" }}
          >
            <option value="all">ทั้งหมด ({rows.length})</option>
            <option value="low">หมด / ติดลบ ({lowOrNegativeCount})</option>
            <option value="in_transit">มีระหว่างทาง</option>
            <option value="uncounted">ยังไม่ตั้งยอดเริ่มต้น</option>
          </select>
        </div>

        <table className="data-table">
          <thead>
            <tr>
              <th>รายการ</th>
              <th className="num">คงเหลือ</th>
              <th>สถานะ</th>
              <th>คาดว่าใช้งานได้</th>
              <th>ดำเนินการ</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((row) => {
              const bal = row.balance;
              const qty = bal?.quantityBase ?? null;
              const inTransit = bal?.inTransitQuantityBase ?? 0;
              const statusLabel =
                qty === null
                  ? "ยังไม่ตั้งยอด"
                  : qty < 0
                    ? "ติดลบ"
                    : qty === 0
                      ? "หมด"
                      : "พร้อมใช้";
              const statusTone =
                qty === null ? "muted" : qty <= 0 ? "pending" : "success";

              return (
                <tr key={`${row.itemType}:${row.itemId}`}>
                  <td>
                    <strong>{row.name}</strong>
                    <br />
                    <small className="muted">
                      {row.itemType === "packaging" ? "บรรจุภัณฑ์" : "วัตถุดิบ"} · หน่วยหลัก: {row.baseUnit}
                    </small>
                  </td>
                  <td className="num">
                    {qty !== null ? (
                      <>
                        <strong>{roundQty(qty, 2).toLocaleString("th-TH")} {row.baseUnit}</strong>
                        {row.unitsPerPurchaseUnit > 1 && (
                          <>
                            <br />
                            <small className="muted">
                              ≈ {roundQty(qty / row.unitsPerPurchaseUnit, 2).toLocaleString("th-TH")} {row.purchaseUnit}
                            </small>
                          </>
                        )}
                        {inTransit > 0 && (
                          <>
                            <br />
                            <small style={{ color: "var(--blue, #315f9f)" }}>
                              + ระหว่างทาง {roundQty(inTransit, 2).toLocaleString("th-TH")} {row.baseUnit}
                            </small>
                          </>
                        )}
                      </>
                    ) : (
                      <small className="muted">—</small>
                    )}
                  </td>
                  <td>
                    <span className={`status ${statusTone}`}>{statusLabel}</span>
                  </td>
                  <td>
                    {row.estimatedRemainingItems !== null ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <span>รองรับประมาณ <strong>{row.estimatedRemainingItems.toLocaleString("th-TH")}</strong> {location.unitLabel}</span>
                        <ConfidenceBadge level="estimated" />
                      </div>
                    ) : (
                      <small className="muted">—</small>
                    )}
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {qty === null ? (
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ minHeight: 34, padding: "0 10px", fontSize: 12 }}
                          onClick={() => openAction("opening_balance", row)}
                        >
                          <ClipboardCheck size={14} aria-hidden="true" />
                          <span>ตั้งยอดเริ่มต้น</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="secondary-button"
                            style={{ minHeight: 34, padding: "0 10px", fontSize: 12 }}
                            onClick={() => openAction("count_adjustment", row)}
                          >
                            <ClipboardCheck size={14} aria-hidden="true" />
                            <span>นับ</span>
                          </button>
                          <button
                            type="button"
                            className="secondary-button"
                            style={{ minHeight: 34, padding: "0 10px", fontSize: 12 }}
                            onClick={() => openAction("waste_out", row)}
                          >
                            <SlidersHorizontal size={14} aria-hidden="true" />
                            <span>ของเสีย</span>
                          </button>
                        </>
                      )}
                      <details className="inline-details">
                        <summary style={{ fontSize: 12 }}>ดูรายละเอียด</summary>
                        <div style={{ padding: "8px 0", display: "grid", gap: 4, fontSize: 12 }}>
                          <div>
                            ต้นทุนเฉลี่ยสถานที่นี้:{" "}
                            <strong>
                              {bal && bal.averageUnitCostSatang > 0
                                ? `${formatUnitCost(bal.averageUnitCostSatang)}/${row.baseUnit}`
                                : `${formatUnitCost(row.catalogUnitCost)}/${row.baseUnit}`}
                            </strong>
                          </div>
                          <div>
                            มูลค่าคงเหลือทางบัญชี:{" "}
                            <strong>{formatBaht(bal?.inventoryValueSatang ?? 0)}</strong>
                          </div>
                          {row.weightedAvgUsagePerItem !== null && (
                            <div>
                              ใช้เฉลี่ยตามสูตร: {row.weightedAvgUsagePerItem.toLocaleString("th-TH")} {row.baseUnit}/{location.unitLabel}
                            </div>
                          )}
                          <button
                            type="button"
                            className="link-button"
                            style={{ textAlign: "left", padding: 0 }}
                            onClick={() => openAction("return_out", row)}
                          >
                            บันทึกส่งคืนผู้ขาย
                          </button>
                        </div>
                      </details>
                    </div>
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={5}>
                  <div className="empty-state" style={{ display: "grid", placeItems: "center", gap: 8, padding: 24 }}>
                    <Package size={24} aria-hidden="true" />
                    <span>ยังไม่มีรายการในสถานที่นี้</span>
                    <Link href="/ingredients" className="primary-button">
                      เพิ่มรายการแรก
                    </Link>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>

      {/* 4. Recent Immutable Stock Movements Ledger (with Reversal) */}
      <section className="panel table-panel spaced">
        <div className="table-title">
          <h2>ความเคลื่อนไหวล่าสุด</h2>
          <details>
            <summary style={{ cursor: "pointer", fontSize: 12 }}>เครื่องมือขั้นสูง</summary>
            <button
              type="button"
              className="secondary-button"
              style={{ minHeight: 34, fontSize: 12, marginTop: 6 }}
              disabled={isPending}
              onClick={handleRebuild}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>คำนวณยอดคงเหลือใหม่จากบัญชีสต็อก</span>
            </button>
          </details>
        </div>
        <table className="data-table">
          <thead>
            <tr>
              <th>วันเวลา</th>
              <th>รายการ</th>
              <th>ประเภท</th>
              <th className="num">จำนวน</th>
              <th>เหตุผล</th>
              <th>ดำเนินการ</th>
            </tr>
          </thead>
          <tbody>
            {movements.slice(0, 30).map((m) => {
              const meta = itemNameById.get(`${m.itemType}:${m.itemId}`);
              const isReversed = reversedOriginalIds.has(m.id);
              const canReverse = !m.reversalOfId && !isReversed && m.movementType !== "transfer_in_transit";
              return (
                <tr key={m.id}>
                  <td>{formatThaiDateTime(m.occurredAt)}</td>
                  <td><strong>{meta?.name ?? "รายการ"}</strong></td>
                  <td>
                    <span className={`status ${m.quantityBase >= 0 ? "success" : "pending"}`}>
                      {STOCK_MOVEMENT_LABELS[m.movementType] ?? m.movementType}
                    </span>
                  </td>
                  <td className="num">
                    <strong>
                      {m.quantityBase > 0 ? "+" : ""}
                      {roundQty(m.quantityBase, 2).toLocaleString("th-TH")} {meta?.unit ?? ""}
                    </strong>
                  </td>
                  <td><small className="muted">{m.reason ?? m.notes ?? "—"}</small></td>
                  <td>
                    {canReverse ? (
                      <button
                        type="button"
                        className="link-button"
                        disabled={isPending}
                        onClick={() => handleReverse(m.id)}
                      >
                        <RotateCcw size={13} aria-hidden="true" /> ยกเลิก (ย้อนกลับ)
                      </button>
                    ) : isReversed ? (
                      <small className="muted">ย้อนกลับแล้ว</small>
                    ) : (
                      <small className="muted">—</small>
                    )}
                  </td>
                </tr>
              );
            })}
            {movements.length === 0 && (
              <tr>
                <td colSpan={6}>
                  <div className="empty-state">ยังไม่มีความเคลื่อนไหวสต็อก — เริ่มต้นโดยกด “ตั้งยอดเริ่มต้น” หรือ “รับเข้า”</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </>
  );
}
