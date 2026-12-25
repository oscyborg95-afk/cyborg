"use client";

import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from "react";
import { branchHue } from "@/lib/courier-branches";
import type { SalesAccount } from "@/lib/types";
import { DialogShell } from "../components/dialog-shell";
import { Button } from "../components/ui";
import { useIsDesktop } from "../components/use-is-desktop";

export type DatePreset = "all" | "today" | "yesterday" | "7days" | "month" | "custom";
export type StatusFilter = "all" | "pending" | "booked" | "delivered" | "returned" | "cancelled" | "unremitted" | "mine";

export interface ListFilters {
  date: DatePreset;
  from: string;
  to: string;
  seller: string; // "all" or a sales account id
  branch: string; // "all" or a branch display name
}

export const NO_FILTERS: ListFilters = { date: "all", from: "", to: "", seller: "all", branch: "all" };

const DATE_PRESETS: ReadonlyArray<[DatePreset, string]> = [
  ["all", "All time"],
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["7days", "Last 7 days"],
  ["month", "This month"],
  ["custom", "Custom range"],
];

function isSameDay(d1: Date, d2: Date): boolean {
  return (
    d1.getFullYear() === d2.getFullYear() &&
    d1.getMonth() === d2.getMonth() &&
    d1.getDate() === d2.getDate()
  );
}

export function isDateInRange(createdAtIso: string, { date: preset, from, to }: ListFilters): boolean {
  if (preset === "all") return true;
  const date = new Date(createdAtIso);
  const now = new Date();
  if (preset === "today") return isSameDay(date, now);
  if (preset === "yesterday") {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    return isSameDay(date, yesterday);
  }
  if (preset === "7days") {
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(now.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);
    return date >= sevenDaysAgo;
  }
  if (preset === "month") {
    return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth();
  }
  if (from) {
    const start = new Date(from);
    start.setHours(0, 0, 0, 0);
    if (date < start) return false;
  }
  if (to) {
    const end = new Date(to);
    end.setHours(23, 59, 59, 999);
    if (date > end) return false;
  }
  return true;
}

/** The active filters as removable chips; its length is the button's badge. */
export function activeFilters(
  filters: ListFilters,
  sellers: SalesAccount[]
): Array<{ key: string; label: string; cleared: ListFilters }> {
  const active: Array<{ key: string; label: string; cleared: ListFilters }> = [];
  if (filters.date !== "all") {
    const range = [filters.from && `from ${filters.from}`, filters.to && `to ${filters.to}`].filter(Boolean).join(" ");
    active.push({
      key: "date",
      label:
        filters.date === "custom"
          ? `📅 ${range || "Custom range"}`
          : `📅 ${DATE_PRESETS.find(([key]) => key === filters.date)![1]}`,
      cleared: { ...filters, date: "all", from: "", to: "" },
    });
  }
  if (filters.seller !== "all") {
    active.push({
      key: "seller",
      label: `👤 ${sellers.find((s) => s.id === filters.seller)?.name ?? "Seller"}`,
      cleared: { ...filters, seller: "all" },
    });
  }
  if (filters.branch !== "all") {
    active.push({ key: "branch", label: `📍 ${filters.branch}`, cleared: { ...filters, branch: "all" } });
  }
  return active;
}

const TAB_HINTS: Partial<Record<StatusFilter, string>> = {
  unremitted: "Delivered, but the courier has not paid you yet",
  mine: "Parcels you still have to drop off yourself",
};

export function StatusTabs({
  value,
  counts,
  onChange,
}: {
  value: StatusFilter;
  counts: Record<StatusFilter, number>;
  onChange: (value: StatusFilter) => void;
}) {
  const tabs: ReadonlyArray<[StatusFilter, string]> = [
    ["all", "All"],
    ["pending", "Pending"],
    ["booked", "Booked"],
    ["mine", "🛵 My deliveries"],
    ["delivered", "Delivered"],
    ["returned", "Returned"],
    ["cancelled", "Cancelled"],
    ["unremitted", "Unpaid"],
  ];
  return (
    <div
      className="-mx-4 flex min-w-0 gap-1.5 overflow-x-auto px-4 py-0.5 [scrollbar-width:none] sm:-mx-6 sm:px-6 lg:mx-0 lg:px-0.5"
      role="group"
      aria-label="Filter orders by status"
    >
      {tabs.map(([key, label]) => {
        const on = value === key;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(key)}
            title={TAB_HINTS[key]}
            className={`flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border-2 px-3 font-display text-sm font-extrabold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-frog lg:min-h-10 ${
              on
                ? "border-grape bg-grape-tint text-grape-dark"
                : "border-transparent text-ink-soft hover:bg-surface-soft hover:text-ink"
            }`}
          >
            {label}
            <span
              className={`min-w-6 rounded-full px-1.5 py-0.5 text-center text-xs tabular-nums ${
                on ? "bg-surface text-grape-dark" : "bg-surface-soft text-ink-soft"
              }`}
            >
              {counts[key]}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The Filters button's panel: a popover on desktop, a bottom sheet on phones. */
export function FiltersPanel({
  filters,
  onChange,
  sellers,
  sellerCounts,
  branches,
  shown,
  onClose,
}: {
  filters: ListFilters;
  onChange: (filters: ListFilters) => void;
  sellers: SalesAccount[];
  sellerCounts: ReadonlyMap<string, number>;
  branches: ReadonlyArray<readonly [string, number]>;
  shown: number;
  onClose: () => void;
}) {
  const isDesktop = useIsDesktop();
  const titleId = useId();
  const footer = (
    <div className="grid grid-cols-2 gap-2">
      <Button tone="ghost" onClick={() => onChange(NO_FILTERS)} className="min-h-11">
        Clear all
      </Button>
      <Button tone="frog" onClick={onClose} className="min-h-11">
        Show {shown}
      </Button>
    </div>
  );
  const body = (
    <div className="space-y-4">
      <h2 id={titleId} className="font-display text-lg font-extrabold text-ink">
        Filters
      </h2>
      <Group label="Order date">
        {DATE_PRESETS.map(([key, label]) => (
          <Choice
            key={key}
            on={filters.date === key}
            onClick={() => onChange({ ...filters, date: key, ...(key === "custom" ? {} : { from: "", to: "" }) })}
          >
            {label}
          </Choice>
        ))}
      </Group>
      {filters.date === "custom" && (
        <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">
          {(["from", "to"] as const).map((edge) => (
            <label key={edge} className="font-display text-xs font-extrabold text-ink-soft">
              {edge === "from" ? "From" : "To"}
              <input
                type="date"
                value={filters[edge]}
                min={edge === "to" ? filters.from || undefined : undefined}
                max={edge === "from" ? filters.to || undefined : undefined}
                onChange={(event) => onChange({ ...filters, [edge]: event.target.value })}
                className="mt-1 min-h-11 w-full min-w-0 rounded-xl border-2 border-cardline bg-cream/60 px-2 font-display text-base font-bold text-ink outline-none focus:border-frog sm:text-sm"
              />
            </label>
          ))}
        </div>
      )}
      {sellers.length > 0 && (
        <Group label="Selling for">
          <Choice on={filters.seller === "all"} onClick={() => onChange({ ...filters, seller: "all" })}>
            All sellers
          </Choice>
          {sellers.map((seller) => (
            <Choice
              key={seller.id}
              on={filters.seller === seller.id}
              onClick={() => onChange({ ...filters, seller: seller.id })}
            >
              {seller.name} ({sellerCounts.get(seller.id) ?? 0})
            </Choice>
          ))}
        </Group>
      )}
      {branches.length > 0 && (
        <Group label="Courier branch">
          <Choice on={filters.branch === "all"} onClick={() => onChange({ ...filters, branch: "all" })}>
            All branches
          </Choice>
          {branches.map(([name, count]) => {
            const on = filters.branch === name;
            return (
              <button
                key={name}
                type="button"
                aria-pressed={on}
                onClick={() => onChange({ ...filters, branch: on ? "all" : name })}
                style={{ "--branch-hue": branchHue(name) } as CSSProperties}
                className={`branch-chip inline-flex min-h-11 items-center gap-1.5 rounded-xl border-2 px-3 font-display text-sm font-extrabold outline-none focus-visible:ring-2 focus-visible:ring-frog lg:min-h-9 lg:text-xs ${
                  on ? "ring-2 ring-ink ring-offset-1 ring-offset-surface" : ""
                }`}
              >
                <span aria-hidden className="branch-chip-dot h-2 w-2 rounded-full" />
                {name} ({count})
              </button>
            );
          })}
        </Group>
      )}
    </div>
  );

  if (!isDesktop) {
    return (
      <DialogShell labelledBy={titleId} onClose={onClose} footer={footer}>
        {body}
      </DialogShell>
    );
  }
  return (
    <FilterPopover titleId={titleId} onClose={onClose} footer={footer}>
      {body}
    </FilterPopover>
  );
}

function FilterPopover({
  titleId,
  onClose,
  footer,
  children,
}: {
  titleId: string;
  onClose: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.focus({ preventScroll: true });
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !opener?.contains(target)) closeRef.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeRef.current();
      opener?.focus();
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="card3d absolute right-0 top-full z-30 mt-2 flex max-h-[min(36rem,calc(100dvh-13rem))] w-[27rem] flex-col shadow-2xl outline-none"
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      <div className="shrink-0 border-t-2 border-cardline/60 p-3">{footer}</div>
    </div>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <p className="mb-1.5 font-display text-xs font-extrabold text-ink-soft">{label}</p>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

function Choice({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`min-h-11 rounded-xl border-2 px-3 font-display text-sm font-extrabold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-frog lg:min-h-9 lg:text-xs ${
        on ? "border-frog bg-pond text-frog-dark" : "border-cardline bg-surface text-ink-soft hover:border-frog/50"
      }`}
    >
      {children}
    </button>
  );
}
