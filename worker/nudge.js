// The one-time nudge a brand-new customer gets when they go quiet after the
// automatic welcome (planned by the app: lib/welcome.ts). Pure rules, kept out
// of index.js so they are unit-tested (tests/welcome.test.mjs).
//
// The worker holds the timer. Two things cancel it: the customer writing
// anything (dropped straight away in notifyInbound), and anyone on our side
// replying by hand, from the phone or the dashboard. Right before sending, the
// stored chat history is checked again for both, since a message can land
// while the welcome itself is still going out, before the timer exists.

// The app asks for a 1–2 minute wait; anything outside these bounds is a bug,
// not a choice, so it is pulled back in.
const NUDGE_MIN_DELAY_MS = 30_000;
const NUDGE_MAX_DELAY_MS = 30 * 60_000;
const NUDGE_DEFAULT_DELAY_MS = 90_000;

function clampNudgeDelay(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return NUDGE_DEFAULT_DELAY_MS;
  return Math.min(NUDGE_MAX_DELAY_MS, Math.max(NUDGE_MIN_DELAY_MS, Math.round(ms)));
}

// A usable nudge from the app's answer, or null.
function readNudge(value) {
  const text = typeof value?.text === "string" ? value.text.trim() : "";
  if (!text) return null;
  return { text: text.slice(0, 4_000), delayMs: clampNudgeDelay(value.delayMs) };
}

// Why the nudge must not go out, or null when it still should.
//   history     — every stored message of the customer's chats (both, for a
//                 privacy-ID chat), as { id, fromMe, timestamp }
//   lastInboundTs — WhatsApp's timestamp of the last bubble of the burst that
//                 triggered the welcome
//   welcomeIds  — ids of the welcome messages we sent
function nudgeBlockReason(history, lastInboundTs, welcomeIds) {
  const ours = welcomeIds instanceof Set ? welcomeIds : new Set(welcomeIds || []);
  if (ours.size === 0) return "welcome_not_sent";
  for (const m of history || []) {
    if (!m) continue;
    if (!m.fromMe && Number(m.timestamp) > lastInboundTs) return "customer_replied";
    // The welcome is only ever sent into an empty chat, so any other message
    // from our side is someone replying by hand.
    if (m.fromMe && !ours.has(m.id)) return "owner_replied";
  }
  return null;
}

// True when someone on our side wrote anything that is not one of the
// automatic messages (welcome, nudge, address request) — a person is handling
// the chat, so the automation steps back.
function ownerWroteBesides(history, automatedIds) {
  const ours = automatedIds instanceof Set ? automatedIds : new Set(automatedIds || []);
  return (history || []).some((m) => m && m.fromMe && !ours.has(m.id));
}

// The address request the app asks for after a clear "yes", or null.
function readAskAddress(reply) {
  const text = typeof reply?.askAddress === "string" ? reply.askAddress.trim() : "";
  return text ? text.slice(0, 4_000) : null;
}

module.exports = {
  clampNudgeDelay,
  nudgeBlockReason,
  ownerWroteBesides,
  readAskAddress,
  readNudge,
  NUDGE_MAX_DELAY_MS,
  NUDGE_MIN_DELAY_MS,
};
