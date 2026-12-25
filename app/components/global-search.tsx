"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { usePathname, useRouter } from "next/navigation";
import { branchDisplayName, branchHue } from "@/lib/courier-branches";

// One search for everything: waybill, order number, customer name or phone,
// across the whole order history. Lives in the header on every page; press
// "/" or Ctrl/⌘+K anywhere, or tap the box. Picking a result opens the full
// order view (/orders/:id) with the courier branch, its phone and the
// customer's history.

const OPEN_EVENT = "open-global-search";

/** Open the search overlay from anywhere, optionally pre-filled. */
export function openGlobalSearch(initial = "") {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: initial }));
}

interface SearchResult {
  id: string;
  order_no: string | null;
  customer_name: string;
  phone_number: string;
  phone_2: string;
  city: string;
  order_status: string;
  total_cod: number;
  item_name: string;
  created_at: string;
  archived: boolean;
  tracking_id: string | null;
  courier_branch: string | null;
}

const STATUS_PILL: Record<string, string> = {
  pending: "bg-gold/25 text-gold-dark",
  booked: "bg-sky-tint text-sky-dark",
  delivered: "bg-pond text-frog-dark",
  returned: "bg-flame-tint text-flame-dark",
  cancelled: "bg-surface-soft text-ink-soft",
};

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "2-digit", timeZone: "Asia/Colombo" });
}

/** Header trigger: a box where there is room, else an icon. Mounts the overlay. */
export function GlobalSearch() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [initial, setInitial] = useState("");

  useEffect(() => {
    const onOpen = (event: Event) => {
      setInitial(typeof (event as CustomEvent).detail === "string" ? (event as CustomEvent).detail : "");
      setOpen(true);
    };
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "");
      if ((event.key === "k" && (event.metaKey || event.ctrlKey)) || (event.key === "/" && !typing)) {
        event.preventDefault();
        setInitial("");
        setOpen(true);
      }
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN_EVENT, onOpen);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  if (pathname === "/login" || pathname === "/signup") return null;

  return (
    <>
      <button
        type="button"
        onClick={() => { setInitial(""); setOpen(true); }}
        aria-label="Search orders by waybill, name, phone or order number"
        className="flex min-h-11 min-w-11 shrink items-center justify-center gap-2 rounded-xl border-2 border-cardline bg-surface-soft px-3 font-display text-sm font-extrabold text-ink-soft transition hover:border-frog hover:text-ink focus-visible:outline-2 focus-visible:outline-frog md:min-w-[13rem] md:justify-start lg:min-w-11 lg:justify-center @min-[18rem]/tools:max-w-[22rem] @min-[18rem]/tools:flex-1 @min-[18rem]/tools:justify-start"
      >
        <span aria-hidden="true">🔍</span>
        <span className="hidden whitespace-nowrap @min-[18rem]/tools:inline @min-[25rem]/tools:hidden">Search orders</span>
        <span className="hidden truncate md:inline lg:hidden @min-[25rem]/tools:inline">Waybill, name, phone…</span>
        <kbd className="ml-auto hidden rounded-md border border-cardline bg-surface px-1.5 font-mono text-xs text-ink-soft md:inline lg:hidden @min-[18rem]/tools:inline">/</kbd>
      </button>
      {open && <SearchOverlay initial={initial} onClose={() => setOpen(false)} />}
    </>
  );
}

function SearchOverlay({ initial, onClose }: { initial: string; onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState(initial);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [active, setActive] = useState(0);
  // The query the current results answer, so "no match" never flashes for a
  // query that is still being searched.
  const [answered, setAnswered] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = old;
    };
  }, []);

  useEffect(() => {
    const q = query.trim();
    // Too short to search: the render shows the hint instead of results.
    if (q.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: controller.signal, cache: "no-store" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Search failed");
        setResults(data.results ?? []);
        setAnswered(q);
        setActive(0);
        setError("");
      } catch (cause) {
        if ((cause as Error).name !== "AbortError") setError((cause as Error).message || "Search failed");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query]);

  const go = useCallback(
    (result: SearchResult | undefined) => {
      if (!result) return;
      onClose();
      router.push(`/orders/${result.id}`);
    },
    [onClose, router]
  );

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "Escape") onClose();
    else if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, results.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(results[active]);
    }
  }

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const q = query.trim();

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-ink/45 sm:p-6 sm:pt-[10vh]"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Search orders"
        onKeyDown={onKeyDown}
        className="flex h-dvh w-full flex-col overflow-hidden border-cardline bg-surface shadow-2xl sm:h-auto sm:max-h-[75vh] sm:max-w-2xl sm:rounded-3xl sm:border-2"
      >
        <div className="flex items-center gap-2 border-b-2 border-cardline p-3 pt-[calc(.75rem+env(safe-area-inset-top))] sm:pt-3">
          <span className="pl-1 text-xl" aria-hidden="true">🔍</span>
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Waybill, customer name, phone or order no."
            aria-label="Search orders"
            aria-controls="global-search-results"
            aria-activedescendant={results[active] ? `search-hit-${results[active].id}` : undefined}
            inputMode="search"
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
            className="min-h-12 min-w-0 flex-1 bg-transparent font-display text-lg font-extrabold text-ink outline-none placeholder:text-ink-soft"
          />
          {loading && q.length >= 2 && <span className="text-xs font-bold text-ink-soft" aria-live="polite">Searching…</span>}
          <button
            type="button"
            onClick={onClose}
            className="flex h-11 min-w-11 items-center justify-center rounded-xl border-2 border-cardline bg-surface-soft px-2 font-display text-sm font-extrabold text-ink-soft"
            aria-label="Close search"
          >
            Esc
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {error && q.length >= 2 && <p className="m-3 rounded-xl bg-danger-bg p-3 text-sm font-bold text-danger-ink">⚠️ {error}</p>}
          {q.length < 2 ? (
            <div className="p-6 text-center">
              <p className="font-display text-base font-extrabold text-ink">Find any order in seconds</p>
              <p className="mt-1 text-sm font-semibold text-ink-soft">
                Type a waybill (e.g. BH183620), a customer&apos;s name, any part of their phone number, or an order number.
              </p>
              <p className="mt-3 hidden text-xs font-bold text-ink-soft sm:block">↑ ↓ to move · Enter to open · Esc to close</p>
            </div>
          ) : answered === q && !loading && results.length === 0 && !error ? (
            <p className="p-6 text-center font-display text-sm font-bold text-ink-soft">No orders match “{q}”.</p>
          ) : (
            <ul id="global-search-results" ref={listRef} role="listbox" aria-label="Matching orders" className="divide-y-2 divide-cardline/60">
              {results.map((result, index) => (
                <li
                  key={result.id}
                  id={`search-hit-${result.id}`}
                  data-index={index}
                  role="option"
                  aria-selected={index === active}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => go(result)}
                  className={`cursor-pointer px-4 py-3 ${index === active ? "bg-pond/60" : "hover:bg-surface-soft"}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate font-display text-base font-extrabold text-ink">{result.customer_name}</p>
                      <p className="mt-0.5 truncate text-sm font-bold text-ink-soft">
                        {result.phone_number}
                        {result.phone_2 ? ` · ${result.phone_2}` : ""}
                        {result.city ? ` · ${result.city}` : ""}
                      </p>
                    </div>
                    <span className={`shrink-0 rounded-lg px-2 py-1 font-display text-xs font-extrabold uppercase ${STATUS_PILL[result.order_status] ?? STATUS_PILL.cancelled}`}>
                      {result.order_status}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold text-ink-soft">
                    {result.tracking_id && <span className="font-mono text-sm text-ink">{result.tracking_id}</span>}
                    {result.order_no && <span>{result.order_no}</span>}
                    {result.courier_branch && (
                      <span
                        className="branch-chip inline-flex items-center gap-1 rounded-full border-2 px-2 py-0.5 font-display text-xs font-extrabold"
                        style={{ "--branch-hue": branchHue(result.courier_branch) } as CSSProperties}
                      >
                        <span aria-hidden className="branch-chip-dot h-1.5 w-1.5 rounded-full" />
                        {branchDisplayName(result.courier_branch)}
                      </span>
                    )}
                    <span>{shortDate(result.created_at)}</span>
                    <span>Rs. {result.total_cod.toLocaleString("en-LK")}</span>
                    {result.archived && <span className="rounded bg-surface-soft px-1.5 uppercase">Archived</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
