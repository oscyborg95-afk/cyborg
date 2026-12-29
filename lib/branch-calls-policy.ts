// The rules behind the branch call list, kept pure so they can be tested and
// shared with the browser: what counts as "I'll call the branch", which day it
// is for, when to alert the owner, and what to tell the customer afterwards.

export type BranchCallOutcome = "coming_today" | "another_day" | "called" | "removed";
export type BranchMessage = "promise" | "called" | null;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Sri Lanka has no daylight saving, so the offset never changes.
const COLOMBO_OFFSET = 330 * MINUTE;

export const RETRY_MINUTES = 30;
// Branches open between 9:00 and 9:30. Minutes after midnight, Colombo.
export const ALERT_SLOTS = [9 * 60 + 15, 10 * 60 + 30, 12 * 60] as const;
const LAST_ALERT_MINUTE = 17 * 60;
// Too late to reach a branch today: a promise made now is for the morning.
const EVENING_MINUTE = 16 * 60 + 30;
// "Tomorrow", typed at 00:56, means after sleeping.
const NIGHT_ENDS_MINUTE = 5 * 60;

export function colomboClock(at: number): { day: string; minute: number } {
  const local = new Date(at + COLOMBO_OFFSET);
  return { day: local.toISOString().slice(0, 10), minute: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** The next morning the owner can call: today after midnight, else tomorrow. */
export function nextMorning(at: number): string {
  const { day, minute } = colomboClock(at);
  return minute < NIGHT_ENDS_MINUTE ? day : addDays(day, 1);
}

// --- Reading the owner's own messages ----------------------------------------
// Written against the owner's real chats (Dec 2026): Singlish with most vowels
// dropped ("mn branch ekt arn blnnm"), some English, rarely Sinhala letters.

const BRANCH = /\b(?:branch\w*|brnch\w*|brach|brnach|barnch)\b|බ්\u200d?රාන්ච්|ශාඛාව/;
// "ekt/ekata" = to the branch. "eken" (from) and "eke" (at) are news, not calls.
const TO_BRANCH = /\b(?:branch|brnch|brach)\s*(?:ek(?:a|e)?t(?:a|h|ath)*|ek(?=\s+contact))\b/;

// First person, future: "-nnam" with the vowels often dropped ("-nnm").
const WILL = "n+[aes]*m";
const PROMISE_SI = new RegExp(
  "\\b(?:" +
    [
      `g[ae]?${WILL}`, // gannam: I'll call
      `k[iy]*y?${WILL}`, // kiyannam, kiynnm, kynnam: I'll tell
      `k[ae]?r[ae]?${WILL}`, // (katha / call / contact) karannam
      `b[ae]?l[ae]?(?:${WILL}|n+)`, // balannam: I'll check
      `(?:katha|kata|contact|call)\\s+(?:k[ae]?r[ae]?la?\\s+)ew[ae]*${WILL}`, // contact karala ewannam
      `call\\s+(?:ek\\w*\\s+)?d[ei]*${WILL}`, // call ekk dennam
    ].join("|") +
    ")\\b"
);
const PROMISE_SINHALA = /(?:ගන්නම්|කියන්නම්|කරන්නම්|බලන්නම්)/;
// Cut short: "inna mn branch ekt katha krl", "heta branch ekt katha krl".
const PROMISE_CUT = /^(?:heta|hta|in+[ae]*(?:ko)?|hari+|oww?)\b.*\b(?:kath?a\s+k[ae]?r[ae]?la?|g[ae]nna|kiya?nna)(?:\s+(?:dear|branch\s+\w+))*$/;
// Ours only: "the branch will call you" is not a promise to call them.
const PROMISE_EN =
  /(?:\bi\s*'?\s*(?:ll|will)|\bi(?:'m|\s+am)\s+going\s+to|\blet\s*me|\blemme|(?:^|\bok(?:ay)?|\bsure|\bdear)\s+will|^will)\s+(?:\w+\s+){0,2}?(?:call|contact|check|talk|speak|ask|inform|tell|ring|phone)\s+(?!yo?u\b)(?:\S+\s+){0,5}?(?:branch|brnch)/;
// "gannam kiwlu" is what someone else said they would do.
const REPORTED = /\bkiw+[ae]?lu\b/;
// "Mn branch eke number ek ewannam": handing over the number, not calling.
const GIVES_NUMBER = /\bnumber\b/;
const REFUSES = /\b(?:ba+|bae|bah[ae]|widi\w*\s+n[ae]+)\b/;

const CALLED_SI = /\b(?:g[ae]?t+h?[ae]|kiw+[ae]?|kiuw[ae]|kath?a\s*k[ae]?r[ae]|call\s+k[ae]?r[ae]|call\s+ek\w*\s+dunn?[ae])\b/;
const CALLED_EN = /\b(?:called|contacted|informed|told|spoke\s+(?:to|with)|talked\s+(?:to|with))\s+(?:the\s+)?(?:\w+\s+)?branch\b/;
const NOT_CALLED = /\b(?:nemei|nemey|neme)\b/;

export function normalizeOwnerText(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[.,!?;:()\n\r\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Is this message of ours "I'll call the branch", "I called the branch", or
 * neither? A long text is a template or a notification, never a quick promise.
 */
export function readBranchMessage(text: string): BranchMessage {
  const t = normalizeOwnerText(text);
  if (!t || t.length > 260 || !BRANCH.test(t)) return null;

  if (CALLED_EN.test(t)) return "called";
  if (!REPORTED.test(t) && !REFUSES.test(t)) {
    const talks = /\b(?:kath?a|contact|call)\b/.test(t);
    const promised =
      PROMISE_SI.test(t) || PROMISE_SINHALA.test(t) || PROMISE_EN.test(t) || (TO_BRANCH.test(t) && PROMISE_CUT.test(t));
    if (promised && (talks || !GIVES_NUMBER.test(t))) return "promise";
  }
  if (TO_BRANCH.test(t) && CALLED_SI.test(t) && !NOT_CALLED.test(t)) return "called";
  return null;
}

// "Branch ekt arn" on its own: the end of a sentence begun in the bubble before.
const FRAGMENT = /^(?:(?:dear|mn|dn|heta|ude|udema)\s+)*(?:branch|brnch|brach)\s+ek(?:a|e)?t?a?(?:\s+(?:arn|dear|(?:kat[hj]?a|call|contact)\s+k[ae]?r[ae]?la?))*$/;

/**
 * A promise split over bubbles ("inna mn balannam dear" + "branch ekt arn").
 * Only an unfinished branch bubble is joined to its neighbours: "I'll check"
 * followed by "it's at the branch" is an answer, not a promise.
 */
export function isSplitPromise(text: string, nearby: string): boolean {
  return FRAGMENT.test(normalizeOwnerText(text)) && readBranchMessage(nearby) === "promise";
}

/** The day a promise is for: "heta"/"tomorrow", or the time it was typed. */
export function promisedDay(text: string, sentAt: number): string {
  const { day, minute } = colomboClock(sentAt);
  if (minute < NIGHT_ENDS_MINUTE) return day;
  if (minute >= EVENING_MINUTE) return addDays(day, 1);
  const t = normalizeOwnerText(text);
  if (/\b(?:tomorrow|tmrw|tmr)\b/.test(t)) return addDays(day, 1);
  // "branch ekt kiynnam heta ganna kiyl": the "heta" after the verb is when the
  // branch should act; before the verb it is when we call.
  const verb = t.search(PROMISE_SI);
  const beforeVerb = verb === -1 ? t : t.slice(0, verb);
  return /\b(?:h[ae]?t[ae]|hetama)\b|හෙට/.test(beforeVerb) ? addDays(day, 1) : day;
}

// --- Alerts ------------------------------------------------------------------

/** The alert owed right now, or null. A late tick still sends the last slot, once. */
export function dueSlot(at: number): { key: string; slot: number } | null {
  const { day, minute } = colomboClock(at);
  if (minute >= LAST_ALERT_MINUTE) return null;
  const slot = ALERT_SLOTS.filter((s) => s <= minute).at(-1);
  return slot === undefined ? null : { key: `slot:${day}:${slot}`, slot };
}

/** Whether a "no answer" call may ring the phone again at this hour. */
export function retryHours(at: number): boolean {
  const { minute } = colomboClock(at);
  return minute >= ALERT_SLOTS[0] && minute < LAST_ALERT_MINUTE;
}

export interface CallToMake {
  customer_name: string;
  branch: string | null;
}

export interface AlertText {
  title: string;
  body: string;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function alertText(calls: CallToMake[], kind: "first" | "again" | "retry"): AlertText {
  const byBranch = new Map<string, string[]>();
  for (const call of calls) {
    const branch = call.branch ?? "Branch not known";
    byBranch.set(branch, [...(byBranch.get(branch) ?? []), call.customer_name.trim().split(/\s+/)[0] || "Customer"]);
  }
  const known = [...byBranch.keys()].filter((b) => b !== "Branch not known").length;
  const total = count(calls.length, "parcel", "parcels");
  const title =
    kind === "retry"
      ? `📞 Try the branch again: ${total}`
      : `📞 ${kind === "again" ? "Still to call" : "Call the branches"}: ${total}${known ? `, ${count(known, "branch", "branches")}` : ""}`;
  const lines = [...byBranch].slice(0, 5).map(([branch, names]) => {
    const shown = names.slice(0, 3).join(", ");
    return `${branch}: ${shown}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
  });
  if (byBranch.size > 5) lines.push(`+${byBranch.size - 5} more`);
  return { title, body: lines.join("\n") };
}

// --- Telling the customer ----------------------------------------------------

export type DraftLanguage = "singlish" | "english";

function friendlyDay(day: string): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(`${day}T12:00:00Z`)
  );
}

/** A draft for the owner to edit and send. Wording varies so repeats don't look automated. */
export function customerDraft(
  outcome: "coming_today" | "another_day",
  day: string | null,
  language: DraftLanguage,
  variant: number
): string {
  const when = day ? friendlyDay(day) : language === "english" ? "another day" : "wena dawasaka";
  const drafts: Record<DraftLanguage, Record<typeof outcome, string[]>> = {
    singlish: {
      coming_today: [
        "Mn branch ekt katha kara dear 😊 Ada parcel ek ewanawa kiwa. Rider call karai, phone ek laga thiyaganna.",
        "Dear mn branch ekt kiwa. Ada oyata parcel ek hambenawa kiwa 😊 Rider ge call ekata answer karanna.",
      ],
      another_day: [
        `Mn branch ekt katha kara dear. ${when} parcel ek ewanawa kiwa 😊 Rider call karai, phone ek laga thiyaganna.`,
        `Dear mn branch ekt kiwa. Parcel ek ${when} hambenawa kiwa. Rider ge call ekata answer karanna 😊`,
      ],
    },
    english: {
      coming_today: [
        "I called the branch dear 😊 They said your parcel will come today. The rider will call you, please keep your phone close.",
        "Dear, I called the branch and they're sending your parcel today 😊 Please answer when the rider calls.",
      ],
      another_day: [
        `I called the branch dear. They said your parcel will come on ${when} 😊 The rider will call you before that.`,
        `Dear, I called the branch and your parcel is arranged for ${when} 😊 Please answer when the rider calls.`,
      ],
    },
  };
  const list = drafts[language][outcome];
  return list[Math.abs(variant) % list.length];
}
