"use client";

// In-app replacement for window.confirm():
//
//   const { confirm, confirmDialog } = useConfirm();
//   if (!(await confirm({ title: "Delete this note?", danger: true }))) return;
//   …and render {confirmDialog} once in the component.

import { useCallback, useId, useState, type ReactNode } from "react";
import { DialogShell } from "./dialog-shell";
import { Button } from "./ui";

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Hard to undo, costs money or messages people: Cancel gets the focus. */
  danger?: boolean;
}

export function useConfirm(): {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  confirmDialog: ReactNode;
} {
  const [pending, setPending] = useState<{ options: ConfirmOptions; resolve: (ok: boolean) => void } | null>(null);

  const confirm = useCallback(
    (options: ConfirmOptions) => new Promise<boolean>((resolve) => setPending({ options, resolve })),
    []
  );

  const answer = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  return {
    confirm,
    confirmDialog: pending ? <ConfirmDialog {...pending.options} onAnswer={answer} /> : null,
  };
}

function ConfirmDialog({
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
  onAnswer,
}: ConfirmOptions & { onAnswer: (ok: boolean) => void }) {
  const id = useId();
  return (
    <DialogShell
      role="alertdialog"
      labelledBy={`${id}-title`}
      describedBy={message ? `${id}-body` : undefined}
      onClose={() => onAnswer(false)}
      footer={
        <div className="grid grid-cols-2 gap-2">
          <Button tone="ghost" data-autofocus={danger || undefined} onClick={() => onAnswer(false)} className="min-h-11">
            {cancelLabel}
          </Button>
          <Button
            tone={danger ? "flame" : "frog"}
            data-autofocus={danger ? undefined : true}
            onClick={() => onAnswer(true)}
            className="min-h-11"
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      <h2 id={`${id}-title`} className="text-balance font-display text-xl font-extrabold leading-tight text-ink">
        {title}
      </h2>
      {message && (
        <div id={`${id}-body`} className="mt-2 space-y-2 text-sm font-semibold text-ink">
          {message}
        </div>
      )}
    </DialogShell>
  );
}
