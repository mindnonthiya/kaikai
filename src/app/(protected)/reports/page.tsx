import Link from "next/link";
import { Building2, Download, TrendingUp } from "lucide-react";
import { syncHistoricalSalesCosts } from "@/app/actions/settings";
import { ActionButton } from "@/components/action-form";
import { ConfidenceBadge } from "@/components/confidence-badge";
import { PageTitle } from "@/components/page-title";
import { StatCard } from "@/components/stat-card";
import { RangeTabs } from "@/components/range-tabs";
import {
  dailySeries,
  expensesByCategory,
  filterExpenses,
  filterSales,
  formatChange,
  formatPercentBps,
  ingredientUsageBreakdown,
  menuRanking,
  monthlySeries,
  percentChange,
  summarize,
} from "@/lib/analytics";
import {
  fetchLocations,
  fetchSaleMaterialUsage,
  fetchSalesAndExpensesByLocations,
  fetchStockBalances,
  fetchStockCounts,
  fetchStockMovements,
  fetchStockTransfers,
  fetchTransferSettlements,
} from "@/lib/data/inventory-queries";
import {
  fetchExpenses,
  fetchIngredientPurchases,
  fetchIngredients,
  fetchMenus,
  fetchMenuYields,
  fetchRecipeItems,
  fetchSaleSettings,
  fetchSales,
} from "@/lib/data/queries";
import { DEFAULT_UNIT_LABEL, UTILITY_CATEGORIES } from "@/lib/data/types";
import { buildConsolidatedReport, buildMaterialYieldReport } from "@/lib/inventory-ledger";
import { roundQty } from "@/lib/inventory-math";
import { formatBaht } from "@/lib/money";
import { DAY_MS, parseRange, previousRange, resolveRange, startOfBangkokDay, startOfBangkokMonth } from "@/lib/time";

const RANGES = ["7d", "month", "last-month", "all"] as const;

export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; scope?: string }>;
}) {
  const sp = await searchParams;
  const key = parseRange(sp.range, [...RANGES], "month");
  const now = new Date();
  const [saleSettings, locationsData] = await Promise.all([
    fetchSaleSettings(),
    fetchLocations(),
  ]);
  const dayStartHour = saleSettings.dayStartHour ?? 0;
  const unitLabel = saleSettings.unitLabel || DEFAULT_UNIT_LABEL;
  const range = resolveRange(key, now, dayStartHour);
  const prev = previousRange(range, dayStartHour);
  const queryStart = key === "all" ? range.start : prev.start;

  const activeLocation =
    locationsData.locations.find((l) => l.shopId === locationsData.activeShopId) ??
    locationsData.locations[0];
  const hasMultipleLocations = locationsData.locations.length > 1;
  const rawScope = (sp.scope ?? "current").trim();
  const validScopeIds = new Set(locationsData.locations.map((l) => l.shopId));
  const reportScope: "current" | "all" | string =
    !hasMultipleLocations
      ? "current"
      : rawScope === "all" || validScopeIds.has(rawScope)
        ? rawScope
        : "current";
  const selectedShopId =
    reportScope === "current"
      ? locationsData.activeShopId
      : reportScope === "all"
        ? "all"
        : reportScope;

  const isCurrentOnly = selectedShopId === locationsData.activeShopId;

  const [
    curShopSales,
    curShopExpenses,
    purchases,
    ingredients,
    menusList,
    recipeItems,
    menuYields,
    materialSnapshots,
    stockBalances,
    stockMovements,
    stockCounts,
    transfers,
    settlements,
    multiLocMap,
  ] = await Promise.all([
    isCurrentOnly ? fetchSales(queryStart, range.end) : Promise.resolve([]),
    isCurrentOnly ? fetchExpenses(queryStart, range.end) : Promise.resolve([]),
    fetchIngredientPurchases(range.start, range.end),
    fetchIngredients(),
    fetchMenus(),
    fetchRecipeItems(),
    fetchMenuYields(),
    fetchSaleMaterialUsage(range.start, range.end, selectedShopId),
    fetchStockBalances(selectedShopId),
    fetchStockMovements({ locationShopId: selectedShopId, start: range.start, end: range.end, limit: 500 }),
    fetchStockCounts(range.start, range.end, selectedShopId),
    hasMultipleLocations
      ? fetchStockTransfers({ locationShopId: selectedShopId, start: range.start, end: range.end, limit: 200 })
      : Promise.resolve([]),
    hasMultipleLocations
      ? fetchTransferSettlements(range.start, range.end, selectedShopId)
      : Promise.resolve([]),
    !isCurrentOnly
      ? fetchSalesAndExpensesByLocations(queryStart, range.end, locationsData.locations)
      : Promise.resolve(null),
  ]);

  let sales = curShopSales;
  let expenses = curShopExpenses;
  if (!isCurrentOnly && multiLocMap) {
    if (selectedShopId === "all") {
      sales = [...multiLocMap.values()].flatMap((v) => v.sales);
      expenses = [...multiLocMap.values()].flatMap((v) => v.expenses);
    } else {
      const target = multiLocMap.get(selectedShopId);
      sales = target?.sales ?? [];
      expenses = target?.expenses ?? [];
    }
  }

  const curSales = filterSales(sales, range.start, range.end);
  const curExpenses = filterExpenses(expenses, range.start, range.end);
  const current = summarize(curSales, curExpenses);
  const previous = summarize(filterSales(sales, prev.start, prev.end), filterExpenses(expenses, prev.start, prev.end));

  const consolidated =
    selectedShopId === "all" && multiLocMap
      ? buildConsolidatedReport({
          locations: locationsData.locations.map((l) => ({
            shopId: l.shopId,
            name: l.name,
            sales: filterSales(multiLocMap.get(l.shopId)?.sales ?? [], range.start, range.end),
            expenses: filterExpenses(multiLocMap.get(l.shopId)?.expenses ?? [], range.start, range.end),
          })),
          transfers,
          settlements,
        })
      : null;

  let dailyStart = range.start;
  if (key === "all") {
    const timestamps = [
      ...curSales.map((s) => Date.parse(s.soldAt)),
      ...curExpenses.map((e) => Date.parse(e.spentAt)),
    ].filter((t) => Number.isFinite(t));
    dailyStart = timestamps.length > 0
      ? startOfBangkokDay(new Date(Math.min(...timestamps)), dayStartHour)
      : startOfBangkokMonth(now, 0, dayStartHour);
  }
  const days = Math.max(1, Math.round((range.end.getTime() - dailyStart.getTime()) / DAY_MS));
  const rawDaily = dailySeries(curSales, curExpenses, dailyStart, days, undefined, dayStartHour).reverse();
  const activeDaily = key === "all" ? rawDaily.filter((d) => d.saleCount > 0 || d.operatingExpenses > 0) : rawDaily;
  const daily = key === "all" ? activeDaily.slice(0, 90) : rawDaily;
  const monthly = monthlySeries(curSales, curExpenses, dayStartHour);
  const menus = menuRanking(curSales);
  const categories = expensesByCategory(curExpenses);

  const selectedLocationObj =
    selectedShopId === "all"
      ? null
      : (locationsData.locations.find((l) => l.shopId === selectedShopId) ?? activeLocation);
  const stockEnabledInScope =
    selectedShopId === "all"
      ? locationsData.locations.some((l) => l.stockTrackingEnabled)
      : Boolean(selectedLocationObj?.stockTrackingEnabled);

  const ingredientUsage = ingredientUsageBreakdown({
    sales: curSales,
    recipeItems,
    ingredients,
    purchases,
    menuYields,
  });

  const materialYieldReport = buildMaterialYieldReport({
    ingredients,
    menus: menusList,
    recipeItems,
    sales: curSales,
    purchases,
    snapshots: materialSnapshots,
    movements: stockMovements,
    balances: stockBalances,
    counts: stockCounts,
    stockTrackingEnabled: stockEnabledInScope,
    stockActivatedAt: selectedLocationObj?.stockActivatedAt ?? null,
    menuYields,
  });

  // Estimated ingredient cost (inside each sale) vs what was actually bought in the period.
  const actualPerUnit = purchases.filter((p) => p.costing === "per_unit").reduce((sum, p) => sum + p.price, 0);
  const actualPooled = purchases.filter((p) => p.costing === "pooled").reduce((sum, p) => sum + p.price, 0);
  const actualFood = actualPerUnit + actualPooled;
  const foodGap = current.foodCost - actualFood;
  const netFromPurchases = current.netProfit + foodGap;
  const perBox = (value: number) => (current.boxes ? formatBaht(Math.round(value / current.boxes)) : "—");
  const missingUtilities = UTILITY_CATEGORIES.filter((c) => !curExpenses.some((e) => e.category.trim() === c));

  const scopeExtraParams = reportScope !== "current" ? { scope: reportScope } : undefined;

  return (
    <>
      <PageTitle
        eyebrow="ผลประกอบการ"
        title="รายงาน"
        description={
          selectedShopId === "all"
            ? "ภาพรวมทุกสถานที่ (หักล้างการโอนภายในแล้ว)"
            : `สรุปยอดขาย ต้นทุน และผลประกอบการ (${selectedLocationObj?.name ?? ""})`
        }
        action={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <ActionButton
              action={syncHistoricalSalesCosts}
              fields={{ force_all: "true" }}
              label="ใช้ต้นทุนปัจจุบันคำนวณบิลย้อนหลัง"
              pendingLabel="กำลังคำนวณ…"
              className="secondary-button"
            />
            <a className="primary-button" href={`/api/reports/export?range=${key}`}>
              <Download size={17} /> ส่งออก CSV
            </a>
          </div>
        }
      />

      {hasMultipleLocations && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
          <span className="muted" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 4 }}>
            <Building2 size={14} aria-hidden="true" /> มุมมองรายงาน:
          </span>
          <Link
            href={`/reports?range=${key}&scope=current`}
            className={`secondary-button ${reportScope === "current" ? "active" : ""}`}
            style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
          >
            สถานที่ปัจจุบัน ({activeLocation?.name})
          </Link>
          <Link
            href={`/reports?range=${key}&scope=all`}
            className={`secondary-button ${reportScope === "all" ? "active" : ""}`}
            style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
          >
            ภาพรวมทุกสถานที่ ({locationsData.locations.length})
          </Link>
          {locationsData.locations
            .filter((l) => l.shopId !== locationsData.activeShopId)
            .map((loc) => (
              <Link
                key={loc.shopId}
                href={`/reports?range=${key}&scope=${encodeURIComponent(loc.shopId)}`}
                className={`secondary-button ${reportScope === loc.shopId ? "active" : ""}`}
                style={{ minHeight: 34, padding: "0 12px", fontSize: 12 }}
              >
                {loc.name}
              </Link>
            ))}
        </div>
      )}

      <RangeTabs basePath="/reports" options={[...RANGES]} active={key} extraParams={scopeExtraParams} />

      <div className="stat-grid main-stats">
        <StatCard
          label="ยอดขาย"
          value={formatBaht(current.revenue)}
          detail={formatChange(percentChange(current.revenue, previous.revenue), "ช่วงก่อน") ?? `${current.saleCount.toLocaleString("th-TH")} รายการ`}
          tone="blue"
          icon={TrendingUp}
        />
        <StatCard
          label="กำไรขั้นต้น"
          value={formatBaht(current.grossProfit)}
          detail={current.revenue ? `${formatPercentBps(current.grossMarginBps)} margin` : undefined}
          tone="green"
        />
        <StatCard
          label="กำไรสุทธิ"
          value={formatBaht(current.netProfit)}
          detail={`หลังหักค่าใช้จ่ายดำเนินงาน ${formatBaht(current.operatingExpenses)}`}
          tone="amber"
        />
      </div>

      {/* Consolidated breakdown across locations when scope=all */}
      {consolidated && (
        <section className="panel table-panel spaced">
          <div className="table-title">
            <h2>สรุปแยกตามสถานที่ (หักล้างการโอนภายในแล้ว)</h2>
            <span>
              หักล้างโอนภายใน {formatBaht(consolidated.eliminatedInternalTransferValueSatang)}
              {consolidated.eliminatedInternalSettlementSatang > 0
                ? ` · หักล้างการเคลียร์เงิน ${formatBaht(consolidated.eliminatedInternalSettlementSatang)}`
                : ""}
            </span>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>สถานที่</th>
                <th className="num">ยอดขาย</th>
                <th className="num">กำไรขั้นต้น</th>
                <th className="num">ดำเนินงาน</th>
                <th className="num">กำไรสุทธิ</th>
                <th className="num">รับโอนภายใน</th>
                <th className="num">ส่งออกภายใน</th>
              </tr>
            </thead>
            <tbody>
              {consolidated.locations.map((loc) => (
                <tr key={loc.shopId}>
                  <td><strong>{loc.name}</strong></td>
                  <td className="num">{formatBaht(loc.summary.revenue)}</td>
                  <td className="num">{formatBaht(loc.summary.grossProfit)}</td>
                  <td className="num">{formatBaht(loc.summary.operatingExpenses)}</td>
                  <td className="num"><strong>{formatBaht(loc.summary.netProfit)}</strong></td>
                  <td className="num">{loc.internalTransferInCostSatang > 0 ? formatBaht(loc.internalTransferInCostSatang) : "—"}</td>
                  <td className="num">{loc.internalTransferOutCostSatang > 0 ? formatBaht(loc.internalTransferOutCostSatang) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="table-footnote">การโอนสินค้าระหว่างสถานที่ภายในธุรกิจเดียวกันไม่ถูกนับซ้ำเป็นยอดขายหรือค่าใช้จ่ายรวม</p>
        </section>
      )}

      <div className="stat-grid mini-stats">
        <StatCard label="เงินโอนเข้า" value={formatBaht(current.payments.transfer)} detail={current.payments.cash + current.payments.other ? `+ เงินสด/อื่น ๆ ${formatBaht(current.payments.cash + current.payments.other)}` : undefined} />
        <StatCard label="เงินเข้าบัญชี (สุทธิ)" value={formatBaht(current.netTransfer)} detail="โอนเข้า − โอนออก" />
        <StatCard label="ค้างรับ" value={formatBaht(current.outstanding)} />
        <StatCard label={`จำนวน${unitLabel}`} value={current.boxes.toLocaleString("th-TH")} detail={current.addons ? `+ ของเพิ่ม ${current.addons.toLocaleString("th-TH")} รายการ` : undefined} />
      </div>
      <div className="stat-grid mini-stats">
        <StatCard label="ค่าส่งที่เก็บได้" value={formatBaht(current.deliveryIncome)} detail={`${current.deliveryCount.toLocaleString("th-TH")} ออเดอร์ส่ง`} />
        <StatCard label="ค่าน้ำมัน" value={formatBaht(current.fuelExpenses)} detail="จากหน้าค่าใช้จ่าย หมวดค่าน้ำมัน" />
        <StatCard label="ค่าส่งหักค่าน้ำมัน" value={formatBaht(current.deliveryIncome - current.fuelExpenses)} detail="ค่าส่ง − ค่าน้ำมัน" />
        <StatCard label="ต้นทุนบรรจุภัณฑ์" value={formatBaht(current.packagingCost)} detail={current.boxes ? `เฉลี่ย ${formatBaht(Math.round(current.packagingCost / current.boxes))}/${unitLabel}` : "รวมอยู่ในต้นทุนสินค้าแล้ว"} />
      </div>
      <div className="stat-grid mini-stats">
        <StatCard label="ต้นทุนเฉลี่ย/ออเดอร์" value={formatBaht(current.averageCostPerOrder)} detail="ต้นทุนที่บันทึกในบิล รวมบรรจุภัณฑ์" />
        <StatCard label="กำไรขั้นต้นเฉลี่ย/ออเดอร์" value={formatBaht(current.averageProfitPerOrder)} detail="ก่อนหักค่าใช้จ่ายดำเนินงาน" />
        <StatCard label="ต้นทุนบริการ/รายการพิเศษ" value={formatBaht(current.otherDirectCost)} detail="รวมอยู่ในต้นทุนออเดอร์แล้ว แยกจากวัตถุดิบ" />
      </div>
      <div className="stat-grid mini-stats">
        <StatCard label={`ค่าใช้จ่ายดำเนินงาน/${unitLabel}`} value={perBox(current.operatingExpenses)} detail={`รวม ${formatBaht(current.operatingExpenses)} ÷ ${current.boxes.toLocaleString("th-TH")} ${unitLabel}`} />
        <StatCard label={`กำไรรวม ÷ ${unitLabel}`} value={perBox(current.netProfit)} detail="รวมกำไรบริการและของเพิ่ม หลังหักค่าใช้จ่ายดำเนินงาน" />
        <StatCard label="ต้นทุนวัตถุดิบ (ประมาณ)" value={formatBaht(current.foodCost)} detail="คำนวณจากสูตร + % ตอนขาย" />
        <StatCard label="ซื้อวัตถุดิบจริง" value={formatBaht(actualFood)} detail={actualFood ? `ตามสูตร ${formatBaht(actualPerUnit)} · อื่น ๆ ${formatBaht(actualPooled)}` : "ยังไม่มีการซื้อในช่วงนี้"} />
      </div>

      <section className="panel spaced">
        <div className="panel-head">
          <div>
            <h2>ส่วนต่างเมื่อใช้ยอดซื้อวัตถุดิบ</h2>
            <p>ใช้เปรียบเทียบยอดซื้อกับต้นทุนสูตรเท่านั้น ยังไม่ใช่กำไรจากการใช้จริง หากไม่ได้ปรับสต็อกต้นงวดและปลายงวด</p>
          </div>
        </div>
        <div className="summary-row"><span>กำไรสุทธิ (ต้นทุนประมาณ)</span><strong>{formatBaht(current.netProfit)}</strong></div>
        <div className="summary-row"><span>{foodGap >= 0 ? "ซื้อจริงน้อยกว่าประมาณ" : "ซื้อจริงมากกว่าประมาณ"}</span><strong>{foodGap >= 0 ? "+" : "−"}{formatBaht(Math.abs(foodGap))}</strong></div>
        <div className="summary-total"><span>ส่วนต่างเมื่อใช้ยอดซื้อวัตถุดิบ</span><strong>{formatBaht(netFromPurchases)}</strong></div>
        {missingUtilities.length > 0 && <p className="muted-note">ช่วงนี้ยังไม่มี {missingUtilities.join(" / ")} — บิลมาแล้วลงในหน้าค่าใช้จ่าย กำไรสุทธิจะลดลงตามจริง</p>}
      </section>

      <section className="panel table-panel spaced">
        <div className="table-title"><h2>กำไรแยกตามรายการขาย</h2><span>ใช้ราคาและต้นทุน ณ เวลาที่ขาย</span></div>
        <table className="data-table">
          <thead><tr><th>รายการ</th><th className="num">จำนวน</th><th className="num">ยอดขาย</th><th className="num">ต้นทุน</th><th className="num">กำไร</th><th className="num">Margin</th></tr></thead>
          <tbody>
            {menus.map((m) => (
              <tr key={m.menuId}>
                <td><strong>{m.name}</strong>{m.isAddon && <> <span className="status muted">เพิ่มเติม</span></>}</td>
                <td className="num">{m.quantity.toLocaleString("th-TH")}</td>
                <td className="num">{formatBaht(m.revenue)}</td>
                <td className="num">{formatBaht(m.cost)}</td>
                <td className="num"><strong>{formatBaht(m.profit)}</strong></td>
                <td className="num">{formatPercentBps(m.marginBps)}</td>
              </tr>
            ))}
            {!menus.length && <tr><td colSpan={6}><div className="empty-state">ยังไม่มียอดขายในช่วงนี้</div></td></tr>}
          </tbody>
        </table>
        <p className="table-footnote">ส่วนลดแบ่งตามยอดขายแต่ละรายการ บรรจุภัณฑ์ที่ให้จริงแบ่งตามสัดส่วนสูตร ส่วนค่าส่ง ทิป และค่าธรรมเนียมแสดงแยกท้ายตาราง ผลรวมตรงกับกำไรขั้นต้นของออเดอร์</p>
      </section>

      {/* Phase 7: Material Yield, Usage, Variance & Confidence Report */}
      {materialYieldReport.length > 0 && (
        <section className="panel table-panel spaced">
          <div className="table-title">
            <h2>รายงานผลผลิต การใช้วัตถุดิบ และระดับความน่าเชื่อถือ</h2>
            <span>
              แยกชัดเจนระหว่าง “ตามสูตร” / “ค่าประมาณ” / “จากยอดนับ” / “ตรวจสอบแล้ว”
            </span>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>วัตถุดิบ</th>
                <th>ผลผลิตต่อ 1 หน่วยซื้อ</th>
                <th className="num">ใช้ตามสูตร</th>
                {stockEnabledInScope && <th className="num">ใช้จริง / ของเสีย / ส่วนต่าง</th>}
                {stockEnabledInScope && <th className="num">คงเหลือ / ระหว่างทาง</th>}
                <th>ความถูกต้อง</th>
              </tr>
            </thead>
            <tbody>
              {materialYieldReport.map((row) => (
                <tr key={row.ingredientId}>
                  <td>
                    <strong>{row.name}</strong>
                    <br />
                    <small className="muted">
                      ใช้ใน {row.menusCount} รายการขาย · 1 {row.purchaseUnit} = {row.unitsPerPurchaseUnit.toLocaleString("th-TH")} {row.baseUnit}
                    </small>
                    {row.menus.length > 0 && (
                      <details style={{ marginTop: 4 }}>
                        <summary style={{ cursor: "pointer", fontSize: 11, color: "var(--muted)" }}>ดูรายละเอียดต่อรายการขาย</summary>
                        <div style={{ paddingTop: 4, display: "grid", gap: 3, fontSize: 11 }}>
                          {row.menus.map((m) => (
                            <div key={m.menuId}>
                              • {m.menuName}: {m.perServingQty} {row.baseUnit}/{unitLabel} → <strong>{m.theoreticalServingsPerPurchaseUnit}</strong> {unitLabel}/{row.purchaseUnit}
                              {m.soldQty > 0 ? ` (ขาย ${m.soldQty} · ${formatPercentBps(m.salesShareBps)})` : ""}
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </td>
                  <td>
                    {row.expectedItemsPerPurchaseUnit !== null ? (
                      <div style={{ display: "grid", gap: 3 }}>
                        <strong>
                          1 {row.purchaseUnit} → ประมาณ {row.expectedItemsPerPurchaseUnit.toLocaleString("th-TH")} {unitLabel}
                        </strong>
                        {row.weightedAvgUsagePerItem !== null && (
                          <small className="muted">
                            ใช้เฉลี่ย {row.weightedAvgUsagePerItem.toLocaleString("th-TH")} {row.baseUnit}/{unitLabel}
                          </small>
                        )}
                        <ConfidenceBadge level={row.yieldConfidence} />
                      </div>
                    ) : (
                      <ConfidenceBadge level="incomplete" customDetail="ยังไม่ได้ผูกสูตรกับรายการขาย" />
                    )}
                  </td>
                  <td className="num">
                    {row.theoreticalUsedBase > 0 ? (
                      <>
                        <strong>{roundQty(row.theoreticalUsedBase, 2).toLocaleString("th-TH")} {row.baseUnit}</strong>
                        <br />
                        <small className="muted">
                          ≈ {roundQty(row.theoreticalUsedBase / Math.max(1, row.unitsPerPurchaseUnit), 2).toLocaleString("th-TH")} {row.purchaseUnit} · {formatBaht(row.theoreticalCostSatang)}
                        </small>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  {stockEnabledInScope && (
                    <td className="num">
                      {row.actualUsedBase !== null ? (
                        <>
                          <strong>ใช้จริง {roundQty(row.actualUsedBase, 2).toLocaleString("th-TH")} {row.baseUnit}</strong>
                          {row.actualYieldPerPurchaseUnit !== null && (
                            <>
                              <br />
                              <small className="muted">ผลผลิตจริง ~{row.actualYieldPerPurchaseUnit} {unitLabel}/{row.purchaseUnit}</small>
                            </>
                          )}
                          <br />
                          <small className="muted">
                            ของเสีย {roundQty(row.wasteOutBase, 2)} · ส่วนต่าง {row.varianceBase !== null ? `${row.varianceBase > 0 ? "+" : ""}${roundQty(row.varianceBase, 2)}` : "—"} {row.baseUnit}
                          </small>
                        </>
                      ) : (
                        <small className="muted">ยังไม่มีข้อมูลสต็อกในช่วงนี้</small>
                      )}
                    </td>
                  )}
                  {stockEnabledInScope && (
                    <td className="num">
                      {row.onHandBase !== null ? (
                        <>
                          <strong>{roundQty(row.onHandBase, 2).toLocaleString("th-TH")} {row.baseUnit}</strong>
                          {row.inTransitBase > 0 && (
                            <>
                              <br />
                              <small style={{ color: "var(--blue)" }}>+ ระหว่างทาง {roundQty(row.inTransitBase, 2)}</small>
                            </>
                          )}
                          {row.estimatedRemainingItems !== null && (
                            <>
                              <br />
                              <small className="muted">รองรับประมาณ {row.estimatedRemainingItems.toLocaleString("th-TH")} {unitLabel}</small>
                            </>
                          )}
                        </>
                      ) : (
                        <small className="muted">ยังไม่ตั้งยอด</small>
                      )}
                    </td>
                  )}
                  <td>
                    <ConfidenceBadge level={row.usageConfidence} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="table-footnote">
            {stockEnabledInScope
              ? "สูตรใช้จริง = ต้นงวด + ซื้อเข้า + รับโอน − ปลายงวด − ส่งออก − คืนออก − ของเสียที่แยกบันทึก · รายการก่อนเริ่มเก็บ snapshot จะแสดงเป็น “ค่าประมาณ”"
              : "สถานที่นี้ยังไม่ได้เปิดระบบสต็อก จึงแสดงเฉพาะค่าตามสูตรและค่าประมาณจากสัดส่วนยอดขาย (เปิดติดตามสต็อกได้ที่หน้าตั้งค่า)"}
          </p>
        </section>
      )}

      {!stockEnabledInScope && ingredientUsage.length > 0 && (
        <section className="panel table-panel spaced">
          <div className="table-title">
            <h2>สัดส่วนต้นทุนวัตถุดิบรายตัว (%)</h2>
            <span>เปรียบเทียบต้นทุนตามสูตรขายกับยอดซื้อจริงในช่วงนี้</span>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>วัตถุดิบ</th>
                <th className="num">ปริมาณใช้ตามสูตร</th>
                <th className="num">เทียบหน่วยซื้อ</th>
                <th className="num">ต้นทุนตามสูตรขาย</th>
                <th className="num">สัดส่วนต้นทุน (%)</th>
                <th className="num">ยอดซื้อจริงในช่วงนี้</th>
              </tr>
            </thead>
            <tbody>
              {ingredientUsage.map((row) => (
                <tr key={row.ingredientId}>
                  <td><strong>{row.name}</strong></td>
                  <td className="num">
                    {row.usedBaseQuantity > 0
                      ? `${row.usedBaseQuantity.toLocaleString("th-TH", { maximumFractionDigits: 2 })} ${row.baseUnit}`
                      : "—"}
                  </td>
                  <td className="num">
                    {row.usedPurchaseQuantity > 0
                      ? `≈ ${row.usedPurchaseQuantity.toLocaleString("th-TH", { maximumFractionDigits: 2 })} ${row.purchaseUnit}`
                      : "—"}
                  </td>
                  <td className="num"><strong>{formatBaht(row.estimatedCost)}</strong></td>
                  <td className="num">
                    <span className="share-bar"><i style={{ width: `${row.costShareBps / 100}%` }} /></span>
                    {formatPercentBps(row.costShareBps)}
                  </td>
                  <td className="num">
                    {row.purchasedAmount > 0
                      ? <>{formatBaht(row.purchasedAmount)}{row.purchasedQuantity > 0 ? <><br /><small className="muted">{row.purchasedQuantity.toLocaleString("th-TH")} {row.purchaseUnit}</small></> : null}</>
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {(key === "all" || monthly.length > 1) && (
        <section className="panel table-panel spaced">
          <div className="table-title"><h2>สรุปรายเดือน</h2><span>{monthly.length} เดือน</span></div>
          <table className="data-table">
            <thead><tr><th>เดือน</th><th className="num">รายการ</th><th className="num">จำนวน{unitLabel}</th><th className="num">ยอดขาย</th><th className="num">กำไรขั้นต้น</th><th className="num">ค่าใช้จ่ายดำเนินงาน</th><th className="num">กำไรสุทธิ</th></tr></thead>
            <tbody>
              {monthly.map((m) => <tr key={m.key}><td><strong>{m.label}</strong></td><td className="num">{m.saleCount.toLocaleString("th-TH")}</td><td className="num">{m.boxes.toLocaleString("th-TH")}</td><td className="num">{formatBaht(m.revenue)}</td><td className="num">{formatBaht(m.grossProfit)}</td><td className="num">{formatBaht(m.operatingExpenses)}</td><td className={`num ${m.netProfit < 0 ? "negative" : ""}`}><strong>{formatBaht(m.netProfit)}</strong></td></tr>)}
              {!monthly.length && <tr><td colSpan={7}><div className="empty-state">ยังไม่มีข้อมูลรายเดือน</div></td></tr>}
            </tbody>
          </table>
        </section>
      )}

      <section className="panel table-panel spaced">
        <div className="table-title"><h2>ยอดขายรายวัน</h2><span>{key === "all" ? (activeDaily.length > 90 ? `แสดง 90 วันล่าสุดที่มีรายการ จาก ${activeDaily.length} วัน` : `${activeDaily.length} วันที่มียอด`) : `${days} วัน`}</span></div>
        <table className="data-table">
          <thead><tr><th>วันที่</th><th className="num">รายการ</th><th className="num">ยอดขาย</th><th className="num">กำไรขั้นต้น</th><th className="num">ค่าใช้จ่ายดำเนินงาน</th><th className="num">กำไรสุทธิ</th></tr></thead>
          <tbody>
            {daily.map((d) => <tr key={d.key} className={d.saleCount || d.operatingExpenses ? undefined : "row-muted"}><td>{d.shortDate}</td><td className="num">{d.saleCount}</td><td className="num">{formatBaht(d.revenue)}</td><td className="num">{formatBaht(d.grossProfit)}</td><td className="num">{formatBaht(d.operatingExpenses)}</td><td className={`num ${d.netProfit < 0 ? "negative" : ""}`}><strong>{formatBaht(d.netProfit)}</strong></td></tr>)}
          </tbody>
        </table>
      </section>

      <section className="panel table-panel spaced">
        <div className="table-title"><h2>ค่าใช้จ่ายตามหมวด</h2><span>รวมทุกประเภท {formatBaht(current.operatingExpenses + current.directExpenses)}</span></div>
        <table className="data-table">
          <thead><tr><th>หมวดหมู่</th><th className="num">รายการ</th><th className="num">จำนวนเงิน</th><th className="num">สัดส่วน</th></tr></thead>
          <tbody>
            {categories.map((c) => <tr key={c.category}><td><strong>{c.category}</strong></td><td className="num">{c.count}</td><td className="num">{formatBaht(c.amount)}</td><td className="num"><span className="share-bar"><i style={{ width: `${c.shareBps / 100}%` }} /></span>{formatPercentBps(c.shareBps)}</td></tr>)}
            {!categories.length && <tr><td colSpan={4}><div className="empty-state">ยังไม่มีค่าใช้จ่ายในช่วงนี้</div></td></tr>}
          </tbody>
        </table>
      </section>
    </>
  );
}
