// Pure rules for reading a new customer's first reply after the automatic
// welcome (and nudge): did they just say "yes, I want to order"?
//
// Only a clear yes gets the automatic address request. Everything else — a
// question, a no, an address, a sticker, anything unclear — is left for the
// owner, because a wrong "send your address" to someone who asked about
// delivery looks like a bot, while a missed yes only means a hand reply.
//
// A short word list catches the usual yeses instantly and for free; anything
// the list cannot settle goes to Gemini (lib/reply-intent.ts).

export type ReplyIntent = "yes" | "no" | "question" | "address" | "other";

// Lower-case, Sinhala kept, punctuation and most emoji dropped, single spaces.
// 👍 and 👌 are kept as words: on their own they mean "yes".
export function normalizeReply(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/👍(?:[\u{1F3FB}-\u{1F3FF}])?/gu, " 👍 ")
    .replace(/👌(?:[\u{1F3FB}-\u{1F3FF}])?/gu, " 👌 ")
    .replace(/[^\p{L}\p{M}\p{N}\s👍👌]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Whole replies that mean yes. Matched against the entire normalised reply,
// never as a substring, so "ow kiyada" (yes, how much?) is NOT a yes here.
const YES_WORDS = [
  // English
  "yes", "yess", "yes please", "ya", "yah", "yeah", "yea", "yep", "yup", "ok", "okay", "okey", "oki", "okie",
  "k", "kk", "sure", "ok sure", "ok please", "want", "i want", "i want it", "i want one", "need",
  "i need", "i need it", "i need one", "i will take", "i will take it", "i ll take it", "ill take it",
  "order", "i want to order", "i want to place an order", "place an order", "place order", "yes i want",
  "yes i want it", "yes please send", "send", "send it", "send me", "send one", "yes send",
  // Singlish
  "ow", "ow ow", "owu", "ou", "ow ow ow", "ow one", "ow ona", "ow oni", "ow kamathi", "ow danna",
  "ow ewanna", "ow ewwanna", "ow order karanna", "ow hari", "ow ok", "ok ow", "hari", "hari hari",
  "ehenam", "ehema nam", "ehenan", "ehema", "ehema karamu", "hari ehenam", "one", "ona", "oni", "onee",
  "mata one", "mata ona", "mata oni", "mata ekak one", "mata ekak ona", "ekak one", "ekak ona",
  "ekak danna", "ekak ewanna", "danna", "dannako", "danna puluwan", "ewanna", "ewwanna", "ewanna puluwan",
  "kamathi", "kamathiy", "order karanna", "order ekak danna", "order karanna kamathi", "order karamu",
  "order ekak", "gannam", "mama gannam", "ganna kamathi", "ganna one", "ganna ona", "puluwan", "puluwan ne",
  "harima hari",
  // Sinhala
  "ඔව්", "ඔව් ඔව්", "ඔව", "හා", "හා හා", "හරි", "හරි හරි", "ඔව් හරි", "එහෙනම්", "එහෙම නම්",
  "ඕනේ", "ඕන", "ඕනෑ", "ඔව් ඕනේ", "මට ඕනේ", "මට ඕන", "එකක් ඕනේ", "එවන්න", "ඔව් එවන්න", "දාන්න",
  "ඕඩර් කරන්න", "ඇණවුම් කරන්න", "කැමතියි", "ඔව් කැමතියි", "ගන්නම්", "පුළුවන්", "ඔක්කෙ",
];

// Whole replies that mean no / not now. These end the chase for good.
const NO_WORDS = [
  "no", "nope", "nah", "no thanks", "no thank you", "not now", "later", "maybe later", "not interested",
  "epa", "epaa", "epa epa", "one na", "ona na", "oni na", "one nehe", "ona naha", "naha", "nehe", "ba", "bae",
  "pasuwa", "passe", "pasuwa balamu", "pasuwa kiyannam", "pasuwa balannam", "dan epa", "dan one na",
  "එපා", "එපා එපා", "ඕනේ නෑ", "ඕන නෑ", "නෑ", "නැහැ", "පස්සේ", "පස්සෙ", "පස්සේ බලමු", "දැන් එපා",
];

const YES = new Set(YES_WORDS.map(normalizeReply));

// The common shape of a Singlish/Sinhala yes, as a whole message:
//   [ow / ok / hari / ඔව්…] [mata / මට] [ekak / dekak / 2 / එකක්…] one / ewanna / danna / ඕනේ / එවන්න… [please]
// e.g. "ow mata ekak ewanna", "mata dekak one", "ඔව් මට එකක් එවන්න".
const YES_LEAD = "(?:ow|owu|ou|ok|okay|yes|hari|ehenam|ehema nam|ඔව්|හා|හරි|එහෙනම්)";
const YES_COUNT = "(?:ekak|dekak|thunak|hatarak|pahak|one|two|three|[1-9]|එකක්|දෙකක්|තුනක්|හතරක්)";
const YES_VERB =
  "(?:one|ona|oni|onee|ewanna|ewwanna|ewanne|danna|dannako|dannam|ganna|gannam|order karanna|ඕනේ|ඕන|ඕනෑ|එවන්න|දාන්න|ගන්නම්|ගන්න)";
const YES_SHAPE = new RegExp(
  `^(?:${YES_LEAD} )?(?:(?:mata|මට) )?(?:${YES_COUNT} )?${YES_VERB}(?: (?:please|pls|plz))?$`,
  "u"
);
const NO = new Set(NO_WORDS.map(normalizeReply));

// A phone number anywhere means they are sending details, not just agreeing.
const PHONE = /(?:\+?94|0)\s*7\d(?:[\s-]*\d){7}/;
// What the worker stores for a reply with no text: a photo, voice note, sticker…
const MEDIA_ONLY = /^\[(photo|video|voice note|document|sticker|location)\]$/i;

// The quick answer, or null when only the model can tell.
export function quickReplyIntent(text: string): ReplyIntent | null {
  const raw = (text || "").trim();
  if (!raw) return "other";
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  // A voice note or photo needs a person (or the address parser) to look at it.
  if (lines.some((l) => MEDIA_ONLY.test(l))) return lines.every((l) => MEDIA_ONLY.test(l)) ? "other" : null;
  if (PHONE.test(raw)) return "address";
  if (lines.every((l) => isYes(l))) return "yes";
  const normal = withoutThumbs(normalizeReply(raw));
  if (normal && NO.has(normal)) return "no";
  return null;
}

// A 👍/👌 on its own, or next to a yes word ("okay 👍"), is a yes.
const THUMBS = /[👍👌]/gu;
function withoutThumbs(normal: string): string {
  return normal.replace(THUMBS, " ").replace(/\s+/g, " ").trim();
}
function isYes(line: string): boolean {
  const normal = normalizeReply(line);
  if (!normal) return false;
  const words = withoutThumbs(normal);
  return words === "" || YES.has(words) || YES_SHAPE.test(words);
}

// Only this long after the welcome does a first reply count as an answer to
// it. Someone writing back two days later is starting a new conversation.
export const REPLY_WINDOW_MS = 24 * 3_600_000;
// Anything longer is a real message the owner should read.
export const MAX_CLASSIFIED_REPLY_CHARS = 400;

export const REPLY_INTENTS: readonly ReplyIntent[] = ["yes", "no", "question", "address", "other"];

export function parseModelIntent(value: unknown): ReplyIntent {
  const intent = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (REPLY_INTENTS as readonly string[]).includes(intent) ? (intent as ReplyIntent) : "other";
}
