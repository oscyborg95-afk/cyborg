// Unsaved Setup edits, kept apart from the loaded settings so that reloading
// the page's numbers never touches what the owner is typing.

import { DISTRICTS } from "@/lib/districts";
import { DEFAULT_TEMPLATES, WELCOME_ASK_ADDRESS_KEY, WELCOME_KEYS, WELCOME_NUDGE_KEY } from "@/lib/templates";
import type { BusinessSettings, MessageTemplates, TemplateKey } from "@/lib/types";
import type { SetupGroup } from "./route";

export type SettingsEdits = Partial<BusinessSettings>;

const GROUP_FIELDS: readonly [SetupGroup, readonly (keyof BusinessSettings)[]][] = [
  ["profile", ["business_name", "business_address", "business_phone_1", "business_phone_2", "order_prefix"]],
  ["score", ["bank_cash", "stock_units", "stock_unit_cost"]],
  ["courier", ["courier_cost_base", "courier_return_cost"]],
  ["ai", ["gemini_api_key"]],
];

const WELCOME_TEXTS: readonly TemplateKey[] = [...WELCOME_KEYS, WELCOME_NUDGE_KEY, WELCOME_ASK_ADDRESS_KEY];

/** Every message that isn't part of the automatic welcome. */
export const MESSAGE_KEYS = (Object.keys(DEFAULT_TEMPLATES) as TemplateKey[]).filter((key) => !WELCOME_TEXTS.includes(key));

/** The owner's own wording, or "" when the standard message is used. */
export function customText(templates: MessageTemplates, key: TemplateKey): string {
  const text = templates?.[key];
  return text?.trim() && text !== DEFAULT_TEMPLATES[key] ? text : "";
}

/** The groups holding something the server doesn't have yet. */
export function changedGroups(saved: BusinessSettings, draft: BusinessSettings): SetupGroup[] {
  const textChanged = (key: TemplateKey) => customText(saved.templates, key) !== customText(draft.templates, key);
  const changed = GROUP_FIELDS.filter(([, fields]) => fields.some((f) => saved[f] !== draft[f])).map(([group]) => group);
  const before = saved.courier_cost_overrides ?? {};
  const after = draft.courier_cost_overrides ?? {};
  if (!changed.includes("courier") && DISTRICTS.some((d) => before[d] !== after[d])) changed.push("courier");
  if (WELCOME_TEXTS.some(textChanged)) changed.push("welcome");
  if (MESSAGE_KEYS.some(textChanged)) changed.push("templates");
  return changed;
}

/** Drops the edits that were just saved and keeps anything typed since. */
export function editsSince(edits: SettingsEdits, sent: BusinessSettings): SettingsEdits {
  return Object.fromEntries(
    Object.entries(edits).filter(([key, value]) => value !== sent[key as keyof BusinessSettings])
  );
}
