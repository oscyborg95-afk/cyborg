"use client";

import { useEffect, useId, useState, type ReactNode } from "react";

// ---- Numbers and dates -------------------------------------------------------

export const rs = (n: number) => `${Math.round(n) < 0 ? "−" : ""}Rs. ${Math.abs(Math.round(n)).toLocaleString("en-LK")}`;

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-LK")} ${n === 1 ? one : many}`;

const TIME_ZONE = "Asia/Colombo";

/** YYYY-MM-DD on the shop's calendar, whatever the phone is set to. */
export const colomboDay = (at: Date | number) => new Date(at).toLocaleDateString("en-CA", { timeZone: TIME_ZONE });

/** "today, 3:04 AM", "yesterday, 3:04 AM" or "22 Dec, 3:04 AM". */
export function whenText(iso: string, now: number): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" });
  const day = colomboDay(at);
  if (day === colomboDay(now)) return `today, ${time}`;
  if (day === colomboDay(now - 86_400_000)) return `yesterday, ${time}`;
  const sameYear = day.slice(0, 4) === colomboDay(now).slice(0, 4);
  return `${at.toLocaleDateString("en-GB", { timeZone: TIME_ZONE, day: "numeric", month: "short", year: sameYear ? undefined : "numeric" })}, ${time}`;
}

/** "24 Dec" from a YYYY-MM-DD key. */
export const shortDay = (key: string) =>
  new Date(`${key}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** The current time, refreshed each minute so "today" and "late" stay true. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

// ---- Requests ----------------------------------------------------------------

export async function sendJson<T>(url: string, method: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("No connection. Check your internet, then try again.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error || `The server answered ${res.status}.`);
  return data as T;
}

/** The reason as a full sentence, so it can sit next to other text. */
export const reasonOf = (error: unknown) =>
  (error instanceof Error && error.message ? error.message : "Something went wrong").replace(/[.\s]*$/, ".");

// ---- Layout ------------------------------------------------------------------

export const FOCUS_RING = "outline-none focus-visible:ring-2 focus-visible:ring-frog";

/** One of a section's two columns. On a phone it dissolves, so `max-lg:order-*` can mix the two. */
export const COLUMN = "contents min-w-0 lg:grid lg:gap-5";

/** A quiet supporting block. Each section's one loud block uses .card3d instead. */
export function Block({
  title,
  aside,
  className = "",
  children,
}: {
  title: string;
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className={`min-w-0 rounded-[1.4rem] border-2 border-cardline bg-surface p-4 sm:p-5 ${className}`}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={id} className="font-display text-lg font-extrabold leading-tight text-ink">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** Longer explanations, one tap away. */
export function HowItWorks({ label = "How this works", children }: { label?: string; children: ReactNode }) {
  return (
    <details className="group mt-2">
      <summary
        className={`inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-xl font-display text-sm font-extrabold text-sky-dark [&::-webkit-details-marker]:hidden ${FOCUS_RING}`}
      >
        {label}
        <Chevron className="transition-transform group-open:rotate-90" />
      </summary>
      <div className="space-y-2 pb-1 text-sm font-semibold leading-relaxed text-ink-soft">{children}</div>
    </details>
  );
}

export function Chevron({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" className={`shrink-0 ${className}`}>
      <path d="M4 1.5 8.5 6 4 10.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A label and its number on one line. */
export function FigureRow({
  label,
  note,
  value,
  tone = "text-ink",
}: {
  label: ReactNode;
  note?: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-2">
      <dt className="min-w-0 text-sm font-bold text-ink">
        {label}
        {note && <span className="block text-xs font-semibold text-ink-soft">{note}</span>}
      </dt>
      <dd className={`shrink-0 font-display text-base font-extrabold tabular-nums ${tone}`}>{value}</dd>
    </div>
  );
}

export function Meter({ pct, color = "var(--color-frog)", className = "h-2" }: { pct: number; color?: string; className?: string }) {
  return (
    <div className={`overflow-hidden rounded-full bg-track ${className}`} aria-hidden="true">
      <div className="h-full rounded-full" style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: color }} />
    </div>
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-xl bg-surface-soft p-0.5">
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          onClick={() => onChange(key)}
          className={`min-h-11 rounded-[0.65rem] px-3 font-display text-sm font-extrabold transition-colors ${FOCUS_RING} ${
            value === key ? "bg-frog text-on-bright" : "text-ink-soft hover:text-ink"
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

const SHORT_LIST = 5;

/** The first few rows, with the rest behind a button. */
export function ShortList<T>({
  items,
  noun,
  className = "",
  children,
}: {
  items: T[];
  noun: string;
  className?: string;
  children: (item: T, index: number) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul className={`divide-y-2 divide-cardline/50 ${className}`}>{(all ? items : items.slice(0, SHORT_LIST)).map(children)}</ul>
      {items.length > SHORT_LIST && (
        <button type="button" aria-expanded={all} onClick={() => setAll((v) => !v)} className={`mt-1 ${TEXT_BUTTON}`}>
          {all ? "Show fewer" : `Show all ${items.length} ${noun}`}
        </button>
      )}
    </>
  );
}

export const TEXT_BUTTON = `min-h-11 rounded-xl px-2 -mx-2 font-display text-sm font-extrabold text-sky-dark hover:bg-surface-soft disabled:opacity-60 ${FOCUS_RING}`;

export function ErrorNote({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <p role="alert" className={`break-words rounded-xl border-2 border-danger-line bg-danger-bg px-3 py-2 text-sm font-bold text-danger-ink ${className}`}>
      {children}
    </p>
  );
}

// ---- Fields ------------------------------------------------------------------

export const INPUT = `min-h-12 w-full min-w-0 rounded-xl border-2 border-cardline bg-cream/60 px-3 font-display text-base font-bold text-ink placeholder:font-normal placeholder:text-ink-soft focus:border-frog ${FOCUS_RING}`;

export const TEXTAREA = `field-sizing-content max-h-[60dvh] w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 py-2.5 text-base font-semibold leading-relaxed text-ink placeholder:text-ink-soft focus:border-frog ${FOCUS_RING}`;

export const LABEL = "block min-w-0 text-sm font-bold text-ink-soft";

export function TextField({
  label,
  hint,
  value,
  inputMode,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  inputMode?: "tel";
  onChange: (value: string) => void;
}) {
  return (
    <label className={LABEL}>
      {label}
      <input type="text" inputMode={inputMode} className={`${INPUT} mt-1`} value={value} onChange={(e) => onChange(e.target.value)} />
      {hint && <span className="mt-1 block text-xs font-semibold">{hint}</span>}
    </label>
  );
}

/**
 * Number input that can be emptied while typing. `blank` is the value an empty
 * box stands for (0, or undefined for "not set").
 */
export function NumberField<B extends number | undefined>({
  label,
  hint,
  value,
  blank,
  placeholder,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number | B;
  blank: B;
  placeholder?: string;
  onChange: (value: number | B) => void;
}) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  const parse = (raw: string) => (raw.trim() === "" ? blank : Number(raw));
  // Keep what was typed ("12.", "") while it means the same number. When the
  // value moved for another reason, such as Discard, show that instead.
  const shown = parse(text) === value ? text : value === undefined ? "" : String(value);
  return (
    <label className={LABEL}>
      {label}
      <input
        type="number"
        inputMode="decimal"
        step="any"
        placeholder={placeholder}
        className={`${INPUT} mt-1 tabular-nums ${placeholder && shown ? "!border-frog" : ""}`}
        value={shown}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parse(e.target.value));
        }}
      />
      {hint && <span className="mt-1 block text-xs font-semibold">{hint}</span>}
    </label>
  );
}
