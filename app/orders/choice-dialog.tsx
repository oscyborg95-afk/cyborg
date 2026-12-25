"use client";

import { useId, useState, type ReactNode } from "react";
import { DialogShell } from "../components/dialog-shell";
import { Button } from "../components/ui";

export interface ChoiceOption {
  value: string;
  label: string;
  hint?: string;
}

/** Pick one value, then confirm: nothing is saved by a single stray tap. */
export function ChoiceDialog({
  title,
  subtitle,
  note,
  options,
  current,
  confirmLabel,
  onSave,
  onClose,
}: {
  title: string;
  subtitle: string;
  note?: ReactNode;
  options: ChoiceOption[];
  current: string;
  confirmLabel: string;
  /** Rejects with the message to show. */
  onSave: (value: string) => Promise<void>;
  onClose: () => void;
}) {
  const id = useId();
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (busy || value === current) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(value);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the change");
      setBusy(false);
    }
  };

  return (
    <DialogShell
      labelledBy={`${id}-title`}
      onClose={onClose}
      locked={busy}
      footer={
        <div className="grid grid-cols-2 gap-2">
          <Button tone="ghost" onClick={onClose} disabled={busy} className="min-h-11">
            Cancel
          </Button>
          <Button tone="frog" onClick={() => void save()} disabled={busy || value === current} className="min-h-11">
            {busy ? "Saving…" : confirmLabel}
          </Button>
        </div>
      }
    >
      <h2 id={`${id}-title`} className="font-display text-xl font-extrabold leading-tight text-ink">
        {title}
      </h2>
      <p className="mt-0.5 text-sm font-bold text-ink-soft">{subtitle}</p>
      <fieldset className="mt-4 space-y-2" disabled={busy}>
        <legend className="sr-only">{title}</legend>
        {options.map((option) => (
          <label
            key={option.value}
            className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border-2 px-3 py-2 transition-colors focus-within:ring-2 focus-within:ring-frog ${
              value === option.value ? "border-frog bg-pond" : "border-cardline bg-surface hover:border-frog/50"
            }`}
          >
            <input
              type="radio"
              name={id}
              value={option.value}
              checked={value === option.value}
              data-autofocus={option.value === current || undefined}
              onChange={() => setValue(option.value)}
              className="h-5 w-5 shrink-0 accent-[var(--color-frog)] outline-none"
            />
            <span className="min-w-0">
              <span className="block font-display text-sm font-extrabold text-ink">
                {option.label}
                {option.value === current && <span className="ml-1.5 text-xs text-ink-soft">now</span>}
              </span>
              {option.hint && <span className="block text-xs font-semibold text-ink-soft">{option.hint}</span>}
            </span>
          </label>
        ))}
      </fieldset>
      {note && <p className="mt-3 text-sm font-semibold text-ink-soft">{note}</p>}
      {error && (
        <p role="alert" className="mt-3 rounded-xl bg-flame-tint px-3 py-2 text-sm font-bold text-flame-dark">
          {error}
        </p>
      )}
    </DialogShell>
  );
}
