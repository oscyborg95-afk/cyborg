"use client";

import { useId, useState } from "react";
import { describeSkipped, MAX_PICKED_INVOICES, type PrintPlan, type SkippedGroup } from "@/lib/order-list";
import { Button } from "../components/ui";

/** Rises when orders are ticked: what is ticked, and the two things to do with it. */
export function SelectionBar({
  count,
  cod,
  bookable,
  bookSkipped,
  selfDeliverable,
  print,
  bookDisabled,
  onClear,
  onBook,
  onSelfDeliver,
  onPrint,
}: {
  count: number;
  /** What the ticked orders bring in, in words. */
  cod: string;
  bookable: number;
  bookSkipped: SkippedGroup[];
  /** How many of them the owner may deliver personally. */
  selfDeliverable: number;
  print: PrintPlan;
  bookDisabled: boolean;
  onClear: () => void;
  onBook: () => void;
  onSelfDeliver: () => void;
  onPrint: () => void;
}) {
  const [showWhy, setShowWhy] = useState(false);
  const whyId = useId();
  const left = (groups: SkippedGroup[]) => groups.reduce((sum, group) => sum + group.count, 0);
  const tooMany = print.ids.length > MAX_PICKED_INVOICES;
  const notes = [
    bookable > 0 && bookSkipped.length > 0 && `Book skips ${describeSkipped(bookSkipped)}.`,
    print.ids.length > 0 && print.skipped.length > 0 && `Print skips ${describeSkipped(print.skipped)}.`,
    bookable === 0 && print.ids.length === 0 && "Nothing here to book or print.",
    tooMany && `Print takes up to ${MAX_PICKED_INVOICES} at a time.`,
  ].filter(Boolean);
  // Phones get one line; tapping the count opens the full reasons.
  const brief = [
    left(bookSkipped) > 0 && `${left(bookSkipped)} can’t be booked`,
    left(print.skipped) > 0 && `${left(print.skipped)} can’t print`,
    tooMany && "too many to print",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <section
      aria-label="Ticked orders"
      className="selection-bar fixed inset-x-3 z-30 mx-auto max-w-3xl rounded-[1.4rem] border-2 border-b-[6px] border-frog-edge bg-surface p-2.5 shadow-2xl sm:p-3"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="relative min-w-0 flex-1 pl-1">
          <p className="font-display text-base font-extrabold leading-tight text-ink" aria-live="polite">
            {count} ticked
            <span className="block truncate text-xs font-bold text-ink-soft">{cod}</span>
          </p>
          {brief && (
            <button
              type="button"
              aria-expanded={showWhy}
              aria-controls={whyId}
              onClick={() => setShowWhy((v) => !v)}
              className="block w-full truncate rounded-lg text-left text-xs font-semibold leading-5 text-ink-soft underline decoration-cardline underline-offset-2 outline-none before:absolute before:inset-0 focus-visible:ring-2 focus-visible:ring-frog sm:hidden"
            >
              {brief}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={onClear}
          className="min-h-11 rounded-xl px-3 font-display text-sm font-extrabold text-ink-soft outline-none hover:bg-surface-soft focus-visible:ring-2 focus-visible:ring-frog sm:order-none"
        >
          Clear
        </button>
        <div className={`grid w-full gap-2 sm:flex sm:w-auto ${selfDeliverable > 0 ? "grid-cols-3" : "grid-cols-2"}`}>
          <Button
            tone={bookable > 0 ? "frog" : "ghost"}
            onClick={onBook}
            disabled={bookable === 0 || bookDisabled}
            className="min-h-12 whitespace-nowrap !px-3 text-sm sm:!px-5"
          >
            🚀 Book {bookable}
          </Button>
          {selfDeliverable > 0 && (
            <Button
              tone="ghost"
              onClick={onSelfDeliver}
              disabled={bookDisabled}
              aria-label={`Deliver ${selfDeliverable} myself`}
              className="min-h-12 whitespace-nowrap !px-2 text-sm sm:!px-4"
            >
              🛵 <span className="sm:hidden">Myself {selfDeliverable}</span>
              <span className="hidden sm:inline">Deliver {selfDeliverable} myself</span>
            </Button>
          )}
          <Button
            tone={bookable > 0 || print.ids.length === 0 ? "ghost" : "frog"}
            onClick={onPrint}
            disabled={print.ids.length === 0 || tooMany}
            className="min-h-12 whitespace-nowrap !px-3 text-sm sm:!px-5"
          >
            <span>🖨️ Print {print.ids.length}</span>
            <span className={selfDeliverable > 0 ? "hidden sm:inline" : undefined}>
              label{print.ids.length === 1 ? "" : "s"}
            </span>
          </Button>
        </div>
      </div>
      {notes.length > 0 && (
        <p id={whyId} className={`mt-1.5 pl-1 text-xs font-semibold text-ink-soft sm:block ${showWhy ? "" : "hidden"}`}>
          {notes.join(" ")}
        </p>
      )}
    </section>
  );
}
