import Link from "next/link";
import { ArrowDownLeft, ArrowRight, ArrowUpRight, ChevronLeft, ChevronRight, Landmark } from "lucide-react";
import { PageTitle } from "@/components/page-title";
import { StatCard } from "@/components/stat-card";
import { BankCheckList } from "@/components/bank-check-list";
import { filterExpenses, filterSales } from "@/lib/analytics";
import { buildBankCheck } from "@/lib/bank-check";
import { fetchLocations, fetchTransferSettlements } from "@/lib/data/inventory-queries";
import { fetchExpenses, fetchSaleSettings, fetchSales } from "@/lib/data/queries";
import { formatBaht } from "@/lib/money";
import { DAY_MS, bangkokDayKey, formatThaiLongDate, formatTime, fromBangkokDateInput, startOfBangkokDay } from "@/lib/time";
import { ActionButton } from "@/components/action-form";
import { setExpensePaymentMethod } from "@/app/actions/expenses";
import { markSalePaid, markSalePaidByTransfer } from "@/app/actions/sales";

export default async function BankCheckPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const params = await searchParams;
  const now = new Date();
  const saleSettings = await fetchSaleSettings();
  const dayStartHour = saleSettings.dayStartHour ?? 0;
  const today = startOfBangkokDay(now, dayStartHour);

  let dayStart = today;
  if (params.date) {
    try {
      dayStart = startOfBangkokDay(fromBangkokDateInput(params.date), dayStartHour);
    } catch {
      dayStart = today;
    }
  }
  // The future has no statement to compare against.
  if (dayStart.getTime() > today.getTime()) dayStart = today;
  const dayEnd = new Date(dayStart.getTime() + DAY_MS);
  const dateKey = bangkokDayKey(dayStart, dayStartHour);
  const todayKey = bangkokDayKey(today, dayStartHour);
  const prevKey = bangkokDayKey(new Date(dayStart.getTime() - DAY_MS), dayStartHour);
  const nextKey = bangkokDayKey(dayEnd, dayStartHour);
  const isToday = dateKey === todayKey;

  const [sales, expenses, locationsData] = await Promise.all([
    fetchSales(dayStart, dayEnd),
    fetchExpenses(dayStart, dayEnd),
    fetchLocations(),
  ]);
  const settlements = await fetchTransferSettlements(dayStart, dayEnd, locationsData.activeShopId);
  const shopNames = new Map(locationsData.locations.map((l) => [l.shopId, l.name]));
  const check = buildBankCheck(filterSales(sales, dayStart, dayEnd), filterExpenses(expenses, dayStart, dayEnd), {
    activeShopId: locationsData.activeShopId,
    settlements,
    shopNames,
  });
  const outstandingTotal = check.outstanding.reduce((s, o) => s + o.amount, 0);

  return (
    <>
      <PageTitle
        eyebrow={formatThaiLongDate(dayStart)}
        title="เทียบยอดกับแอปธนาคาร"
        description="ติ๊กทีละรายการให้ตรงกับ statement ในแอปธนาคาร เพื่อหาว่ายอดต่างกันเพราะรายการไหน"
        action={
          <form method="get" action="/bank-check" className="day-filter">
            <Link href={`/bank-check?date=${prevKey}`} className="day-step" aria-label="วันก่อนหน้า"><ChevronLeft size={18} /></Link>
            <label htmlFor="bank-check-date" className="sr-only">เลือกวันที่</label>
            <input id="bank-check-date" type="date" name="date" defaultValue={dateKey} max={todayKey} />
            <button type="submit" className="day-go">ดู</button>
            <Link href={`/bank-check?date=${nextKey}`} className="day-step" aria-label="วันถัดไป" aria-disabled={isToday} tabIndex={isToday ? -1 : undefined}><ChevronRight size={18} /></Link>
          </form>
        }
      />

      <section className="stat-grid main-stats">
        <StatCard label="เงินโอนเข้า (ตามระบบ)" value={formatBaht(check.totalIn)} detail={`${check.incoming.length} บิลที่รับเงินโอน`} tone="green" icon={ArrowDownLeft} />
        <StatCard label="เงินโอนออก (ตามระบบ)" value={formatBaht(check.totalOut)} detail={`${check.outgoing.length} รายการค่าใช้จ่าย`} tone="amber" icon={ArrowUpRight} />
        <StatCard label="สุทธิเข้าบัญชี" value={formatBaht(check.net)} detail="ควรเท่ากับยอดเปลี่ยนแปลงในบัญชีของวันนี้" tone="blue" icon={Landmark} />
      </section>

      <BankCheckList key={dateKey} dateKey={dateKey} incoming={check.incoming} outgoing={check.outgoing} totalIn={check.totalIn} totalOut={check.totalOut} />

      <section className="dashboard-grid bank-lists">
        <article className="panel">
          <div className="panel-head">
            <div><h2>ค้างรับ</h2><p>นับเป็นยอดขายแล้ว แต่เงินยังไม่เข้าบัญชี · รวม {formatBaht(outstandingTotal)}</p></div>
            <Link href="/sales">ดูบิล <ArrowRight size={16} /></Link>
          </div>
          <ul className="bank-side-list">
            {check.outstanding.map((o) => (
              <li key={o.id}>
                <span><strong>#{o.saleNumber} · {o.customerName ?? "ลูกค้าทั่วไป"}</strong><small>{formatTime(o.soldAt)}</small></span>
                <span className="bank-side-actions">
                  <strong>{formatBaht(o.amount)}</strong>
                  <ActionButton
                    action={markSalePaid}
                    fields={{ id: o.id, method: "transfer" }}
                    label="รับโอนแล้ว"
                    pendingLabel="กำลังบันทึก…"
                    confirmText={`ยืนยันว่าได้รับเงินโอนบิล #${o.saleNumber} (${formatBaht(o.amount)}) แล้ว?`}
                  />
                </span>
              </li>
            ))}
            {!check.outstanding.length && <li className="empty-state">ได้รับเงินครบทุกบิล</li>}
          </ul>
        </article>
        <article className="panel">
          <div className="panel-head">
            <div><h2>ไม่ผ่านบัญชีธนาคาร</h2><p>บันทึกเป็นเงินสด/อื่น ๆ — ถ้าจริง ๆ โอน กด “เปลี่ยนเป็นเงินโอน”</p></div>
            <Link href="/expenses">ค่าใช้จ่าย <ArrowRight size={16} /></Link>
          </div>
          <ul className="bank-side-list">
            {check.notViaBank.map((l) => (
              <li key={l.id}>
                <span><strong>{l.label}</strong><small>{l.detail}</small></span>
                <span className="bank-side-actions">
                  <strong className={`bank-line-amount ${l.direction}`}>{l.direction === "in" ? "+" : "−"}{formatBaht(l.amount)}</strong>
                  {l.source === "sale"
                    ? <ActionButton action={markSalePaidByTransfer} fields={{ id: l.sourceId }} label="เปลี่ยนเป็นเงินโอน" pendingLabel="กำลังเปลี่ยน…" confirmText={`เปลี่ยน ${l.label} เป็นเงินโอน?`} />
                    : l.source === "expense"
                      ? <ActionButton action={setExpensePaymentMethod} fields={{ id: l.sourceId, payment_method: "transfer" }} label="เปลี่ยนเป็นเงินโอน" pendingLabel="กำลังเปลี่ยน…" confirmText={`เปลี่ยน “${l.label}” เป็นเงินโอน?`} />
                      : <Link href="/transfers" className="link-button">ดูรายการโอน</Link>}
                </span>
              </li>
            ))}
            {!check.notViaBank.length && <li className="empty-state">ทุกรายการผ่านบัญชีธนาคาร</li>}
          </ul>
        </article>
      </section>

      <section className="panel spaced-panel">
        <div className="panel-head"><div><h2>ยอดไม่ตรง? ลองเช็กสิ่งเหล่านี้</h2></div></div>
        <ul className="bank-tips">
          <li><b>จ่ายด้วยเงินส่วนตัว/บัญชีอื่น</b> — บันทึกเป็นค่าใช้จ่ายของร้าน แต่เงินไม่ได้ออกจากบัญชีนี้</li>
          <li><b>กด “ชำระแล้ว” ก่อนเงินเข้า</b> — ลูกค้ายังไม่โอนจริง หรือโอนไม่ครบ</li>
          <li><b>บันทึกบิล/ค่าใช้จ่ายซ้ำ</b> — ดูรายการที่ยอดเท่ากันและเวลาใกล้กัน</li>
          <li><b>ลืมบันทึก</b> — มีเงินเข้าหรือออกในแอป แต่ไม่มีในรายการด้านบน</li>
          <li><b>ค่าธรรมเนียม/ยอดเศษ</b> — แอปเดลิเวอรีหักค่าธรรมเนียมก่อนโอนเข้า</li>
        </ul>
      </section>
    </>
  );
}
