"use client";

import {
  forwardRef,
  useEffect,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactNode,
} from "react";

// ---- Chunky pressable button -------------------------------------------------

type Tone = "frog" | "sky" | "grape" | "flame" | "gold" | "ghost";

const TONE_CLASS: Record<Tone, string> = {
  frog: "bg-frog border-frog-edge text-on-bright",
  sky: "bg-sky border-sky-edge text-on-bright",
  grape: "bg-grape border-grape-edge text-on-bright",
  flame: "bg-flame border-flame-edge text-on-bright",
  gold: "bg-gold border-gold-edge text-on-bright",
  ghost: "bg-surface border-cardline text-ink",
};

export const Button = forwardRef<
  HTMLButtonElement,
  { tone?: Tone } & ButtonHTMLAttributes<HTMLButtonElement>
>(function Button({ tone = "frog", className = "", children, ...rest }, ref) {
  return (
    <button ref={ref} className={`btn3d ${TONE_CLASS[tone]} ${className}`} {...rest}>
      {children}
    </button>
  );
});

// ---- Card --------------------------------------------------------------------

export function Card({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return <div className={`card3d ${className}`}>{children}</div>;
}

// ---- Circular progress ring --------------------------------------------------

export function ProgressRing({
  value,
  size = 180,
  stroke = 16,
  color = "var(--color-frog)",
  track = "var(--color-track)",
  children,
}: {
  value: number; // 0..100
  size?: number;
  stroke?: number;
  color?: string;
  track?: string;
  children?: ReactNode;
}) {
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, value));
  const offset = circ - (clamped / 100) * circ;
  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={track} strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          style={{ transition: "stroke-dashoffset 1s cubic-bezier(0.22,1,0.36,1)" }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        {children}
      </div>
    </div>
  );
}

// ---- Chunky horizontal progress bar -----------------------------------------

export function ProgressBar({
  value,
  tone = "var(--color-frog)",
  className = "",
}: {
  value: number;
  tone?: string;
  className?: string;
}) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div className={`h-5 w-full overflow-hidden rounded-full bg-track ${className}`}>
      <div
        className="relative h-full rounded-full"
        style={{
          width: `${clamped}%`,
          background: tone,
          transition: "width 1s cubic-bezier(0.22,1,0.36,1)",
        }}
      >
        <span className="absolute inset-x-1 top-1 h-1.5 rounded-full bg-white/40" />
      </div>
    </div>
  );
}

// ---- Streak flame ------------------------------------------------------------

export function Flame({ size = 44, dim = false }: { size?: number; dim?: boolean }) {
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      className={dim ? "" : "animate-flicker"}
      style={{ opacity: dim ? 0.28 : 1 }}
    >
      <path
        d="M16 2 C18 8 24 10 24 18 a8 8 0 0 1 -16 0 C8 13 12 12 13 7 C14 10 15 11 16 2 Z"
        fill={dim ? "#cdbfa8" : "var(--color-flame)"}
      />
      <path
        d="M16 12 C17 15 20 16 20 20 a4 4 0 0 1 -8 0 C12 17 15 16 16 12 Z"
        fill={dim ? "#e3d8c4" : "var(--color-gold)"}
      />
    </svg>
  );
}

// ---- Confetti burst ----------------------------------------------------------

const CONFETTI_COLORS = [
  "var(--color-frog)",
  "var(--color-sky)",
  "var(--color-grape)",
  "var(--color-flame)",
  "var(--color-gold)",
];

export function Confetti({ count = 90, run = true }: { count?: number; run?: boolean }) {
  const [pieces, setPieces] = useState<CSSProperties[]>([]);
  useEffect(() => {
    if (!run) return;
    const start = setTimeout(
      () =>
        setPieces(
          Array.from({ length: count }, (_, i) => ({
            left: `${Math.random() * 100}%`,
            background: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
            borderRadius: Math.random() > 0.5 ? "50%" : "3px",
            animationDelay: `${Math.random() * 0.6}s`,
            animationDuration: `${2.2 + Math.random() * 1.4}s`,
          }))
        ),
      0
    );
    const end = setTimeout(() => setPieces([]), 3600);
    return () => {
      clearTimeout(start);
      clearTimeout(end);
    };
  }, [run, count]);

  return pieces.map((style, i) => <span key={i} className="confetti-piece" style={style} />);
}

// ---- Activity bar chart --------------------------------------------------
// The last 14 days on one screen width. Bars alone can't carry numbers at phone
// size, so tapping a day reads it out above the chart. Pure CSS, no libs.

export interface ChartDay {
  key: string;
  label: string;
  dispatched: number;
  delivered: number;
  returned: number;
}

const PLOT_HEIGHT = "h-36 lg:h-48";

export function ActivityChart({
  days,
  goal,
}: {
  days: ChartDay[];
  goal: number;
}) {
  const [grown, setGrown] = useState(false);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setGrown(true), 60); // let bars mount at 0 first
    return () => clearTimeout(t);
  }, []);

  const today = days[days.length - 1];
  if (!today) return null;
  const picked = days.find((d) => d.key === pickedKey) ?? today;
  const max = Math.max(goal, ...days.map((d) => Math.max(d.dispatched, d.delivered)), 4);
  const deepest = Math.max(...days.map((d) => d.returned));
  // Returns hang below the line on the same scale as the parcels above it.
  const above = (max / (max + deepest)) * 100;
  const dayName = (d: ChartDay) =>
    d.key === today.key
      ? "Today"
      : new Date(`${d.key}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  const summary = (d: ChartDay) => `${d.dispatched} dispatched, ${d.delivered} delivered, ${d.returned} returned`;

  const bar = (value: number, of: number, color: string, delay: number, shape = "w-1/2 max-w-4 rounded-t-[5px]") => (
    <span
      className={shape}
      style={{
        height: grown ? `${(value / of) * 100}%` : 0,
        minHeight: value > 0 ? 6 : 2,
        background: color,
        opacity: value > 0 ? 1 : 0.25,
        transition: `height 0.7s cubic-bezier(0.22,1,0.36,1) ${delay}s`,
      }}
    />
  );

  return (
    <div>
      <p className="mb-3 text-sm font-bold text-ink-soft" aria-live="polite">
        <strong className="font-display font-extrabold text-ink">{dayName(picked)}:</strong> {summary(picked)}
      </p>
      <div className="relative">
        <div aria-hidden="true" className={`pointer-events-none absolute inset-x-0 top-0 z-10 ${PLOT_HEIGHT}`}>
          <div className="absolute inset-x-0 border-t-2 border-dashed border-gold-dark/60" style={{ top: `${(1 - goal / max) * above}%` }} />
          <div className="absolute inset-x-0 border-t-2 border-cardline" style={{ top: `${above}%` }} />
        </div>
        <div className="grid" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map((d, i) => (
            <button
              key={d.key}
              type="button"
              aria-pressed={d.key === picked.key}
              aria-label={`${dayName(d)}: ${summary(d)}`}
              onClick={() => setPickedKey(d.key)}
              className={`min-w-0 rounded-lg pb-1 outline-none focus-visible:ring-2 focus-visible:ring-frog ${
                d.key === picked.key ? "bg-surface-soft" : "hover:bg-surface-soft/60"
              }`}
            >
              <span className={`flex flex-col ${PLOT_HEIGHT}`}>
                <span className="flex min-h-0 items-end justify-center gap-0.5 px-0.5" style={{ height: `${above}%` }}>
                  {bar(d.dispatched, max, d === today ? "var(--color-gold)" : "var(--color-frog)", i * 0.04)}
                  {bar(d.delivered, max, "var(--color-sky)", i * 0.04 + 0.1)}
                </span>
                <span className="flex min-h-0 flex-1 justify-center px-0.5">
                  {d.returned > 0 && bar(d.returned, deepest, "var(--color-flame)", i * 0.04 + 0.2, "w-full max-w-[2.125rem] rounded-b-[5px]")}
                </span>
              </span>
              <span className="mt-1.5 block font-display text-xs font-bold leading-4 text-ink-soft">
                <span className="sm:hidden">{d.label.slice(0, 1)}</span>
                <span className="hidden sm:inline">{d.label}</span>
                <span className="block font-extrabold tabular-nums text-ink">{Number(d.key.slice(-2))}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs font-bold text-ink-soft">
        <li><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-frog align-middle" />Dispatched</li>
        <li><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-gold align-middle" />Today</li>
        <li><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-sky align-middle" />Delivered</li>
        <li><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-flame align-middle" />Returned, below the line</li>
        <li><span className="mr-1 inline-block w-4 border-t-2 border-dashed border-gold-dark/60 align-middle" />Daily goal {goal}</li>
      </ul>
    </div>
  );
}

// Animated number that counts up from 0 to `value` on mount / change.
export function CountUp({
  value,
  format = (n: number) => String(Math.round(n)),
  duration = 900,
  className = "",
}: {
  value: number;
  format?: (n: number) => string;
  duration?: number;
  className?: string;
}) {
  const [display, setDisplay] = useState(0);
  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    const from = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(from + (value - from) * eased);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);
  return <span className={className}>{format(display)}</span>;
}
