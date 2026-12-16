import { useId, useState } from "react";
import { money } from "../lib/format";

export type SparkTone = "in" | "out" | "navy" | "gold";

const TONE_VAR: Record<SparkTone, string> = {
  in: "var(--money-in)",
  out: "var(--money-out)",
  navy: "var(--navy-700)",
  gold: "var(--warn-text)",
};

export function Sparkline({
  values,
  tone = "in",
  label,
}: {
  values: number[];
  tone?: SparkTone;
  label: string;
}) {
  const uid = useId().replace(/:/g, "");
  const w = 220;
  const h = 44;
  const padY = 6;
  const pts = values.length === 1 ? [values[0], values[0]] : values;
  if (pts.length === 0) {
    return (
      <svg className="spark-svg" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}>
        <line x1="2" y1={h / 2} x2={w - 2} y2={h / 2} stroke="var(--line)" strokeWidth="1.5" strokeDasharray="3 3" />
      </svg>
    );
  }
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const coords = pts.map((v, i) => {
    const x = pts.length <= 1 ? w / 2 : (i / (pts.length - 1)) * (w - 4) + 2;
    const norm = max === min ? 0.5 : (v - min) / span;
    const y = h - padY - norm * (h - padY * 2);
    return [x, y] as const;
  });

  // Smooth quadratic midpoint path
  let line = `M ${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`;
  for (let i = 1; i < coords.length; i++) {
    const [x0, y0] = coords[i - 1];
    const [x1, y1] = coords[i];
    const cx = ((x0 + x1) / 2).toFixed(1);
    const cy = ((y0 + y1) / 2).toFixed(1);
    line += ` Q ${x0.toFixed(1)} ${y0.toFixed(1)}, ${cx} ${cy}`;
  }
  const last = coords[coords.length - 1];
  line += ` L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  const area = `${line} L ${last[0].toFixed(1)} ${h} L ${coords[0][0].toFixed(1)} ${h} Z`;
  const stroke = TONE_VAR[tone];

  return (
    <svg className="spark-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <defs>
        <linearGradient id={`sp-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.22" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#sp-${uid})`} />
      <path d={line} fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export type ProfitWeek = {
  key: string;
  label: string;
  revenueCents: number;
  costCents: number;
  profitCents: number;
  marginPct: number | null;
  partial?: boolean;
};

function niceStepMax(maxVal: number): number {
  if (maxVal <= 0) return 20000;
  const raw = maxVal * 1.15;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = norm <= 1.2 ? 1.2 : norm <= 2 ? 2 : norm <= 4 ? 4 : norm <= 6 ? 6 : norm <= 8 ? 8 : 10;
  return step * mag;
}

export function ProfitTrendChart({ weeks }: { weeks: ProfitWeek[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!weeks.length || weeks.every((w) => w.revenueCents === 0 && w.costCents === 0)) {
    return <p className="muted small chart-empty">No weekly revenue or expense entries in this window yet.</p>;
  }

  const W = 680;
  const H = 248;
  const padL = 50;
  const padR = 46;
  const padT = 16;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxRevUsd = Math.max(...weeks.map((w) => w.revenueCents / 100), 1000);
  const revCeiling = niceStepMax(maxRevUsd);

  const margins = weeks.map((w) => w.marginPct).filter((m): m is number => m != null);
  const rawMinM = margins.length ? Math.min(-10, ...margins) : -10;
  const rawMaxM = margins.length ? Math.max(30, ...margins) : 40;
  const mMin = Math.floor(rawMinM / 10) * 10;
  const mMax = Math.ceil(rawMaxM / 10) * 10;
  const mSpan = mMax - mMin || 50;

  const colW = plotW / weeks.length;
  const barW = Math.min(34, Math.max(14, colW * 0.56));
  const yRev = (cents: number) => padT + plotH - Math.min(1, Math.max(0, cents / 100 / revCeiling)) * plotH;
  const yMargin = (pct: number) => padT + plotH - Math.min(1, Math.max(0, (pct - mMin) / mSpan)) * plotH;

  const linePts = weeks
    .map((w, i) => (w.marginPct == null ? null : { x: padL + colW * i + colW / 2, y: yMargin(w.marginPct), i, pct: w.marginPct }))
    .filter((p): p is { x: number; y: number; i: number; pct: number } => p !== null);

  let curve = "";
  if (linePts.length > 0) {
    curve = `M ${linePts[0].x.toFixed(1)} ${linePts[0].y.toFixed(1)}`;
    for (let i = 1; i < linePts.length; i++) {
      const a = linePts[i - 1];
      const b = linePts[i];
      const cx = ((a.x + b.x) / 2).toFixed(1);
      curve += ` C ${cx} ${a.y.toFixed(1)}, ${cx} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
    }
  }

  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const active = hoverIdx != null ? weeks[hoverIdx] : null;

  return (
    <div className="pt-chart">
      <div className="pt-meta-bar">
        <div className="pt-legend">
          <span className="pt-leg-item"><span className="pt-swatch pt-swatch--bar" aria-hidden="true" />Weekly revenue</span>
          <span className="pt-leg-item"><span className="pt-swatch pt-swatch--line" aria-hidden="true" />Margin %</span>
          <span className="pt-leg-item"><span className="pt-swatch pt-swatch--partial" aria-hidden="true" />This week so far</span>
        </div>
        <div className="pt-readout" aria-live="polite">
          {active ? (
            <>
              <strong>{active.label}</strong>
              <span>Rev {money(active.revenueCents)}</span>
              <span className={active.profitCents >= 0 ? "num-pos" : "num-neg"}>
                Profit {money(active.profitCents)}
              </span>
              {active.marginPct != null && <span>{active.marginPct.toFixed(1)}% margin</span>}
            </>
          ) : (
            <span className="muted">Hover a week bar for breakdown</span>
          )}
        </div>
      </div>

      <svg
        className="pt-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Weekly revenue and net profit margin chart"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {ticks.map((t, idx) => {
          const y = padT + plotH * (1 - t);
          const revLabel = `$${Math.round((revCeiling * t) / 1000)}k`;
          const mLabel = `${Math.round(mMin + mSpan * t)}%`;
          return (
            <g key={idx}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--line)" strokeWidth="1" strokeDasharray={idx === 0 ? undefined : "3 3"} />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="chart-axis">{idx === 0 ? "$0" : revLabel}</text>
              <text x={W - padR + 8} y={y + 4} textAnchor="start" className="chart-axis">{mLabel}</text>
            </g>
          );
        })}

        {mMin < 0 && mMax > 0 && (
          <line
            x1={padL}
            y1={yMargin(0)}
            x2={W - padR}
            y2={yMargin(0)}
            stroke="var(--ink-faint)"
            strokeWidth="1"
            strokeDasharray="2 4"
            opacity="0.45"
          />
        )}

        {weeks.map((w, i) => {
          const cx = padL + colW * i + colW / 2;
          const x = cx - barW / 2;
          const y = yRev(w.revenueCents);
          const bh = Math.max(2, padT + plotH - y);
          const isHover = hoverIdx === i;
          return (
            <g
              key={w.key}
              className="pt-col"
              tabIndex={0}
              onMouseEnter={() => setHoverIdx(i)}
              onFocus={() => setHoverIdx(i)}
            >
              <rect x={padL + colW * i} y={padT} width={colW} height={plotH + 22} fill="transparent" />
              <rect
                x={x}
                y={y}
                width={barW}
                height={bh}
                rx="4"
                fill={w.partial ? "var(--chart-rev-soft)" : isHover ? "var(--navy-900)" : "var(--chart-rev)"}
                stroke={w.partial ? "var(--chart-rev)" : undefined}
                strokeWidth={w.partial ? "1.5" : undefined}
                strokeDasharray={w.partial ? "3 2" : undefined}
              />
              <text x={cx} y={H - 10} textAnchor="middle" className={`chart-axis ${isHover ? "is-hot" : ""}`}>
                {w.label}
              </text>
            </g>
          );
        })}

        {curve && (
          <path d={curve} fill="none" stroke="var(--chart-margin)" strokeWidth="2.25" strokeLinecap="round" />
        )}
        {linePts.map((p) => (
          <circle
            key={p.i}
            cx={p.x}
            cy={p.y}
            r={hoverIdx === p.i ? 4.5 : 2.8}
            fill="var(--surface)"
            stroke="var(--chart-margin)"
            strokeWidth="2"
          />
        ))}
      </svg>
    </div>
  );
}

export type DollarSlice = {
  key: string;
  label: string;
  amountCents: number;
  centsOfDollar: number;
  colorVar: string;
};

export function DollarBreakdownDonut({
  revenueCents,
  profitCents,
  slices,
}: {
  revenueCents: number;
  profitCents: number;
  slices: DollarSlice[];
}) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const total = slices.reduce((s, x) => s + Math.max(0, x.amountCents), 0);
  const profitPerDollar = revenueCents > 0 ? Math.round((profitCents / revenueCents) * 100) : 0;

  if (revenueCents <= 0 || total <= 0) {
    return <p className="muted small chart-empty">Add delivered loads and expenses to see how each revenue dollar splits.</p>;
  }

  const size = 188;
  const cx = size / 2;
  const cy = size / 2;
  const r = 68;
  const circumference = 2 * Math.PI * r;
  let offset = 0;

  const activeSlice = slices.find((s) => s.key === activeKey);

  return (
    <div className="donut-layout">
      <div className="donut-ring-wrap">
        <svg className="donut-svg" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`Revenue breakdown donut totaling ${money(revenueCents)}`}>
          <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--surface-2)" strokeWidth="22" />
          <g transform={`rotate(-90 ${cx} ${cy})`}>
            {slices.map((s) => {
              const frac = Math.max(0, s.amountCents) / total;
              const segLen = Math.max(0, frac * circumference - (slices.length > 1 ? 2.5 : 0));
              const dashOffset = -offset;
              offset += frac * circumference;
              const isHot = activeKey === s.key;
              return (
                <circle
                  key={s.key}
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill="none"
                  stroke={s.colorVar}
                  strokeWidth={isHot ? 25 : 21}
                  strokeDasharray={`${segLen.toFixed(2)} ${(circumference - segLen).toFixed(2)}`}
                  strokeDashoffset={dashOffset.toFixed(2)}
                  style={{ cursor: "pointer", transition: "stroke-width 120ms ease" }}
                  onMouseEnter={() => setActiveKey(s.key)}
                  onMouseLeave={() => setActiveKey(null)}
                />
              );
            })}
          </g>
        </svg>
        <div className="donut-center">
          <span className="donut-kicker">{activeSlice ? activeSlice.label : "Revenue"}</span>
          <strong className="donut-val">{money(activeSlice ? activeSlice.amountCents : revenueCents)}</strong>
          <span className={`donut-sub ${!activeSlice && profitCents < 0 ? "num-neg" : "num-pos"}`}>
            {activeSlice
              ? `${activeSlice.centsOfDollar}c of each $1`
              : `${profitPerDollar}c net profit`}
          </span>
        </div>
      </div>

      <ul className="donut-legend" aria-label="Cost and profit share per dollar">
        {slices.map((s) => (
          <li
            key={s.key}
            className={activeKey === s.key ? "is-hot" : undefined}
            onMouseEnter={() => setActiveKey(s.key)}
            onMouseLeave={() => setActiveKey(null)}
          >
            <span className="donut-leg-left">
              <span className="donut-swatch" style={{ background: s.colorVar }} aria-hidden="true" />
              <span>{s.label}</span>
            </span>
            <span className="donut-leg-right">
              <span className="donut-amt">{money(s.amountCents)}</span>
              <span className="donut-cents">{s.centsOfDollar}c</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export type AgingBucket = {
  key: string;
  label: string;
  amountCents: number;
  count: number;
  colorVar: string;
};

export function HorizontalAgingBars({
  buckets,
  variant = "detailed",
  onSelect,
}: {
  buckets: AgingBucket[];
  variant?: "compact" | "detailed";
  onSelect?: (key: string) => void;
}) {
  const total = buckets.reduce((s, b) => s + Math.max(0, b.amountCents), 0);
  const maxBucket = Math.max(1, ...buckets.map((b) => Math.max(0, b.amountCents)));

  if (variant === "compact") {
    return (
      <div className="aging-mini">
        <div className="aging-mini-track" role="img" aria-label="Invoice aging share">
          {total <= 0 ? (
            <div className="aging-mini-empty" />
          ) : (
            buckets.map((b) => {
              const pct = (Math.max(0, b.amountCents) / total) * 100;
              if (pct <= 0) return null;
              return (
                <span
                  key={b.key}
                  className="aging-mini-seg"
                  style={{ width: `${Math.max(pct, 4)}%`, background: b.colorVar }}
                  title={`${b.label}: ${money(b.amountCents)} (${b.count})`}
                />
              );
            })
          )}
        </div>
        <div className="aging-mini-labels">
          <span>Current</span>
          <span>90+ days</span>
        </div>
      </div>
    );
  }

  return (
    <div className="aging-bars">
      {buckets.map((b) => {
        const w = b.amountCents > 0 ? Math.max(4, (b.amountCents / maxBucket) * 100) : 0;
        const inner = (
          <>
            <span className="aging-bar-lbl" style={{ color: b.amountCents > 0 ? b.colorVar : "var(--ink-soft)" }}>
              {b.label}
            </span>
            <span className="aging-bar-track">
              <span className="aging-bar-fill" style={{ width: `${w}%`, background: b.colorVar }} />
            </span>
            <span className="aging-bar-amt">{money(b.amountCents, true)}</span>
            <span className="aging-bar-cnt">{b.count}</span>
          </>
        );
        return onSelect ? (
          <button key={b.key} type="button" className="aging-bar-row is-clickable" onClick={() => onSelect(b.key)}>
            {inner}
          </button>
        ) : (
          <div key={b.key} className="aging-bar-row">
            {inner}
          </div>
        );
      })}
    </div>
  );
}
