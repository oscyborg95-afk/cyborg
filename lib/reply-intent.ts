// Reads a new customer's first reply after the welcome: a clear "yes, I want
// to order", or something else. The word list in reply-intent-policy.ts
// answers the usual cases; Gemini (the same key as the address parser) reads
// the rest. Any failure — no key, rate limit, timeout, odd output — counts as
// "other", which leaves the chat to the owner.

import { googleGenerateContentRequest } from "./google-genai.ts";
import {
  MAX_CLASSIFIED_REPLY_CHARS,
  parseModelIntent,
  quickReplyIntent,
  REPLY_INTENTS,
  type ReplyIntent,
} from "./reply-intent-policy.ts";

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const SYSTEM_PROMPT = `You read WhatsApp replies for a Sri Lankan cash-on-delivery online shop.
A brand-new customer messaged the shop, got an automatic welcome (product details, price), and maybe a short "would you like to order?" nudge. You see those messages and the customer's reply. Replies mix Sinhala, Singlish (Sinhala in English letters) and English, with typos and emoji.

Classify the reply as exactly one of:
- "yes": the customer clearly agrees to order or asks to have it sent, and says nothing else that needs an answer first. Examples: "ow", "ow mata ekak ewanna", "ehenam danna", "ok I'll take one", "ඔව් ඕනේ".
- "no": declines, or not now. Examples: "epa", "pasuwa balannam", "not interested", "ඕනේ නෑ".
- "question": asks anything, even alongside a yes. Examples: "ow kiyada?", "delivery charge kiyada", "colors monawada", "cash on delivery da?".
- "address": gives a name, address or phone number for delivery.
- "other": anything else or anything unclear (greetings, "hmm", thanks, a complaint).

When unsure between "yes" and anything else, answer "other". A wrong "yes" makes the shop ask for an address that the customer never agreed to give.`;

export interface ReplyIntentOptions {
  // Gemini key(s) from Settings, newline/comma/space separated.
  geminiApiKey?: string | null;
  // What we sent them: the welcome texts and the nudge, in order.
  sentMessages?: string[];
  timeoutMs?: number;
}

function splitKeys(raw?: string | null): string[] {
  const keys = (raw ?? "").split(/[\s,]+/).map((k) => k.trim()).filter(Boolean);
  if (keys.length === 0 && process.env.GEMINI_API_KEY) keys.push(process.env.GEMINI_API_KEY);
  return [...new Set(keys)];
}

export async function classifyReply(
  text: string,
  opts: ReplyIntentOptions = {}
): Promise<{ intent: ReplyIntent; source: "rules" | "model" | "fallback" }> {
  const quick = quickReplyIntent(text);
  if (quick) return { intent: quick, source: "rules" };
  // A long message is a real conversation, for the owner to read.
  if (text.length > MAX_CLASSIFIED_REPLY_CHARS) return { intent: "other", source: "rules" };
  try {
    const intent = await classifyWithGemini(text, opts);
    return intent ? { intent, source: "model" } : { intent: "other", source: "fallback" };
  } catch (error) {
    console.error("[reply-intent] Gemini failed:", error instanceof Error ? `${error.name}: ${error.message}` : error);
    return { intent: "other", source: "fallback" };
  }
}

async function classifyWithGemini(text: string, opts: ReplyIntentOptions): Promise<ReplyIntent | null> {
  const keys = splitKeys(opts.geminiApiKey);
  if (keys.length === 0) return null;
  const sent = (opts.sentMessages ?? []).filter(Boolean).map((m) => m.slice(0, 600));
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [
      {
        role: "user",
        parts: [
          {
            text:
              `Shop's messages to the customer:\n${sent.map((m) => `- ${m}`).join("\n") || "- (welcome)"}\n\n` +
              `Customer's reply:\n${text}`,
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { intent: { type: "STRING", enum: [...REPLY_INTENTS] } },
        required: ["intent"],
      },
      // A one-word label needs no reasoning; with it on, calls took 4–12s.
      thinkingConfig: { thinkingLevel: "minimal" },
    },
  });
  // Gemini's speed is uneven (most calls 1–3s, the odd one 30s+, the odd
  // 503 "busy"), so each try is cut off at 10s and a slow, busy or
  // rate-limited try gets exactly one more — on the next key when there is
  // one. Worst case about 22s, inside the worker's 55s wait; after that,
  // "other" is a safe answer.
  const attempts = keys.length > 1 ? keys.slice(0, 2) : [keys[0], keys[0]];
  for (const [i, key] of attempts.entries()) {
    const last = i === attempts.length - 1;
    const request = googleGenerateContentRequest(key, GEMINI_MODEL);
    let res: Response;
    try {
      res = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
    } catch (error) {
      if (!last && error instanceof Error && error.name === "TimeoutError") continue;
      throw error;
    }
    if ((res.status === 429 || res.status >= 500) && !last) {
      if (keys.length === 1) await new Promise((r) => setTimeout(r, 1_500));
      continue;
    }
    if (!res.ok) {
      console.error(`[reply-intent] Gemini ${res.status}: ${(await res.text()).slice(0, 160)}`);
      return null;
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const out = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!out) return null;
    return parseModelIntent((JSON.parse(out) as { intent?: unknown }).intent);
  }
  return null;
}
