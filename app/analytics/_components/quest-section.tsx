"use client";

import { useState } from "react";
import type { Badge, Metrics } from "@/lib/metrics";
import { Coach, useColomboCountdown, type CoachLine } from "../../components/coach";
import { ActivityChart, CountUp, Flame, ProgressRing } from "../../components/ui";
import { DayPath } from "./day-path";
import { Block, FOCUS_RING, Meter, COLUMN, TEXT_BUTTON, plural, rs } from "./shared";

export function QuestSection({ metrics }: { metrics: Metrics }) {
  const countdown = useColomboCountdown();
  const { quests } = metrics;
  const done = quests.filter((q) => q.done).length;
  const allDone = quests.length > 0 && done === quests.length;

  return (
    // Two free-standing columns on a wide screen. On a phone the columns dissolve
    // and the chart drops below the streak and level.
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:items-start lg:gap-5">
      <div className={COLUMN}>
      <section
        aria-labelledby="day-path"
        className={`card3d relative min-w-0 overflow-hidden !bg-sky-tint p-4 sm:p-6 ${allDone ? "!border-gold" : "!border-sky/50"}`}
      >
        <Ripples />
        <div className="relative">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 id="day-path" className="font-display text-2xl font-extrabold leading-tight text-ink">
              {allDone ? "All clear!" : "Today’s path"}
            </h2>
            <p className="text-right text-sm font-bold text-ink-soft">
              {done} of {quests.length} done
              <span className="block text-xs">New quests in {countdown.label}</span>
            </p>
          </div>
          <Coach lines={coachLines(metrics, countdown.label)} mascot={false} className="mb-3" />
          {quests.length > 0 && <DayPath quests={quests} />}
        </div>
      </section>
      <Block
        className="max-lg:order-1"
        title="Last 14 days"
        aside={
          <span className="text-xs font-bold text-ink-soft">
            {metrics.days.reduce((s, d) => s + d.dispatched, 0)} dispatched, {metrics.days.reduce((s, d) => s + d.delivered, 0)} delivered
          </span>
        }
      >
        <ActivityChart days={metrics.days} goal={metrics.dailyGoal} />
      </Block>
      </div>
      <div className={COLUMN}>
        <Streak metrics={metrics} timeLeft={countdown.label} />
        <Level metrics={metrics} />
        <Badges badges={metrics.badges} />
      </div>
    </div>
  );
}

// Urgency first, then hype.
function coachLines(metrics: Metrics, timeLeft: string): CoachLine[] {
  const lines: CoachLine[] = [];
  const streak = metrics.dispatchStreakDays;
  const toLevel = metrics.levelTarget - metrics.levelCount;
  if (metrics.streakAtRisk) {
    lines.push({ text: `🚨 Red alert! Your ${streak}-day streak burns out in ${timeLeft}. One dispatch. That’s all it takes.` });
  }
  const next = metrics.quests.find((q) => !q.done);
  lines.push(
    next
      ? { text: `Next hop: “${next.label}”. ${next.target - next.progress} to go. I believe in you. Mostly.` }
      : { text: "🏆 Every quest cleared. Absolute legend behaviour. See you at midnight for a fresh path!" }
  );
  if (metrics.levelProgressPct < 100 && toLevel > 0 && toLevel <= 5) {
    lines.push({ text: `👑 ${plural(toLevel, "order")} from level ${metrics.level + 1}. I’m already practising my celebration dance.` });
  }
  if (metrics.bestStreakDays > 0 && streak < metrics.bestStreakDays) {
    lines.push({ text: `📈 Record streak: ${plural(metrics.bestStreakDays, "day")}. Current: ${streak}. You gonna let past-you win?` });
  }
  const near = closestFirst(metrics.badges).find((b) => share(b) >= 0.6);
  if (near) {
    lines.push({
      text: `🏅 “${near.name}” is ${(near.target! - near.progress!).toLocaleString("en-LK")} away. That badge is basically yours already.`,
    });
  }
  return lines;
}

function Ripples() {
  return (
    <svg aria-hidden="true" viewBox="0 0 200 200" className="pointer-events-none absolute -bottom-20 -right-24 h-56 w-56 text-sky opacity-20 sm:-bottom-14 sm:-right-14 sm:h-64 sm:w-64">
      {[28, 52, 76, 98].map((r) => (
        <ellipse key={r} cx="100" cy="100" rx={r} ry={r * 0.62} fill="none" stroke="currentColor" strokeWidth="3" />
      ))}
    </svg>
  );
}

function Streak({ metrics, timeLeft }: { metrics: Metrics; timeLeft: string }) {
  const streak = metrics.dispatchStreakDays;
  return (
    <Block
      title="Streak"
      aside={
        <span className="text-xs font-bold text-ink-soft">
          Record {plural(metrics.bestStreakDays, "day")} · best day {plural(metrics.bestDay, "parcel")}
        </span>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <p className="flex items-baseline gap-2">
          <span className="font-display text-5xl font-extrabold leading-none text-flame-dark">{streak}</span>
          <span className="text-sm font-bold text-ink">{streak === 1 ? "day" : "days"} in a row</span>
        </p>
        <div className="flex gap-0.5" role="img" aria-label={`${Math.min(streak, 7)} of the last 7 flames lit`}>
          {Array.from({ length: 7 }, (_, i) => (
            <Flame key={i} size={26} dim={i < 7 - Math.min(streak, 7)} />
          ))}
        </div>
      </div>
      {metrics.streakAtRisk ? (
        <p className="danger-pulse mt-3 rounded-xl border-2 border-flame bg-flame-tint px-3 py-2 text-sm font-extrabold text-flame-dark">
          At risk! Ship one order in the next {timeLeft} to save it.
        </p>
      ) : (
        <p className="mt-2 text-sm font-semibold text-ink-soft">
          {streak > 0 ? "Safe for today. See you tomorrow." : "Dispatch an order today to start a streak."}
        </p>
      )}
    </Block>
  );
}

function Level({ metrics }: { metrics: Metrics }) {
  const complete = metrics.levelProgressPct >= 100;
  const left = Math.max(0, metrics.levelTarget - metrics.levelCount);
  const color = complete ? "var(--color-gold)" : "var(--color-frog)";
  return (
    <section aria-labelledby="level" className={`min-w-0 rounded-[1.4rem] border-2 bg-surface p-4 sm:p-5 ${complete ? "border-gold" : "border-cardline"}`}>
      <div className="flex items-center gap-4">
        <div className="shrink-0">
          <ProgressRing value={metrics.levelProgressPct} size={84} stroke={10} color={color}>
            <span className="font-display text-4xl font-extrabold leading-none text-ink">{metrics.level}</span>
          </ProgressRing>
        </div>
        <div className="min-w-0 flex-1">
          <h2 id="level" className="font-display text-lg font-extrabold leading-tight text-ink">
            Level {metrics.level} operator
          </h2>
          <p className="text-sm font-bold text-ink-soft">
            {metrics.levelCount.toLocaleString("en-LK")} of {metrics.levelTarget.toLocaleString("en-LK")} orders shipped ({metrics.levelProgressPct}%)
          </p>
          <p className={`mt-1 text-sm font-extrabold ${complete ? "text-gold-dark" : "text-frog-dark"}`}>
            {complete ? `Level ${metrics.level} complete. Keep the volume up!` : `${plural(left, "more order")} to reach level ${metrics.level + 1}`}
          </p>
        </div>
      </div>
      <dl className="mt-4 grid grid-cols-[1fr_1fr_1.5fr] gap-2 border-t-2 border-cardline/50 pt-3">
        <Total label="Dispatched" value={<CountUp value={metrics.totalPackages} format={wholeNumber} />} />
        <Total label="Delivered" value={<CountUp value={metrics.delivered} format={wholeNumber} />} />
        <Total label="With courier" value={<CountUp value={metrics.cashInFlight} format={rs} />} />
      </dl>
    </section>
  );
}

const wholeNumber = (n: number) => Math.round(n).toLocaleString("en-LK");

function Total({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-bold text-ink-soft">{label}</dt>
      <dd className="break-words font-display text-base font-extrabold leading-tight tabular-nums text-ink sm:text-lg">{value}</dd>
    </div>
  );
}

// ---- Badges --------------------------------------------------------------------

const share = (b: Badge) => (b.target && b.progress !== undefined ? b.progress / b.target : 0);
const closestFirst = (badges: Badge[]) => badges.filter((b) => !b.earned).sort((a, b) => share(b) - share(a));

const EARNED_SHOWN = 8;
const LOCKED_SHOWN = 3;

function Badges({ badges }: { badges: Badge[] }) {
  const [allEarned, setAllEarned] = useState(false);
  const [allLocked, setAllLocked] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const earned = badges.filter((b) => b.earned);
  const locked = closestFirst(badges);
  const open = earned.find((b) => b.id === openId);

  return (
    <Block
      className="max-lg:order-2"
      title="Badges"
      aside={
        <span className="text-sm font-extrabold text-gold-dark">
          {earned.length} of {badges.length} earned
        </span>
      }
    >
      {earned.length > 0 && (
        <>
          <p className="mb-2 text-sm font-semibold text-ink-soft" aria-live="polite">
            {open ? (
              <>
                <strong className="font-extrabold text-ink">{open.name}:</strong> {open.desc}
              </>
            ) : (
              "Tap a badge to see how you won it."
            )}
          </p>
          <ul className="grid grid-cols-4 gap-x-1.5 gap-y-3 sm:grid-cols-8 lg:grid-cols-4">
            {(allEarned ? earned : earned.slice(0, EARNED_SHOWN)).map((b) => (
              <li key={b.id}>
                <button
                  type="button"
                  aria-pressed={b.id === openId}
                  onClick={() => setOpenId(b.id === openId ? null : b.id)}
                  className={`flex w-full flex-col items-center gap-1 rounded-xl py-1 ${FOCUS_RING}`}
                >
                  <span
                    className={`flex h-12 w-12 items-center justify-center rounded-full border-2 border-gold text-2xl transition-transform ${
                      b.id === openId ? "scale-110 bg-gold" : "bg-gold/20"
                    }`}
                  >
                    {b.emoji}
                  </span>
                  <span className="text-center font-display text-xs font-extrabold leading-tight text-ink">{b.name}</span>
                </button>
              </li>
            ))}
          </ul>
          {earned.length > EARNED_SHOWN && (
            <button type="button" aria-expanded={allEarned} onClick={() => setAllEarned((v) => !v)} className={`mt-1 ${TEXT_BUTTON}`}>
              {allEarned ? "Show fewer" : `Show all ${earned.length} earned`}
            </button>
          )}
        </>
      )}
      {locked.length > 0 && (
        <div className={earned.length > 0 ? "mt-2 border-t-2 border-cardline/50 pt-3" : ""}>
          <h3 className="font-display text-sm font-extrabold text-ink">Next to unlock</h3>
          <ul className="divide-y-2 divide-cardline/50">
            {(allLocked ? locked : locked.slice(0, LOCKED_SHOWN)).map((b) => (
              <li key={b.id} className="flex items-center gap-3 py-2">
                <span aria-hidden="true" className="text-2xl opacity-50 grayscale">{b.emoji}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-extrabold leading-tight text-ink">{b.name}</p>
                  <p className="text-xs font-semibold text-ink-soft">{b.desc}</p>
                </div>
                {b.target !== undefined && b.progress !== undefined && (
                  <div className="w-24 shrink-0 text-right">
                    <span className="font-display text-xs font-extrabold tabular-nums text-ink-soft">
                      {b.progress.toLocaleString("en-LK")}/{b.target.toLocaleString("en-LK")}
                    </span>
                    <Meter pct={share(b) * 100} color="var(--color-gold)" />
                  </div>
                )}
              </li>
            ))}
          </ul>
          {locked.length > LOCKED_SHOWN && (
            <button type="button" aria-expanded={allLocked} onClick={() => setAllLocked((v) => !v)} className={`mt-1 ${TEXT_BUTTON}`}>
              {allLocked ? "Show fewer" : `Show all ${locked.length} locked`}
            </button>
          )}
        </div>
      )}
    </Block>
  );
}
