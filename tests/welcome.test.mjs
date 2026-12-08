import assert from "node:assert/strict";
import test from "node:test";
import { makeTemplates } from "../lib/templates.ts";
import {
  FIRST_CONTACT_BURST_MS,
  isFirstContact,
  isFreshInbound,
  isPersonChat,
  typingPauseMs,
} from "../lib/welcome-policy.ts";

const NOW = Date.UTC(2026, 10, 25, 22, 0, 0);

test("welcome is off until the owner fills a box", () => {
  assert.deepEqual(makeTemplates({}).welcomeMessages(), []);
  assert.deepEqual(makeTemplates({ welcome1: "   " }).welcomeMessages(), []);
});

test("welcome sends only filled boxes, greeting first, in order", () => {
  const t = makeTemplates(
    { welcome3: "third", welcomeGreeting: "Hi dear 😊", welcome1: "Welcome to {{business}}" },
    "Daily Cart"
  );
  assert.deepEqual(t.welcomeMessages(), ["Hi dear 😊", "Welcome to Daily Cart", "third"]);
});

test("adding welcome boxes leaves the parcel notifications unchanged", () => {
  const before = makeTemplates({}, "Daily Cart");
  const after = makeTemplates({ welcomeGreeting: "Hi" }, "Daily Cart");
  assert.equal(after.deliveredThanks(), before.deliveredThanks());
  assert.equal(after.rescheduledDelivery("TX1"), before.rescheduledDelivery("TX1"));
  assert.equal(after.outForDelivery("TX1"), before.outForDelivery("TX1"));
});

test("a brand-new chat with only the customer's burst is first contact", () => {
  const history = [
    { fromMe: false, timestamp: NOW },
    { fromMe: false, timestamp: NOW + 4_000 },
  ];
  assert.equal(isFirstContact(history, NOW), true);
  assert.equal(isFirstContact([], NOW), true);
});

test("any message from us means it is not a new customer", () => {
  assert.equal(
    isFirstContact([{ fromMe: true, timestamp: NOW - 1_000 }, { fromMe: false, timestamp: NOW }], NOW),
    false
  );
});

test("an older message from the customer means a returning customer", () => {
  assert.equal(
    isFirstContact(
      [{ fromMe: false, timestamp: NOW - FIRST_CONTACT_BURST_MS - 1 }, { fromMe: false, timestamp: NOW }],
      NOW
    ),
    false
  );
});

test("messages delivered late after a reconnect never trigger a welcome", () => {
  assert.equal(isFreshInbound(NOW - 60_000, NOW), true);
  assert.equal(isFreshInbound(NOW - 11 * 60_000, NOW), false);
  assert.equal(isFreshInbound(Number.NaN, NOW), false);
});

test("only one-to-one chats qualify", () => {
  assert.equal(isPersonChat("94771234567@s.whatsapp.net"), true);
  assert.equal(isPersonChat("94771234567@c.us"), true);
  assert.equal(isPersonChat("12345@lid"), true);
  assert.equal(isPersonChat("1203630@g.us"), false);
  assert.equal(isPersonChat("status@broadcast"), false);
});

test("typing pause stays short and human", () => {
  assert.ok(typingPauseMs("Hi", () => 0) >= 1_500);
  assert.ok(typingPauseMs("x".repeat(5_000), () => 1) <= 6_600);
});

import {
  WELCOME_DAILY_CAP,
  WELCOME_HOURLY_CAP,
  chooseWelcomeText,
  hasLink,
  splitVariants,
  welcomeCapReached,
} from "../lib/welcome-policy.ts";

test("a box can hold several versions separated by ---", () => {
  assert.deepEqual(splitVariants("Version A\n---\nVersion B\n  ---  \nVersion C"), [
    "Version A",
    "Version B",
    "Version C",
  ]);
  assert.deepEqual(splitVariants("Price — Rs. 2500 --- fixed"), ["Price — Rs. 2500 --- fixed"]);
});

test("different customers get different versions, the same customer always the same", () => {
  const box = "A\n---\nB\n---\nC";
  const picks = new Set();
  for (let i = 0; i < 40; i++) picks.add(chooseWelcomeText(box, `7712345${String(i).padStart(2, "0")}`, 1));
  assert.ok(picks.size > 1);
  assert.equal(chooseWelcomeText(box, "771234567", 1), chooseWelcomeText(box, "771234567", 1));
});

test("versions with links are never sent", () => {
  assert.equal(hasLink("see https://dailycart.lk"), true);
  assert.equal(hasLink("order at dailycart.lk"), true);
  assert.equal(hasLink("chat wa.me/9477"), true);
  assert.equal(hasLink("Rs. 2,500.00 COD ✅"), false);
  assert.equal(chooseWelcomeText("Visit www.shop.com", "771234567", 0), "");
  assert.equal(chooseWelcomeText("Visit www.shop.com\n---\nNo link here", "771234567", 0), "No link here");
});

test("welcome flood caps", () => {
  assert.equal(welcomeCapReached(0, 0), false);
  assert.equal(welcomeCapReached(WELCOME_HOURLY_CAP, 0), true);
  assert.equal(welcomeCapReached(0, WELCOME_DAILY_CAP), true);
  assert.equal(welcomeCapReached(WELCOME_HOURLY_CAP - 1, WELCOME_DAILY_CAP - 1), false);
});

import {
  WELCOME_PHOTOS_PER_BOX,
  WELCOME_PHOTOS_TOTAL,
  WELCOME_SLOTS,
  welcomeSendPlan,
} from "../lib/welcome-policy.ts";

test("a box goes out when it has text or photos, in box order", () => {
  assert.equal(WELCOME_SLOTS, 4);
  assert.deepEqual(welcomeSendPlan(["Hi dear", "", "Price list", ""], [0, 3, 2, 0]), [
    { slot: 0, text: "Hi dear", photos: 0 },
    { slot: 1, text: "", photos: 3 },
    { slot: 2, text: "Price list", photos: 2 },
  ]);
  assert.deepEqual(welcomeSendPlan(["", "", "", ""], [0, 0, 0, 0]), []);
});

test("albums are clipped per box and across the whole welcome", () => {
  const plan = welcomeSendPlan(["a", "b", "c", "d"], [15, 10, 10, 10]);
  assert.equal(plan[0].photos, WELCOME_PHOTOS_PER_BOX);
  assert.equal(plan.reduce((n, p) => n + p.photos, 0), WELCOME_PHOTOS_TOTAL);
  // Boxes past the photo budget still send their text.
  assert.deepEqual(plan[3], { slot: 3, text: "d", photos: 0 });
});

test("welcomeBoxes keeps blank boxes so photos stay on the right box", () => {
  const boxes = makeTemplates({ welcome2: "two" }).welcomeBoxes();
  assert.deepEqual(boxes, ["", "", "two", ""]);
});

import { validPhoneChatId } from "../lib/welcome-policy.ts";

test("only a plain phone chat id is accepted as the number behind a privacy ID", () => {
  assert.equal(validPhoneChatId("94771234567@s.whatsapp.net"), "94771234567@s.whatsapp.net");
  assert.equal(validPhoneChatId("94771234567:3@s.whatsapp.net"), null);
  assert.equal(validPhoneChatId("123456789012@lid"), null);
  assert.equal(validPhoneChatId(null), null);
  assert.equal(validPhoneChatId("x@s.whatsapp.net"), null);
});

// ── The one-time nudge after the welcome ──────────────────────────────────
import { createRequire } from "node:module";
import { NUDGE_DELAY_MAX_MS, NUDGE_DELAY_MIN_MS, nudgeDelayMs } from "../lib/welcome-policy.ts";
const nudgeRules = createRequire(import.meta.url)("../worker/nudge.js");

test("the nudge is off until the owner writes it", () => {
  assert.equal(makeTemplates({}).welcomeNudge(), "");
  assert.equal(makeTemplates({ welcomeNudge: "Order karannada? {{business}}" }, "Daily Cart").welcomeNudge(), "Order karannada? Daily Cart");
  // It is not one of the welcome boxes, so it never goes out with them.
  assert.deepEqual(makeTemplates({ welcomeNudge: "x" }).welcomeBoxes(), ["", "", "", ""]);
});

test("the nudge waits one to two minutes", () => {
  assert.equal(nudgeDelayMs(() => 0), NUDGE_DELAY_MIN_MS);
  assert.equal(nudgeDelayMs(() => 1), NUDGE_DELAY_MAX_MS);
  assert.equal(NUDGE_DELAY_MIN_MS, 60_000);
  assert.equal(NUDGE_DELAY_MAX_MS, 120_000);
});

test("the worker only accepts a real nudge and keeps its wait sane", () => {
  assert.equal(nudgeRules.readNudge(null), null);
  assert.equal(nudgeRules.readNudge({ text: "   " }), null);
  assert.deepEqual(nudgeRules.readNudge({ text: " hi ", delayMs: 90_000 }), { text: "hi", delayMs: 90_000 });
  assert.equal(nudgeRules.readNudge({ text: "hi", delayMs: 5 }).delayMs, nudgeRules.NUDGE_MIN_DELAY_MS);
  assert.equal(nudgeRules.readNudge({ text: "hi", delayMs: 9e9 }).delayMs, nudgeRules.NUDGE_MAX_DELAY_MS);
  assert.equal(nudgeRules.readNudge({ text: "hi", delayMs: "x" }).delayMs, 90_000);
});

test("no nudge once the customer or the owner has replied", () => {
  const { nudgeBlockReason } = nudgeRules;
  const burst = [
    { id: "c1", fromMe: false, timestamp: 1_000 },
    { id: "c2", fromMe: false, timestamp: 2_000 },
  ];
  const welcome = [
    { id: "w1", fromMe: true, timestamp: 30_000 },
    { id: "w2", fromMe: true, timestamp: 35_000 },
  ];
  const ids = ["w1", "w2"];
  // Silent after the welcome: nudge.
  assert.equal(nudgeBlockReason([...burst, ...welcome], 2_000, ids), null);
  // They wrote again (even mid-welcome): no nudge.
  assert.equal(
    nudgeBlockReason([...burst, { id: "w1", fromMe: true, timestamp: 30_000 }, { id: "c3", fromMe: false, timestamp: 31_000 }], 2_000, ids),
    "customer_replied"
  );
  // The owner answered by hand, from the phone or the dashboard: no nudge.
  assert.equal(nudgeBlockReason([...burst, ...welcome, { id: "o1", fromMe: true, timestamp: 40_000 }], 2_000, ids), "owner_replied");
  // Nothing of the welcome went out: no nudge.
  assert.equal(nudgeBlockReason(burst, 2_000, []), "welcome_not_sent");
});
