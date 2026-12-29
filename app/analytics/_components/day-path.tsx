"use client";

import { useEffect, useState } from "react";
import type { Quest } from "@/lib/metrics";
import { Froggy } from "../../components/froggy";
import { Meter } from "./shared";

// Today's quests as lily pads. Cash hops from pad to pad and waits on the next
// one still to do. Rows share one height, so a pad's middle is always
// (index + 0.5) / count of the way down, whatever the labels wrap to.

const COLUMN = 96;
const PAD = 68;
const CASH = 58;
/** The path winds left and right instead of running straight down. */
const WIND = [0, 14, 28, 14];
const middleOf = (index: number) => PAD / 2 + WIND[index % WIND.length];

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function DayPath({ quests }: { quests: Quest[] }) {
  const next = quests.findIndex((q) => !q.done);
  const allDone = next === -1;
  const target = allDone ? quests.length - 1 : next;

  // One pad at a time on the way forward; straight back when a new day resets it.
  const [at, setAt] = useState(0);
  useEffect(() => {
    if (at === target) return;
    const skip = target < at || reducedMotion();
    const timer = window.setTimeout(() => setAt(skip ? target : at + 1), skip ? 0 : 480);
    return () => window.clearTimeout(timer);
  }, [at, target]);

  return (
    <ol className="relative grid auto-rows-fr">
      {quests.map((quest, i) => (
        <li key={quest.id} aria-current={i === next ? "step" : undefined} className="relative flex min-h-20 items-center gap-3">
          {i < quests.length - 1 && (
            <svg
              aria-hidden="true"
              viewBox={`0 0 ${COLUMN} 100`}
              preserveAspectRatio="none"
              className="absolute left-0 top-1/2 h-full"
              style={{ width: COLUMN }}
            >
              <path
                d={`M${middleOf(i)} 0 C${middleOf(i)} 50 ${middleOf(i + 1)} 50 ${middleOf(i + 1)} 100`}
                fill="none"
                stroke={quest.done ? "var(--color-frog)" : "var(--color-sky)"}
                strokeOpacity={quest.done ? 1 : 0.45}
                strokeWidth="6"
                strokeLinecap="round"
                strokeDasharray="0.1 12"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}
          <span className="relative z-10 shrink-0" style={{ width: COLUMN }}>
            <LilyPad quest={quest} hidden={i === at} style={{ marginLeft: middleOf(i) - PAD / 2 }} />
          </span>
          <div className="min-w-0 flex-1">
            <p
              className={`text-balance font-display font-extrabold leading-tight ${
                i === next ? "text-lg text-ink" : quest.done ? "text-base text-frog-dark" : "text-base text-ink"
              }`}
            >
              {quest.label}
            </p>
            {quest.done ? (
              <p className="mt-0.5 text-sm font-bold text-ink-soft">
                Done, {quest.progress}/{quest.target}
              </p>
            ) : (
              <div className="mt-1.5 flex items-center gap-2">
                <Meter pct={(quest.progress / Math.max(1, quest.target)) * 100} color="var(--color-gold)" className="h-3 min-w-0 max-w-56 flex-1" />
                <span className="shrink-0 font-display text-sm font-extrabold tabular-nums text-ink">
                  {quest.progress}/{quest.target}
                </span>
              </div>
            )}
          </div>
        </li>
      ))}
      <li
        aria-hidden="true"
        className="pointer-events-none absolute z-20 transition-[top,left] duration-[420ms] ease-in-out"
        style={{ left: middleOf(at) - CASH / 2, top: `calc(${((at + 0.5) / quests.length) * 100}% - ${CASH - 9}px)` }}
      >
        <div key={at} className={at > 0 ? "animate-hop" : undefined}>
          <Froggy mood={allDone && at === target ? "celebrate" : "happy"} size={CASH} bob={false} />
        </div>
      </li>
    </ol>
  );
}

/** A notched pad with a darker lip. Lit when its quest is done. */
function LilyPad({ quest, hidden, style }: { quest: Quest; hidden: boolean; style: React.CSSProperties }) {
  const top = quest.done ? "var(--color-frog)" : "color-mix(in srgb, var(--color-frog) 38%, var(--color-surface))";
  const lip = quest.done ? "var(--color-frog-edge)" : "color-mix(in srgb, var(--color-frog) 45%, var(--color-ink-soft))";
  const shape = "M34 20 60 8.5 C65 12 67 15.5 67 20 C67 30.5 52 38 34 38 C16 38 1 30.5 1 20 C1 9.5 16 2 34 2 C42 2 49 3.2 54.5 5.5 Z";
  return (
    <span className="relative block" style={{ ...style, width: PAD, height: 44 }} aria-hidden="true">
      <svg viewBox="0 0 68 44" width={PAD} height={44} className="block overflow-visible">
        <path d={shape} fill={lip} transform="translate(0 5)" />
        <path d={shape} fill={top} />
      </svg>
      {!hidden && (
        <span className={`absolute inset-x-0 -top-1.5 text-center text-2xl leading-10 ${quest.done ? "" : "opacity-70"}`}>{quest.emoji}</span>
      )}
      {quest.done && (
        <svg viewBox="0 0 20 20" width="20" height="20" className="absolute -bottom-1 right-0">
          <circle cx="10" cy="10" r="9" fill="var(--color-gold)" stroke="var(--color-surface)" strokeWidth="2" />
          <path d="m6 10.3 2.7 2.7L14 7.5" fill="none" stroke="var(--color-on-bright)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </span>
  );
}
