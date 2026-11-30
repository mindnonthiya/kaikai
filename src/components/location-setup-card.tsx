"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeftRight,
  CheckCircle2,
  Package,
  SlidersHorizontal,
} from "lucide-react";
import { saveLocationStockSettingsAction } from "@/app/actions/inventory";
import type {
  LocationConfig,
  TransferDispatchPolicy,
} from "@/lib/data/inventory-types";
import { formatThaiShortDate } from "@/lib/time";

export function QuickEnableStockButton({
  location,
  locationsCount,
}: {
  location: LocationConfig;
  locationsCount: number;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleEnable() {
    setError(null);
    startTransition(async () => {
      const fd = new FormData();
      fd.set("shop_id", location.shopId);
      fd.set("location_name", location.name);
      fd.set("unit_label", location.unitLabel);
      fd.set("stock_tracking_enabled", "true");
      fd.set("auto_deduct_on_sale", "true");
      fd.set("allow_negative_sale_stock", "true");
      fd.set("transfer_dispatch_policy", location.transferDispatchPolicy || "warn");
      fd.set("can_sell", String(location.canSell));
      fd.set("can_store_stock", "true");
      fd.set("can_purchase", String(location.canPurchase));
      fd.set("can_supply_others", String(location.canSupplyOthers || locationsCount > 1));
      fd.set("can_produce", String(location.canProduce));
      const res = await saveLocationStockSettingsAction(fd);
      if (res.ok) {
        router.refresh();
      } else {
        setError(res.error ?? "เปิดใช้งานไม่สำเร็จ กรุณาลองใหม่");
      }
    });
  }

  return (
    <div style={{ display: "grid", gap: 8, justifyItems: "center" }}>
      <button type="button" className="primary-button" disabled={isPending} onClick={handleEnable}>
        <CheckCircle2 size={16} aria-hidden="true" />
        <span>{isPending ? "กำลังเปิดใช้งาน…" : `เปิดติดตามสต็อกสำหรับ “${location.name}”`}</span>
      </button>
      {error && (
        <div className="form-notice err" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

export function LocationSetupCard({
  location,
  locationsCount,
}: {
  location: LocationConfig;
  locationsCount: number;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [stockTrackingEnabled, setStockTrackingEnabled] = useState(location.stockTrackingEnabled);
  const [autoDeductOnSale, setAutoDeductOnSale] = useState(location.autoDeductOnSale);
  const [allowNegativeSaleStock, setAllowNegativeSaleStock] = useState(location.allowNegativeSaleStock);
  const [transferDispatchPolicy, setTransferDispatchPolicy] = useState<TransferDispatchPolicy>(
    location.transferDispatchPolicy,
  );
  const [canSell, setCanSell] = useState(location.canSell);
  const [canStoreStock, setCanStoreStock] = useState(location.canStoreStock);
  const [canPurchase, setCanPurchase] = useState(location.canPurchase);
  const [canSupplyOthers, setCanSupplyOthers] = useState(
    location.canSupplyOthers || locationsCount > 1,
  );
  const [canProduce, setCanProduce] = useState(location.canProduce);

  function handleToggleStockTracking(checked: boolean) {
    setStockTrackingEnabled(checked);
    if (checked) {
      setCanStoreStock(true);
      if (!location.stockTrackingEnabled) {
        setAutoDeductOnSale(true);
        setAllowNegativeSaleStock(true);
        if (locationsCount > 1) setCanSupplyOthers(true);
      }
    } else {
      setAutoDeductOnSale(false);
    }
  }

  function handleSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const fd = new FormData();
      fd.set("shop_id", location.shopId);
      fd.set("location_name", location.name);
      fd.set("unit_label", location.unitLabel);
      fd.set("stock_tracking_enabled", String(stockTrackingEnabled));
      fd.set("auto_deduct_on_sale", String(stockTrackingEnabled && autoDeductOnSale));
      fd.set("allow_negative_sale_stock", String(allowNegativeSaleStock));
      fd.set("transfer_dispatch_policy", transferDispatchPolicy);
      fd.set("can_sell", String(canSell));
      fd.set("can_store_stock", String(canStoreStock));
      fd.set("can_purchase", String(canPurchase));
      fd.set("can_supply_others", String(canSupplyOthers));
      fd.set("can_produce", String(canProduce));
      const res = await saveLocationStockSettingsAction(fd);
      if (res.ok) {
        setFeedback({ ok: true, text: res.message ?? "บันทึกการตั้งค่าแล้ว" });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: res.error ?? "บันทึกไม่สำเร็จ กรุณาลองใหม่" });
      }
    });
  }

  return (
    <section id="inventory-settings" className="panel settings-card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2 style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Package size={18} aria-hidden="true" />
            <span>สต็อกและการโอนสินค้า ({location.name})</span>
          </h2>
          <p className="field-hint" style={{ marginTop: 4 }}>
            {locationsCount > 1
              ? `มี ${locationsCount} ร้าน/สถานที่ในบัญชีนี้ — เมื่อเปิดติดตามสต็อก ระบบจะเปิดเมนูสต็อกและโอนสินค้าระหว่างร้านให้อัตโนมัติ`
              : "เปิดเฉพาะเมื่อต้องการนับจำนวนคงเหลือ — ข้อมูลเก่าและรายงานเดิมไม่ถูกเปลี่ยนแปลงอัตโนมัติ"}
          </p>
        </div>
        <span className={`status ${location.stockTrackingEnabled ? "success" : "muted"}`}>
          {location.stockTrackingEnabled ? "เปิดติดตามสต็อก" : "ปิดติดตามสต็อก"}
        </span>
      </div>

      {feedback && (
        <div
          className={`form-notice ${feedback.ok ? "ok" : "err"}`}
          role="status"
          style={{ marginTop: 12 }}
        >
          {feedback.text}
        </div>
      )}

      <form onSubmit={handleSave} className="settings-form" style={{ marginTop: 14 }}>
        {location.stockActivatedAt && (
          <div className="connection-row">
            <span>วันที่เริ่มติดตามสต็อก</span>
            <strong>{formatThaiShortDate(location.stockActivatedAt)}</strong>
          </div>
        )}

        <label className="checkbox-toggle-wrap">
          <input
            type="checkbox"
            checked={stockTrackingEnabled}
            onChange={(e) => handleToggleStockTracking(e.target.checked)}
          />
          <div>
            <strong>เปิดติดตามจำนวนคงเหลือ (สต็อก)</strong>
            <small className="muted-hint" style={{ display: "block", marginTop: 2 }}>
              เริ่มนับจากยอดตั้งต้นที่คุณกรอกเอง ระบบไม่นำประวัติซื้อเก่ามาบวกย้อนหลัง
            </small>
          </div>
        </label>

        {stockTrackingEnabled && (
          <>
            <label className="checkbox-toggle-wrap">
              <input
                type="checkbox"
                checked={autoDeductOnSale}
                onChange={(e) => setAutoDeductOnSale(e.target.checked)}
              />
              <div>
                <strong>ตัดสต็อกอัตโนมัติตามสูตรเมื่อเปิดบิลขาย</strong>
                <small className="muted-hint" style={{ display: "block", marginTop: 2 }}>
                  ตัดเฉพาะสต็อกของสถานที่นี้ และคืนสต็อกอัตโนมัติเมื่อยกเลิกบิล
                </small>
              </div>
            </label>

            <label className="checkbox-toggle-wrap">
              <input
                type="checkbox"
                checked={allowNegativeSaleStock}
                onChange={(e) => setAllowNegativeSaleStock(e.target.checked)}
              />
              <div>
                <strong>ขายได้แม้สต็อกในระบบติดลบ (แจ้งเตือนแทนการบล็อก)</strong>
                <small className="muted-hint" style={{ display: "block", marginTop: 2 }}>
                  แนะนำเปิดไว้เพื่อไม่ขัดขวางการขายหน้าร้านเมื่อยังไม่ได้บันทึกรับของ
                </small>
              </div>
            </label>

            {locationsCount > 1 && (
              <label>
                เมื่อโอนสินค้าออกให้ร้านอื่นแล้วสต็อกต้นทางไม่พอ
                <select
                  value={transferDispatchPolicy}
                  onChange={(e) =>
                    setTransferDispatchPolicy(e.target.value as TransferDispatchPolicy)
                  }
                >
                  <option value="warn">แจ้งเตือน แต่ส่งออกได้</option>
                  <option value="block">ไม่อนุญาตให้ส่งเกินยอดคงเหลือ</option>
                  <option value="allow">อนุญาตโดยไม่แจ้งเตือน</option>
                </select>
              </label>
            )}
          </>
        )}

        <details style={{ marginTop: 4 }}>
          <summary
            style={{
              cursor: "pointer",
              fontSize: "0.84rem",
              fontWeight: 600,
              color: "var(--muted)",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span>ตั้งค่าบทบาทเพิ่มเติม (สำหรับคลังเก็บของหรือจุดผลิต)</span>
          </summary>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
              gap: 8,
              padding: "10px 12px",
              marginTop: 8,
              borderRadius: 10,
              background: "var(--surface-2, #f2efe8)",
              fontSize: "0.84rem",
            }}
          >
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={canSell}
                onChange={(e) => setCanSell(e.target.checked)}
              />
              <span>ขายหน้าร้าน</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={canStoreStock}
                onChange={(e) => setCanStoreStock(e.target.checked)}
              />
              <span>เก็บสต็อก</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={canPurchase}
                onChange={(e) => setCanPurchase(e.target.checked)}
              />
              <span>ซื้อรับเข้า</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={canSupplyOthers}
                onChange={(e) => setCanSupplyOthers(e.target.checked)}
              />
              <span>โอนให้ร้านอื่น</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={canProduce}
                onChange={(e) => setCanProduce(e.target.checked)}
              />
              <span>ผลิตเป็นชุด</span>
            </label>
          </div>
        </details>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button type="submit" className="primary-button" disabled={isPending}>
            <CheckCircle2 size={16} aria-hidden="true" />
            <span>{isPending ? "กำลังบันทึก…" : "บันทึกการตั้งค่า"}</span>
          </button>

          {location.stockTrackingEnabled && (
            <Link href="/inventory" className="secondary-button">
              <Package size={15} aria-hidden="true" />
              <span>ไปหน้าสต็อก</span>
            </Link>
          )}

          {location.stockTrackingEnabled && locationsCount > 1 && (
            <Link href="/transfers" className="secondary-button">
              <ArrowLeftRight size={15} aria-hidden="true" />
              <span>ไปหน้าโอนสินค้า</span>
            </Link>
          )}
        </div>
      </form>
    </section>
  );
}
