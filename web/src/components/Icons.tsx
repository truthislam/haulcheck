import type { CSSProperties } from "react";

export type IconProps = {
  size?: number;
  className?: string;
  style?: CSSProperties;
};

const base = (size: number, className?: string, style?: CSSProperties) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  className,
  style,
});

export function IconDashboard({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
    </svg>
  );
}

export function IconLoads({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  );
}

export function IconDispatch({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <rect x="3" y="4" width="18" height="17" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18M8 14h2M14 14h2M8 18h6" />
    </svg>
  );
}

export function IconTracking({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M12 21s7-6 7-11a7 7 0 1 0-14 0c0 5 7 11 7 11Z" />
      <circle cx="12" cy="10" r="2.5" />
    </svg>
  );
}

export function IconFleet({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2" />
      <path d="M15 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 13.52 8H14" />
      <circle cx="17" cy="18" r="2" />
      <circle cx="7" cy="18" r="2" />
    </svg>
  );
}

export function IconTeam({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

export function IconContacts({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h4" />
    </svg>
  );
}

export function IconInvoices({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6M12 18v-6M9.5 14.5c0-1 .9-1.5 2.5-1.5s2.5.5 2.5 1.5-.9 1.5-2.5 1.5-2.5.5-2.5 1.5.9 1.5 2.5 1.5 2.5-.5 2.5-1.5" />
    </svg>
  );
}

export function IconSettlements({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </svg>
  );
}

export function IconExpenses({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20M7 15h4" />
    </svg>
  );
}

export function IconFuel({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M4 21V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v16" />
      <path d="M2 21h15M7 8h5" />
      <path d="M15 9l4 4v5a2 2 0 0 1-2 2h-1" />
    </svg>
  );
}

export function IconCompliance({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

export function IconMoney({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M3 17l6-6 4 4 8-8" />
      <path d="M17 7h4v4" />
    </svg>
  );
}

export function IconReports({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M3 3v18h18" />
      <path d="M18 17V9M13 17V5M8 17v-3" />
    </svg>
  );
}

export function IconInbox({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </svg>
  );
}

export function IconImport({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

export function IconMessages({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

export function IconSettings({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

export function IconHelp({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M9.5 9.2a2.6 2.6 0 0 1 5 .8c0 1.8-2.5 2.4-2.5 3.6" />
      <circle cx="12" cy="17.2" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconSearch({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

export function IconSparkles({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m12 3-1.8 4.9L5.3 9.7l4.9 1.8L12 16.4l1.8-4.9 4.9-1.8-4.9-1.8L12 3Z" />
      <path d="M5 17l-.8 2L2 19.8 4.2 20.6 5 22.8l.8-2.2L8 19.8l-2.2-.8L5 17Z" />
    </svg>
  );
}

export function IconChevronsLeft({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m15 18-6-6 6-6" />
      <path d="m9 18-6-6 6-6" />
    </svg>
  );
}

export function IconChevronRight({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

export function IconChevronLeft({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

export function IconChevronDown({ size = 14, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function IconArrowRight({ size = 14, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

export function IconPlus({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function IconMenu({ size = 18, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  );
}

export function IconX({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

export function IconClock({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

export function IconAlert({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m10.29 3.86-8.46 14.1A2 2 0 0 0 3.54 21h16.92a2 2 0 0 0 1.71-3.04l-8.46-14.1a2 2 0 0 0-3.42 0Z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  );
}

export function IconCheck({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m5 12 4.5 4.5L19 7" />
    </svg>
  );
}

export function IconCheckCircle({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.5 2.5 2.5 4.5-5" />
    </svg>
  );
}

export function IconDollar({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
    </svg>
  );
}

export function IconSend({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="m22 2-7 20-4-9-9-4Z" />
      <path d="M22 2 11 13" />
    </svg>
  );
}

export function IconDownload({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

export function IconRefresh({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  );
}

export function IconLogout({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <line x1="21" y1="12" x2="9" y2="12" />
    </svg>
  );
}

export function IconUserPlus({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
      <circle cx="8.5" cy="7" r="4" />
      <line x1="20" y1="8" x2="20" y2="14" />
      <line x1="23" y1="11" x2="17" y2="11" />
    </svg>
  );
}

export function IconCalendar({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  );
}

export function IconSliders({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <line x1="4" y1="21" x2="4" y2="14" />
      <line x1="4" y1="10" x2="4" y2="3" />
      <line x1="12" y1="21" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12" y2="3" />
      <line x1="20" y1="21" x2="20" y2="16" />
      <line x1="20" y1="12" x2="20" y2="3" />
      <line x1="1" y1="14" x2="7" y2="14" />
      <line x1="9" y1="8" x2="15" y2="8" />
      <line x1="17" y1="16" x2="23" y2="16" />
    </svg>
  );
}

export function IconFileText({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6M8 13h8M8 17h6M8 9h2" />
    </svg>
  );
}

export function IconLocate({ size = 15, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <circle cx="12" cy="12" r="7" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
      <circle cx="12" cy="12" r="2" />
    </svg>
  );
}

export function StatusPill({
  tone,
  label,
}: {
  tone: "ok" | "warn" | "bad" | "info" | "neutral";
  label: string;
}) {
  const icon =
    tone === "ok" ? <IconCheck size={12} /> :
    tone === "bad" ? <IconAlert size={12} /> :
    tone === "warn" ? <IconClock size={12} /> :
    tone === "info" ? <IconFleet size={12} /> :
    <IconFileText size={12} />;
  return (
    <span className={`st-pill st-pill--${tone}`}>
      {icon}
      <span>{label}</span>
    </span>
  );
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "HC";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function IconMic({ size = 16, className, style }: IconProps) {
  return (
    <svg aria-hidden="true" {...base(size, className, style)}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6" />
    </svg>
  );
}
