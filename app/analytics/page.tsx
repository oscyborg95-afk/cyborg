"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Metrics } from "@/lib/metrics";
import type { BusinessSettings, Product } from "@/lib/types";
import { BadgeQueue, LevelUpOverlay, useCelebrations } from "../components/celebrations";
import { useConfirm } from "../components/confirm-dialog";
import { Froggy } from "../components/froggy";
import { Button, Confetti } from "../components/ui";
import { MoneySection } from "./_components/money-section";
import type { ProductChange } from "./_components/products";
import { QuestSection } from "./_components/quest-section";
import { hashLink, useQuestRoute, type SectionId } from "./_components/route";
import { SaveBar, type SaveState } from "./_components/save-bar";
import { changedGroups, editsSince, type SettingsEdits } from "./_components/settings-draft";
import { SetupSection } from "./_components/setup-section";
import { ShopSection } from "./_components/shop-section";
import { FOCUS_RING, TEXT_BUTTON, reasonOf, sendJson } from "./_components/shared";

// The owner's scoreboard and settings: four sections on one page. This file
// loads the data and holds unsaved edits; the sections only show and change them.

const TABS: readonly { id: SectionId; label: string; icon: string }[] = [
  { id: "quest", label: "Quest", icon: "🏆" },
  { id: "money", label: "Money", icon: "💰" },
  { id: "shop", label: "Shop", icon: "📦" },
  { id: "setup", label: "Setup", icon: "⚙️" },
];

// Every reload re-reads the shop's whole history, so quick changes such as
// tapping + five times share one.
const RELOAD_DELAY = 1500;

export default function QuestPage() {
  const { section, group } = useQuestRoute();
  const { confirm, confirmDialog } = useConfirm();
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [saved, setSaved] = useState<BusinessSettings | null>(null);
  const [edits, setEdits] = useState<SettingsEdits>({});
  const [saveState, setSaveState] = useState<SaveState>({ step: "idle" });
  const [products, setProducts] = useState<Product[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [restores, setRestores] = useState(0);
  const { levelUp, newBadges, dismissLevelUp, dismissBadges } = useCelebrations(metrics);
  const confetti = useQuestConfetti(metrics);

  // ---- Loading -------------------------------------------------------------

  // Only the newest load may write: an older answer would undo a fresh change.
  const loadId = useRef(0);
  const reloadTimer = useRef(0);

  const load = useCallback(async () => {
    window.clearTimeout(reloadTimer.current);
    const id = ++loadId.current;
    const [board, list] = await Promise.all([
      sendJson<{ metrics: Metrics; settings: BusinessSettings }>("/api/metrics", "GET").catch(() => null),
      sendJson<{ products: Product[] }>("/api/products", "GET").catch(() => null),
    ]);
    if (id !== loadId.current) return;
    if (board) {
      setMetrics(board.metrics);
      setSaved(board.settings);
    }
    if (list) setProducts(list.products);
    setLoadFailed(!board);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(load, 0);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(reloadTimer.current);
    };
  }, [load]);

  const reloadSoon = useCallback(() => {
    loadId.current++;
    window.clearTimeout(reloadTimer.current);
    reloadTimer.current = window.setTimeout(load, RELOAD_DELAY);
  }, [load]);

  const changeProducts = (change: ProductChange) => {
    setProducts((list) => {
      if (!list) return list;
      if ("deletedId" in change) return list.filter((p) => p.id !== change.deletedId);
      const known = list.some((p) => p.id === change.saved.id);
      return known ? list.map((p) => (p.id === change.saved.id ? change.saved : p)) : [...list, change.saved];
    });
    reloadSoon();
  };

  // ---- Settings ------------------------------------------------------------

  const draft = useMemo(() => saved && { ...saved, ...edits }, [saved, edits]);
  const changed = useMemo(() => (saved && draft ? changedGroups(saved, draft) : []), [saved, draft]);
  const dirty = changed.length > 0;

  const changeSettings = (next: SettingsEdits) => {
    setEdits((current) => ({ ...current, ...next }));
    setSaveState((state) => (state.step === "saved" ? { step: "idle" } : state));
  };

  const saveSettings = async () => {
    if (!draft || saveState.step === "saving") return;
    setSaveState({ step: "saving" });
    try {
      const answer = await sendJson<{ settings: BusinessSettings }>("/api/settings", "POST", draft);
      setSaved(answer.settings);
      setEdits((current) => editsSince(current, draft));
      setSaveState({ step: "saved" });
      await load();
    } catch (error) {
      setSaveState({ step: "failed", reason: reasonOf(error) });
    }
  };

  const discard = async () => {
    const ok = await confirm({
      title: "Discard your changes?",
      message: "Everything you typed in Setup since the last save is lost.",
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      danger: true,
    });
    if (!ok) return;
    setEdits({});
    setSaveState({ step: "idle" });
  };

  useEffect(() => {
    if (saveState.step !== "saved") return;
    const timer = window.setTimeout(() => setSaveState({ step: "idle" }), 2500);
    return () => window.clearTimeout(timer);
  }, [saveState]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // ---- Sections ------------------------------------------------------------

  // Money and Setup fetch more when they mount, so each waits for its first
  // visit. After that they stay mounted: typing and a running restore survive.
  const [visited, setVisited] = useState<readonly SectionId[]>([]);
  if (!visited.includes(section)) setVisited([...visited, section]);

  // The scroll container is the layout's <main>, not the window.
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    root.current?.closest(".app-content")?.scrollTo(0, 0);
  }, [section, group]);

  if (loadFailed && (!metrics || !saved)) {
    return (
      <div className="mx-auto flex max-w-5xl flex-col items-center gap-2 px-4 py-16 text-center" role="alert">
        <Froggy mood="thinking" size={96} />
        <h1 className="font-display text-xl font-extrabold text-ink">Your quest did not load</h1>
        <p className="max-w-sm text-sm font-semibold text-ink-soft">
          Your orders and settings are safe. Check your connection, then try again.
        </p>
        <Button
          onClick={() => {
            setLoadFailed(false); // back to the skeleton while it tries
            void load();
          }}
          className="mt-2 min-h-12"
        >
          Try again
        </Button>
      </div>
    );
  }

  const views: Record<SectionId, React.ReactNode> | null =
    metrics && saved && draft
      ? {
          quest: <QuestSection metrics={metrics} />,
          money: <MoneySection metrics={metrics} refreshKey={restores} onChanged={reloadSoon} />,
          shop: <ShopSection metrics={metrics} products={products} onRetry={() => void load()} onProductChange={changeProducts} />,
          setup: (
            <SetupSection
              group={group}
              saved={saved}
              draft={draft}
              changed={changed}
              onChange={changeSettings}
              onRestored={() => {
                setRestores((n) => n + 1);
                void load();
              }}
            />
          ),
        }
      : null;

  return (
    <div ref={root} className={dirty ? "pb-28" : "pb-4 lg:pb-8"}>
      <h1 className="sr-only">Quest</h1>
      <Confetti key={confetti} run={confetti > 0} />
      {levelUp !== null && <LevelUpOverlay level={levelUp} onClose={dismissLevelUp} />}
      {levelUp === null && newBadges.length > 0 && <BadgeQueue badges={newBadges} onDone={dismissBadges} />}
      {confirmDialog}

      {/* On a phone lying flat or with the keyboard up there is no room to keep this stuck. */}
      <div className="sticky top-0 z-20 border-b-2 border-cardline bg-cream px-3 py-1.5 [@media(max-height:26rem)]:static">
        <nav aria-label="Quest page sections" className="mx-auto grid max-w-6xl grid-cols-4 gap-1 sm:px-3 lg:max-w-xl">
          {TABS.map((tab) => {
            const on = tab.id === section;
            return (
              <a
                key={tab.id}
                {...hashLink(tab.id)}
                aria-current={on ? "page" : undefined}
                className={`flex min-h-12 items-center justify-center gap-1.5 rounded-2xl border-b-4 font-display text-[0.95rem] font-extrabold transition-colors ${FOCUS_RING} ${
                  on ? "border-frog-edge bg-frog text-on-bright" : "border-transparent text-ink-soft hover:bg-surface-soft hover:text-ink"
                }`}
              >
                <span aria-hidden="true">{tab.icon}</span>
                <span className="relative">
                  {tab.label}
                  {tab.id === "shop" && metrics?.reorder.some((r) => r.urgent) && <Dot text="stock is running out" />}
                  {tab.id === "setup" && dirty && <Dot text="unsaved changes" />}
                </span>
              </a>
            );
          })}
        </nav>
      </div>

      <div className="mx-auto max-w-6xl px-3 pt-3 sm:px-6 sm:pt-5">
        {loadFailed && (
          <p role="alert" className="mb-2 text-sm font-bold text-flame-dark">
            Couldn&rsquo;t refresh, so these numbers may be old.{" "}
            <button type="button" onClick={() => void load()} className={TEXT_BUTTON.replace("-mx-2", "")}>Try again</button>
          </p>
        )}
        {views ? (
          TABS.filter((tab) => visited.includes(tab.id)).map((tab) => (
            <div key={tab.id} hidden={tab.id !== section}>
              {views[tab.id]}
            </div>
          ))
        ) : (
          <Skeleton />
        )}
      </div>

      <SaveBar dirty={dirty} state={saveState} onSave={() => void saveSettings()} onDiscard={() => void discard()} />
    </div>
  );
}

function Dot({ text }: { text: string }) {
  return (
    <span className="absolute -right-2 -top-1 h-2.5 w-2.5 rounded-full border-2 border-cream bg-flame">
      <span className="sr-only">, {text}</span>
    </span>
  );
}

function Skeleton() {
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:gap-5" aria-busy="true" aria-label="Loading your quest">
      <div className="card3d flex flex-col gap-5 p-5 lg:row-span-2">
        <div className="flex items-center gap-4">
          <Froggy mood="thinking" size={64} />
          <p className="font-display text-lg font-extrabold text-ink">Loading your quest…</p>
        </div>
        {[0, 1, 2].map((n) => (
          <div key={n} className="flex items-center gap-4">
            <div className="h-10 w-16 shrink-0 animate-pulse rounded-full bg-track" />
            <div className="h-5 flex-1 animate-pulse rounded-lg bg-track" />
          </div>
        ))}
      </div>
      {[0, 1].map((n) => (
        <div key={n} className="h-36 animate-pulse rounded-[1.4rem] bg-track/60" />
      ))}
    </div>
  );
}

/** Goes up by one each time the board earns a burst: a finished level (once a visit) or today's quests (once a day). */
function useQuestConfetti(metrics: Metrics | null): number {
  const [bursts, setBursts] = useState(0);
  const levelDone = useRef(false);
  useEffect(() => {
    if (!metrics) return;
    let burst = false;
    if (metrics.levelProgressPct >= 100 && !levelDone.current) {
      levelDone.current = true;
      burst = true;
    }
    if (metrics.quests.length > 0 && metrics.quests.every((q) => q.done)) {
      const today = metrics.days[metrics.days.length - 1]?.key ?? "";
      try {
        if (localStorage.getItem("dc:questsClearDay") !== today) {
          localStorage.setItem("dc:questsClearDay", today);
          burst = true;
        }
      } catch {
        // private mode: no confetti rather than confetti on every load
      }
    }
    if (burst) window.setTimeout(() => setBursts((n) => n + 1), 0);
  }, [metrics]);
  return bursts;
}
