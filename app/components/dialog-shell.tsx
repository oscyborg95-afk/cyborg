"use client";

// The one modal frame: a bottom sheet on phones, a centred card from `sm` up.
// Traps Tab, closes on Escape or a tap outside (unless `locked`), and gives
// focus back to whatever opened it.

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Open dialogs, oldest first. Only the top one answers the keyboard.
const stack: symbol[] = [];

export function DialogShell({
  labelledBy,
  describedBy,
  role = "dialog",
  onClose,
  locked = false,
  width = "sm:max-w-md",
  footer,
  children,
}: {
  labelledBy: string;
  describedBy?: string;
  role?: "dialog" | "alertdialog";
  onClose: () => void;
  /** Escape and outside taps do nothing while something must not be interrupted. */
  locked?: boolean;
  width?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  const lockedRef = useRef(locked);
  useEffect(() => {
    closeRef.current = onClose;
    lockedRef.current = locked;
  });

  useEffect(() => {
    const id = Symbol("dialog");
    stack.push(id);
    const opener = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    (panel?.querySelector<HTMLElement>("[data-autofocus]") ?? panel)?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) return;
      // "/" and Ctrl/⌘+K open the global search, which would cover this dialog.
      if (event.key === "/" || (event.key === "k" && (event.metaKey || event.ctrlKey))) {
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!lockedRef.current) closeRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      const outside = !panel.contains(at);
      if (event.shiftKey && (at === first || at === panel || outside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (at === last || outside)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      stack.splice(stack.indexOf(id), 1);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return createPortal(
    <div
      className="print-hide fixed inset-0 z-[60] flex items-end justify-center bg-black/50 sm:items-center sm:p-4"
      onMouseDown={(event) => event.target === event.currentTarget && !locked && onClose()}
    >
      <section
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={`dialog-panel flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-[2rem] border-2 border-cardline bg-surface text-ink shadow-2xl outline-none sm:rounded-[2rem] ${width}`}
      >
        <div className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-5">{children}</div>
        {footer && <div className="shrink-0 border-t-2 border-cardline/60 p-4 sm:px-5">{footer}</div>}
      </section>
    </div>,
    document.body
  );
}
