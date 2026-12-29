"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { AdWindow, CashFlow, Metrics, MonthStat } from "@/lib/metrics";
import type { AdSpend } from "@/lib/types";
import { Froggy } from "../../components/froggy";
import { Button, CountUp } from "../../components/ui";
import {
  Block,
  COLUMN,
  ErrorNote,
  FOCUS_RING,
  FigureRow,
  HowItWorks,
  INPUT,
  LABEL,
  Meter,
  Segmented,
  TEXT_BUTTON,
  colomboDay,
  plural,
  reasonOf,
  rs,
  sendJson,
  shortDay,
} from "./shared";
import { hashLink } from "./route";

export function MoneySection({
  metrics,
  refreshKey,
  onChanged,
}: {
  metrics: Metrics;
  /** Bumped when a restore may have brought ad spend days back. */
  refreshKey: number;
  onChanged: () => void;
}) {
  return (
    <div className="grid gap-4 lg:grid-cols-2 lg:items-start lg:gap-5">
      <div className={COLUMN}>
        <Profit metrics={metrics} />
        <NetWorth metrics={metrics} />
      </div>
      <div className={COLUMN}>
        <CashFlowBlock cash={metrics.cashFlow} />
        <AdSpendBlock adPerf={metrics.adPerf} refreshKey={refreshKey} onChanged={onChanged} />
      </div>
      <Months months={metrics.months} />
    </div>
  );
}

const PERIODS = [
  ["month", "This month"],
  ["last7", "Last 7 days"],
] as const;

// Net worth counts stock as an asset, so it never shows a loss. This does:
// delivered cash minus everything that ate into it.
function Profit({ metrics }: { metrics: Metrics }) {
  const [period, setPeriod] = useState<"month" | "last7">("month");
  const p = metrics.pnl[period];
  const hasData = p.revenue > 0 || p.courierCost > 0 || p.adSpend > 0;
  const good = p.netProfit >= 0;
  const costs = [
    { label: "Product cost", value: p.cogs, shade: 75 },
    { label: "Courier fees", note: `${p.returnedCount} returned`, value: p.courierCost, shade: 50 },
    { label: "Ad spend", value: p.adSpend, shade: 28 },
  ];
  const whole = Math.max(p.revenue, p.cogs + p.courierCost + p.adSpend, 1);
  const { returnLoss, mistakeCost } = metrics;

  return (
    <section
      aria-labelledby="profit"
      className={`card3d min-w-0 p-4 sm:p-6 ${!hasData ? "" : good ? "!border-frog !bg-pond" : "!border-flame !bg-flame-tint"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 id="profit" className="font-display text-lg font-extrabold text-ink">Net profit</h2>
        <Segmented label="Profit period" value={period} options={PERIODS} onChange={setPeriod} />
      </div>

      {!hasData ? (
        <div className="mt-4 flex items-center gap-3">
          <Froggy mood="idle" size={56} className="shrink-0" />
          <p className="text-sm font-semibold text-ink-soft">
            No delivered orders in this period yet. Profit shows up here when a parcel lands.
          </p>
        </div>
      ) : (
        <>
          <p className={`mt-3 break-words font-display text-[2.6rem] font-extrabold leading-none tabular-nums sm:text-5xl ${good ? "text-frog-dark" : "text-flame-dark"}`}>
            {rs(p.netProfit)}
          </p>
          <p className="mt-1.5 text-sm font-bold text-ink">
            {p.marginPct}% margin on {plural(p.deliveredCount, "delivered order")}
          </p>

          <div className="mt-4 flex h-4 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
            {good && <span className="bg-frog" style={{ width: `${(p.netProfit / whole) * 100}%` }} />}
            {costs.map((c) => (
              <span key={c.label} style={{ width: `${(c.value / whole) * 100}%`, background: costShade(c.shade) }} />
            ))}
          </div>
          <dl className="mt-2 divide-y-2 divide-cardline/60">
            <FigureRow label="Delivered revenue" value={rs(p.revenue)} />
            {costs.map((c) => (
              <FigureRow
                key={c.label}
                label={
                  <>
                    <Swatch color={costShade(c.shade)} />
                    {c.label}
                    {c.note && <span className="font-semibold text-ink-soft">, {c.note}</span>}
                  </>
                }
                value={`− ${rs(c.value)}`}
              />
            ))}
          </dl>
        </>
      )}

      {(mistakeCost.monthCount > 0 || returnLoss.monthCount > 0) && (
        <ul className="mt-2 space-y-1 border-t-2 border-cardline/60 pt-3 text-sm font-semibold text-ink">
          {returnLoss.monthCount > 0 && (
            <li>
              {returnLoss.monthLoss > 0 ? (
                <>
                  <strong className="font-extrabold text-flame-dark">Returns cost {rs(returnLoss.monthLoss)} this month</strong>, from{" "}
                  {plural(returnLoss.monthCount, "parcel")} that came back.
                </>
              ) : (
                <>
                  <strong className="font-extrabold text-flame-dark">{plural(returnLoss.monthCount, "parcel")} came back this month.</strong>{" "}
                  No return fee is set, so none is counted.{" "}
                  <a {...hashLink("setup/courier")} className="font-extrabold text-sky-dark underline">Set it</a>
                </>
              )}
            </li>
          )}
          {mistakeCost.monthCount > 0 && (
            <li>
              <strong className="font-extrabold text-flame-dark">Re-sends cost {rs(mistakeCost.monthLoss)} this month</strong>, for{" "}
              {plural(mistakeCost.monthCount, "parcel")} shipped again free after a packing mistake.
            </li>
          )}
        </ul>
      )}
      <HowItWorks label="How profit is counted">
        <p>Revenue counts when a parcel is delivered, not when it ships.</p>
        <p>
          Product cost uses each product&rsquo;s unit cost in <a {...hashLink("shop")} className="text-sky-dark underline">Shop</a>. Courier
          fees come from your <a {...hashLink("setup/courier")} className="text-sky-dark underline">courier rates</a>, plus the 1% Trans
          Express keeps from the cash it collects. Set both to make these numbers real.
        </p>
      </HowItWorks>
    </section>
  );
}

/** Costs share one neutral ink, so green only ever means money kept. */
const costShade = (pct: number) => `color-mix(in srgb, var(--color-ink) ${pct}%, var(--color-surface))`;

function Swatch({ color }: { color: string }) {
  return <span aria-hidden="true" className="mr-2 inline-block h-3 w-3 rounded-sm align-[-1px]" style={{ background: color }} />;
}

const skyWith = (other: "ink" | "surface", pct: number) => `color-mix(in srgb, var(--color-sky) ${pct}%, var(--color-${other}))`;

function NetWorth({ metrics }: { metrics: Metrics }) {
  const parts = metrics.netWorthBreakdown;
  const rows = [
    { label: "Bank cash", value: parts.bankCash, color: skyWith("ink", 35) },
    { label: "Stock", note: plural(metrics.stockUnits, "unit"), value: parts.stockValue, color: skyWith("ink", 65) },
    { label: "On the road", value: parts.cashInFlight, color: skyWith("surface", 45) },
    { label: "Awaiting payout", note: plural(metrics.awaitingPayoutCount, "delivered order"), value: parts.awaitingPayout, color: "var(--color-sky)" },
  ];
  return (
    <Block title="Net worth" aside={<span className="text-xs font-extrabold text-gold-dark">Your high score</span>}>
      <p className="break-words font-display text-3xl font-extrabold leading-tight tabular-nums text-ink sm:text-4xl">
        <CountUp value={metrics.netWorth} format={rs} />
      </p>
      {rows.some((r) => r.value > 0) && (
        <div className="mt-3 flex h-4 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
          {rows.map((r) => r.value > 0 && <span key={r.label} style={{ flex: `${r.value} 0 0`, background: r.color }} />)}
        </div>
      )}
      <dl className="mt-2 divide-y-2 divide-cardline/50">
        {rows.map((r) => (
          <FigureRow
            key={r.label}
            label={<><Swatch color={r.color} />{r.label}{r.note && <span className="font-semibold text-ink-soft">, {r.note}</span>}</>}
            value={rs(r.value)}
          />
        ))}
      </dl>
      <HowItWorks label="What moves this number">
        <p>Buying stock moves value from cash to stock, so restocking never lowers your score. Only returns and money spent outside the shop do.</p>
        <p>
          Awaiting payout is delivered cash the courier hasn&rsquo;t handed over yet. Match it on the{" "}
          <Link href="/orders" className="text-sky-dark underline">Orders page</Link> when the payout lands.
        </p>
        <p>
          Bank cash and other stock are typed in by you. <a {...hashLink("setup/score")} className="text-sky-dark underline">Update them</a>
        </p>
      </HowItWorks>
    </Block>
  );
}

function CashFlowBlock({ cash }: { cash: CashFlow }) {
  return (
    <Block title="Cash flow">
      <dl className="divide-y-2 divide-cardline/50">
        <FigureRow label="In hand" value={rs(cash.collected)} />
        <FigureRow label="Held by the courier" value={rs(cash.floating)} />
        <FigureRow label="Tied up in stock" value={rs(cash.tiedInStock)} />
        <FigureRow
          label="Expected to land"
          note={`Parcels on the road, minus your ${cash.returnRatePct}% return rate`}
          value={rs(cash.expectedLanding)}
          tone="text-frog-dark"
        />
        {cash.prepaidThisMonth > 0 && (
          <FigureRow
            label="Paid by transfer"
            note={`${plural(cash.prepaidThisMonthCount, "order")} this month, straight to your bank`}
            value={rs(cash.prepaidThisMonth)}
          />
        )}
      </dl>
      {cash.prepaidThisMonth > 0 && (
        <p className="mt-1 text-xs font-semibold text-ink-soft">
          Orders you marked not paid are left out. Ones you haven&rsquo;t checked yet are counted.
          <Link href="/bank-transfers" className="flex min-h-11 w-fit items-center font-extrabold text-sky-dark underline">Check who paid</Link>
        </p>
      )}
    </Block>
  );
}

const roas = (w: AdWindow) => (w.spend > 0 ? `${(w.revenue / w.spend).toFixed(2)}×` : "–");

function AdSpendBlock({ adPerf, refreshKey, onChanged }: { adPerf: Metrics["adPerf"]; refreshKey: number; onChanged: () => void }) {
  const [spend, setSpend] = useState<AdSpend[]>([]);
  const [day, setDay] = useState(() => colomboDay(Date.now()));
  // Null shows what is already saved for the chosen day.
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [daysMissing, setDaysMissing] = useState(false);

  const load = useCallback(async () => {
    try {
      setSpend((await sendJson<{ spend: AdSpend[] }>("/api/adspend", "GET")).spend);
      setDaysMissing(false);
    } catch {
      setDaysMissing(true);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(load, 0);
    return () => window.clearTimeout(timer);
  }, [load, refreshKey]);

  const existing = spend.find((s) => s.day === day);
  const amount = typed ?? (existing ? String(existing.amount) : "");
  const value = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(value) && value >= 0 && day !== "";

  const pickDay = (next: string) => {
    setDay(next);
    setTyped(null);
    setSaved(false);
    setError(null);
  };

  async function save() {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson("/api/adspend", "POST", { day, amount: value });
      // Shown straight away; the reload below only confirms it.
      setSpend((list) => [{ day, amount: value }, ...list.filter((s) => s.day !== day)].sort((a, b) => b.day.localeCompare(a.day)));
      setTyped(null);
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(`Not saved. ${reasonOf(err)}`);
    } finally {
      setBusy(false);
    }
  }

  const { last7, last14 } = adPerf;
  const strong = last7.spend > 0 && last7.revenue >= last7.spend * 3;
  const perDelivery = last7.spend > 0 && last7.deliveredCount > 0 ? rs(last7.spend / last7.deliveredCount) : null;

  return (
    <Block title="Ads">
      <dl className="divide-y-2 divide-cardline/50">
        <FigureRow
          label="Return on ad spend, 7 days"
          note={perDelivery ? `${perDelivery} of ads per delivery` : undefined}
          value={roas(last7)}
          tone={strong ? "text-frog-dark" : "text-ink"}
        />
        <FigureRow label="Return on ad spend, 14 days" note={`${rs(last14.spend)} spent`} value={roas(last14)} />
        <FigureRow label="Spent, 7 days" value={rs(last7.spend)} />
        <FigureRow label="Delivered revenue, 7 days" note={plural(last7.deliveredCount, "order")} value={rs(last7.revenue)} />
      </dl>

      <form
        className="mt-3 border-t-2 border-cardline/50 pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h3 className="mb-2 font-display text-base font-extrabold text-ink">Log a day&rsquo;s spend</h3>
        <div className="grid grid-cols-2 gap-3">
          <label className={LABEL}>
            Day
            <input type="date" className={`${INPUT} mt-1`} value={day} onChange={(e) => pickDay(e.target.value)} />
          </label>
          <label className={LABEL}>
            Spent (Rs.)
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step="any"
              className={`${INPUT} mt-1`}
              placeholder="e.g. 2500"
              value={amount}
              onChange={(e) => {
                setTyped(e.target.value);
                setSaved(false);
              }}
            />
          </label>
        </div>
        <Button type="submit" disabled={busy || !valid} className="mt-3 min-h-12 w-full">
          {busy ? "Saving…" : "Save day"}
        </Button>
        {error && <ErrorNote className="mt-2">{error}</ErrorNote>}
        {saved && !error && (
          <p role="status" className="mt-2 text-sm font-bold text-frog-dark">
            Saved {rs(value)} for {shortDay(day)}.
          </p>
        )}
      </form>

      {daysMissing ? (
        <p className="mt-2 text-sm font-semibold text-ink-soft">
          The days you logged didn&rsquo;t load.{" "}
          <button type="button" onClick={() => void load()} className={TEXT_BUTTON.replace("-mx-2", "")}>Try again</button>
        </p>
      ) : (
        spend.length > 0 && (
          <div className="-mx-4 mt-3 flex gap-1.5 overflow-x-auto pb-2 pl-4 pr-14 [mask-image:linear-gradient(to_left,transparent,black_3.5rem)] [scrollbar-width:thin] sm:-mx-5 sm:pl-5" role="group" aria-label="Logged days, tap one to change it">
            {spend.slice(0, 14).map((s) => (
              <button
                key={s.day}
                type="button"
                aria-pressed={s.day === day}
                onClick={() => pickDay(s.day)}
                className={`min-h-11 shrink-0 rounded-xl px-3 text-left font-display text-xs font-bold leading-tight ${FOCUS_RING} focus-visible:ring-inset ${
                  s.day === day ? "bg-pond text-frog-dark" : "bg-surface-soft text-ink-soft hover:text-ink"
                }`}
              >
                {shortDay(s.day)}
                <span className="block text-sm font-extrabold tabular-nums">{rs(s.amount)}</span>
              </button>
            ))}
          </div>
        )
      )}
      <HowItWorks label="How ad returns are counted">
        <p>
          Return on ad spend (ROAS) is delivered cash divided by what you spent on ads. A sale counts on the day it is delivered, so
          give a new campaign 2 to 3 days before you judge it.
        </p>
      </HowItWorks>
    </Block>
  );
}

// Same delivered-day accounting as the profit block, so the figures agree.
function Months({ months }: { months: MonthStat[] }) {
  const best = Math.max(...months.map((m) => m.revenue), 1);
  const newestFirst = [...months].reverse();
  const hasData = months.some((m) => m.shipped > 0 || m.delivered > 0);
  const tone = (m: MonthStat) => (m.netProfit >= 0 ? "text-frog-dark" : "text-flame-dark");
  return (
    <Block title="Month by month" className="lg:col-span-2">
      {!hasData ? (
        <p className="text-sm font-semibold text-ink-soft">Ship a few orders and your first month shows up here.</p>
      ) : (
        <>
          <ul className="divide-y-2 divide-cardline/50 md:hidden">
            {newestFirst.map((m, i) => (
              <li key={m.key} className="py-3 first:pt-0">
                <div className="flex items-baseline justify-between gap-3">
                  <h3 className="font-display text-base font-extrabold text-ink">
                    {m.label}
                    {i === 0 && <span className="text-sm font-bold text-ink-soft"> so far</span>}
                  </h3>
                  <p className={`font-display text-base font-extrabold tabular-nums ${tone(m)}`}>
                    <span className="sr-only">Net profit </span>
                    {rs(m.netProfit)}
                  </p>
                </div>
                <div className="mt-0.5 flex justify-between gap-3 text-xs font-semibold text-ink-soft">
                  <span>{rs(m.revenue)} revenue</span>
                  <span>{m.marginPct}% margin</span>
                </div>
                <Meter pct={(m.revenue / best) * 100} className="my-1.5 h-2" />
                <p className="text-xs font-semibold text-ink-soft">
                  {m.shipped} shipped, {m.delivered} delivered, <span className={m.returned > 0 ? "font-extrabold text-flame-dark" : ""}>{m.returned} returned</span>
                </p>
              </li>
            ))}
          </ul>
          <table className="hidden w-full text-right text-sm font-bold tabular-nums text-ink md:table">
            <thead className="text-xs text-ink-soft">
              <tr className="[&>th]:pb-2 [&>th]:font-bold">
                <th className="text-left">Month</th>
                <th>Shipped</th>
                <th>Delivered</th>
                <th>Returned</th>
                <th className="w-[30%] pl-8 text-left">Revenue</th>
                <th>Net profit</th>
                <th>Margin</th>
              </tr>
            </thead>
            <tbody>
              {newestFirst.map((m, i) => (
                <tr key={m.key} className="border-t-2 border-cardline/50 [&>*]:py-2.5">
                  <th className="text-left font-display font-extrabold">
                    {m.label}
                    {i === 0 && <span className="font-bold text-ink-soft"> so far</span>}
                  </th>
                  <td>{m.shipped}</td>
                  <td>{m.delivered}</td>
                  <td className={m.returned > 0 ? "text-flame-dark" : ""}>{m.returned}</td>
                  <td className="pl-8">
                    <span className="flex items-center gap-3">
                      <Meter pct={(m.revenue / best) * 100} className="h-2.5 flex-1" />
                      <span className="w-28 shrink-0">{rs(m.revenue)}</span>
                    </span>
                  </td>
                  <td className={`font-display font-extrabold ${tone(m)}`}>{rs(m.netProfit)}</td>
                  <td>{m.marginPct}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Block>
  );
}
