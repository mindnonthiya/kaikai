"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Bike, Check, ImagePlus, Minus, Plus, RotateCcw, ShieldCheck, Sparkles, Store, Trash2, X } from "lucide-react";
import { revalidateSalesAction } from "@/app/actions/sales";
import { redeemCouponFromSaleIfPresentAction } from "@/app/actions/loyalty";
import { defaultOrderPackaging, packagingLinesCost } from "@/lib/analytics";
import { DEFAULT_UNIT_LABEL, type Fulfillment, type PricePreset } from "@/lib/data/types";
import {
  calculateSale,
  computeHalfPriceMainDishDiscountSatang,
  formatBaht,
  formatUnitCost,
  reconcileSlipAmountWithOrder,
  tryBahtToSatang,
} from "@/lib/money";
import { hasSupabaseEnv } from "@/lib/env";
import { createClient } from "@/lib/supabase/client";
import { compressSlipImage } from "@/lib/image-compression";
import {
  collectSlipReferenceNumbers,
  formatMultiSlipBreakdownNote,
  sumSlipAmountsSatang,
} from "@/lib/slip-merge";
import { fromBangkokDateTimeInput, toBangkokDateTimeInput } from "@/lib/time";
import { encodeSaleNotesForShop, getClientActiveShopId } from "@/lib/shop-scope";

type Cart = Record<string, number>;
type PaymentStatus = "paid" | "partial" | "unpaid";
export type CustomItem = {
  id: string;
  name: string;
  price: number; // satang
  cost: number;  // satang
  quantity: number;
};
export type MenuOption = {
  id: string; name: string; price: number; imagePath?: string | null; category: string; isAddon: boolean; isService?: boolean;
  /** Cost per dish without packaging, including the pooled-ingredient %. */
  foodCost: number;
  /** Default packaging per dish (from the menu's recipe). */
  packaging: Array<{ packagingId: string; quantity: number }>;
};
export type PackagingOption = { id: string; name: string; unit: string; unitCost: number };

type AttachedSlipEntry = {
  id: string;
  file: File;
  hash: string;
  amountSatang: number;
  transferredAt?: string;
  bank?: string;
  referenceNumber?: string;
  isDuplicate?: boolean;
  duplicateReason?: string;
};

const SLIP_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MAX_SLIP_BYTES = 10 * 1024 * 1024;

/** Checks the file's first bytes, not just its name/MIME, so renamed files are rejected. */
async function hasImageSignature(file: File) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const isJpeg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  const isWebp = String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP";
  return isJpeg || isPng || isWebp;
}

async function sha256Hex(file: File) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function SaleComposer({ menus, packaging, defaultDeliveryFee, deliveryFeeOptions, pooledBps, showMenuImages = true, presets = [], unitLabel = DEFAULT_UNIT_LABEL }: {
  menus: MenuOption[]; packaging: PackagingOption[]; defaultDeliveryFee: number; deliveryFeeOptions?: number[]; pooledBps: number; showMenuImages?: boolean; presets?: PricePreset[]; unitLabel?: string;
}) {
  const router = useRouter();
  const defaultDelivery = formatBaht(defaultDeliveryFee, false);
  const feeOptions = Array.from(new Set([defaultDeliveryFee, ...(deliveryFeeOptions ?? [1500, 2000])])).sort((a, b) => a - b);

  const [cart, setCart] = useState<Cart>({});
  const [customItems, setCustomItems] = useState<CustomItem[]>([]);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customPrice, setCustomPrice] = useState("");
  const [customCost, setCustomCost] = useState("");

  /** Seller's +/− on top of the automatic packaging count, per packaging id. */
  const [adjust, setAdjust] = useState<Record<string, number>>({});
  const [fulfillment, setFulfillment] = useState<Fulfillment>("pickup");
  const [delivery, setDelivery] = useState(defaultDelivery);
  const [discount, setDiscount] = useState("0");
  const [couponCode, setCouponCode] = useState("");
  const [tip, setTip] = useState("0");
  const [fee, setFee] = useState("0");
  const [payment, setPayment] = useState("transfer");
  const [paymentStatus, setPaymentStatus] = useState<PaymentStatus>("paid");
  const [paidAmount, setPaidAmount] = useState("");
  const [customer, setCustomer] = useState("");
  const [soldAt, setSoldAt] = useState(() => toBangkokDateTimeInput());
  const [attachedSlips, setAttachedSlips] = useState<AttachedSlipEntry[]>([]);
  const [result, setResult] = useState<{ ok: boolean; text: string; saleId?: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const dishes = menus.filter((m) => !m.isAddon && !m.isService);
  const addons = menus.filter((m) => m.isAddon);
  const services = menus.filter((m) => m.isService);
  const selected = menus.filter((menu) => cart[menu.id]);

  // Packaging: automatic count from the menus' recipes (dishes vs add-ons, larger of the two), plus the seller's adjustments.
  const autoPack = defaultOrderPackaging(selected.map((m) => ({ quantity: cart[m.id], isAddon: m.isAddon || m.isService, packaging: m.packaging })));
  const packLines = packaging.map((p) => {
    const auto = autoPack.get(p.id) ?? 0;
    return { ...p, auto, quantity: Math.max(0, auto + (adjust[p.id] ?? 0)) };
  });
  const packagingCost = packagingLinesCost(packLines);
  const adjusted = packLines.some((l) => l.quantity !== l.auto);

  const discountSatang = tryBahtToSatang(discount);
  const deliverySatang = fulfillment === "delivery" ? tryBahtToSatang(delivery) : 0;
  const tipSatang = tryBahtToSatang(tip);
  const feeSatang = tryBahtToSatang(fee);
  const paidSatang = tryBahtToSatang(paidAmount);
  const inputError = discountSatang === null
    ? "ส่วนลดไม่ถูกต้อง"
    : deliverySatang === null
    ? "ค่าส่งไม่ถูกต้อง"
    : tipSatang === null
    ? "ทิปไม่ถูกต้อง"
    : feeSatang === null
    ? "ค่าธรรมเนียมไม่ถูกต้อง"
    : null;

  const regularItems = selected.map((menu) => ({ unitPrice: menu.price, unitCost: menu.foodCost, quantity: cart[menu.id] }));
  const customSaleItems = customItems.map((c) => ({ unitPrice: c.price, unitCost: c.cost, quantity: c.quantity }));
  const items = [...regularItems, ...customSaleItems];
  const calcItems = items.length > 0
    ? items
    : (deliverySatang && deliverySatang > 0) || (tipSatang && tipSatang > 0)
    ? [{ unitPrice: 0, unitCost: 0, quantity: 1 }]
    : [];

  let summary = { productRevenue: 0, netRevenue: 0, cogs: 0, grossProfit: 0, boxes: 0, marginBasisPoints: 0 };
  let summaryError: string | null = inputError;
  if (calcItems.length && !inputError) {
    try {
      summary = calculateSale({
        items: calcItems,
        discount: discountSatang!,
        deliveryCharged: deliverySatang!,
        tip: tipSatang!,
        paymentFee: feeSatang!,
        packagingCost,
      });
      if (items.length === 0) summary.boxes = 0;
    } catch (error) {
      summaryError = error instanceof Error ? error.message : "คำนวณยอดไม่ได้";
    }
  }
  const boxes = selected.filter((m) => !m.isAddon && !m.isService).reduce((n, m) => n + cart[m.id], 0);
  // What the customer pays = food − discount + delivery + tip
  const baseDue = summary.productRevenue - (discountSatang ?? 0) + (deliverySatang ?? 0);
  const amountDue = baseDue + (tipSatang ?? 0);
  const paymentAmount = paymentStatus === "paid" ? amountDue : paymentStatus === "unpaid" ? 0 : (paidSatang ?? 0);
  const partialError = paymentStatus === "partial" && (paidSatang === null || paidSatang <= 0 || paidSatang >= amountDue) ? "ยอดที่รับแล้วต้องมากกว่า 0 และน้อยกว่ายอดที่ต้องรับ" : null;

  const halfPriceInfo = computeHalfPriceMainDishDiscountSatang([
    ...selected.map((m) => ({
      unitPriceSatang: m.price,
      quantity: cart[m.id] ?? 0,
      isMainDish: !m.isAddon && !m.isService,
    })),
    ...customItems.map((c) => ({
      unitPriceSatang: c.price,
      quantity: c.quantity,
      isMainDish: false,
    })),
  ]);

  // Smart round up target (e.g. 135 -> 150)
  const roundStepSatang = baseDue > 20000 ? 10000 : 5000;
  const nextRoundSatang = Math.ceil((baseDue + 100) / roundStepSatang) * roundStepSatang;
  const roundUpDiffSatang = Math.max(0, nextRoundSatang - baseDue);

  const change = (id: string, amount: number) => setCart((current) => ({ ...current, [id]: Math.max(0, (current[id] || 0) + amount) }));
  const changePack = (id: string, delta: number) => setAdjust((current) => {
    const auto = autoPack.get(id) ?? 0;
    const next = Math.max(0, Math.max(0, auto + (current[id] ?? 0)) + delta);
    return { ...current, [id]: next - auto };
  });

  function addTipQuick(deltaSatang: number) {
    const current = tryBahtToSatang(tip) ?? 0;
    const next = current + deltaSatang;
    setTip(formatBaht(next, false));
  }

  function applyHalfPriceDiscount() {
    if (halfPriceInfo.discountSatang <= 0) return;
    setDiscount(formatBaht(halfPriceInfo.discountSatang, false));
    if (totalAttachedSlipSatang > 0) {
      const expectedAfterDiscount = summary.productRevenue - halfPriceInfo.discountSatang + (deliverySatang ?? 0);
      const nextTip = Math.max(0, totalAttachedSlipSatang - expectedAfterDiscount);
      setTip(nextTip > 0 ? formatBaht(nextTip, false) : "0");
    }
  }

  function applySlipDiffAsDiscount() {
    if (totalAttachedSlipSatang <= 0 || summary.productRevenue <= 0) return;
    const reconciled = reconcileSlipAmountWithOrder({
      slipAmountSatang: totalAttachedSlipSatang,
      foodRevenueSatang: summary.productRevenue,
      deliveryChargedSatang: deliverySatang ?? 0,
    });
    if (reconciled.discountSatang > 0) {
      setDiscount(formatBaht(reconciled.discountSatang, false));
      setTip("0");
    } else if (reconciled.tipSatang > 0) {
      setDiscount("0");
      setTip(formatBaht(reconciled.tipSatang, false));
    }
  }

  function addCustomItem() {
    const name = customName.trim();
    const priceSatang = tryBahtToSatang(customPrice);
    const costSatang = customCost.trim() ? tryBahtToSatang(customCost) : 0;
    if (!name) return;
    if (priceSatang === null || priceSatang < 0) return;
    if (costSatang === null || costSatang < 0) return;
    const newItem: CustomItem = {
      id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      price: priceSatang,
      cost: costSatang,
      quantity: 1,
    };
    setCustomItems((prev) => [...prev, newItem]);
    setCustomName("");
    setCustomPrice("");
    setCustomCost("");
    setShowCustomForm(false);
  }

  function updateCustomQty(id: string, delta: number) {
    setCustomItems((prev) =>
      prev
        .map((item) => (item.id === id ? { ...item, quantity: item.quantity + delta } : item))
        .filter((item) => item.quantity > 0)
    );
  }

  function removeCustomItem(id: string) {
    setCustomItems((prev) => prev.filter((item) => item.id !== id));
  }

  function applyCombinedSlipsToOrder(nextSlips: AttachedSlipEntry[]) {
    if (nextSlips.length === 0) return;
    const totalSlipSatang = sumSlipAmountsSatang(
      nextSlips[0].amountSatang,
      nextSlips.slice(1)
    );
    if (totalSlipSatang <= 0) return;

    const matched = presets.find((p) => p.amountSatang === totalSlipSatang);
    const breakdownText =
      nextSlips.length > 1
        ? ` (${formatMultiSlipBreakdownNote(nextSlips[0].amountSatang, nextSlips.slice(1))})`
        : "";

    if (matched) {
      const newCart: Cart = {};
      for (const it of matched.items) {
        newCart[it.menuId] = it.quantity;
      }
      setCart(newCart);
      setFulfillment(matched.fulfillment);
      if (matched.fulfillment === "delivery") {
        setDelivery(formatBaht(matched.deliveryChargedSatang, false));
      }
      let presetItemsTotal = 0;
      for (const it of matched.items) {
        const m = menus.find((menu) => menu.id === it.menuId);
        if (m) presetItemsTotal += m.price * it.quantity;
      }
      const deliveryFee = matched.fulfillment === "delivery" ? matched.deliveryChargedSatang : 0;
      const diff = totalSlipSatang - (presetItemsTotal + deliveryFee);
      setDiscount("0");
      setTip(diff > 0 ? formatBaht(diff, false) : "0");
      setResult({
        ok: true,
        text: `ตรวจพบยอดสลิป ${formatBaht(totalSlipSatang)}${breakdownText} · จับคู่สูตร "${matched.name}" ให้อัตโนมัติ${diff > 0 ? ` (ทิป/โอนเกิน +${formatBaht(diff)})` : ""}`,
      });
    } else {
      let cartFoodTotal = 0;
      for (const m of selected) {
        cartFoodTotal += m.price * (cart[m.id] ?? 0);
      }
      for (const c of customItems) {
        cartFoodTotal += c.price * c.quantity;
      }
      const delFee = fulfillment === "delivery" ? (tryBahtToSatang(delivery) ?? 0) : 0;
      if (cartFoodTotal > 0) {
        const reconciled = reconcileSlipAmountWithOrder({
          slipAmountSatang: totalSlipSatang,
          foodRevenueSatang: cartFoodTotal,
          deliveryChargedSatang: delFee,
        });
        if (reconciled.discountSatang > 0) {
          setDiscount(formatBaht(reconciled.discountSatang, false));
          setTip("0");
          const isHalfMatch =
            halfPriceInfo.discountSatang > 0 &&
            reconciled.discountSatang === halfPriceInfo.discountSatang;
          setResult({
            ok: true,
            text: `ตรวจพบยอดสลิป ${formatBaht(totalSlipSatang)}${breakdownText} · ${
              isHalfMatch
                ? `หักส่วนลดโปร 50% (1 กล่อง −${formatBaht(reconciled.discountSatang)}) ให้อัตโนมัติ`
                : `คำนวณส่วนลดให้อัตโนมัติ (−${formatBaht(reconciled.discountSatang)}) ตรงตามยอดสลิป`
            }`,
          });
          return;
        }
        if (reconciled.tipSatang > 0) {
          setDiscount("0");
          setTip(formatBaht(reconciled.tipSatang, false));
          setResult({
            ok: true,
            text: `ตรวจพบยอดสลิป ${formatBaht(totalSlipSatang)}${breakdownText} (คำนวณทิปให้อัตโนมัติ +${formatBaht(reconciled.tipSatang)})`,
          });
          return;
        }
        setDiscount("0");
        setTip("0");
      }
      setResult({
        ok: true,
        text: `ตรวจพบยอดสลิป ${formatBaht(totalSlipSatang)}${breakdownText}`,
      });
    }
  }

  async function chooseSlip(event: React.ChangeEvent<HTMLInputElement>) {
    const fileList = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (fileList.length === 0) return;

    for (const f of fileList) {
      if (!SLIP_TYPES[f.type]) return setResult({ ok: false, text: "รองรับเฉพาะไฟล์ JPG, PNG หรือ WebP" });
      if (f.size > MAX_SLIP_BYTES) return setResult({ ok: false, text: "ไฟล์สลิปต้องไม่เกิน 10 MB" });
    }

    try {
      setResult({ ok: true, text: "กำลังบีบอัดรูปและอ่านข้อมูลสลิป…" });
      const newEntries: AttachedSlipEntry[] = [];
      let duplicateWarning: string | null = null;
      let firstTransferredAt: string | undefined;

      for (const file of fileList) {
        const compressed = await compressSlipImage(file, { maxWidth: 720, quality: 0.65 });
        const formData = new FormData();
        formData.append("file", compressed.file);
        formData.append("hash", compressed.hash);

        const res = await fetch("/api/slip/analyze", { method: "POST", body: formData });
        const json = await res.json();

        const amtSatang = json.ok && json.result?.amountSatang ? Number(json.result.amountSatang) : 0;
        if (json.ok && json.result?.transferredAt && !firstTransferredAt) {
          firstTransferredAt = String(json.result.transferredAt);
        }
        if (json.isDuplicate && !duplicateWarning) {
          duplicateWarning = json.duplicateReason
            ? `${json.duplicateReason} — ตรวจสอบว่าไม่ได้บันทึกซ้ำ`
            : `สลิปนี้เคยใช้แล้ว (บิล #${json.duplicateSaleNumber ?? "เดิม"}) — ตรวจสอบว่าไม่ได้บันทึกซ้ำ`;
        }

        newEntries.push({
          id: crypto.randomUUID(),
          file: compressed.file,
          hash: compressed.hash,
          amountSatang: amtSatang,
          transferredAt: json.result?.transferredAt,
          bank: json.result?.bank,
          referenceNumber: json.result?.referenceNumber,
          isDuplicate: Boolean(json.isDuplicate),
          duplicateReason: json.duplicateReason,
        });
      }

      if (attachedSlips.length === 0 && firstTransferredAt) {
        const parsedDate = new Date(firstTransferredAt);
        if (!Number.isNaN(parsedDate.getTime())) {
          setSoldAt(toBangkokDateTimeInput(parsedDate));
        }
      }

      const combinedSlips = [...attachedSlips, ...newEntries];
      setAttachedSlips(combinedSlips);

      if (duplicateWarning) {
        setResult({ ok: false, text: duplicateWarning });
        return;
      }

      const totalSatang = sumSlipAmountsSatang(
        combinedSlips[0]?.amountSatang ?? 0,
        combinedSlips.slice(1)
      );
      if (totalSatang > 0) {
        applyCombinedSlipsToOrder(combinedSlips);
      } else {
        setResult({
          ok: true,
          text: `แนบสลิปเรียบร้อย (${combinedSlips.length} ใบ · บีบอัดเพื่อประหยัดพื้นที่)`,
        });
      }
    } catch (err: unknown) {
      console.error("Slip compression/analysis error:", err);
      const fallbackEntries = await Promise.all(
        fileList.map(async (f) => ({
          id: crypto.randomUUID(),
          file: f,
          hash: await sha256Hex(f),
          amountSatang: 0,
        }))
      );
      setAttachedSlips((prev) => [...prev, ...fallbackEntries]);
      setResult(null);
    }
  }

  function removeAttachedSlip(id: string) {
    const nextSlips = attachedSlips.filter((s) => s.id !== id);
    setAttachedSlips(nextSlips);
    if (nextSlips.length > 0) {
      applyCombinedSlipsToOrder(nextSlips);
    } else {
      setResult(null);
    }
  }

  function updateAttachedSlipAmount(id: string, bahtStr: string) {
    const parsedSatang = tryBahtToSatang(bahtStr) ?? 0;
    const nextSlips = attachedSlips.map((s) =>
      s.id === id ? { ...s, amountSatang: parsedSatang } : s
    );
    setAttachedSlips(nextSlips);
    applyCombinedSlipsToOrder(nextSlips);
  }


  function resetForm() {
    setCart({}); setAdjust({}); setCustomItems([]); setShowCustomForm(false);
    setFulfillment("pickup"); setDelivery(defaultDelivery); setDiscount("0"); setCouponCode(""); setTip("0"); setFee("0");
    setPaymentStatus("paid"); setPaidAmount(""); setCustomer(""); setAttachedSlips([]);
    setSoldAt(toBangkokDateTimeInput());
  }

  async function save() {
    setResult(null);
    if (summaryError || partialError) return setResult({ ok: false, text: summaryError ?? partialError! });
    if (!hasSupabaseEnv) return setResult({ ok: false, text: "ยังไม่ได้เชื่อม Supabase จึงบันทึกไม่ได้" });
    setSaving(true);
    const supabase = createClient();
    let slipPayload: Record<string, unknown> | undefined;
    let uploadedPath: string | null = null;
    const extraUploadedPaths: string[] = [];
    try {
      const primarySlip = attachedSlips[0] ?? null;
      const extraSlips = attachedSlips.slice(1);
      const { data: { user } } = await supabase.auth.getUser();

      if (primarySlip && payment === "transfer") {
        if (!(await hasImageSignature(primarySlip.file))) throw new Error("ไฟล์สลิปไม่ใช่รูปภาพที่ถูกต้อง");
        if (!user) throw new Error("หมดเวลาเข้าสู่ระบบ กรุณาเข้าสู่ระบบใหม่");
        const hash = primarySlip.hash || (await sha256Hex(primarySlip.file));
        const finalHash = primarySlip.isDuplicate
          ? `${hash}-ov-${crypto.randomUUID().slice(0, 8)}`
          : hash;
        uploadedPath = `${user.id}/${crypto.randomUUID()}.${SLIP_TYPES[primarySlip.file.type] ?? "webp"}`;
        const { error: uploadError } = await supabase.storage
          .from("sale-slips")
          .upload(uploadedPath, primarySlip.file, { contentType: primarySlip.file.type, upsert: false });
        if (uploadError) { uploadedPath = null; throw new Error(`อัปโหลดสลิปไม่สำเร็จ: ${uploadError.message}`); }
        slipPayload = {
          storage_path: uploadedPath,
          mime_type: primarySlip.file.type,
          size_bytes: primarySlip.file.size,
          file_hash_sha256: finalHash,
        };
      }

      const multiSlipNote =
        primarySlip && extraSlips.length > 0
          ? formatMultiSlipBreakdownNote(primarySlip.amountSatang, extraSlips)
          : null;
      const allRefs =
        payment === "transfer" && primarySlip
          ? collectSlipReferenceNumbers(primarySlip.referenceNumber, extraSlips)
          : [];

      const normalizedCoupon = couponCode.trim().replace(/^#/, "").toUpperCase();
      const discountNote =
        discountSatang && discountSatang > 0
          ? normalizedCoupon
            ? `คูปองลด #${normalizedCoupon} (−${formatBaht(discountSatang)})`
            : halfPriceInfo.discountSatang > 0 && discountSatang === halfPriceInfo.discountSatang
            ? `โปรลด 50% 1 กล่อง (−${formatBaht(discountSatang)})`
            : `ส่วนลด −${formatBaht(discountSatang)}`
          : null;

      const notesParts = [
        multiSlipNote,
        allRefs.length > 0 ? `เลขอ้างอิง: ${allRefs.join(", ")}` : null,
        discountNote,
        tipSatang && tipSatang > 0 ? `ทิป/โอนเกิน ${formatBaht(tipSatang)}` : null,
        customItems.length ? `รายการพิเศษ: ${customItems.map((c) => `${c.name} x${c.quantity}`).join(", ")}` : null,
      ].filter(Boolean);

      const { data, error } = await supabase.rpc("create_sale", { payload: {
        items: selected.map((menu) => ({ menu_id: menu.id, quantity: cart[menu.id] })),
        custom_items: customItems.map((c) => ({
          name: c.name,
          price_satang: c.price,
          cost_satang: c.cost,
          quantity: c.quantity,
        })),
        packaging: packLines.filter((l) => l.quantity > 0).map((l) => ({ packaging_item_id: l.id, quantity: l.quantity })),
        fulfillment,
        pooled_ingredient_bps: pooledBps,
        discount_satang: discountSatang,
        delivery_charged_satang: deliverySatang,
        tip_satang: tipSatang,
        expected_net_revenue_satang: summary.netRevenue,
        expected_cogs_satang: summary.cogs,
        payment_fee_satang: feeSatang,
        payment_amount_satang: paymentAmount,
        payment_method: payment,
        payment_status: paymentStatus,
        customer_name: customer.trim() || null,
        sold_at: fromBangkokDateTimeInput(soldAt),
        notes: encodeSaleNotesForShop(notesParts.join(" · ") || null, getClientActiveShopId()),
        reference_number: allRefs.join(", ") || null,
        ...(slipPayload ? { slip: slipPayload } : {}),
      } });

      if (error) {
        if (error.message.includes("slip_uploads_owner_id_file_hash_sha256_key")) throw new Error("สลิปนี้เคยแนบกับรายการอื่นแล้ว — ตรวจสอบว่าไม่ได้บันทึกซ้ำ");
        if (error.message.includes("menu unavailable")) throw new Error("มีเมนูที่ถูกปิดการขายหรือถูกลบไปแล้ว กรุณารีเฟรชหน้า");
        if (error.message.includes("packaging not found")) throw new Error("มีบรรจุภัณฑ์ที่ถูกลบไปแล้ว กรุณารีเฟรชหน้า");
        throw new Error(`บันทึกไม่สำเร็จ: ${error.message}`);
      }
      const saleId = String((data as { sale_id?: string })?.sale_id ?? "");

      if (saleId && user && payment === "transfer" && primarySlip && uploadedPath) {
        await supabase
          .from("slip_uploads")
          .update({
            ocr_status: "confirmed",
            ocr_amount_satang: primarySlip.amountSatang > 0 ? primarySlip.amountSatang : null,
            ocr_bank: primarySlip.bank || null,
            ocr_reference_number: primarySlip.referenceNumber || null,
            user_confirmed_at: new Date().toISOString(),
          })
          .eq("sale_id", saleId)
          .eq("storage_path", uploadedPath);
      }

      // Upload & link any additional combined slips (extraSlips) to the created sale_id
      if (saleId && user && payment === "transfer" && extraSlips.length > 0) {
        for (const extra of extraSlips) {
          if (!(await hasImageSignature(extra.file))) continue;
          const extraPath = `${user.id}/${crypto.randomUUID()}.${SLIP_TYPES[extra.file.type] ?? "webp"}`;
          const { error: exUpErr } = await supabase.storage
            .from("sale-slips")
            .upload(extraPath, extra.file, { contentType: extra.file.type, upsert: false });
          if (exUpErr) continue;
          extraUploadedPaths.push(extraPath);

          const rawExtraHash = extra.hash || (await sha256Hex(extra.file));
          const preferredHash =
            extra.isDuplicate || rawExtraHash === primarySlip?.hash
              ? `${rawExtraHash}-ov-${crypto.randomUUID().slice(0, 8)}`
              : rawExtraHash;

          const { error: exInsErr } = await supabase.from("slip_uploads").insert({
            owner_id: user.id,
            sale_id: saleId,
            storage_path: extraPath,
            mime_type: extra.file.type,
            size_bytes: extra.file.size,
            file_hash_sha256: preferredHash,
            ocr_status: "confirmed",
            ocr_amount_satang: extra.amountSatang > 0 ? extra.amountSatang : null,
            ocr_bank: extra.bank || null,
            ocr_reference_number: extra.referenceNumber || null,
            user_confirmed_at: new Date().toISOString(),
          });

          if (exInsErr && exInsErr.message.includes("slip_uploads_owner_id_file_hash_sha256_key")) {
            await supabase.from("slip_uploads").insert({
              owner_id: user.id,
              sale_id: saleId,
              storage_path: extraPath,
              mime_type: extra.file.type,
              size_bytes: extra.file.size,
              file_hash_sha256: `${preferredHash}-ov-${crypto.randomUUID().slice(0, 8)}`,
              ocr_status: "confirmed",
              ocr_amount_satang: extra.amountSatang > 0 ? extra.amountSatang : null,
              ocr_bank: extra.bank || null,
              ocr_reference_number: extra.referenceNumber || null,
              user_confirmed_at: new Date().toISOString(),
            });
          }
        }
      }

      let couponSuffix = "";
      if (normalizedCoupon) {
        const couponRes = await redeemCouponFromSaleIfPresentAction(normalizedCoupon);
        couponSuffix = couponRes.ok
          ? ` · ตัดสิทธิ์คูปอง #${normalizedCoupon} แล้ว`
          : ` · (${couponRes.message ?? "ตัดสิทธิ์คูปองไม่สำเร็จ"})`;
      }

      const stockWarningsRaw = (data as { stock_warnings?: Array<{ item_name?: string }> })?.stock_warnings;
      const stockWarningNames = Array.isArray(stockWarningsRaw)
        ? stockWarningsRaw.map((w) => w.item_name).filter((n): n is string => Boolean(n))
        : [];
      const stockWarningSuffix =
        stockWarningNames.length > 0
          ? ` · แจ้งเตือนสต็อกติดลบ: ${stockWarningNames.slice(0, 3).join(", ")}${stockWarningNames.length > 3 ? ` (+${stockWarningNames.length - 3})` : ""}`
          : "";

      await revalidateSalesAction();
      setResult({
        ok: true,
        text: `บันทึกแล้ว · ยอด ${formatBaht(Number((data as { net_revenue_satang: number }).net_revenue_satang))} · กำไรขั้นต้น ${formatBaht(Number((data as { gross_profit_satang: number }).gross_profit_satang))}${couponSuffix}${stockWarningSuffix}`,
        saleId,
      });
      resetForm();
      router.refresh();
    } catch (error) {
      if (uploadedPath) await supabase.storage.from("sale-slips").remove([uploadedPath]);
      if (extraUploadedPaths.length > 0) await supabase.storage.from("sale-slips").remove(extraUploadedPaths);
      setResult({ ok: false, text: error instanceof Error ? error.message : "บันทึกไม่สำเร็จ" });
    } finally {
      setSaving(false);
    }
  }

  const totalAttachedSlipSatang =
    attachedSlips.length > 0
      ? sumSlipAmountsSatang(attachedSlips[0].amountSatang, attachedSlips.slice(1))
      : 0;

  const slipReconcileCandidate =
    totalAttachedSlipSatang > 0 && summary.productRevenue > 0
      ? reconcileSlipAmountWithOrder({
          slipAmountSatang: totalAttachedSlipSatang,
          foodRevenueSatang: summary.productRevenue,
          deliveryChargedSatang: deliverySatang ?? 0,
        })
      : { discountSatang: 0, tipSatang: 0 };

  const hasItemsOrService = items.length > 0 || (deliverySatang && deliverySatang > 0) || (tipSatang && tipSatang > 0);
  let step = 1;
  return <div className="sale-composer">
    <div className="sales-mode-bar" style={{ gridColumn: "1 / -1" }}>
      <div className="sales-mode-tabs">
        <span className="sales-mode-tab active">
          เปิดบิลเดี่ยว
        </span>
        <Link href="/sales/import-slips" className="sales-mode-tab">
          นำเข้าสลิปเป็นชุด
        </Link>
      </div>
    </div>
    <section className="composer-main">
      <div className="step-head">
        <span>{step++}</span>
        <div>
          <h2>เลือกรายการ</h2>
          <p>แตะที่รายการเพื่อเพิ่มจำนวน หรือกดปุ่ม +/-</p>
        </div>
      </div>

      {/* 1. เมนูหลัก */}
      <div className="pos-section">
        <h3 className="pos-section-title">เมนูหลัก</h3>
        <div className="pos-grid">
          {dishes.map((menu) => (
            <PosMenuCard key={menu.id} menu={menu} count={cart[menu.id] ?? 0} showImages={showMenuImages} onChange={change} />
          ))}
          {!dishes.length && <div className="empty-state">ยังไม่มีเมนูหลัก — <Link href="/menus" className="text-link">สร้างเมนูก่อน</Link></div>}
        </div>
      </div>

      {/* 2. ท็อปปิ้ง / ของเพิ่ม */}
      {addons.length > 0 && (
        <div className="pos-section">
          <h3 className="pos-section-title">ท็อปปิ้ง / ของเพิ่ม</h3>
          <div className="pos-grid">
            {addons.map((menu) => (
              <PosMenuCard key={menu.id} menu={menu} count={cart[menu.id] ?? 0} showImages={showMenuImages} onChange={change} />
            ))}
          </div>
        </div>
      )}

      {/* 3. จ็อบเสริม / บริการ (รายการประจำ) */}
      <div className="pos-section">
        <div className="pos-section-head">
          <h3 className="pos-section-title">จ็อบเสริม / บริการ (รายการประจำ)</h3>
          <Link href="/menus" className="pos-add-service-link">
            + ตั้งค่าจ็อบประจำ
          </Link>
        </div>
        {services.length > 0 ? (
          <div className="pos-grid">
            {services.map((menu) => (
              <PosMenuCard key={menu.id} menu={menu} count={cart[menu.id] ?? 0} showImages={showMenuImages} onChange={change} />
            ))}
          </div>
        ) : (
          <p className="pos-service-hint">
            ยังไม่มีรายการจ็อบเสริมประจำ (สามารถสร้างไว้ที่หน้า <Link href="/menus" className="text-link">เมนู</Link> แล้วเลือกประเภท “จ็อบเสริม / บริการ” เช่น ค่าส่งด่วน, ค่ารับหิ้ว จะมาแสดงตรงนี้ตลอดโดยไม่ต้องพิมพ์ใหม่)
          </p>
        )}
      </div>

      {/* 4. รายการพิเศษเฉพาะบิลนี้ (ครั้งคราว) */}
      {customItems.length > 0 && (
        <div className="pos-section">
          <h3 className="pos-section-title">รายการพิเศษชั่วคราว (เฉพาะบิลนี้)</h3>
          <div className="pos-grid">
            {customItems.map((item) => (
              <div key={item.id} className="pos-menu-card is-custom is-selected no-image">
                <div className="pos-card-body">
                  <div className="pos-card-info">
                    <strong className="pos-card-title">{item.name}</strong>
                    <span className="pos-card-price">
                      {formatBaht(item.price)}
                      {item.cost > 0 && <small className="pos-card-cost"> (ทุน {formatBaht(item.cost)})</small>}
                    </span>
                  </div>
                  <div className="pos-card-controls">
                    <div className="pos-stepper">
                      <button type="button" className="pos-stepper-btn minus" onClick={() => updateCustomQty(item.id, -1)} aria-label={`ลด ${item.name}`}><Minus size={16} /></button>
                      <span className="pos-stepper-count">{item.quantity}</span>
                      <button type="button" className="pos-stepper-btn plus" onClick={() => updateCustomQty(item.id, 1)} aria-label={`เพิ่ม ${item.name}`}><Plus size={16} /></button>
                      <button type="button" className="pos-stepper-btn remove" onClick={() => removeCustomItem(item.id)} aria-label="ลบรายการ"><Trash2 size={16} /></button>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {showCustomForm ? (
        <div className="custom-item-card" style={{ marginTop: "16px" }}>
          <h4>เพิ่มรายการด่วนพิเศษเฉพาะบิลนี้ (ครั้งคราว)</h4>
          <div className="custom-item-grid">
            <label>ชื่อรายการ<input value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="เช่น ฝากซื้อน้ำอัดลม, ค่าของฝาก" autoFocus maxLength={120} /></label>
            <label>ราคาขาย (บาท)<input inputMode="decimal" value={customPrice} onChange={(e) => setCustomPrice(e.target.value)} placeholder="เช่น 40" /></label>
            <label>ต้นทุน (บาท)<input inputMode="decimal" value={customCost} onChange={(e) => setCustomCost(e.target.value)} placeholder="0 (เว้นว่างได้)" /></label>
          </div>
          <div className="custom-item-actions">
            <button type="button" className="link-button" onClick={() => { setShowCustomForm(false); setCustomName(""); setCustomPrice(""); setCustomCost(""); }}>ยกเลิก</button>
            <button type="button" className="primary-button" style={{ minHeight: 38, padding: "0 14px", fontSize: 13 }} onClick={addCustomItem} disabled={!customName.trim() || tryBahtToSatang(customPrice) === null}>+ เพิ่มลงบิล</button>
          </div>
        </div>
      ) : (
        <button type="button" className="add-custom-trigger" style={{ marginTop: "14px" }} onClick={() => setShowCustomForm(true)}>
          <Plus size={16} /> มีรายการพิเศษจร/ฝากซื้อเฉพาะบิลนี้ (ครั้งคราว)
        </button>
      )}

      {packaging.length > 0 && <>
        <div className="step-head second"><span>{step++}</span><div><h2>บรรจุภัณฑ์</h2><p>นับจากเมนูให้แล้ว — กด +/− ถ้าให้ไม่ตรง</p></div>{adjusted && <button type="button" className="link-button" onClick={() => setAdjust({})}><RotateCcw size={14} /> คืนค่าอัตโนมัติ</button>}</div>
        <div className="pack-list">{packLines.map((line) => <div key={line.id} className={`pack-row ${line.quantity ? "" : "is-zero"}`}>
          <span><strong>{line.name}</strong><small>{formatUnitCost(line.unitCost)}/{line.unit}{line.quantity !== line.auto ? ` · อัตโนมัติ ${line.auto}` : ""}</small></span>
          <div className="qty"><button type="button" onClick={() => changePack(line.id, -1)} aria-label={`ลด ${line.name}`} disabled={!line.quantity}><Minus size={16} /></button><b>{line.quantity}</b><button type="button" onClick={() => changePack(line.id, 1)} aria-label={`เพิ่ม ${line.name}`}><Plus size={16} /></button></div>
        </div>)}</div>
      </>}

      <div className="step-head second"><span>{step++}</span><div><h2>รับเอง / ส่ง และการชำระ</h2><p>ค่าส่งเป็นรายได้ของร้าน · ค่าน้ำมันลงในหน้าค่าใช้จ่าย</p></div></div>
      <div className="segmented" role="radiogroup" aria-label="รับเองหรือส่ง">
        <button type="button" role="radio" aria-checked={fulfillment === "pickup"} className={fulfillment === "pickup" ? "active" : ""} onClick={() => setFulfillment("pickup")}><Store size={17} /> รับเอง</button>
        <button type="button" role="radio" aria-checked={fulfillment === "delivery"} className={fulfillment === "delivery" ? "active" : ""} onClick={() => setFulfillment("delivery")}><Bike size={17} /> ส่ง</button>
      </div>
      <div className="form-grid">
        {fulfillment === "delivery" && (
          <div className="tip-input-wrap">
            <div className="label-row">
              <label htmlFor="sale-delivery">ค่าส่ง (บาท)</label>
            </div>
            <div className="tip-input-group">
              <input id="sale-delivery" inputMode="decimal" value={delivery} onChange={(e) => setDelivery(e.target.value)} aria-invalid={deliverySatang === null} />
              <div className="tip-chips">
                {feeOptions.map((optSatang) => (
                  <button
                    key={optSatang}
                    type="button"
                    className={`chip-btn ${deliverySatang === optSatang ? "round-up" : ""}`}
                    onClick={() => setDelivery(formatBaht(optSatang, false))}
                  >
                    {formatBaht(optSatang, false)} ฿
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        <div className="tip-input-wrap">
          <div className="label-row">
            <label htmlFor="sale-discount">ส่วนลด / โปรลด 50% (บาท)</label>
            {slipReconcileCandidate.discountSatang > 0 &&
              discountSatang !== slipReconcileCandidate.discountSatang && (
                <button
                  type="button"
                  className="chip-btn round-up"
                  onClick={applySlipDiffAsDiscount}
                >
                  ปรับลดตามสลิป (−{formatBaht(slipReconcileCandidate.discountSatang, false)} ฿)
                </button>
              )}
          </div>
          <div className="tip-input-group">
            <input
              id="sale-discount"
              inputMode="decimal"
              value={discount}
              onChange={(e) => setDiscount(e.target.value)}
              aria-invalid={discountSatang === null}
              placeholder="0"
            />
            <div className="tip-chips">
              <button
                type="button"
                className={`chip-btn ${
                  halfPriceInfo.discountSatang > 0 &&
                  discountSatang === halfPriceInfo.discountSatang
                    ? "round-up"
                    : ""
                }`}
                onClick={applyHalfPriceDiscount}
                disabled={halfPriceInfo.discountSatang <= 0}
                title={
                  halfPriceInfo.discountSatang > 0
                    ? `ลด 50% ของเมนูหลัก 1 กล่อง (${formatBaht(halfPriceInfo.targetUnitPriceSatang)} -> ลด ${formatBaht(halfPriceInfo.discountSatang)})`
                    : "เลือกเมนูหลักก่อนเพื่อคำนวณส่วนลด 50%"
                }
              >
                ลด 50% 1 กล่อง
                {halfPriceInfo.discountSatang > 0
                  ? ` (−${formatBaht(halfPriceInfo.discountSatang, false)} ฿)`
                  : ""}
              </button>
              {discountSatang !== null && discountSatang > 0 && (
                <button
                  type="button"
                  className="chip-btn clear"
                  onClick={() => {
                    setDiscount("0");
                    setCouponCode("");
                  }}
                >
                  ล้าง
                </button>
              )}
            </div>
          </div>
          {(discountSatang ?? 0) > 0 && (
            <div style={{ marginTop: "6px" }}>
              <input
                id="sale-coupon-code"
                value={couponCode}
                onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                placeholder="รหัสคูปอง เช่น GT-8899AA (ไม่บังคับ — กรอกเพื่อตัดสิทธิ์คูปองพร้อมบิล)"
                maxLength={32}
                style={{ fontSize: "12.5px", padding: "6px 10px" }}
              />
            </div>
          )}
        </div>
        <div className="tip-input-wrap">
          <div className="label-row">
            <label htmlFor="sale-tip">ทิป / ลูกค้าโอนเกิน (บาท)</label>
            {roundUpDiffSatang > 0 && (
              <button type="button" className="chip-btn round-up" onClick={() => setTip(formatBaht(roundUpDiffSatang, false))}>
                <Sparkles size={12} style={{ display: "inline", verticalAlign: "-1px", marginRight: 3 }} />
                ปัดเศษเป็น {formatBaht(nextRoundSatang, false)} (+{formatBaht(roundUpDiffSatang, false)})
              </button>
            )}
          </div>
          <div className="tip-input-group">
            <input id="sale-tip" inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} aria-invalid={tipSatang === null} placeholder="0" />
            <div className="tip-chips">
              <button type="button" className="chip-btn" onClick={() => addTipQuick(1000)}>+10</button>
              <button type="button" className="chip-btn" onClick={() => addTipQuick(2000)}>+20</button>
              <button type="button" className="chip-btn" onClick={() => addTipQuick(5000)}>+50</button>
              {tipSatang !== null && tipSatang > 0 && (
                <button type="button" className="chip-btn clear" onClick={() => setTip("0")}>ล้าง</button>
              )}
            </div>
          </div>
        </div>
        <label>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>วันที่และเวลาที่ขาย</span>
            <button
              type="button"
              className="text-link"
              style={{ fontSize: "11px", fontWeight: "normal", background: "none", border: "none", cursor: "pointer", color: "var(--primary-dark)" }}
              onClick={() => setSoldAt(toBangkokDateTimeInput())}
            >
              ตอนนี้
            </button>
          </div>
          <input
            id="sale-sold-at"
            type="datetime-local"
            value={soldAt}
            onChange={(e) => setSoldAt(e.target.value)}
          />
        </label>
        <label>ช่องทางชำระ<select id="sale-payment-method" value={payment} onChange={(e) => setPayment(e.target.value)}><option value="transfer">เงินโอน</option><option value="cash">เงินสด</option><option value="other">อื่น ๆ</option></select></label>
        <label>ชื่อลูกค้า (ไม่บังคับ)<input id="sale-customer" value={customer} onChange={(e) => setCustomer(e.target.value)} maxLength={120} placeholder="เช่น คุณเมย์" /></label>
        <label>สถานะการรับเงิน<select id="sale-payment-status" value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value as PaymentStatus)}><option value="paid">ชำระครบแล้ว</option><option value="partial">ชำระบางส่วน</option><option value="unpaid">ยังไม่ชำระ</option></select></label>
        {paymentStatus === "partial" && <label>ยอดที่รับแล้ว (บาท)<input id="sale-paid-amount" inputMode="decimal" value={paidAmount} onChange={(e) => setPaidAmount(e.target.value)} placeholder={`น้อยกว่า ${formatBaht(amountDue, false)}`} aria-invalid={!!partialError} /></label>}
        <label>ค่าธรรมเนียมที่ร้านจ่าย (บาท)<input id="sale-fee" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} aria-invalid={feeSatang === null} /></label>
      </div>
      {payment === "transfer" && (attachedSlips.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
          {attachedSlips.length > 1 && (
            <div
              style={{
                padding: "8px 12px",
                borderRadius: "8px",
                background: "rgba(15, 118, 110, 0.08)",
                border: "1px solid rgba(15, 118, 110, 0.25)",
                fontSize: "13px",
                fontWeight: 600,
                color: "var(--primary-dark, #0f766e)",
              }}
            >
              {formatMultiSlipBreakdownNote(attachedSlips[0].amountSatang, attachedSlips.slice(1))}
            </div>
          )}
          {attachedSlips.map((entry, idx) => (
            <div key={entry.id} className="slip-chosen" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <ImagePlus size={18} />
              <span style={{ flex: 1, minWidth: "160px" }}>
                <strong>
                  {attachedSlips.length > 1 ? `สลิปใบที่ ${idx + 1}: ` : ""}
                  {entry.file.name}
                </strong>
                <small>
                  {(entry.file.size / 1024).toFixed(0)} KB
                  {entry.bank ? ` · ${entry.bank}` : ""}
                  {entry.referenceNumber ? ` · Ref: ${entry.referenceNumber}` : ""}
                </small>
              </span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "13px" }}>
                <span>฿</span>
                <input
                  type="number"
                  step="0.01"
                  placeholder="0.00"
                  value={entry.amountSatang > 0 ? (entry.amountSatang / 100).toString() : ""}
                  onChange={(e) => updateAttachedSlipAmount(entry.id, e.target.value)}
                  style={{ width: "84px", padding: "4px 6px", fontSize: "13px" }}
                  aria-label={`ยอดสลิปใบที่ ${idx + 1}`}
                />
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => removeAttachedSlip(entry.id)}
                aria-label="เอาสลิปออก"
              >
                <X size={18} />
              </button>
            </div>
          ))}
          <label
            className="secondary-button"
            style={{ alignSelf: "flex-start", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "13px" }}
          >
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              multiple
              style={{ display: "none" }}
              onChange={chooseSlip}
            />
            <Plus size={15} /> บวกสลิปโอนเพิ่ม (กรณีลูกค้าโอนแยกหลายสลิป)
          </label>
        </div>
      ) : (
        <label className="slip-drop">
          <input id="sale-slip" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={chooseSlip} />
          <ImagePlus />
          <strong>แนบสลิปการโอน (เลือกหลายใบเพื่อรวมยอดได้)</strong>
          <span>JPG, PNG หรือ WebP ไม่เกิน 10 MB</span>
          <small>หากลูกค้าโอนผิดแล้วโอนเพิ่ม สามารถเลือก 2 สลิปพร้อมกันหรือกดบวกสลิปเพิ่มเพื่อรวมยอดในบิลเดียวได้</small>
        </label>
      ))}
    </section>
    <aside className="order-summary"><h2>สรุปรายการ</h2>
      <div className="order-lines">
        {selected.map((menu) => <div key={menu.id}><span>{menu.name}<small>{cart[menu.id]} × {formatBaht(menu.price)}</small></span><strong>{formatBaht(menu.price * cart[menu.id])}</strong></div>)}
        {customItems.map((item) => <div key={item.id}><span>{item.name}<small>{item.quantity} × {formatBaht(item.price)}</small></span><strong>{formatBaht(item.price * item.quantity)}</strong></div>)}
      </div>
      <div className="summary-row"><span>ยอดสินค้า/บริการ</span><strong>{formatBaht(summary.productRevenue)}</strong></div>
      {fulfillment === "delivery" && <div className="summary-row"><span>ค่าส่ง</span><strong>+{formatBaht(deliverySatang ?? 0)}</strong></div>}
      {(discountSatang ?? 0) > 0 && (
        <div className="summary-row">
          <span>
            ส่วนลด
            {halfPriceInfo.discountSatang > 0 && discountSatang === halfPriceInfo.discountSatang ? " (โปรลด 50%)" : ""}
          </span>
          <strong>−{formatBaht(discountSatang!)}</strong>
        </div>
      )}
      {(tipSatang ?? 0) > 0 && <div className="summary-row green"><span>ทิป / ได้รับเพิ่ม</span><strong>+{formatBaht(tipSatang!)}</strong></div>}
      <div className="summary-total"><span>ยอดที่ต้องรับ (ตรงสลิป)</span><strong>{formatBaht(Math.max(0, amountDue))}</strong></div>
      {attachedSlips.length > 0 && totalAttachedSlipSatang > 0 && (
        <div className="summary-row">
          <span>ยอดรวมสลิปที่แนบ ({attachedSlips.length} ใบ)</span>
          <strong>{formatBaht(totalAttachedSlipSatang)}</strong>
        </div>
      )}
      {attachedSlips.length > 0 &&
        totalAttachedSlipSatang > 0 &&
        amountDue !== totalAttachedSlipSatang &&
        (slipReconcileCandidate.discountSatang > 0 || slipReconcileCandidate.tipSatang > 0) && (
          <div style={{ margin: "6px 0" }}>
            <button
              type="button"
              className="chip-btn round-up"
              style={{ width: "100%", justifyContent: "center", padding: "7px 10px" }}
              onClick={applySlipDiffAsDiscount}
            >
              {slipReconcileCandidate.discountSatang > 0
                ? `ปรับหักส่วนลด −${formatBaht(slipReconcileCandidate.discountSatang)} ให้ตรงสลิป (${formatBaht(totalAttachedSlipSatang)})`
                : `ปรับเพิ่มทิป +${formatBaht(slipReconcileCandidate.tipSatang)} ให้ตรงสลิป (${formatBaht(totalAttachedSlipSatang)})`}
            </button>
          </div>
        )}
      {paymentStatus !== "paid" && <div className="summary-row"><span>ค้างรับ</span><strong>{formatBaht(Math.max(0, amountDue - paymentAmount))}</strong></div>}
      <div className="summary-row muted-row"><span>ต้นทุนสินค้า/วัตถุดิบ (ประมาณ)</span><strong>{formatBaht(Math.max(0, summary.cogs - packagingCost))}</strong></div>
      {packaging.length > 0 && <div className="summary-row muted-row"><span>ต้นทุนบรรจุภัณฑ์</span><strong>{formatBaht(packagingCost)}</strong></div>}
      {(feeSatang ?? 0) > 0 && <div className="summary-row muted-row"><span>ค่าธรรมเนียม</span><strong>−{formatBaht(feeSatang!)}</strong></div>}
      <div className="profit-box"><span>กำไรขั้นต้น</span><strong>{formatBaht(summary.grossProfit)}</strong><small>{(summary.marginBasisPoints / 100).toFixed(1)}% · {boxes > 0 ? `${boxes} ${unitLabel}` : "บริการ/พิเศษ"}{fulfillment === "delivery" ? " · ส่ง" : ""}</small></div>
      {(summaryError || partialError) && <p className="form-error" role="alert">{summaryError ?? partialError}</p>}
      <button id="sale-save" className="primary-button save-sale" disabled={!hasItemsOrService || saving || !!summaryError || !!partialError} onClick={save}><Check size={18} /> {saving ? "กำลังบันทึก…" : "ยืนยันและบันทึก"}</button>
      <p className="atomic-note"><ShieldCheck size={15} /> รายการขาย บรรจุภัณฑ์ และการชำระเงินจะบันทึกพร้อมกัน</p>
      {result && <div className={result.ok ? "success-toast" : "error-toast"} role="status">{result.text}{result.ok && result.saleId && <> · <Link href="/sales" className="text-link">ดูประวัติ</Link></>}</div>}
    </aside>
  </div>;
}

/** Touch-friendly POS Menu Card: big tap area, prominent price, comfortable steppers */
function PosMenuCard({
  menu,
  count,
  showImages = true,
  onChange,
}: {
  menu: MenuOption;
  count: number;
  showImages?: boolean;
  onChange: (id: string, delta: number) => void;
}) {
  const hasImage = Boolean(showImages && menu.imagePath);

  return (
    <div
      className={`pos-menu-card ${count ? "is-selected" : ""} ${!hasImage ? "no-image" : ""}`}
      onClick={() => {
        if (count === 0) onChange(menu.id, 1);
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (count === 0) onChange(menu.id, 1);
        }
      }}
    >
      {hasImage && (
        <div className="pos-card-media">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={menu.imagePath!} alt="" className="pos-card-img" loading="lazy" />
        </div>
      )}

      <div className="pos-card-body">
        <div className="pos-card-info">
          <strong className="pos-card-title">{menu.name}</strong>
          <span className="pos-card-price">{formatBaht(menu.price)}</span>
        </div>

        <div className="pos-card-controls" onClick={(e) => e.stopPropagation()}>
          {count === 0 ? (
            <button
              type="button"
              className="pos-add-btn"
              onClick={() => onChange(menu.id, 1)}
              aria-label={`เพิ่ม ${menu.name}`}
            >
              <Plus size={16} />
              <span>เพิ่ม</span>
            </button>
          ) : (
            <div className="pos-stepper">
              <button
                type="button"
                className="pos-stepper-btn minus"
                onClick={() => onChange(menu.id, -1)}
                aria-label={`ลด ${menu.name}`}
              >
                <Minus size={16} />
              </button>
              <span className="pos-stepper-count">{count}</span>
              <button
                type="button"
                className="pos-stepper-btn plus"
                onClick={() => onChange(menu.id, 1)}
                aria-label={`เพิ่ม ${menu.name}`}
              >
                <Plus size={16} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
