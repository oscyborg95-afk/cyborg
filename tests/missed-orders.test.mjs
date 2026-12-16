import assert from "node:assert/strict";
import test from "node:test";
import {
  buildChatBlock,
  finalVerdict,
  findCandidates,
  minuteLimitWaitMs,
  parseModelReads,
  phoneKeysIn,
  QUIET_MS,
  redact,
  WINDOW_MS,
  needsSecondLook,
  secondLookOrder,
} from "../lib/missed-orders-policy.ts";

const NOW = Date.UTC(2026, 11, 14, 12);
const ago = (hours) => NOW - hours * 3_600_000;
const LID = "111@lid";
const PHONE_CHAT = "94771234567@s.whatsapp.net";
const chat = (jid, phone_key = "", last_ts = ago(2)) => ({ jid, name: "Nimali", last_ts, phone_key });
const said = (body, hours = 3, jid = LID) => ({ jid, ts: ago(hours), body });
const find = (input) => findCandidates({ chats: [chat(LID, "771234567")], inbound: [], handled: [], cleared: new Map(), now: NOW, ...input });

test("someone who sent a phone number and has no order is found, even from one message", () => {
  const [found, ...rest] = find({ inbound: [said("Nimali, 12 Galle Rd, 077 123 4567")] });
  assert.equal(rest.length, 0);
  assert.equal(found.sentPhone, true);
  assert.equal(found.orderedBefore, false);
  assert.equal(found.chatId, LID);
});

test("an order booked after they wrote takes them off, whichever number it used", () => {
  const inbound = [said("ow"), said("Nimali 0719876543")];
  for (const phone of ["771234567", "719876543"]) {
    assert.deepEqual(find({ inbound, handled: [{ phone_keys: [phone, ""], at: ago(1) }] }), [], phone);
  }
  // Dispatched from the inbox under a number that is nowhere in the chat.
  assert.deepEqual(find({ inbound, handled: [{ phone_keys: [], chat_id: LID, at: ago(1) }] }), []);
  // Someone else's order, or one with no phone, changes nothing.
  assert.equal(find({ inbound, handled: [{ phone_keys: ["700000000", ""], at: ago(1) }] }).length, 1);
});

test("a past customer counts only for what they wrote after that order", () => {
  const handled = [{ phone_keys: ["771234567"], at: ago(48) }];
  const [found] = find({ handled, inbound: [said("0771234567", 60), said("thawa ekak one", 5), said("ewanna", 4)] });
  assert.equal(found.orderedBefore, true);
  assert.equal(found.sentPhone, false, "the number came before the old order");
  assert.equal(found.since, ago(48));
  assert.deepEqual(find({ handled, inbound: [said("thanks", 5)] }), []);
});

test("clearing someone hides them until they write again", () => {
  const cleared = new Map([["771234567", ago(2)]]);
  assert.deepEqual(find({ cleared, inbound: [said("0771234567", 3)] }), []);
  const [back] = find({ cleared, inbound: [said("0771234567", 3), said("kohomada order eka", 1.6), said("hello?", 1.5)] });
  assert.equal(back.since, ago(2));
  assert.equal(back.orderedBefore, false);
});

test("a privacy-ID chat and the phone chat are one person", () => {
  const found = find({
    chats: [chat(LID, "771234567"), chat(PHONE_CHAT, "771234567", ago(1.5))],
    inbound: [said("ow", 4, PHONE_CHAT), said("ekak ewanna", 3, LID)],
  });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].chatIds, [LID, PHONE_CHAT]);
  assert.equal(found[0].chatId, LID);
  assert.equal(found[0].lastTs, ago(1.5));
});

test("live, old and one-line chats are left out; people without a known number are not merged", () => {
  assert.deepEqual(find({ inbound: [{ ...said("0771234567"), ts: NOW - QUIET_MS + 1 }] }), []);
  assert.deepEqual(find({ inbound: [{ ...said("0771234567"), ts: NOW - WINDOW_MS - 1 }] }), []);
  assert.deepEqual(find({ inbound: [said("Can I get more info on this?")] }), []);
  const two = find({
    chats: [chat("1@lid"), chat("2@lid")],
    inbound: [said("ow", 3, "1@lid"), said("danna", 2, "1@lid"), said("ow", 3, "2@lid"), said("danna", 2, "2@lid")],
  });
  assert.deepEqual(two.map((c) => c.key).sort(), ["1@lid", "2@lid"]);
});

test("phone numbers come first, so a scan cut short has read the best ones", () => {
  const found = find({
    chats: [chat("1@lid"), chat("2@lid")],
    inbound: [said("ow", 2, "1@lid"), said("danna", 2, "1@lid"), said("0771234567", 50, "2@lid")],
  });
  assert.deepEqual(found.map((c) => c.key), ["2@lid", "1@lid"]);
});

test("numbers are read in the ways people type them, and never sent to Gemini", () => {
  for (const text of ["077 123 4567", "+94 77-123-4567", "tel:0771234567 Galle", "94771234567"]) {
    assert.deepEqual(phoneKeysIn(text), ["771234567"], text);
    assert.doesNotMatch(redact(text), /\d{4}/, text);
  }
  assert.deepEqual(phoneKeysIn("No 100/1, Rs 1340"), []);
  assert.equal(redact("No 100/1 Rs 1340"), "No 100/1 Rs 1340");
  assert.equal(redact("acc 8001234567 a.b@mail.com"), "acc [number] [email]");
  const block = buildChatBlock("1", { orderedBefore: false }, [{ fromMe: false, ts: 1, body: "Nimali\n0771234567" }]);
  assert.match(block, /CUSTOMER: Nimali \[number\]/);
});

test("only answers about chats we asked about are kept, and invented quotes are dropped", () => {
  const asked = new Map([
    ["1", [{ fromMe: false, ts: 1, body: "Ow, ekak ewanna 0771234567" }, { fromMe: true, ts: 2, body: "Hari dear" }]],
    ["2", [{ fromMe: false, ts: 1, body: "price?" }]],
  ]);
  const reads = parseModelReads(
    [
      { id: "CHAT 1", verdict: "agreed", reason: "Wants one", quote: "ow ekak ewanna [number]" },
      { id: "2", verdict: "agreed", reason: "Wants one", quote: "ekak ewanna" },
      { id: "9", verdict: "agreed", reason: "", quote: "" },
      { id: "2", verdict: "deciding", reason: "", quote: "" },
      null,
    ],
    asked
  );
  assert.deepEqual([...reads.keys()], ["1", "2"]);
  assert.equal(reads.get("1").quote, "ow ekak ewanna [number]");
  assert.equal(reads.get("1").opener, true);
  assert.equal(reads.get("2").quote, "");
  assert.equal(parseModelReads([{ id: "1", verdict: "agreed", quote: "Hari dear" }], asked).get("1").quote, "", "our own words are no proof");
  assert.equal(parseModelReads([{ id: "1", verdict: "book it" }], asked).size, 0);
  assert.equal(parseModelReads(null, asked).size, 0);
});

test("doubtful answers go to a person", () => {
  const plain = { sentPhone: false, hasMedia: false, orderedBefore: false };
  const read = (verdict, quote = "x", opener = false) => ({ verdict, reason: "", quote, opener });
  assert.equal(finalVerdict(read("agreed"), plain), "agreed");
  assert.equal(finalVerdict(read("agreed", ""), plain), "check");
  assert.equal(finalVerdict(read("deciding"), { ...plain, hasMedia: true }), "check");
  assert.equal(finalVerdict(read("agreed", "Hi! I want to order", true), plain), "deciding", "the advert's own text");
  assert.equal(finalVerdict(read("agreed", "Nimali, Galle", true), { ...plain, sentPhone: true }), "agreed");
  assert.equal(finalVerdict(read("deciding"), plain), "deciding");
  assert.equal(finalVerdict(read("not_interested"), { ...plain, sentPhone: true }), "not_interested");
  assert.equal(finalVerdict(read("not_an_order"), { ...plain, sentPhone: true }), "check", "talks about an order we do not have");
  assert.equal(finalVerdict(read("not_an_order"), { ...plain, sentPhone: true, orderedBefore: true }), "not_an_order");
});

test("the per-minute limit is waited out, the daily one is not", () => {
  const body = (id) => JSON.stringify({ error: { details: [{ violations: [{ quotaId: id }] }, { retryDelay: "17s" }] } });
  assert.equal(minuteLimitWaitMs(body("GenerateRequestsPerMinutePerProjectPerModel-FreeTier")), 18_000);
  assert.equal(minuteLimitWaitMs(body("GenerateRequestsPerDayPerProjectPerModel-FreeTier")), null);
  assert.equal(minuteLimitWaitMs("PerMinute"), 61_000);
  assert.equal(minuteLimitWaitMs("quota"), null);
});

test("the stronger model looks again at what the owner may act on, most likely money first", () => {
  assert.equal(needsSecondLook("agreed", false), true);
  assert.equal(needsSecondLook("deciding", false), true);
  assert.equal(needsSecondLook("not_an_order", false), false);
  assert.equal(needsSecondLook("not_an_order", true), true);
  const row = (verdict, sentPhone, lastInbound) => ({ verdict, sentPhone, lastInbound });
  const sorted = [
    row("deciding", false, 9),
    row("not_an_order", true, 5),
    row("waiting", false, 1),
    row("agreed", false, 2),
    row("agreed", true, 3),
    row("check", true, 4),
  ].sort(secondLookOrder);
  assert.deepEqual(sorted.map((r) => `${r.verdict}:${r.lastInbound}`), [
    "agreed:3", "agreed:2", "check:4", "waiting:1", "not_an_order:5", "deciding:9",
  ]);
});
