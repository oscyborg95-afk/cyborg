"use client";

// Who really paid? Bank-transfer parcels often ship before the money arrives,
// so every one lands here as "To check" until the operator looks at the chat
// (or the bank app) and marks it paid or not paid.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { BankTransferOrder } from "@/lib/db";
import { bankPaymentOf, orderValue, type BankPaymentCheck } from "@/lib/payments";
import type { BankPaymentStatus } from "@/lib/types";
import { money } from "../components/crm-ui";
import { Froggy } from "../components/froggy";
import { Button, Card } from "../components/ui";

type Row = BankTransferOrder & { chat_id: string | null };
type Tab = BankPaymentCheck | "all";

const TABS: Array<{ key: Tab; label: string; empty: string }> = [
  { key: "unchecked", label: "🔎 To check", empty: "Every bank transfer is checked 🎉" },
  { key: "unpaid", label: "❌ Not paid", empty: "Nobody owes you a transfer" },
  { key: "paid", label: "✅ Paid", empty: "Nothing marked paid yet" },
  { key: "all", label: "All", empty: "No bank transfer orders yet" },
];

const PARCEL: Record<string, { label: string; style: string }> = {
  pending: { label: "Not shipped", style: "bg-gold/20 text-gold-dark" },
  booked: { label: "With courier", style: "bg-sky-tint text-sky-dark" },
  delivered: { label: "Delivered", style: "bg-pond text-frog-dark" },
  returned: { label: "Returned", style: "bg-flame-tint text-flame-dark" },
  cancelled: { label: "Cancelled", style: "bg-surface-soft text-ink-soft" },
};

const checkOf = (row: Row): BankPaymentCheck => bankPaymentOf(row) ?? "unchecked";
const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const shortDay = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

function waHref(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits.startsWith("0") ? `94${digits.slice(1)}` : digits}`;
}

function matches(row: Row, needle: string) {
  if (!needle) return true;
  if ([row.customer_name, row.order_no, row.tracking_id].some((v) => v?.toLowerCase().includes(needle))) return true;
  const digits = needle.replace(/\D/g, "").replace(/^(94|0)/, "");
  return digits.length >= 4 && [row.phone_number, row.phone_2].some((p) => p?.replace(/\D/g, "").includes(digits));
}

export default function BankTransfersPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [tab, setTab] = useState<Tab>("unchecked");
  const [query, setQuery] = useState("");
  const [oldestFirst, setOldestFirst] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  // The last mark, so a mis-tap can be taken back after the row has moved tabs.
  const [lastMark, setLastMark] = useState<{ row: Row; before: BankPaymentStatus | null; now: BankPaymentStatus | null } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/bank-transfers", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Bank transfers could not be loaded");
      setRows(data.orders);
      setLoadError("");
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Bank transfers could not be loaded");
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // It covers part of the list on a phone, so it leaves by itself.
  useEffect(() => {
    if (!lastMark) return;
    const timer = window.setTimeout(() => setLastMark(null), 8000);
    return () => window.clearTimeout(timer);
  }, [lastMark]);

  const mark = async (row: Row, status: BankPaymentStatus | null, undo = false) => {
    setSaving(row.id);
    setSaveError("");
    try {
      const res = await fetch("/api/bank-transfers", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: row.id, status }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save that");
      setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, ...data.updated } : r)));
      setLastMark(undo ? null : { row, before: row.bank_payment_status ?? null, now: status });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not save that");
    } finally {
      setSaving(null);
    }
  };

  const totals = useMemo(() => {
    const out: Record<Tab, { count: number; value: number }> = {
      unchecked: { count: 0, value: 0 }, unpaid: { count: 0, value: 0 },
      paid: { count: 0, value: 0 }, all: { count: 0, value: 0 },
    };
    for (const row of rows) {
      for (const key of [checkOf(row), "all"] as const) {
        out[key].count++;
        out[key].value += orderValue(row);
      }
    }
    return out;
  }, [rows]);

  // One block per order day, in the chosen direction (the API sends newest first).
  const days = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const visible = rows.filter((r) => (tab === "all" || checkOf(r) === tab) && matches(r, needle));
    if (oldestFirst) visible.reverse();
    const groups: Array<{ day: string; rows: Row[] }> = [];
    for (const row of visible) {
      const day = dayOf(row.created_at);
      const last = groups[groups.length - 1];
      if (last?.day === day) last.rows.push(row);
      else groups.push({ day, rows: [row] });
    }
    return groups;
  }, [rows, tab, query, oldestFirst]);

  // Someone searching for a name shouldn't have to know which tab it is under.
  const elsewhere =
    query.trim() && tab !== "all" ? rows.filter((r) => checkOf(r) !== tab && matches(r, query.trim().toLowerCase())).length : 0;

  return (
    <main className="mx-auto max-w-5xl space-y-4 p-4 pb-28 sm:p-6 sm:pb-10">
      <header className="flex items-start gap-3">
        <Froggy mood={loaded && !loadError && totals.unchecked.count === 0 ? "happy" : "idle"} size={56} />
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-extrabold text-ink">Bank transfers</h1>
          <p className="text-sm font-bold text-ink-soft">
            Open each chat, see if the money came, then mark it paid or not paid.
          </p>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Show">
        {TABS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
            className={`min-h-16 rounded-2xl border-2 px-3 py-2 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-frog ${
              tab === key ? "border-frog bg-pond" : "border-cardline bg-surface hover:border-frog/60"
            }`}
          >
            <span className="block font-display text-sm font-extrabold text-ink">
              {label} · {loaded && !loadError ? totals[key].count : "—"}
            </span>
            <span className="block font-display text-xs font-bold tabular-nums text-ink-soft">
              {loaded && !loadError ? money(totals[key].value) : " "}
            </span>
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row">
        <label className="relative block min-w-0 flex-1">
          <span className="sr-only">Search bank transfers</span>
          <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2" aria-hidden="true">🔎</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Name, waybill, order no or phone"
            className="min-h-12 w-full rounded-2xl border-2 border-cardline bg-surface py-3 pl-11 pr-4 font-display text-base font-bold text-ink outline-none transition focus:border-frog focus:ring-2 focus:ring-frog/20 sm:text-sm"
          />
        </label>
        <button
          type="button"
          onClick={() => setOldestFirst((v) => !v)}
          className="min-h-12 rounded-2xl border-2 border-cardline bg-surface px-4 font-display text-sm font-extrabold text-ink transition hover:border-frog focus-visible:outline-2 focus-visible:outline-frog"
        >
          {oldestFirst ? "↑ Oldest first" : "↓ Newest first"}
        </button>
      </div>

      {loadError && (
        <Card className="flex flex-wrap items-center justify-between gap-3 !border-danger-line bg-danger-bg p-4">
          <p role="alert" className="font-display text-sm font-bold text-danger-ink">⚠️ {loadError}</p>
          <button type="button" onClick={() => void load()} className="font-display text-sm font-extrabold text-danger-ink underline">Try again</button>
        </Card>
      )}
      {saveError && (
        <Card className="!border-danger-line bg-danger-bg p-4">
          <p role="alert" className="font-display text-sm font-bold text-danger-ink">⚠️ {saveError}</p>
        </Card>
      )}

      {!loaded ? (
        <div className="space-y-3" aria-busy="true" aria-label="Loading bank transfers">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-2xl border-2 border-cardline bg-surface-soft" />
          ))}
        </div>
      ) : loadError ? null : days.length === 0 ? (
        <Card className="flex flex-col items-center gap-3 p-10 text-center">
          <Froggy mood={query ? "thinking" : "happy"} size={90} />
          <p className="font-display text-lg font-extrabold text-ink">
            {query ? "No match here" : TABS.find((t) => t.key === tab)!.empty}
          </p>
        </Card>
      ) : (
        days.map((group) => (
          <section key={group.day} aria-label={group.day} className="space-y-2">
            <h2 className="font-display text-sm font-extrabold text-ink">
              {group.day}
              <span className="ml-1 font-bold text-ink-soft">
                · {group.rows.length} order{group.rows.length === 1 ? "" : "s"} ·{" "}
                {money(group.rows.reduce((sum, r) => sum + orderValue(r), 0))}
              </span>
            </h2>
            {group.rows.map((row) => (
              <TransferRow key={row.id} row={row} busy={saving === row.id} onMark={mark} />
            ))}
          </section>
        ))
      )}

      {elsewhere > 0 && (
        <button type="button" onClick={() => setTab("all")} className="font-display text-sm font-extrabold text-sky-dark underline">
          {elsewhere} more match{elsewhere === 1 ? "" : "es"} in the other lists. Show all
        </button>
      )}

      {tab === "paid" && totals.paid.count >= 300 && (
        <p className="text-xs font-bold text-ink-soft">Showing the latest 300 paid orders.</p>
      )}

      {lastMark && (
        <div className="fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-30 mx-auto flex max-w-md items-center justify-between gap-3 rounded-2xl border-2 border-cardline bg-surface px-4 py-3 shadow-2xl lg:bottom-6">
          <p role="status" className="min-w-0 truncate font-display text-sm font-extrabold text-ink">
            {lastMark.row.customer_name}:{" "}
            {lastMark.now === "paid" ? "✅ paid" : lastMark.now === "unpaid" ? "❌ not paid" : "🔎 back to check"}
          </p>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={saving !== null}
              onClick={() => void mark(lastMark.row, lastMark.before, true)}
              className="min-h-11 rounded-xl px-3 font-display text-sm font-extrabold text-sky-dark underline"
            >
              Undo
            </button>
            <button type="button" onClick={() => setLastMark(null)} aria-label="Dismiss" className="min-h-11 min-w-11 rounded-xl font-display text-sm font-extrabold text-ink-soft">
              ✕
            </button>
          </div>
        </div>
      )}
    </main>
  );
}

function TransferRow({
  row,
  busy,
  onMark,
}: {
  row: Row;
  busy: boolean;
  onMark: (row: Row, status: BankPaymentStatus | null) => void;
}) {
  const check = checkOf(row);
  const parcel = PARCEL[row.order_status] ?? PARCEL.pending;
  const items = row.items?.length
    ? row.items.map((i) => (i.qty > 1 ? `${i.qty}× ${i.name}` : i.name)).join(", ")
    : row.item_name;
  // Money held for a parcel that never reached them.
  const refund = check === "paid" && (row.order_status === "returned" || row.order_status === "cancelled");
  const linkBtn =
    "flex min-h-11 flex-1 items-center justify-center rounded-xl border-2 border-cardline bg-surface px-3 font-display text-sm font-extrabold text-ink transition hover:border-frog focus-visible:outline-2 focus-visible:outline-frog";
  return (
    <Card className={`p-4 ${check === "unpaid" ? "!border-flame" : ""}`}>
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link href={`/orders/${row.id}`} className="font-display text-base font-extrabold text-ink hover:text-frog-dark hover:underline">
              {row.customer_name}
            </Link>
            <span className={`rounded-lg px-2 py-0.5 font-display text-[11px] font-extrabold ${parcel.style}`}>{parcel.label}</span>
            {check !== "unchecked" && row.bank_checked_at && (
              <span className={`font-display text-xs font-extrabold ${check === "paid" ? "text-frog-dark" : "text-flame-dark"}`}>
                {check === "paid" ? "✅ Paid" : "❌ Not paid"} · checked {shortDay(row.bank_checked_at)}
              </span>
            )}
          </div>
          <p className="mt-0.5 break-words text-sm font-bold text-ink-soft">
            <span className="font-mono text-ink">{row.tracking_id ?? "No waybill yet"}</span>
            {row.order_no && ` · ${row.order_no}`} · {row.phone_number}
          </p>
          {items && <p className="truncate text-sm font-semibold text-ink-soft">{items}</p>}
          {refund && (
            <p className="mt-1 font-display text-xs font-extrabold text-flame-dark">
              💸 They paid but the parcel was {row.order_status}. Check if you owe a refund.
            </p>
          )}
        </div>
        <p className="font-display text-lg font-extrabold tabular-nums text-ink md:w-28 md:text-right">{money(orderValue(row))}</p>
        <div className="flex flex-col gap-2 md:w-60">
          <div className="flex gap-2">
            {/* New tab, so the list keeps its place while you read the chat. */}
            {row.chat_id && (
              <a href={`/?chat=${encodeURIComponent(row.chat_id)}`} target="_blank" rel="noreferrer" className={linkBtn}>
                💬 Chat
              </a>
            )}
            <a
              href={waHref(row.phone_number)}
              target="_blank"
              rel="noreferrer"
              title="Opens WhatsApp itself — use this to see a photo of the bank slip"
              className={linkBtn}
            >
              WhatsApp
            </a>
          </div>
          <div className="flex gap-2">
            {check !== "paid" && (
              <Button tone="frog" disabled={busy} onClick={() => onMark(row, "paid")} className="min-h-11 flex-1 !px-3 !py-2 !text-sm">
                ✓ Paid
              </Button>
            )}
            {check !== "unpaid" && (
              <Button tone="ghost" disabled={busy} onClick={() => onMark(row, "unpaid")} className="min-h-11 flex-1 !px-3 !py-2 !text-sm">
                ✗ Not paid
              </Button>
            )}
            {check !== "unchecked" && (
              <Button tone="ghost" disabled={busy} onClick={() => onMark(row, null)} title="Put it back in To check" className="min-h-11 flex-1 !px-3 !py-2 !text-sm">
                ↩ Re-check
              </Button>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
