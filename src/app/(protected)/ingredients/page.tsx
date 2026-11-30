import Link from "next/link";
import { Box, Link2, PackageOpen, PackagePlus, ShoppingBasket } from "lucide-react";
import { PageTitle } from "@/components/page-title";
import { ActionButton, ActionForm } from "@/components/action-form";
import { IngredientKindFields } from "@/components/ingredient-kind-fields";
import { IngredientPurchaseTable } from "@/components/ingredient-purchase-table";
import { PackPriceFields } from "@/components/pack-price-fields";
import { PackagingRestockTable, type RestockItem } from "@/components/packaging-restock-table";
import { PurchaseSlipAttachment } from "@/components/purchase-slip-attachment";
import { applyObservedYield, createIngredient, createPackaging, deleteIngredient, deletePackaging, dismissObservedYield, recordIngredientPurchases, restockPackaging, toggleIngredientActive, togglePackagingActive, updateIngredient, updatePackaging } from "@/app/actions/ingredients";
import { formatPercentBps } from "@/lib/analytics";
import { isPhysicalUnitConversion } from "@/lib/inventory-math";
import { resolvePackagingDefaultPack } from "@/lib/data/purchase-options";
import { fetchIngredients, fetchLatestPurchases, fetchPackaging, fetchPackagingDefaults, fetchPackagingPurchases, fetchPooledRate, fetchRecentPurchases, fetchRecipeItems, fetchSaleSettings, fetchShops } from "@/lib/data/queries";
import type { PackagingPurchaseRecord } from "@/lib/data/types";
import { formatBaht, formatUnitCost, satangToBahtInput } from "@/lib/money";
import { bangkokDayKey, formatThaiShortDate } from "@/lib/time";

const PACK_UNITS = ["ชิ้น", "ชุด", "คู่", "ใบ", "ถุง", "ซอง", "แผ่น"];

function PerOrderSelect({ value = true }: { value?: boolean }) {
  return <label>คิดต้นทุนอย่างไร
    <select name="per_order" defaultValue={String(value)}>
      <option value="true">คิดต่อเสิร์ฟ/ออเดอร์ เช่น กล่อง ซอง แก้ว ช้อน</option>
      <option value="false">ไม่คิดต่อออเดอร์ — ลงเป็นค่าใช้จ่ายตอนซื้อ เช่น ถุงหิ้วรวม</option>
    </select>
  </label>;
}

const packText = (p: PackagingPurchaseRecord) => p.packCount > 1
  ? `${p.packCount.toLocaleString("th-TH")} แพ็ก · ${formatBaht(p.price)} / ${p.packQuantity.toLocaleString("th-TH")} ${p.unit}`
  : `${formatBaht(p.price)} / ${p.packQuantity.toLocaleString("th-TH")} ${p.unit}`;

/** Satang (may be fractional) → baht input text, e.g. 12500 → "125.00". */
const bahtInput = (value: number) => (value > 0 ? satangToBahtInput(Math.round(value)) : "");
const trimZeros = (value: number) => String(Math.round(value * 10_000) / 10_000);

export default async function IngredientsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const params = await searchParams;
  const activeTab = params.tab === "packaging" ? "packaging" : "ingredients";

  const [ingredients, packaging, purchases, latest, packPurchases, packDefaults, recipeItems, pooledRate, shopsData] = await Promise.all([
    fetchIngredients(),
    fetchPackaging(),
    fetchRecentPurchases(20),
    fetchLatestPurchases(),
    fetchPackagingPurchases(),
    fetchPackagingDefaults(),
    fetchRecipeItems(),
    fetchPooledRate(),
    fetchShops(),
  ]);

  const activeShop = shopsData.shops.find((s) => s.id === shopsData.activeShopId);
  const sharedSourceShop = activeShop?.sharedIngredientsFromShopId
    ? shopsData.shops.find((s) => s.id === activeShop.sharedIngredientsFromShopId) ?? null
    : null;
  const dependentShops = shopsData.shops.filter(
    (s) => s.id !== shopsData.activeShopId && s.sharedIngredientsFromShopId === shopsData.activeShopId,
  );
  const catalogSharedWithOtherShops = Boolean(sharedSourceShop || dependentShops.length > 0);

  const menusPerIngredient = new Map<string, Set<string>>();
  const menusPerPackaging = new Map<string, Set<string>>();
  for (const r of recipeItems) {
    if (r.ingredientId && r.quantity > 0) {
      const s = menusPerIngredient.get(r.ingredientId) ?? new Set<string>();
      s.add(r.menuId);
      menusPerIngredient.set(r.ingredientId, s);
    }
    if (r.packagingItemId && r.quantity > 0) {
      const s = menusPerPackaging.get(r.packagingItemId) ?? new Set<string>();
      s.add(r.menuId);
      menusPerPackaging.set(r.packagingItemId, s);
    }
  }

  const saleSettings = await fetchSaleSettings();
  const now = new Date();
  const today = bangkokDayKey(now, saleSettings.dayStartHour);
  const maxDate = bangkokDayKey(now);
  const latestPack = new Map<string, PackagingPurchaseRecord>();
  const allPackByItem = new Map<string, PackagingPurchaseRecord[]>();
  for (const p of packPurchases) {
    if (!latestPack.has(p.packagingItemId)) latestPack.set(p.packagingItemId, p);
    const list = allPackByItem.get(p.packagingItemId) ?? [];
    list.push(p);
    allPackByItem.set(p.packagingItemId, list);
  }

  const activePackaging = packaging.filter((p) => p.isActive);
  const restockItems: RestockItem[] = activePackaging.map((p) => {
    const last = latestPack.get(p.id);
    const defaults = resolvePackagingDefaultPack(p, last, allPackByItem.get(p.id), packDefaults.get(p.id));
    return {
      id: p.id, name: p.name, unit: p.unit, perOrder: p.perOrder,
      packPrice: defaults.packPrice,
      perPack: defaults.perPack,
    };
  });

  const active = ingredients.filter((i) => i.isActive);
  const perUnit = active.filter((i) => i.costing === "per_unit").map((i) => {
    const last = latest.get(i.id);
    const lastUnitPrice = last?.quantity ? last.price / last.quantity : i.pricePerPurchaseUnit;
    return { id: i.id, name: i.name, purchaseUnit: i.purchaseUnit, baseUnit: i.baseUnit, unitsPerPurchaseUnit: i.unitsPerPurchaseUnit, unitPrice: bahtInput(lastUnitPrice) };
  });
  const pooled = active.filter((i) => i.costing === "pooled").map((i) => ({ id: i.id, name: i.name }));

  return <>
    <PageTitle
      eyebrow="ต้นทุนพื้นฐาน"
      title="วัตถุดิบและบรรจุภัณฑ์"
      description={activeTab === "packaging"
        ? "ตั้งค่ารายการบรรจุภัณฑ์และบันทึกบิลเมื่อซื้อของจริง ระบบคำนวณต้นทุนต่อหน่วยให้อัตโนมัติ"
        : "ตั้งค่ารายการวัตถุดิบ ราคากลาง และบันทึกบิลเมื่อซื้อของจริง ระบบคำนวณต้นทุนต่อหน่วยใช้ (กรัม/มล./ชิ้น) ให้อัตโนมัติ"}
    />
    <datalist id="pack-units">{PACK_UNITS.map((u) => <option key={u} value={u} />)}</datalist>

    {(sharedSourceShop || dependentShops.length > 0) && (
      <div className="shared-catalog-banner" role="status">
        <div className="shared-catalog-banner-text">
          <Link2 size={16} className="shared-catalog-banner-icon" />
          <div>
            {sharedSourceShop ? (
              <>
                <strong>กำลังใช้คลังวัตถุดิบและบรรจุภัณฑ์ร่วมกับร้าน “{sharedSourceShop.shopName}”</strong>
                <span>
                  เมื่อเพิ่ม แก้ไข หรืออัปเดตราคาต้นทุนจะมีผลร่วมกันทันที ส่วนบิลรายจ่ายจะบันทึกแยกเป็นของร้าน “{activeShop?.shopName}”
                </span>
              </>
            ) : (
              <>
                <strong>
                  คลังวัตถุดิบนี้เชื่อมใช้ร่วมกับร้าน: {dependentShops.map((s) => `“${s.shopName}”`).join(", ")}
                </strong>
                <span>
                  ราคาต้นทุนต่อหน่วยจะซิงค์กันอัตโนมัติทุกสาขา ส่วนบิลรายจ่ายจะแยกตามร้านที่กดบันทึกซื้อของ
                </span>
              </>
            )}
          </div>
        </div>
        <Link href="/settings#shops" className="secondary-button shared-catalog-banner-btn">
          ตั้งค่าการเชื่อมคลัง
        </Link>
      </div>
    )}

    {/* แถบสลับหมวด: วัตถุดิบ | บรรจุภัณฑ์ */}
    <div className="segmented-tab-nav" role="tablist" aria-label="เลือกหมวดหมู่">
      <Link
        href="/ingredients?tab=ingredients"
        className={`segmented-tab ${activeTab === "ingredients" ? "active" : ""}`}
        role="tab"
        aria-selected={activeTab === "ingredients"}
      >
        <span>วัตถุดิบ</span>
        <span className="tab-count-badge">{ingredients.length}</span>
      </Link>
      <Link
        href="/ingredients?tab=packaging"
        className={`segmented-tab ${activeTab === "packaging" ? "active" : ""}`}
        role="tab"
        aria-selected={activeTab === "packaging"}
      >
        <span>บรรจุภัณฑ์</span>
        <span className="tab-count-badge">{packaging.length}</span>
      </Link>
    </div>

    {activeTab === "ingredients" && (
      <div className="tab-pane">
        <div className="form-panels">
          <details className="panel form-panel" open={active.length === 0}>
            <summary><PackageOpen size={18} /> เพิ่มวัตถุดิบใหม่ (ตั้งค่ารายการของร้าน)</summary>
            <ActionForm action={createIngredient} submitLabel="เพิ่มวัตถุดิบ">
              <label>ชื่อวัตถุดิบ<input name="name" maxLength={120} required placeholder="เช่น แป้ง, ไข่, เนื้อสัตว์, นมสด, เครื่องปรุง" /></label>
              <IngredientKindFields />
            </ActionForm>
          </details>
          <details className="panel form-panel" open={active.length > 0}>
            <summary><ShoppingBasket size={18} /> บันทึกบิลซื้อวัตถุดิบ (ตัดเป็นค่าใช้จ่าย)</summary>
            {active.length
              ? <ActionForm action={recordIngredientPurchases} submitLabel="บันทึกการซื้อ">
                  <PurchaseSlipAttachment maxDate={maxDate} dayStartHour={saleSettings.dayStartHour} />
                  <label>วันที่ซื้อ<input type="date" name="purchased_at" defaultValue={today} max={maxDate} /></label>
                  <label>ร้านค้า (ไม่บังคับ)<input name="vendor" maxLength={120} placeholder="เช่น แม็คโคร หรือ ตลาดสด" /></label>
                  <IngredientPurchaseTable key={perUnit.map((i) => `${i.id}:${i.unitPrice}:${i.unitsPerPurchaseUnit}`).join("|") + pooled.length} perUnit={perUnit} pooled={pooled} />
                </ActionForm>
              : <p className="muted-note">เพิ่มวัตถุดิบก่อน เช่น วัตถุดิบหลักที่ระบุในสูตร (กรัม/มล./ชิ้น) และของใช้รวมแบบคิดเป็น %</p>}
          </details>
        </div>

        <section className="panel table-panel spaced">
          <div className="table-title">
            <h2>รายการวัตถุดิบ</h2>
            <span>{ingredients.length} รายการ · วัตถุดิบคิดเป็น % ตอนนี้ {formatPercentBps(pooledRate.bps)} ของยอดขาย ({pooledRate.source === "actual" ? "จากยอดซื้อจริง" : "ค่าเริ่มต้นในตั้งค่า"})</span>
          </div>
          <table className="data-table">
            <thead><tr><th>ชื่อ</th><th>วิธีคิด</th><th className="num">ราคาซื้อ</th><th className="num">ต้นทุนต่อหน่วยใช้</th><th>สถานะ / ซื้อล่าสุด</th><th>แก้ไข</th></tr></thead>
            <tbody>
              {ingredients.map((i) => {
                const last = latest.get(i.id);
                const perPiece = i.costing === "per_unit";
                const pooledInfo = !perPiece ? pooledRate.byIngredient?.[i.id] : undefined;
                const usedInMenus = menusPerIngredient.get(i.id)?.size ?? 0;
                const deleteConfirmNotes = [
                  usedInMenus > 0 ? `ผูกอยู่ในสูตร ${usedInMenus} เมนู (ระบบจะถอดออกจากสูตรและคำนวณต้นทุนเมนูใหม่ให้อัตโนมัติ)` : null,
                  last ? "รวมถึงลบประวัติการซื้อของวัตถุดิบนี้" : null,
                  catalogSharedWithOtherShops ? "รายการนี้อยู่ในคลังร่วม การลบจะกระทบทุกสาขาที่เชื่อมคลังนี้" : null,
                ].filter(Boolean).join(" · ");

                const hasYieldSuggestion =
                  perPiece &&
                  !isPhysicalUnitConversion(i.purchaseUnit, i.baseUnit) &&
                  typeof i.observedYieldPerPurchaseUnit === "number" &&
                  i.observedYieldPerPurchaseUnit > 0 &&
                  Math.abs(i.observedYieldPerPurchaseUnit - i.unitsPerPurchaseUnit) >= 0.1;

                return <tr key={i.id} className={!i.isActive ? "row-muted" : undefined}>
                  <td>
                    <strong>{i.name}</strong>
                    {!i.isActive && <> <span className="status muted">ซ่อนอยู่</span></>}
                    {usedInMenus > 0 && <><br /><small className="muted">ใช้ใน {usedInMenus} เมนู</small></>}
                    {hasYieldSuggestion && (
                      <div
                        style={{
                          marginTop: 6,
                          padding: "6px 8px",
                          borderRadius: 8,
                          background: "var(--amber-soft, #fff2d9)",
                          color: "var(--amber, #a76312)",
                          fontSize: "0.75rem",
                          maxWidth: 280,
                        }}
                      >
                        <div>
                          ช่วงล่าสุดพบว่า 1 {i.purchaseUnit} ทำได้เฉลี่ยประมาณ{" "}
                          <strong>{i.observedYieldPerPurchaseUnit!.toLocaleString("th-TH")} {i.baseUnit}</strong>{" "}
                          จากค่าที่ตั้งไว้ {i.unitsPerPurchaseUnit.toLocaleString("th-TH")} {i.baseUnit} ต้องการปรับค่าประมาณหรือไม่?
                        </div>
                        <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                          <ActionButton
                            action={applyObservedYield}
                            fields={{ id: i.id }}
                            label="ปรับค่าประมาณ"
                            className="link-button"
                          />
                          <ActionButton
                            action={dismissObservedYield}
                            fields={{ id: i.id }}
                            label="คงค่าเดิม"
                            className="link-button"
                          />
                        </div>
                      </div>
                    )}
                  </td>
                  <td><span className={`status ${perPiece ? "success" : "muted"}`}>{perPiece ? `ระบุในสูตร (${i.baseUnit})` : "คิดเป็น %"}</span></td>
                  <td className="num">{perPiece
                    ? <>{i.pricePerPurchaseUnit ? `${formatUnitCost(i.pricePerPurchaseUnit)}/${i.purchaseUnit}` : "—"}<br />
                        <small className="muted">1 {i.purchaseUnit} = {i.unitsPerPurchaseUnit.toLocaleString("th-TH")} {i.baseUnit} · {i.yieldAuto && !isPhysicalUnitConversion(i.purchaseUnit, i.baseUnit) ? "ติดตามผลผลิต" : "คงที่"}{i.yieldUpdatedAt ? ` · ปรับ ${formatThaiShortDate(i.yieldUpdatedAt)}` : ""}</small></>
                    : pooledInfo && pooledInfo.purchasesSatang > 0
                      ? <>{formatBaht(pooledInfo.purchasesSatang)}<br /><small className="muted">ยอดซื้อในรอบคำนวณ ({formatPercentBps(pooledInfo.shareBps)} ของกลุ่ม %)</small></>
                      : <small className="muted">รวมใน %</small>}</td>
                  <td className="num">
                    {perPiece ? (
                      <strong>{i.unitCost ? `${formatUnitCost(i.unitCost)}/${i.baseUnit}` : "—"}</strong>
                    ) : pooledInfo && pooledInfo.purchasesSatang > 0 ? (
                      <>
                        <strong>{formatPercentBps(pooledInfo.bps)}</strong>
                        <br />
                        <small className="muted">ของยอดขายอาหาร</small>
                      </>
                    ) : (
                      <small className="muted">รอลงบิลซื้อ</small>
                    )}
                  </td>
                  <td>
                    {last
                      ? <>{formatThaiShortDate(last.purchasedAt)}<br /><small className="muted">{formatBaht(last.price)}{last.quantity ? ` · ${last.quantity.toLocaleString("th-TH")} ${i.purchaseUnit}` : ""}</small></>
                      : perPiece && i.pricePerPurchaseUnit > 0
                      ? <small className="muted">ตั้งราคาเริ่มต้นไว้<br />(ยังไม่มีบิลซื้อ)</small>
                      : <span className="status pending">ยังไม่มีการซื้อ</span>}
                  </td>
                  <td><details className="inline-details"><summary>แก้ไข</summary>
                    <ActionForm action={updateIngredient} submitLabel="บันทึก" className="form-grid compact" resetOnSuccess={false}>
                      <input type="hidden" name="id" value={i.id} />
                      <label>ชื่อ<input name="name" defaultValue={i.name} maxLength={120} required /></label>
                      <label>วิธีคิดต้นทุน
                        <select name="costing" defaultValue={i.costing}>
                          <option value="per_unit">ระบุในสูตร (หารตามกรัม / มล. / เสิร์ฟ / ชิ้น)</option>
                          <option value="pooled">คิดเป็น % ของยอดขายอัตโนมัติ</option>
                        </select>
                      </label>
                      {perPiece && <>
                        <label>หน่วยที่ซื้อ<input name="purchase_unit" defaultValue={i.purchaseUnit} maxLength={30} required /></label>
                        <label>หน่วยที่ใช้ในสูตร<input name="base_unit" defaultValue={i.baseUnit} maxLength={30} required /></label>
                        <label>จำนวน {i.baseUnit} ต่อ 1 {i.purchaseUnit}<input name="units_per_purchase_unit" inputMode="decimal" defaultValue={trimZeros(i.unitsPerPurchaseUnit)} required /></label>
                        <label>ราคาต่อ 1 {i.purchaseUnit} (บาท)<input name="price_per_purchase_unit" inputMode="decimal" defaultValue={bahtInput(i.pricePerPurchaseUnit)} placeholder="เช่น 120" /></label>
                        <label>หรือหารจากจำนวนที่ซื้อ ({i.purchaseUnit})<input name="bulk_buy_qty" inputMode="decimal" placeholder="เช่น 5" /></label>
                        <label>ราคารวมที่ซื้อ (บาท)<input name="bulk_total_price" inputMode="decimal" placeholder="เช่น 1450" /></label>
                        <label className="check-label"><input type="checkbox" name="yield_auto" value="true" defaultChecked={i.yieldAuto} /> เสนอค่าผลผลิตประมาณจากยอดขาย (ยืนยันก่อนปรับ)</label>
                      </>}
                    </ActionForm>
                    <div className="row-actions" style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <ActionButton action={toggleIngredientActive} fields={{ id: i.id, is_active: String(!i.isActive) }} label={i.isActive ? "ซ่อน" : "เปิดใช้งาน"} className="link-button" />
                      <ActionButton
                        action={deleteIngredient}
                        fields={{ id: i.id }}
                        label="ลบ"
                        confirmText={`ลบวัตถุดิบ “${i.name}”?${deleteConfirmNotes ? `\n(${deleteConfirmNotes})` : ""}`}
                        className="link-button danger"
                      />
                    </div>
                  </details></td>
                </tr>;
              })}
              {!ingredients.length && <tr><td colSpan={6}><div className="empty-state">ยังไม่มีวัตถุดิบ</div></td></tr>}
            </tbody>
          </table>
          <p className="table-footnote">ระบุในสูตร: ต้นทุนต่อหน่วยใช้ = ราคาเฉลี่ยต่อหน่วยซื้อ (30 วันล่าสุด หรือราคาตั้งต้น) ÷ จำนวนหน่วยใช้ต่อหน่วยซื้อ · คิดเป็น %: ยอดซื้อ 30 วัน ÷ ยอดขายอาหาร</p>
        </section>

        {purchases.length > 0 && <section className="panel table-panel spaced">
          <div className="table-title"><h2><Box size={18} /> ประวัติการซื้อวัตถุดิบ</h2><span>20 รายการล่าสุด</span></div>
          <table className="data-table">
            <thead><tr><th>วันที่</th><th>วัตถุดิบ</th><th className="num">ปริมาณ</th><th className="num">ราคารวม</th><th className="num">ต่อหน่วย</th><th>ร้านค้า</th></tr></thead>
            <tbody>
              {purchases.map((p) => <tr key={p.id}>
                <td>{formatThaiShortDate(p.purchasedAt)}</td><td><strong>{p.ingredientName}</strong></td>
                <td className="num">{p.purchasedQuantity ? `${p.purchasedQuantity.toLocaleString("th-TH")} ${p.unit ?? ""}` : "—"}</td>
                <td className="num"><strong>{formatBaht(p.price)}</strong></td>
                <td className="num">{p.purchasedQuantity ? `${formatUnitCost(p.price / p.purchasedQuantity)}/${p.unit ?? "หน่วย"}` : "—"}</td>
                <td>{p.vendor ?? "—"}</td>
              </tr>)}
            </tbody>
          </table>
        </section>}
      </div>
    )}

    {activeTab === "packaging" && (
      <div className="tab-pane">
        <div className="form-panels">
          <details className="panel form-panel" open={activePackaging.length === 0}>
            <summary><PackagePlus size={18} /> เพิ่มบรรจุภัณฑ์ใหม่ (ตั้งค่ารายการของร้าน)</summary>
            <ActionForm action={createPackaging} submitLabel="เพิ่มบรรจุภัณฑ์">
              <label>ชื่อ<input name="name" maxLength={120} required placeholder="เช่น กล่อง, ซอง, แก้ว, ช้อน" /></label>
              <label>หน่วย<input name="unit" list="pack-units" maxLength={30} required defaultValue="ชิ้น" /></label>
              <PerOrderSelect />
              <PackPriceFields unitInputName="unit" required={false} />
              <p className="field-hint wide">การเพิ่มบรรจุภัณฑ์เป็นการตั้งค่าข้อมูลตั้งต้นของร้าน (ยังไม่ถูกหักเป็นบิลค่าใช้จ่าย) · ราคาแพ็กเว้นว่างได้หากยังไม่ทราบ</p>
            </ActionForm>
          </details>
          <details className="panel form-panel" open={activePackaging.length > 0}>
            <summary><ShoppingBasket size={18} /> บันทึกบิลซื้อบรรจุภัณฑ์ (ตัดเป็นค่าใช้จ่าย)</summary>
            {activePackaging.length
              ? <ActionForm action={restockPackaging} submitLabel="บันทึกการซื้อ">
                  <PurchaseSlipAttachment maxDate={maxDate} dayStartHour={saleSettings.dayStartHour} />
                  <label>วันที่ซื้อ<input type="date" name="purchased_at" defaultValue={today} max={maxDate} /></label>
                  <label>ร้านค้า (ไม่บังคับ)<input name="vendor" maxLength={120} placeholder="เช่น แม็คโคร" /></label>
                  <PackagingRestockTable key={restockItems.map((i) => `${i.id}:${i.packPrice}:${i.perPack}`).join("|")} items={restockItems} />
                  <p className="field-hint wide">กด + จำนวนแพ็กที่ซื้อจริง ระบบจะบันทึกลงรายการค่าใช้จ่ายให้อัตโนมัติ</p>
                </ActionForm>
              : <p className="muted-note">เพิ่มบรรจุภัณฑ์ก่อน แล้วจึงบันทึกการซื้อครั้งถัดไปได้</p>}
          </details>
        </div>

        <section className="panel table-panel spaced">
          <div className="table-title"><h2>รายการบรรจุภัณฑ์</h2><span>{packaging.length} รายการ · ราคาต่อชิ้นเฉลี่ยจากทุกครั้งที่ซื้อ (หรือจากราคาตั้งต้น)</span></div>
          <table className="data-table">
            <thead><tr><th>ชื่อ</th><th>คิดต้นทุน</th><th className="num">ราคาต่อหน่วย</th><th>สถานะ / ซื้อล่าสุด</th><th>แก้ไข</th></tr></thead>
            <tbody>
              {packaging.map((p) => {
                const last = latestPack.get(p.id);
                const defaults = resolvePackagingDefaultPack(p, last, allPackByItem.get(p.id), packDefaults.get(p.id));
                const usedInMenus = menusPerPackaging.get(p.id)?.size ?? 0;
                const deleteConfirmNotes = [
                  usedInMenus > 0 ? `ผูกอยู่ในสูตร ${usedInMenus} เมนู (ระบบจะถอดออกจากสูตรและคำนวณต้นทุนเมนูใหม่ให้อัตโนมัติ)` : null,
                  last ? "รวมถึงลบประวัติการซื้อของบรรจุภัณฑ์นี้" : null,
                  catalogSharedWithOtherShops ? "รายการนี้อยู่ในคลังร่วม การลบจะกระทบทุกสาขาที่เชื่อมคลังนี้" : null,
                ].filter(Boolean).join(" · ");

                return <tr key={p.id} className={!p.isActive ? "row-muted" : undefined}>
                  <td>
                    <strong>{p.name}</strong>
                    {!p.isActive && <> <span className="status muted">ซ่อนอยู่</span></>}
                    {usedInMenus > 0 && <><br /><small className="muted">ใช้ใน {usedInMenus} เมนู</small></>}
                  </td>
                  <td><span className={`status ${p.perOrder ? "success" : "muted"}`}>{p.perOrder ? "ต่อออเดอร์" : "ลงค่าใช้จ่าย"}</span></td>
                  <td className="num"><strong>{p.unitCost ? `${formatUnitCost(p.unitCost)}/${p.unit}` : "—"}</strong></td>
                  <td>{last ? <>{packText(last)}<br /><small className="muted">{formatThaiShortDate(last.purchasedAt)}</small></> : defaults.packPrice && defaults.perPack ? <small className="muted">ค่าตั้งต้น ฿{defaults.packPrice} / {defaults.perPack} {p.unit}</small> : p.unitCost > 0 ? <small className="muted">ตั้งราคาเริ่มต้นไว้</small> : <span className="status pending">ยังไม่มีการซื้อ</span>}</td>
                  <td><details className="inline-details"><summary>แก้ไข</summary>
                    <ActionForm action={updatePackaging} submitLabel="บันทึก" className="form-grid compact" resetOnSuccess={false}>
                      <input type="hidden" name="id" value={p.id} />
                      <label>ชื่อ<input name="name" defaultValue={p.name} maxLength={120} required /></label>
                      <label>หน่วย<input name="unit" list="pack-units" defaultValue={p.unit} maxLength={30} required /></label>
                      <label>ราคา/แพ็ก (บาท)<input name="pack_price" inputMode="decimal" defaultValue={defaults.packPrice} placeholder="เช่น 65" /></label>
                      <label>{p.unit}/แพ็ก<input name="pack_quantity" inputMode="decimal" defaultValue={defaults.perPack} placeholder="เช่น 25" /></label>
                      <PerOrderSelect value={p.perOrder} />
                    </ActionForm>
                    <div className="row-actions" style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <ActionButton action={togglePackagingActive} fields={{ id: p.id, is_active: String(!p.isActive) }} label={p.isActive ? "ซ่อน" : "เปิดใช้งาน"} className="link-button" />
                      <ActionButton
                        action={deletePackaging}
                        fields={{ id: p.id }}
                        label="ลบ"
                        confirmText={`ลบบรรจุภัณฑ์ “${p.name}”?${deleteConfirmNotes ? `\n(${deleteConfirmNotes})` : ""}`}
                        className="link-button danger"
                      />
                    </div>
                  </details></td>
                </tr>;
              })}
              {!packaging.length && <tr><td colSpan={5}><div className="empty-state">ยังไม่มีบรรจุภัณฑ์ — เพิ่มจากฟอร์มด้านบน</div></td></tr>}
            </tbody>
          </table>
          <p className="table-footnote">“ต่อออเดอร์” = ผูกกับสูตรเมนู แล้วระบบนับให้ตอนขาย · “ลงค่าใช้จ่าย” = ตอนบันทึกบิลซื้อ ระบบลงในหน้าค่าใช้จ่ายให้เอง ไม่ต้องลงซ้ำ</p>
        </section>

        {packPurchases.length > 0 && <section className="panel table-panel spaced">
          <div className="table-title"><h2>ประวัติการซื้อบรรจุภัณฑ์</h2><span>20 รายการล่าสุด</span></div>
          <table className="data-table">
            <thead><tr><th>วันที่</th><th>บรรจุภัณฑ์</th><th className="num">ซื้อ</th><th className="num">ต่อหน่วย</th><th>ร้านค้า</th></tr></thead>
            <tbody>
              {packPurchases.slice(0, 20).map((p) => <tr key={p.id}>
                <td>{formatThaiShortDate(p.purchasedAt)}</td>
                <td><strong>{p.itemName}</strong>{p.expenseId && <><br /><small className="muted">ลงค่าใช้จ่ายแล้ว</small></>}</td>
                <td className="num">{packText(p)}</td>
                <td className="num">{formatUnitCost(p.price / p.packQuantity)}</td>
                <td>{p.vendor ?? "—"}</td>
              </tr>)}
            </tbody>
          </table>
        </section>}
      </div>
    )}
  </>;
}
