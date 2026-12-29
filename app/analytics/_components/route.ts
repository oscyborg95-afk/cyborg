"use client";

// Which part of the Quest page is open lives in the URL hash (#money,
// #setup/backup), so a reload, a shared link and the Back button all work.

import { useMemo, useSyncExternalStore, type MouseEvent } from "react";

export type SectionId = "quest" | "money" | "shop" | "setup";
const SECTIONS: readonly SectionId[] = ["quest", "money", "shop", "setup"];

export type SetupGroup = "backup" | "profile" | "score" | "courier" | "ai" | "welcome" | "templates";
const SETUP_GROUPS: readonly SetupGroup[] = ["backup", "profile", "score", "courier", "ai", "welcome", "templates"];

export interface QuestRoute {
  section: SectionId;
  /** Only in Setup. Null is the list of groups. */
  group: SetupGroup | null;
}

function parse(hash: string): QuestRoute {
  const [first, second] = hash.replace(/^#/, "").split("/");
  const section = SECTIONS.find((s) => s === first) ?? "quest";
  return { section, group: section === "setup" ? (SETUP_GROUPS.find((g) => g === second) ?? null) : null };
}

// Our own pushState calls fire no browser event, so go() sends one.
function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

/** The server never sees the hash, so it renders Quest and the browser corrects it. */
export function useQuestRoute(): QuestRoute {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => "");
  return useMemo(() => parse(hash), [hash]);
}

const announce = () => window.dispatchEvent(new Event("hashchange"));

function go(path: string) {
  if (window.location.hash === `#${path}`) return;
  const fromSetupList = window.location.hash === "#setup";
  window.history.pushState({ fromSetupList }, "", `#${path}`);
  announce();
}

/** Props for a real link that switches in place; new-tab clicks still work. */
export function hashLink(path: string) {
  return {
    href: `#${path}`,
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      go(path);
    },
  };
}

/** Closes a Setup group. Goes back when the list opened it, so history stays clean. */
export function closeSetupGroup() {
  if (window.history.state?.fromSetupList) {
    window.history.back();
    return;
  }
  window.history.replaceState(null, "", "#setup");
  announce();
}
