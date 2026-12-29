"use client";

// Batch invoice printing: pick a day or range, get every booked order as printable
// sheets — 8, 4 or 2 per A4, or one per 100×150 / 75×50 mm thermal label — each with the
// business block, customer block, item, COD breakdown and a scannable Code-128 barcode of the courier tracking ID.
// Browser print → save the whole batch as one PDF or send straight to paper.
//
// Data comes from /api/invoices, which reads only the chosen day/range (plus the
// few neighbouring orders needed to spot duplicates), so changing the date is a
// small query instead of the whole Orders feed.

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BusinessSettings, Order, ShippingManifest } from "@/lib/types";
import { splitIntoStacks, unitCount, type InvoiceStack } from "@/lib/invoice-stacks";
import { BANK_PAYMENT_META, bankPaymentOf } from "@/lib/payments";
import { PICKED_INVOICES_KEY, parsePickedIds } from "@/lib/order-list";
import { findDuplicates, type DuplicateCandidate, type DuplicateMatch } from "@/lib/risk";
import { Barcode } from "../components/barcode";
import { CancelOrderDialog } from "../components/cancel-order-dialog";
import { Froggy } from "../components/froggy";
import { Button, Card } from "../components/ui";

const noSubscribe = () => () => {};
const rs = (n: number) => `Rs. ${Math.round(n).toLocaleString("en-LK")}`;

// Local midnight of a YYYY-MM-DD day as an ISO instant, so the server cuts the
// batch on the operator's calendar day, not UTC's.
const localMidnight = (day: string, addDays = 0) => {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + addDays);
  return d.toISOString();
};

// Paper layouts. Each invoice gets one grid cell; globals.css scales its type
// and barcode (--s) to fill that cell, keyed by data-layout.
const LAYOUTS = {
  a4x8: { label: "8 per A4", hint: "Small · ≈ 105×74 mm each", perSheet: 8, paper: "A4", page: "A4", unit: "sheet" },
  a4x4: { label: "4 per A4", hint: "Quarter A4 · ≈ A6", perSheet: 4, paper: "A4", page: "A4", unit: "sheet" },
  a4x2: { label: "2 per A4", hint: "Half A4 · A5", perSheet: 2, paper: "A4", page: "A4", unit: "sheet" },
  // Thermal label rolls (XP-DT426B and similar 4-inch printers), one invoice per label.
  label100x150: { label: "100×150 label", hint: "Thermal roll · big", perSheet: 1, paper: "100×150 mm", page: "100mm 150mm", unit: "label" },
  label75x50: { label: "75×50 label", hint: "Thermal roll · small", perSheet: 1, paper: "75×50 mm", page: "75mm 50mm", unit: "label" },
} as const;
const isLabel = (key: LayoutKey) => key === "label100x150" || key === "label75x50";
// Thermal label printers (the XP-DT426B included) print 203 dots per inch; the
// barcode snaps its bars to that grid on label layouts.
const THERMAL_DPI = 203;
// The phone sign forced to its plain-text form: as a colour emoji it prints as
// grey speckles on a thermal label.
const TEL = "\u260E\uFE0E";
type LayoutKey = keyof typeof LAYOUTS;
const LAYOUT_STORAGE_KEY = "invoice-layout";
const DEFAULT_LAYOUT: LayoutKey = "a4x8";
const layoutListeners = new Set<() => void>();
function readLayout(): LayoutKey {
  try {
    const saved = localStorage.getItem(LAYOUT_STORAGE_KEY);
    // The old 4×6 in layout became the exact 100×150 mm roll size.
    if (saved === "label6x4") return "label100x150";
    // The small roll changed from 100×75 to 75×50 mm.
    if (saved === "label100x75") return "label75x50";
    if (saved && saved in LAYOUTS) return saved as LayoutKey;
  } catch {
    // Storage blocked — fall back to the default.
  }
  return DEFAULT_LAYOUT;
}
function subscribeLayout(cb: () => void) {
  layoutListeners.add(cb);
  return () => void layoutListeners.delete(cb);
}
function saveLayout(key: LayoutKey) {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, key);
  } catch {
    // Can't remember it in this browser; nothing more to do.
  }
  layoutListeners.forEach((cb) => cb());
}

type RelatedOrder = DuplicateCandidate & Pick<Order, "order_no" | "customer_name" | "total_cod">;

function describeMatch(m: DuplicateMatch<RelatedOrder>, inBatch: boolean): string {
  const ref = m.order.order_no || m.order.customer_name;
  const when = m.hoursApart < 1 ? "<1h apart" : `${Math.round(m.hoursApart)}h apart`;
  const where = inBatch ? "also in this batch" : m.order.order_status === "pending" ? "still pending" : `already ${m.order.order_status}`;
  return `${ref} · ${m.sameItem ? "same item" : "different item"} · ${when} · ${where}`;
}

// "unprinted": every booked order whose invoice hasn't been printed yet,
// whatever day it was dispatched — the default, so leftovers from yesterday's
// half-printed batch are simply waiting here.
// "history": every batch sent to the printer, grouped by when, so a lost or
// spoiled batch can be reprinted — and one nobody confirmed can still be marked
// printed.
// "picked": exactly the orders ticked on the Orders page (/invoices?picked=1).
type DateFilterMode = "unprinted" | "single" | "range" | "all" | "history" | "picked";

// The hand-over from the Orders page. Only read when the link asks for it, so
// opening /invoices the normal way never picks up an old selection.
function readPicked(): string | null {
  try {
    if (new URLSearchParams(window.location.search).get("picked") !== "1") return null;
    return sessionStorage.getItem(PICKED_INVOICES_KEY);
  } catch {
    return null;
  }
}
function parsePicked(raw: string | null): string[] | null {
  try {
    return raw ? parsePickedIds(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

const printedLabel = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// Went to the printer, but nobody said whether the paper came out.
const isUnconfirmed = (o: Order) => Boolean(o.invoice_sent_at && !o.invoice_printed_at);

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export default function InvoicesPage() {
  const today = useMemo(() => new Date().toLocaleDateString("en-CA"), []);
  const [orders, setOrders] = useState<Order[]>([]);
  const [manifests, setManifests] = useState<ShippingManifest[]>([]);
  const [related, setRelated] = useState<RelatedOrder[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Narrow the include/exclude list to one kind of flagged invoice.
  const [listOnly, setListOnly] = useState<"duplicates" | "multi" | null>(null);
  const [cancelTarget, setCancelTarget] = useState<Order | null>(null);
  // After the print dialog closes: which orders just went to the printer,
  // waiting for the operator to confirm they actually came out.
  const [printCheck, setPrintCheck] = useState<string[] | null>(null);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  // "It stopped partway" in the print check: the label number typed in, or
  // null while that option is closed.
  const [stopAt, setStopAt] = useState<string | null>(null);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const pickedRaw = useSyncExternalStore(noSubscribe, readPicked, () => null);
  const pickedIds = useMemo(() => parsePicked(pickedRaw), [pickedRaw]);
  // Until a tab is chosen: the hand-picked orders if there are any, else the
  // ones not printed yet.
  const [chosenMode, setFilterMode] = useState<DateFilterMode | null>(null);
  const filterMode: DateFilterMode = chosenMode ?? (pickedIds ? "picked" : "unprinted");
  const [date, setDate] = useState(today);
  const [rangeFrom, setRangeFrom] = useState(today);
  const [rangeTo, setRangeTo] = useState(today);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [loaded, setLoaded] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  // Paper layout is a per-device choice (it follows the printer plugged in),
  // so it lives in this browser; the server render uses the default.
  const layoutKey = useSyncExternalStore(subscribeLayout, readLayout, () => DEFAULT_LAYOUT);
  const layout = LAYOUTS[layoutKey];
  const previewRef = useRef<HTMLDivElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);

  const rangeIsValid = Boolean(rangeFrom && rangeTo && rangeFrom <= rangeTo);

  // Business details print on every invoice — read once, not per date change.
  useEffect(() => {
    let live = true;
    fetch("/api/settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => live && data && setSettings(data.settings))
      .catch(() => null);
    return () => {
      live = false;
    };
  }, []);

  // The batch window the server should read; null = the latest dispatches.
  const batchQuery = useMemo(() => {
    if (filterMode === "unprinted") return "unprinted=1";
    if (filterMode === "history") return "printed=1";
    if (filterMode === "all") return "";
    if (filterMode === "picked") return "picked";
    if (filterMode === "single") {
      if (!date) return null;
      return `from=${encodeURIComponent(localMidnight(date))}&to=${encodeURIComponent(localMidnight(date, 1))}`;
    }
    if (!rangeIsValid) return null;
    return `from=${encodeURIComponent(localMidnight(rangeFrom))}&to=${encodeURIComponent(localMidnight(rangeTo, 1))}`;
  }, [filterMode, date, rangeFrom, rangeTo, rangeIsValid]);

  useEffect(() => {
    if (batchQuery === null) return;
    const ctrl = new AbortController();
    // Debounced so scrubbing through dates in the picker is one read, not ten.
    const timer = window.setTimeout(async () => {
      try {
        const res =
          batchQuery === "picked"
            ? await fetch("/api/invoices", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ids: pickedIds }),
                signal: ctrl.signal,
              })
            : await fetch(`/api/invoices${batchQuery ? `?${batchQuery}` : ""}`, { signal: ctrl.signal });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Invoices could not be loaded");
        setOrders(data.orders);
        setManifests(data.manifests);
        setRelated(data.related);
        // Already-printed invoices start unticked, so a date batch defaults to
        // only what still needs printing; tick one to reprint it. So do ones
        // sent to the printer but never confirmed, or a forgotten "Yes" would
        // print them twice. In print history that is everything. Orders picked by
        // hand all start ticked: choosing them was the decision, and the list
        // marks the ones already printed.
        setExcluded(
          batchQuery === "picked"
            ? new Set()
            : new Set((data.orders as Order[]).filter((o) => o.invoice_printed_at || o.invoice_sent_at).map((o) => o.id))
        );
        setLoadError(null);
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : "Invoices could not be loaded");
      } finally {
        if (!ctrl.signal.aborted) setLoaded(true);
      }
    }, 250);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [batchQuery, pickedIds]);

  useEffect(() => {
    if (!previewOpen) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    previewCloseRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPreviewOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = previewRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
      previousFocus?.focus();
    };
  }, [previewOpen]);

  const manifestByOrder = useMemo(() => {
    const map = new Map<string, ShippingManifest>();
    for (const m of manifests) map.set(m.order_id, m);
    return map;
  }, [manifests]);

  // Printable = has a tracking ID (was actually handed to the courier) and was
  // not cancelled afterwards. The server already cut the batch to the dates.
  const eligible = useMemo(
    () =>
      batchQuery === null
        ? []
        : orders
            .filter((o) => manifestByOrder.has(o.id) && o.order_status !== "cancelled")
            .filter((o) => filterMode !== "unprinted" || !o.invoice_printed_at)
            .filter((o) => filterMode !== "history" || o.invoice_printed_at || o.invoice_sent_at)
            .sort((a, b) =>
              filterMode === "history"
                ? (b.invoice_printed_at ?? b.invoice_sent_at ?? "").localeCompare(
                    a.invoice_printed_at ?? a.invoice_sent_at ?? ""
                  ) ||
                  a.created_at.localeCompare(b.created_at)
                : a.created_at.localeCompare(b.created_at)
            ),
    [orders, manifestByOrder, batchQuery, filterMode]
  );
  const printedInBatch = eligible.filter((o) => o.invoice_printed_at).length;
  const unconfirmedInBatch = eligible.filter(isUnconfirmed).length;
  const pickedAgain = eligible.filter((o) => o.invoice_printed_at || o.invoice_sent_at);
  const cancelledInBatch = batchQuery === null ? 0 : orders.filter((o) => o.order_status === "cancelled").length;

  // Possible duplicates: same customer phone, another live order within 72h —
  // checked against this batch and the neighbouring orders the server sent.
  const duplicates = useMemo(() => {
    const candidates: RelatedOrder[] = [...eligible, ...related];
    const map = new Map<string, DuplicateMatch<RelatedOrder>[]>();
    for (const o of eligible) {
      const matches = findDuplicates(candidates, o);
      if (matches.length) map.set(o.id, matches);
    }
    return map;
  }, [eligible, related]);
  const eligibleIds = useMemo(() => new Set(eligible.map((o) => o.id)), [eligible]);

  // Within each duplicate cluster in this batch, every order after the first.
  const laterDuplicates = useMemo(
    () =>
      eligible.filter((o) =>
        (duplicates.get(o.id) ?? []).some(
          (m) => eligibleIds.has(m.order.id) && m.order.created_at < o.created_at
        )
      ),
    [eligible, duplicates, eligibleIds]
  );

  // Invoices carrying more than one unit (2× of one item, or several items),
  // flagged so the packer knows before the batch is printed.
  const multiUnit = useMemo(() => {
    const map = new Map<string, number>();
    for (const o of eligible) {
      const units = unitCount(o);
      if (units > 1) map.set(o.id, units);
    }
    return map;
  }, [eligible]);
  const multiSelected = eligible.filter((o) => multiUnit.has(o.id) && !excluded.has(o.id)).length;
  const multiUnitTotal = [...multiUnit.values()].reduce((a, b) => a + b, 0);

  const listed =
    listOnly === "duplicates"
      ? eligible.filter((o) => duplicates.has(o.id))
      : listOnly === "multi"
        ? eligible.filter((o) => multiUnit.has(o.id))
        : eligible;
  // The list mirrors the paper: one group per stack. Print history groups by
  // print run instead: the whole batch is stamped with the same instant, so
  // equal stamps = one batch of paper.
  const listGroups = useMemo(() => {
    type ListGroup = { key: string; at: string | null; unconfirmed: boolean; title: string | null; orders: Order[] };
    if (filterMode !== "history") {
      return splitIntoStacks(listed).map(
        (stack): ListGroup => ({
          key: stack.key,
          at: null,
          unconfirmed: false,
          title: `${stack.emoji} ${stack.label}`,
          orders: stack.orders,
        })
      );
    }
    const groups: ListGroup[] = [];
    for (const o of listed) {
      const unconfirmed = isUnconfirmed(o);
      const at = o.invoice_printed_at ?? o.invoice_sent_at ?? null;
      const key = `${unconfirmed ? "sent" : "printed"}:${at}`;
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.orders.push(o);
      else groups.push({ key, at, unconfirmed, title: null, orders: [o] });
    }
    return groups;
  }, [filterMode, listed]);
  const selected = useMemo(() => eligible.filter((o) => !excluded.has(o.id)), [eligible, excluded]);
  // Every stack starts on a fresh sheet, so zero parcels, multi-quantity
  // parcels and the rest never share a page.
  const stacks = useMemo(() => splitIntoStacks(eligible), [eligible]);
  const sheets = useMemo(
    () =>
      splitIntoStacks(selected).flatMap((stack) =>
        chunk(stack.orders, layout.perSheet).map((orders, i, all) => ({
          orders,
          // On-screen heading above the first sheet of each stack.
          heading:
            i === 0
              ? `${stack.emoji} ${stack.label} · ${stack.orders.length} · ${all.length} ${layout.unit}${all.length === 1 ? "" : "s"}`
              : null,
        }))
      ),
    [selected, layout.perSheet, layout.unit]
  );
  // Invoices in the order they come out of the printer, numbered 1…N on paper
  // so a batch that stops partway can carry on from the first missing one.
  const printOrder = useMemo(() => sheets.flatMap((sheet) => sheet.orders), [sheets]);
  const labelNo = useMemo(() => new Map(printOrder.map((o, i) => [o.id, i + 1])), [printOrder]);
  // The one stack currently ticked on its own, if any.
  const onlyStack: InvoiceStack | null = useMemo(() => {
    const ticked = splitIntoStacks(selected);
    return ticked.length === 1 && stacks.length > 1 ? ticked[0].key : null;
  }, [selected, stacks]);
  const sheetWord = (n: number) => `${layout.unit}${n === 1 ? "" : "s"}`;

  const excludeLaterDuplicates = () =>
    setExcluded((prev) => {
      const next = new Set(prev);
      for (const o of laterDuplicates) next.add(o.id);
      return next;
    });

  // The whole unconfirmed run, even when the list is narrowed to flagged ones.
  const unconfirmedBatch = (sentAt: string | null) =>
    eligible.filter((o) => isUnconfirmed(o) && o.invoice_sent_at === sentAt).map((o) => o.id);

  // Tick exactly this print run (and nothing else) for a reprint.
  const selectOnly = (ids: string[]) => {
    const keep = new Set(ids);
    setExcluded(new Set(eligible.filter((o) => !keep.has(o.id)).map((o) => o.id)));
  };

  // What is ticked when a batch opens: everything that never went to the printer.
  const isFresh = (o: Order) => !o.invoice_printed_at && !o.invoice_sent_at;

  // Tick one stack (or the whole batch) to print. Invoices that already went to the printer
  // stay unticked, unless there is nothing else left.
  const selectStack = (stack: { orders: Order[] }) => {
    const fresh = stack.orders.filter(isFresh);
    selectOnly((fresh.length ? fresh : stack.orders).map((o) => o.id));
  };

  const toggle = (id: string) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Record (or undo) "printed" for these orders, then patch them locally — the
  // batch is not re-read. Printed ones drop out of "Not printed yet" and are
  // unticked in a date batch.
  const saveMarks = async (ids: string[], printed: boolean) => {
    if (ids.length === 0) return;
    const res = await fetch("/api/invoices/printed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, printed }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not save the print status");
    const stamps = new Map(
      (data.updated as Array<Pick<Order, "id" | "invoice_printed_at" | "invoice_sent_at">>).map((u) => [u.id, u])
    );
    setOrders((prev) => prev.map((o) => (stamps.has(o.id) ? { ...o, ...stamps.get(o.id) } : o)));
    setExcluded((prev) => {
      const next = new Set(prev);
      for (const id of stamps.keys()) {
        if (printed) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };
  const markPrinted = async (ids: string[], printed: boolean) => {
    if (ids.length === 0) return;
    setMarking(true);
    setMarkError(null);
    try {
      await saveMarks(ids, printed);
      setPrintCheck(null);
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : "Could not save the print status");
    } finally {
      setMarking(false);
    }
  };

  // The printer stopped partway: labels before #firstMissing came out and are
  // marked printed; the rest go back to "not sent" and stay ticked, so the next
  // Print carries on from there (numbered from 1 again).
  const resumeFrom = async (batch: string[], firstMissing: number) => {
    setMarking(true);
    setMarkError(null);
    try {
      // Let the "sent" stamp land first, or it could re-stamp the rest after
      // they were cleared.
      await sentRef.current;
      await saveMarks(batch.slice(0, firstMissing - 1), true);
      await saveMarks(batch.slice(firstMissing - 1), false);
      setPrintCheck(null);
      setStopAt(null);
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : "Could not save the print status");
    } finally {
      setMarking(false);
    }
  };

  // Save the batch to print history as soon as it goes to the printer, so it can
  // still be marked printed later if the question below goes unanswered.
  const recordSent = async (ids: string[]) => {
    try {
      const res = await fetch("/api/invoices/printed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, sent: true }),
        keepalive: true, // survives closing the tab right after printing
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      // Only the sent stamp: "Yes, mark printed" may already have been saved.
      const sentAt = new Map(
        (data.updated as Array<Pick<Order, "id" | "invoice_sent_at">>).map((u) => [u.id, u.invoice_sent_at])
      );
      setOrders((prev) => prev.map((o) => (sentAt.has(o.id) ? { ...o, invoice_sent_at: sentAt.get(o.id) } : o)));
    } catch {
      setMarkError("This batch could not be saved to Print history. Mark it printed now so it isn't printed twice.");
    }
  };

  // Snapshot the batch when printing starts (button or Ctrl+P) and ask once the
  // dialog closes — the browser can't tell us whether paper actually came out.
  // A reprint from history is already recorded, and re-stamping would break its
  // print run apart — so history never asks.
  // In paper order, so "stopped at label 34" maps to the right invoices.
  const selectedIdsRef = useRef<string[]>([]);
  const sentRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    selectedIdsRef.current = filterMode === "history" ? [] : printOrder.map((o) => o.id);
  }, [printOrder, filterMode]);
  useEffect(() => {
    let snapshot: string[] = [];
    const onBefore = () => {
      snapshot = selectedIdsRef.current;
    };
    const onAfter = () => {
      if (!snapshot.length) return;
      setMarkError(null);
      setStopAt(null);
      setPrintCheck(snapshot);
      sentRef.current = recordSent(snapshot);
    };
    window.addEventListener("beforeprint", onBefore);
    window.addEventListener("afterprint", onAfter);
    return () => {
      window.removeEventListener("beforeprint", onBefore);
      window.removeEventListener("afterprint", onAfter);
    };
  }, []);

  const missingProfile =
    settings && !settings.business_name && !settings.business_address ? true : false;

  // The browser's "Save as PDF" names the file after document.title, so build the
  // name the operator would otherwise type by hand: business, dates, batch size.
  const printFileName = useMemo(() => {
    const brand = settings?.business_name?.trim() || "Invoices";
    const span =
      filterMode === "unprinted" || filterMode === "picked"
        ? today
        : filterMode === "history"
        ? `reprint ${today}`
        : filterMode === "all"
        ? "all dates"
        : filterMode === "single"
          ? date
          : rangeFrom === rangeTo
            ? rangeFrom
            : `${rangeFrom} to ${rangeTo}`;
    const count = `${selected.length} invoice${selected.length === 1 ? "" : "s"}`;
    // Windows and macOS both reject these in filenames; the browser would
    // silently mangle them into something worse than a dash.
    return `${brand} ${span} (${count})`.replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim();
  }, [settings, filterMode, today, date, rangeFrom, rangeTo, selected.length]);

  // Swapped in around the print itself — on beforeprint rather than only in the
  // button handler, so Ctrl+P gets the same filename — and put back afterwards.
  useEffect(() => {
    const appTitle = document.title;
    const stamp = () => {
      document.title = printFileName;
    };
    const restore = () => {
      document.title = appTitle;
    };
    window.addEventListener("beforeprint", stamp);
    window.addEventListener("afterprint", restore);
    return () => {
      window.removeEventListener("beforeprint", stamp);
      window.removeEventListener("afterprint", restore);
      restore();
    };
  }, [printFileName]);

  return (
    <div className="min-h-full">
      {/* ── Controls (hidden in print) ─────────────────────────────── */}
      <div className="print-hide mx-auto max-w-5xl space-y-4 p-4 sm:p-6">
        <div className="flex items-center gap-3">
          <Froggy mood={selected.length > 0 ? "happy" : "idle"} size={56} />
          <div>
            <h1 className="font-display text-2xl font-extrabold text-ink">Invoice printer</h1>
            <p className="font-display text-sm font-bold text-ink-soft">
              {layout.perSheet === 1 ? `One invoice per ${layout.paper} label` : `${layout.perSheet} invoices per A4 sheet`} · print or save the selected batch as one PDF
            </p>
          </div>
        </div>

        {missingProfile && (
          <Card className="!border-flame bg-flame-tint p-4">
            <p className="font-display text-sm font-bold text-ink">
              🏪 Your business name &amp; address are empty — they print on every invoice. Fill
              them in on the <a href="/analytics#setup/profile" className="text-flame-dark underline">Quest page settings</a>.
            </p>
          </Card>
        )}

        {!loaded && (
          <Card className="flex items-center gap-3 p-4" aria-busy="true">
            <Froggy mood="thinking" size={48} />
            <div>
              <p className="font-display text-base font-extrabold text-ink">Finding printable shipments…</p>
              <p className="text-sm font-semibold text-ink-soft">Checking orders and courier tracking IDs.</p>
            </div>
          </Card>
        )}

        <Card className="flex min-w-0 flex-col items-stretch gap-4 p-4 sm:flex-row sm:flex-wrap sm:items-end">
          <fieldset className="min-w-0 space-y-3">
            <legend className="font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
              Which invoices
            </legend>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {([
                ...(pickedIds ? ([["picked", `Picked orders (${pickedIds.length})`]] as const) : []),
                ["unprinted", "Not printed yet"],
                ["single", "Single day"],
                ["range", "Date range"],
                ["all", "All days"],
                ["history", "🕘 Print history"],
              ] as const).map(([mode, label]) => (
                <label
                  key={mode}
                  className={`flex min-h-11 cursor-pointer items-center justify-center rounded-xl border-2 px-2 py-2 text-center font-display text-sm font-extrabold leading-tight transition-colors focus-within:ring-2 focus-within:ring-frog focus-within:ring-offset-2 sm:px-3 ${
                    filterMode === mode
                      ? "border-frog bg-pond text-ink"
                      : "border-cardline bg-cream/60 text-ink-soft hover:border-frog/60"
                  }`}
                >
                  <input
                    type="radio"
                    name="invoice-date-filter"
                    value={mode}
                    checked={filterMode === mode}
                    onChange={() => setFilterMode(mode)}
                    className="sr-only"
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          {filterMode === "single" && (
            <label className="flex flex-col gap-1 font-display text-sm font-bold text-ink-soft sm:block">
              Day
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 font-display text-base font-bold text-ink outline-none focus:border-frog sm:ml-2 sm:w-auto sm:text-sm"
              />
            </label>
          )}

          {filterMode === "range" && (
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:flex sm:flex-wrap sm:items-start">
              <label className="flex flex-col gap-1 font-display text-sm font-bold text-ink-soft sm:block">
                From
                <input
                  type="date"
                  value={rangeFrom}
                  max={rangeTo || undefined}
                  aria-describedby={!rangeIsValid ? "invoice-range-error" : undefined}
                  aria-invalid={!rangeIsValid}
                  onChange={(e) => setRangeFrom(e.target.value)}
                  className="min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 font-display text-base font-bold text-ink outline-none focus:border-frog sm:ml-2 sm:w-auto sm:text-sm"
                />
              </label>
              <label className="flex flex-col gap-1 font-display text-sm font-bold text-ink-soft sm:block">
                To
                <input
                  type="date"
                  value={rangeTo}
                  min={rangeFrom || undefined}
                  aria-describedby={!rangeIsValid ? "invoice-range-error" : undefined}
                  aria-invalid={!rangeIsValid}
                  onChange={(e) => setRangeTo(e.target.value)}
                  className="min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 font-display text-base font-bold text-ink outline-none focus:border-frog sm:ml-2 sm:w-auto sm:text-sm"
                />
              </label>
              {!rangeIsValid && (
                <p id="invoice-range-error" role="alert" className="basis-full font-display text-xs font-extrabold text-flame-dark">
                  Choose a From date on or before the To date.
                </p>
              )}
            </div>
          )}

          <fieldset className="min-w-0 space-y-3">
            <legend className="font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
              Paper size
            </legend>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {(Object.keys(LAYOUTS) as LayoutKey[]).map((key) => (
                <label
                  key={key}
                  className={`flex min-h-11 cursor-pointer flex-col items-center justify-center rounded-xl border-2 px-2 py-1.5 text-center leading-tight transition-colors focus-within:ring-2 focus-within:ring-frog focus-within:ring-offset-2 sm:px-3 ${
                    layoutKey === key
                      ? "border-frog bg-pond text-ink"
                      : "border-cardline bg-cream/60 text-ink-soft hover:border-frog/60"
                  }`}
                >
                  <input
                    type="radio"
                    name="invoice-layout"
                    value={key}
                    checked={layoutKey === key}
                    onChange={() => saveLayout(key)}
                    className="sr-only"
                  />
                  <span className="font-display text-sm font-extrabold">{LAYOUTS[key].label}</span>
                  <span className="text-xs font-semibold opacity-80">{LAYOUTS[key].hint}</span>
                </label>
              ))}
            </div>
            {isLabel(layoutKey) && (
              <>
                <p className="max-w-md text-xs font-semibold text-ink-soft">
                  For the thermal label printer: in the print dialog pick the label printer, paper size {layout.paper}, margins none, scale 100%.
                </p>
                <OneClickPrintGuide paper={layout.paper} />
              </>
            )}
          </fieldset>

          <span className="rounded-xl bg-pond/70 px-3 py-2 font-display text-sm font-bold text-ink sm:bg-transparent sm:px-0 sm:py-0">
            {selected.length} of {eligible.length} shipments selected · {sheets.length} {sheetWord(sheets.length)}
            {(filterMode === "all" || filterMode === "history") && orders.length >= 300 && " · latest 300 only"}
            {printedInBatch > 0 && filterMode !== "history" && ` · ${printedInBatch} already printed`}
          </span>
          <div className="grid grid-cols-2 gap-2 sm:ml-auto sm:flex">
            <Button tone="sky" className="sm:hidden" disabled={selected.length === 0} onClick={() => setPreviewOpen(true)}>
              👀 Preview
            </Button>
            <Button tone="frog" disabled={selected.length === 0} onClick={() => window.print()}>
              🖨️ <span className="sm:hidden">Print</span><span className="hidden sm:inline">Print / Save PDF</span>
            </Button>
            {filterMode !== "history" && (
              <Button
                tone="ghost"
                className="col-span-2 !text-sm sm:col-span-1"
                disabled={selected.length === 0 || marking}
                onClick={() => void markPrinted(selected.map((o) => o.id), true)}
                title="Already printed these some other way? Record them without printing again."
              >
                ✓ Mark selected as printed
              </Button>
            )}
          </div>
          {selected.length > 0 && (
            <p className="mt-2 text-xs font-semibold text-ink-soft">
              Saves as <span className="font-mono text-ink">{printFileName}.pdf</span> — no renaming needed.
            </p>
          )}
        </Card>

        {loaded && eligible.length === 0 && (
          <Card className="flex flex-col items-center gap-3 p-10 text-center">
            <Froggy mood="sleepy" size={90} />
            <p className="font-display text-lg font-extrabold text-ink">
              {filterMode === "unprinted"
                ? "Everything is printed 🎉"
                : filterMode === "history"
                ? "Nothing printed yet"
                : filterMode === "all"
                ? "No shipped orders yet"
                : filterMode === "picked"
                ? "None of the picked orders can be printed"
                : filterMode === "range"
                  ? rangeIsValid
                    ? "No shipped orders in this date range"
                    : "This date range is invalid"
                  : "No shipped orders on this day"}
            </p>
            <p className="font-display text-sm font-bold text-ink-soft">
              {filterMode === "unprinted"
                ? "New dispatches show up here until you confirm their invoices printed."
                : filterMode === "history"
                ? "Every batch you print shows up here, so you can mark it printed or reprint it."
                : "Invoices appear here once orders are dispatched with a tracking ID."}
            </p>
          </Card>
        )}

        {(loadError || markError) && (
          <Card className="!border-flame bg-flame-tint p-4">
            <p role="alert" className="font-display text-sm font-bold text-flame-dark">⚠️ {loadError || markError}</p>
          </Card>
        )}

        {filterMode === "picked" && loaded && !loadError && (
          <Card className={`p-4 ${pickedAgain.length > 0 ? "!border-flame bg-flame-tint" : ""}`}>
            <p className="font-display text-base font-extrabold text-ink">
              🏷️ {eligible.length} order{eligible.length === 1 ? "" : "s"} picked on the Orders page
              {pickedIds && pickedIds.length > eligible.length &&
                ` · ${pickedIds.length - eligible.length} left out (cancelled, archived or no waybill)`}
            </p>
            {pickedAgain.length > 0 && (
              <>
                <p className="mt-1 text-sm font-semibold text-ink">
                  {pickedAgain.length} of them already went to the printer. They are marked below and ticked, so they
                  would print again.
                </p>
                <Button
                  tone="ghost"
                  className="mt-3 !px-3 !py-2 !text-sm"
                  onClick={() => setExcluded((prev) => new Set([...prev, ...pickedAgain.map((o) => o.id)]))}
                >
                  Untick those {pickedAgain.length}
                </Button>
              </>
            )}
          </Card>
        )}

        {filterMode !== "history" && unconfirmedInBatch > 0 && !printCheck && (
          <Card className="!border-flame bg-flame-tint p-4">
            <p className="font-display text-base font-extrabold text-flame-dark">
              🖨️ {unconfirmedInBatch} invoice{unconfirmedInBatch === 1 ? " was" : "s were"} sent to the printer but never marked printed
            </p>
            <p className="mt-1 text-sm font-semibold text-ink">
              Check before printing {unconfirmedInBatch === 1 ? "it" : "them"} again. Print history lets you mark the whole batch at once.
            </p>
            <Button tone="ghost" onClick={() => setFilterMode("history")} className="mt-3 !px-3 !py-2 !text-sm">
              🕘 Open Print history
            </Button>
          </Card>
        )}

        {duplicates.size > 0 && (
          <Card className="!border-flame bg-flame-tint p-4">
            <p className="font-display text-base font-extrabold text-flame-dark">
              ⚠️ {duplicates.size} possible duplicate{duplicates.size === 1 ? "" : "s"} in this batch
            </p>
            <p className="mt-1 text-sm font-semibold text-ink">
              Same customer phone with another live order within 72 hours. Check them before printing —
              cancel the extra one, or just leave it out of this batch.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                tone={listOnly === "duplicates" ? "flame" : "ghost"}
                onClick={() => setListOnly((v) => (v === "duplicates" ? null : "duplicates"))}
                className="!px-3 !py-2 !text-sm"
              >
                {listOnly === "duplicates" ? "Show all shipments" : "🔍 Show only duplicates"}
              </Button>
              {laterDuplicates.length > 0 && (
                <Button tone="ghost" onClick={excludeLaterDuplicates} className="!px-3 !py-2 !text-sm">
                  Leave out {laterDuplicates.length} repeat{laterDuplicates.length === 1 ? "" : "s"} (keep the first)
                </Button>
              )}
            </div>
          </Card>
        )}

        {multiUnit.size > 0 && (
          <Card className="!border-sky bg-sky-tint p-4">
            <p className="font-display text-base font-extrabold text-sky-dark">
              📦 {multiUnit.size} invoice{multiUnit.size === 1 ? "" : "s"} with more than 1 quantity
            </p>
            <p className="mt-1 text-sm font-semibold text-ink">
              {multiUnitTotal} units across them
              {multiSelected !== multiUnit.size && ` · ${multiSelected} of ${multiUnit.size} selected to print`}
              . Highlighted in blue below and in the preview — pack these with care.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                tone={listOnly === "multi" ? "sky" : "ghost"}
                onClick={() => setListOnly((v) => (v === "multi" ? null : "multi"))}
                className="!px-3 !py-2 !text-sm"
              >
                {listOnly === "multi" ? "Show all shipments" : "🔍 Show only these"}
              </Button>
            </div>
          </Card>
        )}

        {filterMode !== "history" && stacks.length > 1 && (
          <Card className="p-4">
            <p className="font-display text-base font-extrabold text-ink">🗂️ Print one kind at a time</p>
            <p className="mt-1 text-sm font-semibold text-ink-soft">
              Each kind starts on its own {layout.unit}, even when you print everything together.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                tone={onlyStack === null && selected.length > 0 ? "frog" : "ghost"}
                aria-pressed={onlyStack === null && selected.length > 0}
                onClick={() => selectStack({ orders: eligible })}
                className="!px-3 !py-2 !text-sm"
              >
                Everything
              </Button>
              {stacks.map((stack) => (
                <Button
                  key={stack.key}
                  tone={onlyStack === stack.key ? "frog" : "ghost"}
                  aria-pressed={onlyStack === stack.key}
                  onClick={() => selectStack(stack)}
                  className="!px-3 !py-2 !text-sm"
                >
                  {stack.emoji} {stack.short} · {stack.orders.length}
                </Button>
              ))}
            </div>
          </Card>
        )}

        {eligible.length > 0 && (
          <Card className="p-4">
            <p className="mb-2 font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">
              {filterMode === "history" ? "Pick invoices to reprint" : "Include / exclude"}
              {cancelledInBatch > 0 && (
                <span className="ml-2 normal-case tracking-normal">
                  · {cancelledInBatch} cancelled shipment{cancelledInBatch === 1 ? "" : "s"} hidden
                </span>
              )}
            </p>
            {listGroups.map((group) => (
            <div key={group.key} className="mt-3 first-of-type:mt-0">
            {group.title && (
              <h2 className="mb-2 border-t-2 border-cardline pt-3 font-display text-sm font-extrabold text-ink">
                {group.title}
                <span className="ml-1 font-bold text-ink-soft">
                  · {group.orders.length} invoice{group.orders.length === 1 ? "" : "s"}
                </span>
              </h2>
            )}
            {group.at && (
              <div className="mb-2 flex flex-wrap items-center gap-2 border-t-2 border-cardline pt-3">
                <p className="font-display text-sm font-extrabold text-ink">
                  🖨️ {group.unconfirmed ? "Sent to printer" : "Printed"} {printedLabel(group.at)}
                  <span className="ml-1 font-bold text-ink-soft">
                    · {group.orders.length} invoice{group.orders.length === 1 ? "" : "s"}
                  </span>
                  {group.unconfirmed && <span className="ml-1 text-flame-dark">· not marked printed</span>}
                </p>
                <div className="flex flex-wrap gap-2 sm:ml-auto">
                  {group.unconfirmed && (
                    <>
                      <Button
                        tone="frog"
                        className="!px-3 !py-1.5 !text-xs"
                        disabled={marking}
                        onClick={() => void markPrinted(unconfirmedBatch(group.at), true)}
                      >
                        ✓ Mark printed
                      </Button>
                      <Button
                        tone="ghost"
                        className="!px-3 !py-1.5 !text-xs"
                        disabled={marking}
                        onClick={() => void markPrinted(unconfirmedBatch(group.at), false)}
                        title="Nothing came out? Remove it from the history; the invoices stay in “Not printed yet”."
                      >
                        Didn’t print
                      </Button>
                    </>
                  )}
                  <Button
                    tone="ghost"
                    className="!px-3 !py-1.5 !text-xs"
                    onClick={() => selectOnly(group.orders.map((o) => o.id))}
                  >
                    Select this batch
                  </Button>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {group.orders.map((o) => {
                const dups = duplicates.get(o.id);
                const manifest = manifestByOrder.get(o.id);
                const units = multiUnit.get(o.id);
                const bank = bankPaymentOf(o);
                return (
                  <div
                    key={o.id}
                    className={`flex min-h-14 items-start gap-3 rounded-xl border-2 px-3 py-2 font-display text-sm font-bold text-ink transition ${
                      dups
                        ? "border-flame bg-flame-tint/60"
                        : units
                          ? "border-sky bg-sky-tint"
                          : "border-transparent bg-cream/50 hover:border-frog/40 hover:bg-pond/50"
                    }`}
                  >
                    <input
                      id={`inv-${o.id}`}
                      type="checkbox"
                      checked={!excluded.has(o.id)}
                      onChange={() => toggle(o.id)}
                      className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-frog)]"
                    />
                    <label htmlFor={`inv-${o.id}`} className="min-w-0 flex-1 cursor-pointer">
                      <span className="block text-base text-ink">
                        {o.customer_name}
                        {o.order_no && <span className="ml-1 font-mono text-xs text-ink-soft">{o.order_no}</span>}
                        {units && (
                          <span className="ml-2 inline-block rounded-full bg-sky px-2 py-0.5 align-middle font-display text-xs font-extrabold text-on-bright">
                            📦 {units} units
                          </span>
                        )}
                      </span>
                      {units && o.items && (
                        <span className="block break-words text-xs font-extrabold text-sky-dark">
                          {o.items.map((item) => `${item.qty}× ${item.name}`).join(" · ")}
                        </span>
                      )}
                      <span className="block break-words text-sm text-ink-soft">
                        {o.district} · {rs(o.total_cod)} · {manifest?.tracking_id}
                      </span>
                      {bank && (
                        <span className={`mt-1 block text-xs font-extrabold ${bank === "unpaid" ? "text-flame-dark" : "text-ink-soft"}`}>
                          🏦 Bank transfer · {BANK_PAYMENT_META[bank].label}
                        </span>
                      )}
                      {o.invoice_printed_at && (
                        <span className="mt-1 block text-xs font-extrabold text-frog-dark">
                          ✅ Printed {printedLabel(o.invoice_printed_at)}
                        </span>
                      )}
                      {isUnconfirmed(o) && (
                        <span className="mt-1 block text-xs font-extrabold text-flame-dark">
                          🖨️ Sent to printer {printedLabel(o.invoice_sent_at!)} · not marked printed
                        </span>
                      )}
                      {dups && (
                        <span className="mt-1 block text-xs font-extrabold text-flame-dark">
                          ⚠️ Possible duplicate of {describeMatch(dups[0], eligibleIds.has(dups[0].order.id))}
                          {dups.length > 1 ? ` (+${dups.length - 1} more)` : ""}
                        </span>
                      )}
                    </label>
                    <div className="flex shrink-0 flex-col items-end">
                      <button
                        type="button"
                        onClick={() => setCancelTarget(o)}
                        aria-label={`Cancel order for ${o.customer_name}`}
                        title="Customer called it off before pickup — cancel and put the stock back"
                        className="min-h-11 rounded-xl px-2 font-display text-xs font-extrabold text-flame-dark transition hover:bg-flame-tint"
                      >
                        🚫 Cancel
                      </button>
                      {o.invoice_printed_at && (
                        <button
                          type="button"
                          disabled={marking}
                          onClick={() => void markPrinted([o.id], false)}
                          aria-label={`Mark invoice for ${o.customer_name} as not printed`}
                          title="Lost or spoiled? Put it back in “Not printed yet”."
                          className="min-h-11 rounded-xl px-2 font-display text-xs font-extrabold text-ink-soft transition hover:bg-pond"
                        >
                          ↩ Not printed
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            </div>
            ))}
          </Card>
        )}

        {selected.length > 0 && (
          <p className="font-display text-sm font-bold text-ink-soft sm:text-xs">
            <span className="sm:hidden">Tap Preview to inspect the exact {layout.paper} output before printing.</span>
            <span className="hidden sm:inline">👇 Print preview below — exactly what comes out of the printer.</span>
          </p>
        )}
      </div>

      {/* ── Sheets (the only thing that prints) ────────────────────── */}
      {/* The page size follows the chosen layout; globals.css sets margin 0. */}
      <style>{`@media print { @page { size: ${layout.page}; } }`}</style>
      <div
        ref={previewRef}
        className={`${previewOpen ? "fixed inset-0 z-50 flex" : "hidden"} print-area flex-col bg-cream pb-[env(safe-area-inset-bottom)] sm:static sm:mx-auto sm:flex sm:w-full sm:items-center sm:gap-6 sm:bg-transparent sm:px-0 sm:pb-10 print:static print:flex print:bg-white print:pb-0`}
        role={previewOpen ? "dialog" : undefined}
        aria-modal={previewOpen ? true : undefined}
        aria-label={previewOpen ? "Invoice print preview" : undefined}
      >
        <div className="print-hide sticky top-0 z-10 flex w-full items-center justify-between border-b-2 border-cardline bg-surface px-4 py-3 sm:hidden">
          <div>
            <h2 className="font-display text-lg font-extrabold text-ink">Print preview</h2>
            <p className="text-sm font-semibold text-ink-soft">{selected.length} {selected.length === 1 ? "invoice" : "invoices"} · {sheets.length} {sheetWord(sheets.length)}</p>
          </div>
          <button ref={previewCloseRef} type="button" onClick={() => setPreviewOpen(false)} aria-label="Close invoice preview" className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-cardline bg-surface-soft font-display text-lg font-extrabold text-ink focus-visible:outline-2 focus-visible:outline-frog">✕</button>
        </div>
        <div className="print-hide flex w-full items-center justify-between border-b border-cardline bg-sky-tint px-4 py-2 sm:hidden">
          <p className="text-sm font-semibold text-sky-dark">Preview scaled to fit. Printing uses exact {layout.paper} size.</p>
          <Button tone="frog" onClick={() => window.print()} className="!px-3 !py-2 !text-sm">🖨️ Print</Button>
        </div>
        <div className="min-h-0 w-full flex-1 overflow-auto px-4 py-4 sm:contents print:contents">
          {settings &&
            sheets.map((sheet, i) => (
              <Fragment key={i}>
              {sheet.heading && (
                <p className="print-hide mx-auto mb-2 w-full max-w-[210mm] font-display text-sm font-extrabold text-ink sm:mb-0">
                  {sheet.heading}
                </p>
              )}
              <div
                data-layout={layoutKey}
                className={`invoice-sheet mx-auto sm:[zoom:1] print:[zoom:1] ${
                  isLabel(layoutKey)
                    ? "[zoom:.72] min-[350px]:[zoom:.82] min-[390px]:[zoom:.9]"
                    : "[zoom:.35] min-[350px]:[zoom:.4] min-[390px]:[zoom:.44] min-[430px]:[zoom:.48]"
                }`}
              >
              {sheet.orders.map((order) => (
                <InvoiceCell
                  key={order.id}
                  layoutKey={layoutKey}
                  labelNo={labelNo.get(order.id) ?? 0}
                  labelCount={printOrder.length}
                  order={order}
                  manifest={manifestByOrder.get(order.id)!}
                  settings={settings}
                  duplicate={duplicates.has(order.id)}
                  units={multiUnit.get(order.id)}
                />
              ))}
              {/* pad the last sheet so the grid keeps its shape */}
              {Array.from({ length: layout.perSheet - sheet.orders.length }).map((_, j) => (
                <div key={`pad-${j}`} className="invoice-cell invoice-cell-empty" />
              ))}
              </div>
              </Fragment>
            ))}
        </div>
      </div>
      {printCheck && (
        <div
          role="dialog"
          aria-modal="false"
          aria-labelledby="print-check-title"
          className="print-hide fixed inset-x-0 bottom-0 z-[55] p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:bottom-4 sm:left-1/2 sm:right-auto sm:w-[30rem] sm:-translate-x-1/2 sm:p-0"
        >
          <div className="rounded-2xl border-2 border-frog bg-surface p-4 shadow-2xl">
            <p id="print-check-title" className="font-display text-base font-extrabold text-ink">
              🖨️ Did all {printCheck.length} invoice{printCheck.length === 1 ? "" : "s"} print?
            </p>
            <p className="mt-1 text-sm font-semibold text-ink-soft">
              Yes moves them out of “Not printed yet”, so tomorrow you only see the rest.
              Not sure? You can mark this batch later in Print history.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button tone="ghost" disabled={marking} onClick={() => setPrintCheck(null)}>
                Not yet
              </Button>
              <Button tone="frog" disabled={marking} onClick={() => void markPrinted(printCheck, true)}>
                {marking ? "Saving…" : "Yes, mark printed"}
              </Button>
            </div>
            {printCheck.length > 1 &&
              (stopAt === null ? (
                <button
                  type="button"
                  disabled={marking}
                  onClick={() => setStopAt("")}
                  className="mt-3 w-full rounded-xl py-1.5 font-display text-sm font-bold text-sky-dark underline decoration-2 underline-offset-4 hover:text-ink"
                >
                  It stopped partway…
                </button>
              ) : (
                <ResumeForm
                  total={printCheck.length}
                  value={stopAt}
                  onChange={setStopAt}
                  busy={marking}
                  onCancel={() => setStopAt(null)}
                  onResume={(n) => void resumeFrom(printCheck, n)}
                />
              ))}
          </div>
        </div>
      )}
      {cancelTarget && (
        <CancelOrderDialog
          order={cancelTarget}
          trackingId={manifestByOrder.get(cancelTarget.id)?.tracking_id}
          courierName={manifestByOrder.get(cancelTarget.id)?.courier_name}
          defaultReason={duplicates.has(cancelTarget.id) ? "Duplicate order" : undefined}
          onClose={() => setCancelTarget(null)}
          onCancelled={(updated) => {
            // Patch the one row locally — no need to re-read the batch.
            setOrders((prev) => prev.map((o) => (o.id === updated.id ? { ...o, ...updated } : o)));
            setCancelTarget(null);
          }}
        />
      )}
    </div>
  );
}

// Chrome's --kiosk-printing flag skips the print dialog and sends straight to
// the default printer. It goes on a separate shortcut with its own profile
// (--user-data-dir), so the operator's everyday Chrome keeps its dialog.
function OneClickPrintGuide({ paper }: { paper: string }) {
  const origin = useSyncExternalStore(noSubscribe, () => window.location.origin, () => "");
  const [copied, setCopied] = useState(false);
  const target = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing --user-data-dir="C:\\ChromeLabelPrinting" ${origin}/invoices`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(target);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked: the text is selectable below.
    }
  };
  return (
    <details className="max-w-xl rounded-xl border-2 border-cardline bg-cream/60 px-3 py-2 text-sm">
      <summary className="cursor-pointer font-display font-extrabold text-ink">
        🖱️ Print with one click on Windows (no print dialog)
      </summary>
      <ol className="mt-2 list-decimal space-y-2 pl-5 font-semibold text-ink-soft">
        <li>
          In Windows <b className="text-ink">Settings → Bluetooth &amp; devices → Printers &amp; scanners</b>, turn off{" "}
          <i>Let Windows manage my default printer</i>, open the Xprinter and choose <b className="text-ink">Set as default</b>.
          In its <b className="text-ink">Printing preferences</b>, set the paper size to <b className="text-ink">{paper}</b>.
        </li>
        <li>
          Right-click the desktop → <b className="text-ink">New → Shortcut</b>, paste this as the location, and name it{" "}
          <b className="text-ink">Print labels</b>:
          <code className="mt-1 block select-all break-all rounded-lg bg-surface px-2 py-1.5 font-mono text-xs text-ink">
            {target}
          </code>
          <Button type="button" tone="ghost" onClick={() => void copy()} className="mt-1.5 !px-3 !py-1.5 !text-xs">
            {copied ? "✅ Copied" : "📋 Copy"}
          </Button>
        </li>
        <li>
          Open <b className="text-ink">Print labels</b>{" "}and sign in once (it&apos;s a separate Chrome just for printing).
          From then on, <b className="text-ink">Print</b> in that window sends the labels straight to the printer, and the
          app still asks whether they all came out.
        </li>
      </ol>
      <p className="mt-2 text-xs font-semibold text-ink-soft">
        There&apos;s no dialog to pick the paper, so when you change rolls, change the paper size in Printing preferences
        too. If Windows can&apos;t find chrome.exe, right-click your usual Chrome shortcut → Properties and use the path
        shown in Target.
      </p>
    </details>
  );
}

// "It stopped partway": every invoice carries "#n / N", so the operator types
// the number of the first one that didn't come out properly.
function ResumeForm({
  total,
  value,
  onChange,
  busy,
  onCancel,
  onResume,
}: {
  total: number;
  value: string;
  onChange: (v: string) => void;
  busy: boolean;
  onCancel: () => void;
  onResume: (firstMissing: number) => void;
}) {
  const n = Number(value);
  const valid = Number.isInteger(n) && n >= 1 && n <= total;
  return (
    <form
      className="mt-3 rounded-xl border-2 border-cardline bg-cream/60 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onResume(n);
      }}
    >
      <label htmlFor="resume-from" className="block font-display text-sm font-extrabold text-ink">
        First label that didn&apos;t print properly
      </label>
      <p className="mt-0.5 text-xs font-semibold text-ink-soft">
        Its number is in the top corner, e.g. #34 / {total}. Earlier ones are marked printed; this one
        and the rest stay ticked, so press Print again to carry on.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <span className="font-display text-sm font-extrabold text-ink">#</span>
        <input
          id="resume-from"
          type="number"
          inputMode="numeric"
          min={1}
          max={total}
          autoFocus
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-20 rounded-lg border-2 border-cardline bg-surface px-2 py-1.5 font-display text-base font-bold text-ink focus:border-frog focus:outline-none"
        />
        <span className="font-display text-sm font-bold text-ink-soft">of {total}</span>
      </div>
      {value !== "" && !valid && (
        <p role="alert" className="mt-1 text-xs font-bold text-flame-dark">
          Enter a number from 1 to {total}.
        </p>
      )}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button type="button" tone="ghost" disabled={busy} onClick={onCancel}>
          Back
        </Button>
        <Button type="submit" tone="frog" disabled={busy || !valid}>
          {busy ? "Saving…" : valid ? `Reprint #${n}–${total}` : "Reprint from there"}
        </Button>
      </div>
    </form>
  );
}

function InvoiceCell({
  layoutKey,
  labelNo,
  labelCount,
  order,
  manifest,
  settings,
  duplicate = false,
  units,
}: {
  layoutKey: LayoutKey;
  labelNo: number; // position in the print run, 1-based
  labelCount: number;
  order: Order;
  manifest: ShippingManifest;
  settings: BusinessSettings;
  duplicate?: boolean;
  units?: number; // set when the invoice carries more than one unit
}) {
  const phones = [settings.business_phone_1, settings.business_phone_2]
    .filter(Boolean)
    .join(" / ");
  // The 75×50 label is too small for the full layout: it drops the courier
  // and order number from the header (they move under the barcode), puts the
  // prices in a column beside the address and gives the COD total its own box,
  // so the receiver, the phone and the money read at arm's length.
  const compact = layoutKey === "label75x50";
  // Line prices in the narrow 75×50 column drop the "Rs." (the total keeps it).
  const price = compact ? (n: number) => Math.round(n).toLocaleString("en-LK") : rs;
  // A long address or many items can outgrow the cell, and overflow is clipped
  // from the bottom — where the barcode is. Shrink this one invoice's scale
  // (--s, set per layout in globals.css) until it fits. Re-fit on resize too,
  // which covers the mobile preview going from hidden to shown.
  const cellRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = cellRef.current;
    if (!el) return;
    const fit = () => {
      el.style.removeProperty("--s");
      if (el.clientHeight === 0) return; // hidden — fit once it is shown
      let scale = parseFloat(getComputedStyle(el).getPropertyValue("--s")) || 1;
      const overflows = () =>
        el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
      while (overflows() && scale > 0.6) {
        scale = Math.round(scale * 94) / 100;
        el.style.setProperty("--s", String(scale));
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [layoutKey, order, manifest, settings]);
  return (
    <div
      ref={cellRef}
      className={`invoice-cell${duplicate ? " invoice-cell-dup" : units ? " invoice-cell-multi" : ""}`}
    >
      {/* On-screen only: the printed label must never carry these flags. */}
      {(duplicate || units) && (
        <div className="inv-flags print-hide">
          {duplicate && <span className="inv-flag inv-flag-dup">⚠️ Possible duplicate</span>}
          {units && <span className="inv-flag inv-flag-multi">📦 {units} units</span>}
        </div>
      )}
      {/* Sender */}
      <div className="inv-head">
        {compact ? (
          <div>
            <div className="inv-biz">
              {settings.business_name || "—"}
              {phones && <span className="inv-biz-phone"> {TEL} {phones}</span>}
            </div>
            {settings.business_address && <div className="inv-small">{settings.business_address}</div>}
          </div>
        ) : (
          <div>
            <div className="inv-biz">{settings.business_name || "—"}</div>
            {settings.business_address && <div className="inv-small">{settings.business_address}</div>}
            {phones && <div className="inv-small">{TEL} {phones}</div>}
          </div>
        )}
        <div className="inv-date">
          {labelNo > 0 && (
            <>
              <span className="inv-seq">
                #{labelNo} / {labelCount}
              </span>
              <br />
            </>
          )}
          {new Date(order.created_at).toLocaleDateString("en-GB")}
          {!compact && (
            <>
              <br />
              {manifest.courier_name}
            </>
          )}
          {!compact && order.order_no && (
            <>
              <br />
              {order.order_no}
            </>
          )}
        </div>
      </div>

      <div className="inv-rule" />

      {/* Receiver */}
      <div className="inv-to">DELIVER TO</div>
      <div className="inv-cust">{order.customer_name}</div>
      <div className="inv-addr">
        {order.parsed_address}
        {order.city ? `, ${order.city}` : ""} · {order.district}
      </div>
      <div className="inv-phone">
        {TEL} {[order.phone_number, order.phone_2].filter(Boolean).join(" / ")}
      </div>

      {/* Item + money */}
      <div className="inv-money">
        {(!order.items || order.items.length === 0) && (
          <div className="inv-item">{order.item_name || "Merchandise"}</div>
        )}
        <table className="inv-table">
          <tbody>
            {order.items && order.items.length > 0 ? (
              order.items.map((item, i) => (
                <tr key={i}>
                  <td>
                    {item.qty > 1 ? `${item.qty}× ` : ""}
                    {item.name}
                  </td>
                  <td>{price(item.qty * item.price)}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td>Item</td>
                <td>{price(order.product_price)}</td>
              </tr>
            )}
            <tr>
              <td>Delivery</td>
              <td>{price(order.shipping_fee)}</td>
            </tr>
            {order.discount > 0 && (
              <tr>
                <td>Discount</td>
                <td>-{price(order.discount)}</td>
              </tr>
            )}
            {!compact && (
              <tr className="inv-total">
                <td>COD TOTAL</td>
                <td>{rs(order.total_cod)}</td>
              </tr>
            )}
          </tbody>
        </table>
        {compact && (
          <div className="inv-cod">
            <div className="inv-cod-label">COD TOTAL</div>
            <div className="inv-cod-amount">{rs(order.total_cod)}</div>
          </div>
        )}
      </div>

      {/* Barcode */}
      <div className="inv-barcode">
        <div className="inv-barcode-box">
          <Barcode
            value={manifest.tracking_id}
            className="inv-barcode-svg"
            dpi={isLabel(layoutKey) ? THERMAL_DPI : undefined}
          />
        </div>
        <div className="inv-tracking">
          {manifest.tracking_id}
          {compact && (manifest.courier_name || order.order_no) && (
            <span className="inv-tracking-extra">
              {" · "}
              {[manifest.courier_name, order.order_no].filter(Boolean).join(" · ")}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
