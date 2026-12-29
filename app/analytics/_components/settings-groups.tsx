"use client";

import { DISTRICTS } from "@/lib/districts";
import type { BusinessSettings } from "@/lib/types";
import type { SettingsEdits } from "./settings-draft";
import { Chevron, FOCUS_RING, HowItWorks, INPUT, LABEL, NumberField, TextField, plural } from "./shared";

export interface DraftProps {
  /** Saved settings with the unsaved edits on top. */
  draft: BusinessSettings;
  onChange: (edits: SettingsEdits) => void;
}

const PANEL = "rounded-[1.4rem] border-2 border-cardline bg-surface p-4 sm:p-5";

export function ProfileGroup({ draft, onChange }: DraftProps) {
  const example = `${draft.order_prefix || "DC"}-1001`;
  return (
    <div className={PANEL}>
      <p className="mb-4 text-sm font-semibold text-ink-soft">Printed on every invoice.</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Business name" value={draft.business_name} onChange={(business_name) => onChange({ business_name })} />
        <TextField label="Address" value={draft.business_address} onChange={(business_address) => onChange({ business_address })} />
        <TextField label="Phone 1" inputMode="tel" value={draft.business_phone_1} onChange={(business_phone_1) => onChange({ business_phone_1 })} />
        <TextField label="Phone 2 (optional)" inputMode="tel" value={draft.business_phone_2} onChange={(business_phone_2) => onChange({ business_phone_2 })} />
        <TextField
          label="Order number prefix"
          hint={`New orders look like ${example}. The courier sees this number. Old orders keep theirs.`}
          value={draft.order_prefix}
          onChange={(order_prefix) => onChange({ order_prefix })}
        />
      </div>
    </div>
  );
}

export function ScoreGroup({ draft, onChange }: DraftProps) {
  return (
    <div className={PANEL}>
      <p className="mb-4 text-sm font-semibold text-ink-soft">The parts of your net worth the app can&rsquo;t see by itself.</p>
      <div className="grid gap-4 sm:grid-cols-3">
        <NumberField label="Bank cash (Rs.)" value={draft.bank_cash} blank={0} onChange={(bank_cash) => onChange({ bank_cash })} />
        <NumberField
          label="Other stock (units)"
          hint="Only what isn’t in your products."
          value={draft.stock_units}
          blank={0}
          onChange={(stock_units) => onChange({ stock_units })}
        />
        <NumberField label="Other stock, cost of one (Rs.)" value={draft.stock_unit_cost} blank={0} onChange={(stock_unit_cost) => onChange({ stock_unit_cost })} />
      </div>
    </div>
  );
}

export function CourierGroup({ draft, onChange }: DraftProps) {
  const overrides = draft.courier_cost_overrides ?? {};
  const count = Object.keys(overrides).length;

  const setDistrict = (district: string, value: number | undefined) => {
    const next = { ...overrides };
    if (value === undefined || !Number.isFinite(value) || value < 0) delete next[district];
    else next[district] = value;
    onChange({ courier_cost_overrides: next });
  };

  return (
    <div className={PANEL}>
      <p className="mb-4 text-sm font-semibold text-ink-soft">What the courier charges you. Your profit is only as right as these.</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <NumberField label="Delivered parcel (Rs.)" value={draft.courier_cost_base} blank={0} onChange={(courier_cost_base) => onChange({ courier_cost_base })} />
        <NumberField
          label="Returned parcel (Rs.)"
          hint="What the round trip costs you."
          value={draft.courier_return_cost}
          blank={0}
          onChange={(courier_return_cost) => onChange({ courier_return_cost })}
        />
      </div>
      <details className="group mt-5 border-t-2 border-cardline/50 pt-1">
        <summary
          className={`flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-xl font-display text-base font-extrabold text-ink [&::-webkit-details-marker]:hidden ${FOCUS_RING}`}
        >
          Prices by district
          <span className="ml-auto text-sm font-bold text-ink-soft">{count > 0 ? `${count} set` : "None set"}</span>
          <Chevron className="text-ink-soft transition-transform group-open:rotate-90" />
        </summary>
        <p className="mb-3 text-sm font-semibold text-ink-soft">Only for districts that cost more or less. An empty box uses the delivered price above.</p>
        <div className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-3 xl:grid-cols-4">
          {DISTRICTS.map((district) => (
            <NumberField
              key={district}
              label={district}
              value={overrides[district]}
              blank={undefined}
              placeholder={String(draft.courier_cost_base)}
              onChange={(value) => setDistrict(district, value)}
            />
          ))}
        </div>
      </details>
    </div>
  );
}

export function AiGroup({ draft, onChange }: DraftProps) {
  const keys = draft.gemini_api_key.split(/[\r\n]+/).filter((k) => k.trim()).length;
  return (
    <div className={PANEL}>
      <p className="mb-4 text-sm font-semibold text-ink-soft">Your own Gemini key powers “Parse from chat”.</p>
      <label className={LABEL}>
        Gemini keys, one per line
        <textarea
          rows={3}
          spellCheck={false}
          autoComplete="off"
          placeholder={"AIzaSy…key-one\nAIzaSy…key-two (optional)"}
          className={`${INPUT} mt-1 py-2.5 !font-mono !font-semibold`}
          value={draft.gemini_api_key}
          onChange={(e) => onChange({ gemini_api_key: e.target.value })}
        />
      </label>
      <p className="mt-1 text-sm font-semibold text-ink">
        {keys > 0 ? `${plural(keys, "key")} here, used before the built-in one.` : "No key here, so the built-in one is used."}
      </p>
      <HowItWorks label="Why add more than one">
        <p>A free key has a limit. When one runs out, the app moves on to the next line.</p>
        <p>
          Get free keys at{" "}
          <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer" className="break-all text-sky-dark underline">
            aistudio.google.com/apikey
          </a>
          .
        </p>
      </HowItWorks>
    </div>
  );
}
