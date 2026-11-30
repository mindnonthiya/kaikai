"use client";

import { useState } from "react";
import { AlertTriangle, Calculator, CheckCircle2, ClipboardCheck, HelpCircle } from "lucide-react";
import {
  CONFIDENCE_BADGE_DESCRIPTIONS,
  CONFIDENCE_BADGE_LABELS,
  type ConfidenceLevel,
} from "@/lib/inventory-math";

const TONE_CLASS: Record<ConfidenceLevel, string> = {
  theoretical: "status muted",
  estimated: "status pending",
  observed: "status pending",
  verified: "status success",
  incomplete: "status pending",
};

function BadgeIcon({ level }: { level: ConfidenceLevel }) {
  if (level === "verified") return <CheckCircle2 size={12} aria-hidden="true" />;
  if (level === "observed") return <ClipboardCheck size={12} aria-hidden="true" />;
  if (level === "theoretical") return <Calculator size={12} aria-hidden="true" />;
  if (level === "incomplete") return <AlertTriangle size={12} aria-hidden="true" />;
  return <HelpCircle size={12} aria-hidden="true" />;
}

/**
 * Compact clickable confidence badge ("ตามสูตร" / "ค่าประมาณ" / "จากยอดนับ" / "ตรวจสอบแล้ว" / "ข้อมูลไม่ครบ").
 * Clicking reveals a concise 1-sentence explanation of how the figure was calculated.
 */
export function ConfidenceBadge({
  level,
  customDetail,
}: {
  level: ConfidenceLevel;
  customDetail?: string;
}) {
  const [open, setOpen] = useState(false);
  const label = CONFIDENCE_BADGE_LABELS[level];
  const detail = customDetail || CONFIDENCE_BADGE_DESCRIPTIONS[level];

  return (
    <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-start", gap: 4 }}>
      <button
        type="button"
        className={TONE_CLASS[level]}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${label}: ${detail}`}
        title={detail}
        style={{
          border: 0,
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          lineHeight: 1.2,
        }}
      >
        <BadgeIcon level={level} />
        <span>{label}</span>
      </button>
      {open && (
        <small
          role="note"
          className="muted"
          style={{
            display: "block",
            maxWidth: 280,
            fontSize: "0.75rem",
            lineHeight: 1.4,
            background: "var(--surface-2, #f2efe8)",
            padding: "6px 8px",
            borderRadius: 8,
            color: "var(--ink, #1f2823)",
          }}
        >
          {detail}
        </small>
      )}
    </span>
  );
}
