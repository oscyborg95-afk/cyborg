"use client";

import { Button } from "../../components/ui";
import { ErrorNote, FOCUS_RING } from "./shared";

export type SaveState = { step: "idle" | "saving" | "saved" } | { step: "failed"; reason: string };

/** One bar for every Setup group, because the settings save as one. */
export function SaveBar({ dirty, state, onSave, onDiscard }: { dirty: boolean; state: SaveState; onSave: () => void; onDiscard: () => void }) {
  const saving = state.step === "saving";
  if (!dirty && !saving && state.step !== "saved") return null;
  return (
    <section
      aria-label="Unsaved settings"
      className="selection-bar fixed inset-x-3 z-30 mx-auto max-w-xl rounded-[1.4rem] border-2 border-b-[6px] border-frog-edge bg-surface p-2.5 shadow-2xl"
    >
      {state.step === "failed" && <ErrorNote className="mb-2">Not saved. {state.reason} What you typed is still here.</ErrorNote>}
      <div className="flex items-center gap-1.5">
        <p role="status" className="min-w-0 flex-1 pl-1.5 font-display text-base font-extrabold leading-tight text-ink">
          {dirty || saving ? "Unsaved changes" : "Saved"}
        </p>
        {(dirty || saving) && (
          <>
            <button
              type="button"
              onClick={onDiscard}
              disabled={saving}
              className={`min-h-11 rounded-xl px-3 font-display text-sm font-extrabold text-ink-soft hover:bg-surface-soft disabled:opacity-60 ${FOCUS_RING}`}
            >
              Discard
            </button>
            <Button onClick={onSave} disabled={saving} className="min-h-11 !px-5 !py-0">
              {saving ? "Saving…" : "Save"}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
