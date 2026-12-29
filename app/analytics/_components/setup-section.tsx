"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { splitVariants, hasLink } from "@/lib/welcome-policy";
import { WELCOME_KEYS } from "@/lib/templates";
import type { BusinessSettings } from "@/lib/types";
import { useBackup } from "../../components/use-backup";
import { useWelcomePhotos, type WelcomePhotosState } from "../../components/welcome-photos";
import { BackupPanel, backupStatus } from "./backup-panel";
import { MessagesGroup, WelcomeGroup } from "./message-groups";
import { closeSetupGroup, hashLink, type SetupGroup } from "./route";
import { AiGroup, CourierGroup, ProfileGroup, ScoreGroup, type DraftProps } from "./settings-groups";
import { MESSAGE_KEYS, customText } from "./settings-draft";
import { Chevron, FOCUS_RING, plural, rs, useNow } from "./shared";

interface Status {
  text: string;
  warn?: boolean;
}

/**
 * A list of groups; opening one replaces the list on a phone and sits beside it
 * on a wide screen. This stays mounted once opened, so a backup or restore
 * keeps running while the owner looks at another section.
 */
export function SetupSection({
  group,
  saved,
  draft,
  onChange,
  changed,
  onRestored,
}: {
  group: SetupGroup | null;
  saved: BusinessSettings;
  changed: SetupGroup[];
  onRestored: () => void;
} & DraftProps) {
  const now = useNow();
  const backup = useBackup(saved.business_name);
  const photos = useWelcomePhotos();
  const keys = saved.gemini_api_key.split(/[\r\n]+/).filter((k) => k.trim()).length;
  const districts = Object.keys(saved.courier_cost_overrides ?? {}).length;
  const customized = MESSAGE_KEYS.filter((key) => customText(saved.templates, key)).length;

  const groups: { id: SetupGroup; icon: string; name: string; status: Status; body: () => ReactNode }[] = [
    {
      id: "backup",
      icon: "🛟",
      name: "Backup & restore",
      status: backupStatus(backup, now),
      body: () => <BackupPanel backup={backup} now={now} onRestored={onRestored} />,
    },
    {
      id: "profile",
      icon: "🏪",
      name: "Business profile",
      status:
        saved.business_name.trim() && saved.business_address.trim()
          ? { text: saved.business_name }
          : { text: "Name or address missing on invoices", warn: true },
      body: () => <ProfileGroup draft={draft} onChange={onChange} />,
    },
    {
      id: "score",
      icon: "🎯",
      name: "High-score inputs",
      status: { text: `${rs(saved.bank_cash)} in the bank` },
      body: () => <ScoreGroup draft={draft} onChange={onChange} />,
    },
    {
      id: "courier",
      icon: "🚚",
      name: "Courier rates",
      status:
        saved.courier_cost_base > 0
          ? { text: `${rs(saved.courier_cost_base)} a delivery${districts > 0 ? `, ${plural(districts, "district")} differ` : ""}` }
          : { text: "Not set, so profit looks too high", warn: true },
      body: () => <CourierGroup draft={draft} onChange={onChange} />,
    },
    {
      id: "ai",
      icon: "🤖",
      name: "AI address parsing",
      status: { text: keys > 0 ? `${plural(keys, "key")} saved` : "Using the built-in key" },
      body: () => <AiGroup draft={draft} onChange={onChange} />,
    },
    {
      id: "welcome",
      icon: "👋",
      name: "Automatic welcome",
      status: welcomeStatus(saved, photos),
      body: () => <WelcomeGroup draft={draft} onChange={onChange} photos={photos} />,
    },
    {
      id: "templates",
      icon: "💬",
      name: "WhatsApp messages",
      status: { text: customized > 0 ? `${customized} of ${MESSAGE_KEYS.length} in your own words` : "All standard" },
      body: () => <MessagesGroup draft={draft} onChange={onChange} />,
    },
  ];

  // Wide screens always show one group; a phone shows the list until one is tapped.
  const open = groups.find((g) => g.id === (group ?? "backup"))!;

  // Move the focus along with the view, so the keyboard and screen readers follow.
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLElement>(null);
  const previous = useRef(group);
  useEffect(() => {
    if (previous.current === group) return;
    if (group) heading.current?.focus({ preventScroll: true });
    else list.current?.querySelector<HTMLElement>(`[data-group="${previous.current}"]`)?.focus({ preventScroll: true });
    previous.current = group;
  }, [group]);

  return (
    <div className="lg:grid lg:grid-cols-[20rem_minmax(0,1fr)] lg:items-start lg:gap-6">
      <nav ref={list} aria-label="Setup groups" className={`lg:sticky lg:top-20 lg:block ${group ? "hidden" : ""}`}>
        <ul className="divide-y-2 divide-cardline/50 overflow-hidden rounded-[1.4rem] border-2 border-cardline bg-surface">
          {groups.map((g) => (
            <li key={g.id}>
              <a
                {...hashLink(`setup/${g.id}`)}
                data-group={g.id}
                aria-current={g.id === open.id && group ? "page" : undefined}
                className={`flex min-h-[4.25rem] items-center gap-3 px-4 py-2.5 transition-colors ${FOCUS_RING} focus-visible:ring-inset ${
                  g.id === open.id ? "hover:bg-surface-soft lg:bg-pond lg:hover:bg-pond" : "hover:bg-surface-soft"
                }`}
              >
                <span aria-hidden="true" className="w-8 shrink-0 text-center text-2xl">{g.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block font-display text-base font-extrabold leading-tight text-ink">{g.name}</span>
                  <span className={`block text-sm font-semibold leading-snug ${g.status.warn ? "text-flame-dark" : "text-ink-soft"}`}>
                    {g.status.text}
                  </span>
                  {changed.includes(g.id) && <span className="block text-sm font-extrabold leading-snug text-sky-dark">Unsaved changes</span>}
                </span>
                <Chevron className="text-ink-soft" />
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <section aria-labelledby="setup-group" className={`min-w-0 lg:block ${group ? "" : "hidden"}`}>
        <div className="mb-3 flex items-center gap-2">
          <button
            type="button"
            onClick={closeSetupGroup}
            aria-label="Back to all settings"
            className={`-ml-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-ink hover:bg-surface-soft lg:hidden ${FOCUS_RING}`}
          >
            <Chevron className="rotate-180 scale-150" />
          </button>
          <h2 id="setup-group" ref={heading} tabIndex={-1} className="font-display text-2xl font-extrabold leading-tight text-ink outline-none">
            {open.name}
          </h2>
        </div>
        {/* Keyed, so one group's half-typed numbers never show up in another's boxes. */}
        <div key={open.id}>{open.body()}</div>
      </section>
    </div>
  );
}

function welcomeStatus(saved: BusinessSettings, photos: WelcomePhotosState): Status {
  let on = 0;
  let blocked = 0;
  WELCOME_KEYS.forEach((key, slot) => {
    const versions = splitVariants(saved.templates?.[key] ?? "");
    if (versions.some((v) => !hasLink(v)) || photos.media.some((m) => m.slot === slot)) on++;
    else if (versions.length > 0) blocked++;
  });
  if (blocked > 0) return { text: `${plural(blocked, "message")} blocked by a link`, warn: true };
  return { text: on > 0 ? `${plural(on, "message")} on` : "Off" };
}
