"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  CheckCircle2,
  Clock,
  Plus,
  RotateCcw,
  Trash2,
  Zap,
} from "lucide-react";
import {
  createStockTransferAction,
  transitionStockTransferAction,
} from "@/app/actions/inventory";
import {
  SETTLEMENT_MODE_LABELS,
  SETTLEMENT_STATUS_LABELS,
  TRANSFER_STATUS_LABELS,
  type LocationConfig,
  type SettlementMode,
  type StockBalanceRecord,
  type StockTransferRecord,
  type TransferStatus,
} from "@/lib/data/inventory-types";
import { roundQty } from "@/lib/inventory-math";
import { formatBaht, tryBahtToSatang } from "@/lib/money";
import { formatThaiDateTime } from "@/lib/time";

export type TransferCatalogItem = {
  itemType: "ingredient" | "packaging";
  itemId: string;
  name: string;
  baseUnit: string;
  purchaseUnit: string;
  unitsPerPurchaseUnit: number;
  unitCostSatang: number;
};

type DraftLine = {
  rowKey: string;
  itemKey: string; // "ingredient:<id>" or "packaging:<id>"
  unitMode: "base" | "purchase";
  qtyInput: string;
};

function statusTone(status: TransferStatus): string {
  if (status === "received") return "success";
  if (status === "cancelled" || status === "rejected") return "muted";
  return "pending";
}

export function TransfersClient({
  activeShopId,
  locations,
  catalogItems,
  balances,
  transfers,
}: {
  activeShopId: string;
  locations: LocationConfig[];
  catalogItems: TransferCatalogItem[];
  balances: StockBalanceRecord[];
  transfers: StockTransferRecord[];
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const otherLocations = locations.filter((l) => l.shopId !== activeShopId);
  const activeLoc = locations.find((l) => l.shopId === activeShopId);
  const defaultOther = otherLocations[0]?.shopId ?? "";
  // Prefer sending from the active location if it supplies others or owns the shared catalog;
  // otherwise default to pulling from the catalog owner / supplier location.
  const defaultFrom =
    activeLoc && (activeLoc.canSupplyOthers || activeLoc.catalogShopId === activeLoc.shopId)
      ? activeShopId
      : (locations.find((l) => l.shopId === activeLoc?.catalogShopId && l.shopId !== activeShopId)?.shopId ??
        defaultOther ??
        activeShopId);
  const defaultTo = defaultFrom === activeShopId ? (defaultOther || activeShopId) : activeShopId;

  const [formMode, setFormMode] = useState<"quick" | "request" | "send">("quick");
  const [fromShopId, setFromShopId] = useState<string>(defaultFrom);
  const [toShopId, setToShopId] = useState<string>(defaultTo);
  const [lines, setLines] = useState<DraftLine[]>([
    {
      rowKey: "line-1",
      itemKey: catalogItems[0] ? `${catalogItems[0].itemType}:${catalogItems[0].itemId}` : "",
      unitMode: "base",
      qtyInput: "",
    },
  ]);
  const [notes, setNotes] = useState("");
  const [settlementMode, setSettlementMode] = useState<SettlementMode>("none");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "completed">("all");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [settleOpenId, setSettleOpenId] = useState<string | null>(null);
  const [settleAmount, setSettleAmount] = useState("");
  const [settleMethod, setSettleMethod] = useState<"transfer" | "cash">("transfer");
  const [settleRef, setSettleRef] = useState("");
  const draftIdempotencyKeyRef = useRef<string | null>(null);
  const [partialPanel, setPartialPanel] = useState<{
    transfer: StockTransferRecord;
    action: "dispatch" | "receive" | "return";
    idempotencyKey: string;
    reason: string;
    quantities: Record<string, string>;
  } | null>(null);

  const locName = new Map(locations.map((l) => [l.shopId, l.name]));
  const locById = new Map(locations.map((l) => [l.shopId, l]));
  const fromLoc = locById.get(fromShopId);
  const toLoc = locById.get(toShopId);
  const differentCatalogs = Boolean(
    fromLoc && toLoc && fromShopId !== toShopId && fromLoc.catalogShopId !== toLoc.catalogShopId,
  );
  const catalogByKey = new Map(catalogItems.map((i) => [`${i.itemType}:${i.itemId}`, i]));
  const balByLocItem = new Map(
    balances.map((b) => [`${b.locationShopId}:${b.itemType}:${b.itemId}`, b]),
  );

  function switchMode(next: "quick" | "request" | "send") {
    setFormMode(next);
    setFeedback(null);
    if (next === "request") {
      setToShopId(activeShopId);
      if (fromShopId === activeShopId && defaultOther) setFromShopId(defaultOther);
    } else if (next === "send") {
      setFromShopId(activeShopId);
      if (toShopId === activeShopId && defaultOther) setToShopId(defaultOther);
    }
  }

  function addLine() {
    setLines((prev) => [
      ...prev,
      {
        rowKey: `line-${Date.now()}-${prev.length}`,
        itemKey: catalogItems[0] ? `${catalogItems[0].itemType}:${catalogItems[0].itemId}` : "",
        unitMode: "base",
        qtyInput: "",
      },
    ]);
  }

  function updateLine(rowKey: string, patch: Partial<DraftLine>) {
    setLines((prev) => prev.map((l) => (l.rowKey === rowKey ? { ...l, ...patch } : l)));
  }

  function removeLine(rowKey: string) {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.rowKey !== rowKey) : prev));
  }

  function handleCreateTransfer(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isPending) return;
    setFeedback(null);

    const parsedItems: Array<{ itemType: "ingredient" | "packaging"; itemId: string; quantityBase: number }> = [];
    for (const line of lines) {
      const cat = catalogByKey.get(line.itemKey);
      const rawQty = Number(line.qtyInput.replace(/,/g, "").trim());
      if (!cat || !Number.isFinite(rawQty) || rawQty <= 0) continue;
      const mult = line.unitMode === "purchase" ? Math.max(0.0001, cat.unitsPerPurchaseUnit) : 1;
      parsedItems.push({
        itemType: cat.itemType,
        itemId: cat.itemId,
        quantityBase: roundQty(rawQty * mult, 4),
      });
    }
    if (parsedItems.length === 0) {
      setFeedback({ ok: false, text: "กรุณาเลือกรายการและระบุจำนวนมากกว่า 0 อย่างน้อย 1 รายการ" });
      return;
    }

    if (!draftIdempotencyKeyRef.current) {
      draftIdempotencyKeyRef.current = `tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }
    const idempotencyKey = draftIdempotencyKeyRef.current;

    startTransition(async () => {
      const res = await createStockTransferAction({
        fromShopId,
        toShopId,
        mode: formMode === "quick" ? "quick" : "standard",
        status: "requested",
        transferType: "internal",
        settlementMode,
        notes: notes.trim() || null,
        idempotencyKey,
        items: parsedItems,
      });
      if (res.ok) {
        setFeedback({ ok: true, text: res.message ?? "บันทึกใบโอนแล้ว" });
        draftIdempotencyKeyRef.current = null;
        setLines([
          {
            rowKey: `line-${Date.now()}`,
            itemKey: catalogItems[0] ? `${catalogItems[0].itemType}:${catalogItems[0].itemId}` : "",
            unitMode: "base",
            qtyInput: "",
          },
        ]);
        setNotes("");
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "บันทึกใบโอนไม่สำเร็จ กรุณาลองใหม่" });
      }
    });
  }

  function runTransition(
    transferId: string,
    action: "approve" | "dispatch" | "receive" | "reject" | "cancel",
    confirmMsg?: string,
  ) {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await transitionStockTransferAction({
        transferId,
        action,
      });
      if (res.ok) {
        setFeedback({ ok: true, text: res.message ?? "อัปเดตสถานะแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "ดำเนินการไม่สำเร็จ กรุณาลองใหม่" });
      }
    });
  }

  function openPartialAction(transfer: StockTransferRecord, action: "dispatch" | "receive" | "return") {
    setFeedback(null);
    const quantities: Record<string, string> = {};
    for (const it of transfer.items) {
      if (action === "dispatch") {
        const rem = roundQty(Math.max(0, it.requestedQuantityBase - it.dispatchedQuantityBase), 4);
        quantities[it.id] = rem > 0 ? String(rem) : "";
      } else if (action === "receive") {
        const inTransit = roundQty(Math.max(0, it.dispatchedQuantityBase - it.receivedQuantityBase), 4);
        quantities[it.id] = inTransit > 0 ? String(inTransit) : "";
      } else {
        quantities[it.id] = "";
      }
    }
    setPartialPanel({
      transfer,
      action,
      idempotencyKey: `${action}-${transfer.id.slice(0, 8)}-${Date.now()}`,
      reason: action === "return" ? "ส่งคืนสินค้า" : "",
      quantities,
    });
  }

  function submitPartialAction(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!partialPanel || isPending) return;
    setFeedback(null);

    const parsedItems: Array<{ transferItemId: string; quantityBase: number }> = [];
    for (const it of partialPanel.transfer.items) {
      const raw = (partialPanel.quantities[it.id] ?? "").replace(/,/g, "").trim();
      if (!raw) continue;
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) {
        setFeedback({ ok: false, text: `จำนวนของ “${it.itemNameSnapshot}” ต้องมากกว่า 0` });
        return;
      }
      const maxAllowed =
        partialPanel.action === "dispatch"
          ? roundQty(Math.max(0, it.requestedQuantityBase - it.dispatchedQuantityBase), 4)
          : partialPanel.action === "receive"
            ? roundQty(Math.max(0, it.dispatchedQuantityBase - it.receivedQuantityBase), 4)
            : roundQty(Math.max(0, it.receivedQuantityBase - it.returnedQuantityBase), 4);
      if (num > maxAllowed + 0.0001) {
        setFeedback({
          ok: false,
          text: `จำนวนของ “${it.itemNameSnapshot}” เกินยอดที่ทำได้สูงสุด (${maxAllowed.toLocaleString("th-TH")} ${it.baseUnitSnapshot})`,
        });
        return;
      }
      parsedItems.push({ transferItemId: it.id, quantityBase: roundQty(num, 4) });
    }

    if (parsedItems.length === 0) {
      setFeedback({ ok: false, text: "กรุณาระบุจำนวนมากกว่า 0 อย่างน้อย 1 รายการ" });
      return;
    }

    startTransition(async () => {
      const res = await transitionStockTransferAction({
        transferId: partialPanel.transfer.id,
        action: partialPanel.action,
        idempotencyKey: partialPanel.idempotencyKey,
        reason: partialPanel.reason.trim() || null,
        items: parsedItems,
      });
      if (res.ok) {
        setPartialPanel(null);
        setFeedback({ ok: true, text: res.message ?? "อัปเดตรายการเรียบร้อยแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "ดำเนินการไม่สำเร็จ กรุณาลองใหม่" });
      }
    });
  }

  function submitSettlement(transferId: string) {
    const amountSatang = tryBahtToSatang(settleAmount);
    if (!amountSatang || amountSatang <= 0) {
      setFeedback({ ok: false, text: "กรุณาระบุจำนวนเงินที่เคลียร์ยอดมากกว่า 0" });
      return;
    }
    setFeedback(null);
    startTransition(async () => {
      const res = await transitionStockTransferAction({
        transferId,
        action: "settle",
        amountSatang,
        method: settleMethod,
        referenceNumber: settleRef.trim() || null,
      });
      if (res.ok) {
        setSettleOpenId(null);
        setSettleAmount("");
        setSettleRef("");
        setFeedback({ ok: true, text: res.message ?? "บันทึกการเคลียร์ยอดแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "บันทึกการเคลียร์ยอดไม่สำเร็จ" });
      }
    });
  }

  const visibleTransfers = transfers.filter((t) => {
    if (statusFilter === "active") {
      return !["received", "cancelled", "rejected"].includes(t.status);
    }
    if (statusFilter === "completed") {
      return ["received", "cancelled", "rejected"].includes(t.status);
    }
    return true;
  });

  if (locations.length < 2) {
    return (
      <section className="panel" style={{ display: "grid", placeItems: "center", gap: 10, padding: 28, textAlign: "center" }}>
        <ArrowLeftRight size={28} aria-hidden="true" />
        <strong>ต้องมีอย่างน้อย 2 สถานที่จึงจะโอนสินค้าระหว่างสถานที่ได้</strong>
        <p className="muted" style={{ margin: 0 }}>เพิ่มสถานที่ใหม่ได้ในหน้าตั้งค่า</p>
      </section>
    );
  }

  return (
    <>
      {feedback && (
        <div className={`form-notice ${feedback.ok ? "ok" : "err"}`} role="status" style={{ marginBottom: 14 }}>
          {feedback.text}
        </div>
      )}

      {/* 1. Concise Transfer Composer */}
      <section className="panel">
        <div className="sales-mode-bar" style={{ marginBottom: 14 }}>
          <div className="sales-mode-tabs">
            <button
              type="button"
              className={`sales-mode-tab ${formMode === "quick" ? "active" : ""}`}
              onClick={() => switchMode("quick")}
            >
              <Zap size={14} aria-hidden="true" style={{ marginRight: 5 }} />
              โอนด่วน (ส่ง+รับทันที)
            </button>
            <button
              type="button"
              className={`sales-mode-tab ${formMode === "request" ? "active" : ""}`}
              onClick={() => switchMode("request")}
            >
              <ArrowDownToLine size={14} aria-hidden="true" style={{ marginRight: 5 }} />
              ขอเบิกเข้าสถานที่นี้
            </button>
            <button
              type="button"
              className={`sales-mode-tab ${formMode === "send" ? "active" : ""}`}
              onClick={() => switchMode("send")}
            >
              <ArrowUpFromLine size={14} aria-hidden="true" style={{ marginRight: 5 }} />
              ส่งออกให้สถานที่อื่น
            </button>
          </div>
        </div>

        <form onSubmit={handleCreateTransfer} className="form-grid">
          <label>
            1. สถานที่ต้นทาง (จุดจ่ายสินค้า)
            <select value={fromShopId} onChange={(e) => setFromShopId(e.target.value)}>
              {locations.map((loc) => (
                <option key={loc.shopId} value={loc.shopId}>
                  {loc.name}{loc.shopId === activeShopId ? " (สถานที่ปัจจุบัน)" : ""}
                </option>
              ))}
            </select>
          </label>

          <label>
            2. สถานที่ปลายทาง (จุดรับสินค้า)
            <select value={toShopId} onChange={(e) => setToShopId(e.target.value)}>
              {locations.map((loc) => (
                <option key={loc.shopId} value={loc.shopId}>
                  {loc.name}{loc.shopId === activeShopId ? " (สถานที่ปัจจุบัน)" : ""}
                </option>
              ))}
            </select>
          </label>

          <div className="wide" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              className="secondary-button"
              style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
              onClick={() => {
                setFromShopId(toShopId);
                setToShopId(fromShopId);
              }}
            >
              <ArrowLeftRight size={14} aria-hidden="true" />
              <span>สลับต้นทาง / ปลายทาง</span>
            </button>
            {differentCatalogs && (
              <small style={{ color: "var(--amber)", display: "inline-flex", alignItems: "center", gap: 5 }}>
                <AlertTriangle size={14} aria-hidden="true" />
                <span>
                  2 ร้านนี้แยกคลังรายการวัตถุดิบกัน — ของที่โอนจะยังขึ้นในหน้าสต็อกของปลายทาง แต่ถ้าต้องการให้สูตรของร้านปลายทางตัดสต็อกของที่โอนอัตโนมัติ แนะนำเชื่อมคลังวัตถุดิบร่วมกันในหน้าตั้งค่า
                </span>
              </small>
            )}
          </div>

          {/* 3. Items */}
          <div className="wide" style={{ display: "grid", gap: 8 }}>
            <strong style={{ fontSize: "0.88rem" }}>3. รายการและจำนวน</strong>
            {lines.map((line) => {
              const cat = catalogByKey.get(line.itemKey);
              const srcBal = cat ? balByLocItem.get(`${fromShopId}:${cat.itemType}:${cat.itemId}`) : undefined;
              const rawNum = Number(line.qtyInput.replace(/,/g, "").trim()) || 0;
              const reqBase = cat
                ? rawNum * (line.unitMode === "purchase" ? Math.max(0.0001, cat.unitsPerPurchaseUnit) : 1)
                : 0;
              const exceedsSource = srcBal !== undefined && reqBase > srcBal.quantityBase;

              return (
                <div
                  key={line.rowKey}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(180px, 2fr) minmax(110px, 1fr) minmax(110px, 1fr) auto",
                    gap: 8,
                    alignItems: "center",
                    padding: 10,
                    borderRadius: 10,
                    background: "var(--surface-2, #f2efe8)",
                  }}
                >
                  <div>
                    <select
                      value={line.itemKey}
                      onChange={(e) => updateLine(line.rowKey, { itemKey: e.target.value, unitMode: "base" })}
                      aria-label="เลือกรายการสินค้า"
                      style={{ width: "100%" }}
                    >
                      {catalogItems.map((it) => (
                        <option key={`${it.itemType}:${it.itemId}`} value={`${it.itemType}:${it.itemId}`}>
                          {it.name} ({it.baseUnit})
                        </option>
                      ))}
                    </select>
                    {cat && (
                      <small className="muted" style={{ display: "block", marginTop: 3 }}>
                        คงเหลือที่ต้นทาง:{" "}
                        <strong>
                          {srcBal
                            ? `${roundQty(srcBal.quantityBase, 2).toLocaleString("th-TH")} ${cat.baseUnit}`
                            : "ยังไม่ตั้งยอด"}
                        </strong>
                        {exceedsSource && (
                          <span style={{ color: "var(--amber)", marginLeft: 6 }}>
                            <AlertTriangle size={12} style={{ display: "inline", verticalAlign: "-2px" }} /> เกินยอดต้นทาง
                          </span>
                        )}
                      </small>
                    )}
                  </div>

                  <input
                    inputMode="decimal"
                    value={line.qtyInput}
                    onChange={(e) => updateLine(line.rowKey, { qtyInput: e.target.value })}
                    placeholder="จำนวน"
                    aria-label="จำนวนที่โอน"
                    required
                  />

                  <select
                    value={line.unitMode}
                    onChange={(e) => updateLine(line.rowKey, { unitMode: e.target.value as "base" | "purchase" })}
                    aria-label="หน่วย"
                  >
                    <option value="base">{cat?.baseUnit ?? "หน่วย"}</option>
                    {cat && cat.purchaseUnit !== cat.baseUnit && (
                      <option value="purchase">{cat.purchaseUnit}</option>
                    )}
                  </select>

                  <button
                    type="button"
                    className="icon-button"
                    onClick={() => removeLine(line.rowKey)}
                    aria-label="ลบแถวรายการ"
                    disabled={lines.length === 1}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              );
            })}
            <div>
              <button type="button" className="secondary-button" style={{ minHeight: 36, fontSize: 13 }} onClick={addLine}>
                <Plus size={15} aria-hidden="true" />
                <span>เพิ่มรายการ</span>
              </button>
            </div>
          </div>

          <label className="wide">
            หมายเหตุ (ไม่บังคับ)
            <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={200} placeholder="เช่น รอบเช้า" />
          </label>

          {/* Progressive Disclosure: Financial settlement hidden in collapsible section */}
          <details className="wide">
            <summary style={{ cursor: "pointer", fontSize: "0.84rem", fontWeight: 700 }}>
              การเคลียร์ยอด / รายละเอียดเพิ่มเติม (ไม่บังคับ)
            </summary>
            <div style={{ marginTop: 10, display: "grid", gap: 8 }}>
              <label>
                การเคลียร์เงินระหว่างสถานที่
                <select
                  value={settlementMode}
                  onChange={(e) => setSettlementMode(e.target.value as SettlementMode)}
                >
                  {(Object.keys(SETTLEMENT_MODE_LABELS) as SettlementMode[]).map((k) => (
                    <option key={k} value={k}>
                      {SETTLEMENT_MODE_LABELS[k]}
                    </option>
                  ))}
                </select>
                <small className="field-hint">
                  การโอนภายในไม่ถือเป็นยอดขายหรือค่าใช้จ่ายดำเนินงาน และจะไม่เข้าหน้าเทียบยอดธนาคารหากไม่มีการโอนเงินจริง
                </small>
              </label>
            </div>
          </details>

          <div className="wide" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <button type="submit" className="primary-button" disabled={isPending || fromShopId === toShopId}>
              <ArrowLeftRight size={16} aria-hidden="true" />
              <span>
                {isPending
                  ? "กำลังบันทึก…"
                  : formMode === "quick"
                    ? "ยืนยันโอนด่วน"
                    : "ส่งคำขอโอนสินค้า"}
              </span>
            </button>
            {fromShopId === toShopId && (
              <small style={{ color: "var(--amber)" }}>กรุณาเลือกต้นทางและปลายทางเป็นคนละสถานที่</small>
            )}
          </div>
        </form>
      </section>

      {/* Partial Dispatch / Partial Receive / Return Panel */}
      {partialPanel && (
        <section className="panel spaced" aria-label="ระบุจำนวนส่งออก รับเข้า หรือคืนสินค้าบางส่วน">
          <div className="panel-head" style={{ flexWrap: "wrap", gap: 8 }}>
            <div>
              <h2>
                {partialPanel.action === "dispatch"
                  ? `ส่งสินค้าบางส่วน · ใบโอน #${partialPanel.transfer.transferNumber}`
                  : partialPanel.action === "receive"
                    ? `รับสินค้าบางส่วน · ใบโอน #${partialPanel.transfer.transferNumber}`
                    : `ส่งคืนสินค้า · ใบโอน #${partialPanel.transfer.transferNumber}`}
              </h2>
              <p>
                {locName.get(partialPanel.transfer.fromShopId) ?? partialPanel.transfer.fromShopId}
                {" → "}
                {locName.get(partialPanel.transfer.toShopId) ?? partialPanel.transfer.toShopId}
                {" · เว้นว่างรายการที่ยังไม่ดำเนินการ"}
              </p>
            </div>
            <button type="button" className="secondary-button" onClick={() => setPartialPanel(null)}>
              ปิด
            </button>
          </div>

          <form onSubmit={submitPartialAction} style={{ marginTop: 12, display: "grid", gap: 10 }}>
            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>รายการ</th>
                    <th className="num">
                      {partialPanel.action === "dispatch"
                        ? "ค้างส่ง"
                        : partialPanel.action === "receive"
                          ? "อยู่ระหว่างทาง"
                          : "รับเข้าแล้ว (คืนได้)"}
                    </th>
                    <th>
                      {partialPanel.action === "dispatch"
                        ? "จำนวนที่ส่งรอบนี้"
                        : partialPanel.action === "receive"
                          ? "จำนวนที่รับจริงรอบนี้"
                          : "จำนวนที่ส่งคืน"}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {partialPanel.transfer.items.map((it) => {
                    const maxAllowed =
                      partialPanel.action === "dispatch"
                        ? roundQty(Math.max(0, it.requestedQuantityBase - it.dispatchedQuantityBase), 4)
                        : partialPanel.action === "receive"
                          ? roundQty(Math.max(0, it.dispatchedQuantityBase - it.receivedQuantityBase), 4)
                          : roundQty(Math.max(0, it.receivedQuantityBase - it.returnedQuantityBase), 4);
                    return (
                      <tr key={it.id}>
                        <td>
                          <strong>{it.itemNameSnapshot}</strong>
                          <br />
                          <small className="muted">
                            ขอ {roundQty(it.requestedQuantityBase, 2)} · ส่งแล้ว {roundQty(it.dispatchedQuantityBase, 2)} · รับแล้ว {roundQty(it.receivedQuantityBase, 2)} {it.baseUnitSnapshot}
                          </small>
                        </td>
                        <td className="num">
                          <strong>{maxAllowed.toLocaleString("th-TH")} {it.baseUnitSnapshot}</strong>
                        </td>
                        <td style={{ minWidth: 140 }}>
                          <input
                            inputMode="decimal"
                            disabled={maxAllowed <= 0}
                            value={partialPanel.quantities[it.id] ?? ""}
                            onChange={(e) =>
                              setPartialPanel((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      quantities: { ...prev.quantities, [it.id]: e.target.value },
                                    }
                                  : prev,
                              )
                            }
                            placeholder={maxAllowed > 0 ? `สูงสุด ${maxAllowed}` : "ครบแล้ว"}
                            aria-label={`จำนวนของ ${it.itemNameSnapshot}`}
                            style={{ width: "100%", minHeight: 36, borderRadius: 9, border: "1px solid var(--line)", padding: "0 10px" }}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {partialPanel.action === "return" && (
              <label>
                เหตุผลการคืนสินค้า
                <input
                  value={partialPanel.reason}
                  onChange={(e) =>
                    setPartialPanel((prev) => (prev ? { ...prev, reason: e.target.value } : prev))
                  }
                  placeholder="เช่น สินค้าชำรุด / เหลือใช้ส่งคืนต้นทาง"
                  maxLength={160}
                />
              </label>
            )}

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="primary-button" disabled={isPending}>
                <CheckCircle2 size={16} aria-hidden="true" />
                <span>
                  {isPending
                    ? "กำลังบันทึก…"
                    : partialPanel.action === "dispatch"
                      ? "ยืนยันส่งสินค้า"
                      : partialPanel.action === "receive"
                        ? "ยืนยันรับสินค้า"
                        : "ยืนยันส่งคืนสินค้า"}
                </span>
              </button>
              <button type="button" className="secondary-button" onClick={() => setPartialPanel(null)}>
                ยกเลิก
              </button>
            </div>
          </form>
        </section>
      )}

      {/* 2. Transfer History & Lifecycle Controls */}
      <section className="panel table-panel spaced">
        <div className="table-toolbar" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>รายการโอนระหว่างสถานที่ ({visibleTransfers.length})</h2>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className={`secondary-button ${statusFilter === "all" ? "active" : ""}`}
              style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
              onClick={() => setStatusFilter("all")}
            >
              ทั้งหมด
            </button>
            <button
              type="button"
              className={`secondary-button ${statusFilter === "active" ? "active" : ""}`}
              style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
              onClick={() => setStatusFilter("active")}
            >
              <Clock size={13} aria-hidden="true" /> รอดำเนินการ
            </button>
            <button
              type="button"
              className={`secondary-button ${statusFilter === "completed" ? "active" : ""}`}
              style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
              onClick={() => setStatusFilter("completed")}
            >
              <CheckCircle2 size={13} aria-hidden="true" /> เสร็จสิ้น / ยกเลิก
            </button>
          </div>
        </div>

        <table className="data-table">
          <thead>
            <tr>
              <th>เลขที่ / วันที่</th>
              <th>ต้นทาง → ปลายทาง</th>
              <th>รายการ</th>
              <th>สถานะ</th>
              <th>ดำเนินการ</th>
            </tr>
          </thead>
          <tbody>
            {visibleTransfers.map((tr) => {
              const canApprove = tr.status === "requested" || tr.status === "draft";
              const canDispatch = tr.status === "requested" || tr.status === "approved" || tr.status === "partially_dispatched";
              const canReceive = tr.status === "dispatched" || tr.status === "partially_dispatched" || tr.status === "partially_received";
              const canReturn =
                (tr.status === "received" || tr.status === "partially_received") &&
                tr.items.some((it) => it.receivedQuantityBase > it.returnedQuantityBase);
              const canCancel = tr.status !== "cancelled" && tr.status !== "rejected";

              return (
                <tr key={tr.id}>
                  <td>
                    <strong>#{tr.transferNumber}</strong>
                    <br />
                    <small className="muted">{formatThaiDateTime(tr.createdAt)}</small>
                  </td>
                  <td>
                    <strong>{locName.get(tr.fromShopId) ?? tr.fromShopId}</strong>
                    {" → "}
                    <strong>{locName.get(tr.toShopId) ?? tr.toShopId}</strong>
                    {tr.notes && <><br /><small className="muted">{tr.notes}</small></>}
                  </td>
                  <td>
                    {tr.items.map((it) => (
                      <div key={it.id} style={{ fontSize: 12 }}>
                        <strong>{it.itemNameSnapshot}</strong>{" "}
                        {roundQty(it.requestedQuantityBase, 2).toLocaleString("th-TH")} {it.baseUnitSnapshot}
                        {(tr.status !== "received" || it.returnedQuantityBase > 0) && it.dispatchedQuantityBase > 0 && (
                          <small className="muted">
                            {" "}
                            (ส่งแล้ว {roundQty(it.dispatchedQuantityBase, 2)} · รับแล้ว {roundQty(it.receivedQuantityBase, 2)}
                            {it.returnedQuantityBase > 0 ? ` · คืนแล้ว ${roundQty(it.returnedQuantityBase, 2)}` : ""})
                          </small>
                        )}
                      </div>
                    ))}
                  </td>
                  <td>
                    <span className={`status ${statusTone(tr.status)}`}>
                      {TRANSFER_STATUS_LABELS[tr.status]}
                    </span>
                    {tr.settlementMode !== "none" && (
                      <>
                        <br />
                        <small className="muted">{SETTLEMENT_STATUS_LABELS[tr.settlementStatus]}</small>
                      </>
                    )}
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {canApprove && (
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ minHeight: 32, padding: "0 10px", fontSize: 12 }}
                          disabled={isPending}
                          onClick={() => runTransition(tr.id, "approve")}
                        >
                          <CheckCircle2 size={13} aria-hidden="true" />
                          <span>อนุมัติ</span>
                        </button>
                      )}
                      {canDispatch && (
                        <>
                          <button
                            type="button"
                            className="primary-button"
                            style={{ minHeight: 32, padding: "0 10px", fontSize: 12 }}
                            disabled={isPending}
                            onClick={() => runTransition(tr.id, "dispatch")}
                          >
                            <ArrowUpFromLine size={13} aria-hidden="true" />
                            <span>ส่งครบ</span>
                          </button>
                          <button
                            type="button"
                            className="secondary-button"
                            style={{ minHeight: 32, padding: "0 10px", fontSize: 12 }}
                            disabled={isPending}
                            onClick={() => openPartialAction(tr, "dispatch")}
                          >
                            <span>ส่งบางส่วน</span>
                          </button>
                        </>
                      )}
                      {canReceive && (
                        <>
                          <button
                            type="button"
                            className="primary-button"
                            style={{ minHeight: 32, padding: "0 10px", fontSize: 12 }}
                            disabled={isPending}
                            onClick={() => runTransition(tr.id, "receive")}
                          >
                            <ArrowDownToLine size={13} aria-hidden="true" />
                            <span>รับครบ</span>
                          </button>
                          <button
                            type="button"
                            className="secondary-button"
                            style={{ minHeight: 32, padding: "0 10px", fontSize: 12 }}
                            disabled={isPending}
                            onClick={() => openPartialAction(tr, "receive")}
                          >
                            <span>รับบางส่วน</span>
                          </button>
                        </>
                      )}
                      {canReturn && (
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ minHeight: 32, padding: "0 10px", fontSize: 12 }}
                          disabled={isPending}
                          onClick={() => openPartialAction(tr, "return")}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          <span>คืนสินค้า</span>
                        </button>
                      )}
                      {canCancel && (
                        <button
                          type="button"
                          className="link-button danger"
                          style={{ fontSize: 12 }}
                          disabled={isPending}
                          onClick={() =>
                            runTransition(
                              tr.id,
                              "cancel",
                              "ยืนยันยกเลิกใบโอนนี้หรือไม่? หากส่ง/รับของไปแล้ว ระบบจะสร้างรายการย้อนกลับ (reversal) เพื่อคืนสต็อกให้อัตโนมัติ",
                            )
                          }
                        >
                          <RotateCcw size={13} aria-hidden="true" /> ยกเลิก
                        </button>
                      )}
                    </div>

                    {/* Progressive Disclosure: Accounting & Settlement */}
                    <details style={{ marginTop: 6 }}>
                      <summary style={{ cursor: "pointer", fontSize: 11, color: "var(--muted)" }}>
                        ดูรายละเอียด / การเคลียร์ยอด
                      </summary>
                      <div style={{ paddingTop: 6, display: "grid", gap: 4, fontSize: 12 }}>
                        <div>มูลค่าต้นทุนสินค้า: <strong>{formatBaht(tr.carryingCostTotalSatang)}</strong></div>
                        {tr.chargeTotalSatang !== tr.carryingCostTotalSatang && (
                          <div>มูลค่าคิดระหว่างสถานที่: <strong>{formatBaht(tr.chargeTotalSatang)}</strong></div>
                        )}
                        <div>การเคลียร์เงิน: {SETTLEMENT_MODE_LABELS[tr.settlementMode]} · จ่ายแล้ว {formatBaht(tr.paidAmountSatang)}</div>
                        {tr.status !== "cancelled" && tr.status !== "rejected" && (
                          settleOpenId === tr.id ? (
                            <div style={{ display: "grid", gap: 6, marginTop: 4, padding: 8, background: "var(--surface-2)", borderRadius: 8 }}>
                              <input
                                inputMode="decimal"
                                value={settleAmount}
                                onChange={(e) => setSettleAmount(e.target.value)}
                                placeholder={`จำนวนเงิน (บาท) เช่น ${(tr.chargeTotalSatang / 100).toFixed(2)}`}
                              />
                              <select value={settleMethod} onChange={(e) => setSettleMethod(e.target.value as "transfer" | "cash")}>
                                <option value="transfer">โอนเงิน (แสดงในเทียบยอดธนาคาร)</option>
                                <option value="cash">เงินสด</option>
                              </select>
                              <input
                                value={settleRef}
                                onChange={(e) => setSettleRef(e.target.value)}
                                placeholder="เลขอ้างอิง (ไม่บังคับ)"
                              />
                              <div style={{ display: "flex", gap: 6 }}>
                                <button type="button" className="primary-button" style={{ minHeight: 32, fontSize: 12 }} onClick={() => submitSettlement(tr.id)}>
                                  บันทึกเคลียร์ยอด
                                </button>
                                <button type="button" className="secondary-button" style={{ minHeight: 32, fontSize: 12 }} onClick={() => setSettleOpenId(null)}>
                                  ปิด
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="link-button"
                              style={{ textAlign: "left", padding: 0, fontSize: 12 }}
                              onClick={() => {
                                setSettleOpenId(tr.id);
                                setSettleAmount(((tr.chargeTotalSatang - tr.paidAmountSatang) / 100).toFixed(2));
                              }}
                            >
                              บันทึกการโอนเงินเคลียร์ยอดระหว่างสถานที่
                            </button>
                          )
                        )}
                      </div>
                    </details>
                  </td>
                </tr>
              );
            })}
            {visibleTransfers.length === 0 && (
              <tr>
                <td colSpan={5}>
                  <div className="empty-state">ยังไม่มีรายการโอนสินค้าระหว่างสถานที่</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </>
  );
}
