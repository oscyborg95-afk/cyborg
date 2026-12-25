"use client";

// The "⋯" menu: a popover beside its button on desktop, a bottom sheet with
// thumb-sized rows on phones. Disabled entries stay readable and say why.

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { DialogShell } from "./dialog-shell";
import { useIsDesktop } from "./use-is-desktop";

export interface ActionItem {
  key: string;
  icon: string;
  label: string;
  hint?: string;
  onSelect?: () => void;
  href?: string;
  /** Opens in a new tab (files) or hands over to the phone (tel:). */
  external?: boolean;
  disabled?: boolean;
  danger?: boolean;
  /** Starts a new group. */
  divider?: boolean;
}

export function ActionMenu({
  label,
  title,
  items,
  header,
  className = "",
  children = "⋯",
}: {
  /** Accessible name of the button. */
  label: string;
  /** Heading of the phone sheet. */
  title: string;
  items: ActionItem[];
  /** Read-only text above the entries. */
  header?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isDesktop = useIsDesktop();
  const titleId = useId();

  const close = () => setOpen(false);
  const run = (item: ActionItem) => {
    if (item.disabled) return;
    triggerRef.current?.focus();
    close();
    item.onSelect?.();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup={isDesktop ? "menu" : "dialog"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`btn3d shrink-0 border-cardline bg-surface !px-0 !py-0 font-display text-xl font-extrabold text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-frog ${className}`}
      >
        <span aria-hidden="true">{children}</span>
      </button>
      {open && isDesktop && <MenuPopover label={title} trigger={triggerRef} items={items} header={header} onRun={run} onClose={close} />}
      {open && !isDesktop && (
        <DialogShell labelledBy={titleId} onClose={close}>
          <h2 id={titleId} className="mb-3 truncate font-display text-lg font-extrabold text-ink">
            {title}
          </h2>
          {header}
          <ul className="space-y-1">
            {items.map((item) => (
              <li key={item.key} className={item.divider ? "border-t-2 border-cardline/60 pt-1" : undefined}>
                <MenuRow item={item} onRun={run} />
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={close}
            className="btn3d mt-3 min-h-11 w-full border-cardline bg-surface-soft text-sm text-ink"
          >
            Close
          </button>
        </DialogShell>
      )}
    </>
  );
}

function MenuRow({ item, onRun, menu = false }: { item: ActionItem; onRun: (item: ActionItem) => void; menu?: boolean }) {
  const className = `flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2 text-left font-display text-sm font-extrabold leading-tight outline-none transition-colors focus-visible:ring-2 focus-visible:ring-frog ${
    item.disabled
      ? "cursor-not-allowed text-ink-soft"
      : item.danger
        ? "text-flame-dark hover:bg-flame-tint focus:bg-flame-tint"
        : "text-ink hover:bg-surface-soft focus:bg-surface-soft"
  }`;
  const role = menu ? "menuitem" : undefined;
  const tabIndex = menu ? -1 : undefined;
  const body = (
    <>
      <span aria-hidden="true" className={`w-5 shrink-0 text-center text-base ${item.disabled ? "opacity-50" : ""}`}>
        {item.icon}
      </span>
      <span className="min-w-0">
        <span className="block">{item.label}</span>
        {item.hint && <span className="mt-0.5 block font-body text-xs font-semibold text-ink-soft">{item.hint}</span>}
      </span>
    </>
  );
  if (item.href && !item.disabled) {
    return item.external ? (
      <a
        href={item.href}
        target={item.href.startsWith("tel:") ? undefined : "_blank"}
        rel="noreferrer"
        role={role}
        tabIndex={tabIndex}
        className={className}
        onClick={() => onRun(item)}
      >
        {body}
      </a>
    ) : (
      <Link href={item.href} role={role} tabIndex={tabIndex} className={className} onClick={() => onRun(item)}>
        {body}
      </Link>
    );
  }
  return (
    <button
      type="button"
      role={role}
      tabIndex={tabIndex}
      aria-disabled={item.disabled || undefined}
      className={className}
      onClick={() => onRun(item)}
    >
      {body}
    </button>
  );
}

function MenuPopover({
  label,
  trigger,
  items,
  header,
  onRun,
  onClose,
}: {
  label: string;
  trigger: React.RefObject<HTMLButtonElement | null>;
  items: ActionItem[];
  header?: ReactNode;
  onRun: (item: ActionItem) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const headerId = useId();
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  // Fixed to the button, flipped above it when there is no room below. Written
  // straight to the node: the size is only known once it is in the page.
  useLayoutEffect(() => {
    const menu = ref.current;
    const box = trigger.current?.getBoundingClientRect();
    if (!menu || !box) return;
    const gap = 6;
    const edge = 8;
    const height = menu.offsetHeight;
    const below = box.bottom + gap;
    const top = below + height + edge <= window.innerHeight ? below : Math.max(edge, box.top - gap - height);
    menu.style.top = `${top}px`;
    menu.style.left = `${Math.max(edge, box.right - menu.offsetWidth)}px`;
    menu.style.maxHeight = `${window.innerHeight - top - edge}px`;
    menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [trigger]);

  useEffect(() => {
    const dismiss = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (ref.current?.contains(target) || trigger.current?.contains(target))) return;
      closeRef.current();
    };
    document.addEventListener("mousedown", dismiss);
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("mousedown", dismiss);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [trigger]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const go = (index: number) => {
      event.preventDefault();
      rows[(index + rows.length) % rows.length]?.focus();
    };
    if (event.key === "ArrowDown") go(at + 1);
    else if (event.key === "ArrowUp") go(at - 1);
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(rows.length - 1);
    else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      onClose();
      trigger.current?.focus();
    }
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      aria-describedby={header ? headerId : undefined}
      onKeyDown={onKeyDown}
      className="card3d fixed z-50 w-72 overflow-y-auto p-1.5 shadow-2xl"
    >
      {header && <div id={headerId} role="none">{header}</div>}
      {items.map((item) => (
        <div key={item.key} role="none" className={item.divider ? "mt-1 border-t-2 border-cardline/60 pt-1" : undefined}>
          <MenuRow item={item} onRun={onRun} menu />
        </div>
      ))}
    </div>,
    document.body
  );
}
