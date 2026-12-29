import assert from "node:assert/strict";
import test from "node:test";

delete process.env.DATABASE_URL;
const policy = await import("../lib/branch-calls-policy.ts");
const db = await import("../lib/db.ts");
const calls = await import("../lib/branch-calls.ts");
const push = await import("../lib/push.ts");

const at = (day, time) => Date.parse(`${day}T${time}:00+05:30`);
const DAY = "2026-12-28";
const NEXT = "2026-12-29";

let n = 0;
async function parcel(name, { branch = "Kaduwela", phone } = {}) {
  n++;
  const phone_number = phone ?? `07712${String(10000 + n)}`;
  const order = await db.createOrder({
    customer_name: name, phone_number, parsed_address: "1 Main St", city: "Kaduwela", district: "Colombo",
    total_cod: 1500, shipping_fee: 400, item_summary: "Thing", item_name: "Thing", raw_whatsapp_text: "", order_status: "booked",
  });
  const manifest = await db.createManifest({
    order_id: order.id, courier_name: "Trans Express", tracking_id: `BEE${String(10000 + n)}`, pdf_label_url: null, last_checkpoint: "booked",
  });
  await db.updateManifestBranch(manifest.id, branch);
  await db.updateOrderStatus(order.id, "booked");
  return { order, chat: `94${phone_number.slice(1)}@s.whatsapp.net` };
}
const clear = async () => {
  for (const c of await calls.listOpenBranchCalls()) await calls.applyBranchCallAction(c.id, { action: "remove" });
};
const own = (jid, time, body, nearby = body, day = DAY) => ({ id: `${jid}${time}${body}`, jid, ts: at(day, time), body, nearby });

test("the owner's real promise wordings are read as promises", () => {
  for (const text of [
    "Mn heta udema branch ekt katha krnnam dear",
    "Inna dear mn branch ekt arn blnnm",
    "Mn gannam dear branch ekt",
    "Mn branch ek contact krnnm dear",
    "Mn kiynnam dear branch ekt",
    "Anee emd dear mn balannam ude branch ek contact krl",
    "mn heta udema branch ekt contact krl ewannm oyt",
    "mn kaduwel branch ekt call ekk dennam dear",
    "Inn mn branch ekt katha krl",
    "I will call the branch first thing in the morning dear then i will.share their num with u as well",
    "Lemme call the branch dear wait",
    "Ayyoo I’ll check with the branch dear",
    "මම හෙට බ්‍රාන්ච් එකට කතා කරන්නම්",
  ]) assert.equal(policy.readBranchMessage(text), "promise", text);
});

test("news about the branch, its number and other people's calls are not promises", () => {
  for (const text of [
    "Branch ekt awith thiyenne dear",
    "Its in the branch dear u'll get a call today",
    "Mn oyt branch eke number ek ewannam inna",
    "Branch ekt awith gannam kiwlu",
    "Ada branch ekt call krnn widiyk na dear eyl ada mkkd year end ceremony ekak",
    "branch ekenuth collect krnn puluwn dear",
    "The branch will call you tomorrow dear",
    "I will call you when it comes to the branch",
    "Heta samahara branches wada naha dear",
    "Mn heta gannam dear",
    "",
  ]) assert.equal(policy.readBranchMessage(text), null, text);
});

test("saying the branch was called is told apart from promising to", () => {
  for (const text of ["Branch ekt gatta dear", "Mn branch ekt kiwa dear ada nattm heta oyt call ekk ewi", "Called the branch dear they said they will arrange it today", "I informed the branch dear"]) {
    assert.equal(policy.readBranchMessage(text), "called", text);
  }
  assert.equal(policy.readBranchMessage("Branch ekt nemei gatte dear head office ekt"), null);
});

test("the call day follows the clock and the words", () => {
  const day = (text, time) => policy.promisedDay(text, at(DAY, time));
  assert.equal(day("mn branch ekt gannam", "20:10"), NEXT);
  assert.equal(day("mn branch ekt gannam", "11:00"), DAY);
  assert.equal(day("mn heta branch ekt gannam", "11:00"), NEXT);
  assert.equal(day("I'll call the branch tomorrow", "11:00"), NEXT);
  // "heta" after the verb is when the branch should act, not when we call.
  assert.equal(day("Mn branch ekt kiynnam heta aniwren call krnn kiyl oyt", "15:04"), DAY);
  assert.equal(day("I will call the branch first thing in the morning", "00:56"), DAY);
  assert.equal(policy.nextMorning(at(DAY, "00:56")), DAY);
  assert.equal(policy.nextMorning(at(DAY, "21:00")), NEXT);
});

test("alert slots are 9:15, 10:30 and 12:00, and stop at 17:00", () => {
  const slot = (time) => policy.dueSlot(at(DAY, time))?.slot ?? null;
  assert.equal(slot("09:14"), null);
  assert.equal(slot("09:15"), 555);
  assert.equal(slot("10:31"), 630);
  assert.equal(slot("16:59"), 720);
  assert.equal(slot("17:00"), null);
});

test("the alert counts parcels and branches", () => {
  const text = policy.alertText(
    [{ customer_name: "Nimali Perera", branch: "Kandy" }, { customer_name: "Ruwan", branch: "Kandy" }, { customer_name: "Amaya", branch: null }],
    "first"
  );
  assert.equal(text.title, "📞 Call the branches: 3 parcels, 1 branch");
  assert.equal(text.body, "Kandy: Nimali, Ruwan\nBranch not known: Amaya");
});

test("a promise in a chat finds the parcel, and 'gatta' ticks it off", async () => {
  await clear();
  const a = await parcel("Nimali Perera");
  assert.deepEqual(await calls.readOwnMessages([own(a.chat, "20:00", "Mn heta branch ekt gannam dear")]), { added: 1, closed: 0 });
  const [item] = await calls.listOpenBranchCalls();
  assert.equal(item.order_id, a.order.id);
  assert.equal(item.branch, "Kaduwela");
  assert.equal(item.call_on, NEXT);
  // An older "gatta" does not cancel a newer promise.
  assert.equal((await calls.readOwnMessages([own(a.chat, "19:00", "Branch ekt gatta dear")])).closed, 0);
  assert.equal((await calls.readOwnMessages([own(a.chat, "09:40", "Branch ekt gatta dear", undefined, NEXT)])).closed, 1);
  assert.equal((await calls.listOpenBranchCalls()).length, 0);
});

test("one parcel is listed once, on its earliest day", async () => {
  await clear();
  const a = await parcel("Ruwan Silva");
  await calls.readOwnMessages([own(a.chat, "11:00", "inna mn branch ekt gannam"), own(a.chat, "20:00", "mn heta branch ekt gannam")]);
  const open = await calls.listOpenBranchCalls();
  assert.equal(open.length, 1);
  assert.equal(open[0].call_on, DAY);
  assert.equal(open[0].promise, "mn heta branch ekt gannam");
});

test("split bubbles are joined and broadcasts are ignored", async () => {
  await clear();
  const a = await parcel("Split Person");
  await calls.readOwnMessages([own(a.chat, "20:00", "Dear branch ekt", "Dear branch ekt heta katha krnnm")]);
  assert.equal((await calls.listOpenBranchCalls()).length, 1);
  await clear();
  assert.ok(policy.isSplitPromise("Branch ekt arn", "Ane emd inna mn balannam dear Branch ekt arn"));
  // "I'll check" and then the answer: nothing left to do.
  assert.ok(!policy.isSplitPromise("Iye branch ekt awith", "Inn dear mn blnnm Iye branch ekt awith"));
  const blast = Array.from({ length: 5 }, (_, i) => own(`9477999000${i}@s.whatsapp.net`, "20:00", "I will call the branch today dear"));
  assert.deepEqual(await calls.readOwnMessages(blast), { added: 0, closed: 0 });
});

test("a promise with no parcel found is still kept", async () => {
  await clear();
  await calls.readOwnMessages([own("94770009999@s.whatsapp.net", "20:00", "mn branch ekt gannam")]);
  const [item] = await calls.listOpenBranchCalls();
  assert.equal(item.order_id, null);
  assert.equal(item.phone_number, "0770009999");
});

test("alerts go out once per slot, repeat while calls are left, and stop when done", async () => {
  await clear();
  const a = await parcel("Alert Person");
  await calls.addBranchCalls({ orderId: a.order.id, promisedAt: at(DAY, "20:00"), source: "button" });
  const sent = [];
  const send = async (m) => (sent.push(m), { devices: 1, sent: 1 });
  const tick = (time) => calls.sendDueAlerts(at(NEXT, time), send);
  await tick("08:30");
  assert.equal(sent.length, 0);
  await tick("09:15");
  await tick("09:17");
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /Call the branches: 1 parcel/);
  await tick("10:30");
  assert.match(sent[1].title, /Still to call/);
  const [item] = await calls.listOpenBranchCalls();
  await calls.applyBranchCallAction(item.id, { action: "coming_today" }, at(NEXT, "10:40"));
  await tick("12:00");
  assert.equal(sent.length, 2);
});

test("an alert nobody received is tried again", async () => {
  await clear();
  const day = "2027-01-04";
  const a = await parcel("Offline Person");
  await calls.addBranchCalls({ orderId: a.order.id, callOn: day, source: "button" });
  assert.equal(await calls.sendDueAlerts(at(day, "09:15"), async () => ({ devices: 1, sent: 0 })), null);
  assert.ok(await calls.sendDueAlerts(at(day, "09:17"), async () => ({ devices: 1, sent: 1 })));
});

test("a promise typed after an empty slot does not set that slot's alert off", async () => {
  await clear();
  const day = "2027-01-05";
  const send = async () => ({ devices: 1, sent: 1 });
  assert.equal(await calls.sendDueAlerts(at(day, "09:15"), send), null);
  const a = await parcel("Midmorning Person");
  await calls.addBranchCalls({ orderId: a.order.id, callOn: day, source: "button" });
  assert.equal(await calls.sendDueAlerts(at(day, "09:50"), send), null);
  assert.ok(await calls.sendDueAlerts(at(day, "10:30"), send));
});

test("no answer rings again after 30 minutes, once", async () => {
  await clear();
  const day = "2027-01-06";
  const a = await parcel("Busy Branch");
  const [c] = await calls.addBranchCalls({ orderId: a.order.id, callOn: day, source: "button" });
  const sent = [];
  const send = async (m) => (sent.push(m), { devices: 1, sent: 1 });
  await calls.sendDueAlerts(at(day, "12:00"), send);
  await calls.applyBranchCallAction(c.id, { action: "no_answer" }, at(day, "12:10"));
  await calls.sendDueAlerts(at(day, "12:30"), send);
  assert.equal(sent.length, 1);
  await calls.sendDueAlerts(at(day, "12:40"), send);
  await calls.sendDueAlerts(at(day, "12:42"), send);
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /Try the branch again/);
});

test("a parcel out for delivery today is not alerted, and a finished one drops off", async () => {
  await clear();
  const day = "2027-01-07";
  const a = await parcel("On The Road");
  await calls.addBranchCalls({ orderId: a.order.id, callOn: day, source: "button" });
  const [item] = await calls.listOpenBranchCalls();
  assert.equal(calls.callsDue([{ ...item, out_today: true }], at(day, "09:15")).length, 0);
  await db.updateOrderStatus(a.order.id, "delivered");
  assert.equal((await calls.listOpenBranchCalls()).length, 0);
});

test("only real push services are accepted as alert addresses", () => {
  const keys = { p256dh: "B".repeat(87), auth: "a".repeat(22) };
  assert.ok(push.readPushDevice({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys }));
  assert.ok(push.readPushDevice({ endpoint: "https://web.push.apple.com/abc", keys }));
  for (const endpoint of ["http://fcm.googleapis.com/x", "https://evil.com/x", "https://fcm.googleapis.com.evil.com/x", "https://169.254.169.254/"]) {
    assert.equal(push.readPushDevice({ endpoint, keys }), null, endpoint);
  }
});
