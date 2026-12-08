import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { normalizeReply, parseModelIntent, quickReplyIntent } from "../lib/reply-intent-policy.ts";

const workerRules = createRequire(import.meta.url)("../worker/nudge.js");

test("the usual ways of saying yes are read without the model", () => {
  for (const reply of [
    "ow", "Ow", "OW!!", "ow ow", "Owu", "ok", "Okay 👍", "👍", "👍🏽", "yes", "Yes please", "hari", "ehenam",
    "Mata ekak ona", "ekak ewanna", "danna", "order karanna", "kamathi", "ඔව්", "හා", "හරි", "ඕනේ", "මට ඕනේ",
    "ඔව් එවන්න", "ow\none", "ok\nඔව්", "ow mata ekak ewanna", "mata dekak one", "ඔව් මට එකක් එවන්න",
    "ok 2 ewanna", "hari ekak danna please", "ow ganna",
  ]) {
    assert.equal(quickReplyIntent(reply), "yes", reply);
  }
});

test("the usual ways of saying no are read without the model", () => {
  for (const reply of ["no", "Epa", "epa epa", "not now", "pasuwa balannam", "එපා", "ඕනේ නෑ", "පස්සේ"]) {
    assert.equal(quickReplyIntent(reply), "no", reply);
  }
});

test("a yes with anything more is left to the model, never taken as a plain yes", () => {
  for (const reply of [
    "ow kiyada?", "ow delivery kiyada", "ok but what colours", "one eka kiyada", "hari, cash on delivery da?",
    "Kohomada", "price eka?", "ow ow mata blue eka one", "ela", "supiri",
  ]) {
    assert.notEqual(quickReplyIntent(reply), "yes", reply);
  }
});

test("a phone number means they are sending details", () => {
  assert.equal(quickReplyIntent("ow. Nimali 0771234567 Galle"), "address");
  assert.equal(quickReplyIntent("+94 77 123 4567"), "address");
});

test("photos, voice notes and stickers are left for the owner", () => {
  assert.equal(quickReplyIntent("[voice note]"), "other");
  assert.equal(quickReplyIntent("[sticker]"), "other");
  assert.equal(quickReplyIntent("[photo]\n[photo]"), "other");
  assert.equal(quickReplyIntent("ow\n[photo]"), null);
  assert.equal(quickReplyIntent("   "), "other");
});

test("normalising keeps Sinhala and drops punctuation", () => {
  assert.equal(normalizeReply("  ඔව්!!  "), "ඔව්");
  assert.equal(normalizeReply("Ok... 😊"), "ok");
});

test("the model's answer must be one of the known intents", () => {
  assert.equal(parseModelIntent("YES"), "yes");
  assert.equal(parseModelIntent("question"), "question");
  assert.equal(parseModelIntent("maybe"), "other");
  assert.equal(parseModelIntent(undefined), "other");
});

test("the worker steps back once anyone on our side writes by hand", () => {
  const history = [
    { id: "c1", fromMe: false },
    { id: "w1", fromMe: true },
    { id: "n1", fromMe: true },
    { id: "c2", fromMe: false },
  ];
  assert.equal(workerRules.ownerWroteBesides(history, new Set(["w1", "n1"])), false);
  assert.equal(workerRules.ownerWroteBesides([...history, { id: "o1", fromMe: true }], ["w1", "n1"]), true);
});

test("the worker only sends a real address request", () => {
  assert.equal(workerRules.readAskAddress(null), null);
  assert.equal(workerRules.readAskAddress({ intent: "question" }), null);
  assert.equal(workerRules.readAskAddress({ askAddress: "  Address eka ewanna  " }), "Address eka ewanna");
});

import { makeTemplates } from "../lib/templates.ts";

test("the after-yes message is the owner's own, else the Ask for address message", () => {
  const fallback = makeTemplates({ askAddress: "Address eka ewanna {{business}}" }, "Daily Cart");
  assert.equal(fallback.welcomeAskAddress(), "Address eka ewanna Daily Cart");
  const own = makeTemplates({ askAddress: "button text", welcomeAskAddress: "Supiri! Nama, address, phone ewanna 😊" });
  assert.equal(own.welcomeAskAddress(), "Supiri! Nama, address, phone ewanna 😊");
  // The inbox button keeps its own text.
  assert.equal(own.askAddress(), "button text");
  assert.equal(makeTemplates({ welcomeAskAddress: "   " }).welcomeAskAddress(), makeTemplates({}).askAddress());
});
