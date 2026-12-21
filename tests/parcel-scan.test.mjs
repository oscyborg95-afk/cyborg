import assert from "node:assert/strict";
import test from "node:test";

delete process.env.DATABASE_URL;
const { judgeScan, normalizeScanCode } = await import("../lib/parcel-scan-policy.ts");
const db = await import("../lib/db.ts");
const scan = await import("../lib/parcel-scan.ts");
const notes = await import("../lib/order-notes.ts");

const order = (over = {}) => ({
  id: "o1",
  order_no: "DC-3542",
  customer_name: "W.A.D.C. Wijayasena",
  phone_number: "0712345698",
  city: "Pelmadulla",
  district: "Ratnapura",
  item_summary: "Pimple patches",
  total_cod: 1340,
  payment_method: "cod",
  order_status: "booked",
  cancel_reason: null,
  archived_at: null,
  shipped_at: null,
  tracking_id: "BEE08121",
  courier_checkpoint: "booked",
  ...over,
});

test("scanner input is normalised: spaces, case and AIM prefixes", () => {
  assert.equal(normalizeScanCode("  bee08121 \n"), "BEE08121");
  assert.equal(normalizeScanCode("]C0BEE08121"), "BEE08121");
  assert.equal(normalizeScanCode("dc-3542"), "DC-3542");
  assert.equal(normalizeScanCode(""), "");
});

test("a booked, unscanned parcel is marked shipped with no warnings", () => {
  const j = judgeScan({ code: "BEE08121", order: order() });
  assert.equal(j.verdict, "shipped");
  assert.equal(j.tone, "ok");
  assert.equal(j.mark, true);
  assert.deepEqual(j.warnings, []);
});

test("a second scan of the same parcel is flagged, not re-marked", () => {
  const j = judgeScan({ code: "BEE08121", order: order({ shipped_at: "2026-12-21T09:02:00.000Z" }) });
  assert.equal(j.verdict, "already_scanned");
  assert.equal(j.mark, false);
  assert.match(j.detail, /21 Dec, 14:32/);
});

test("cancelled, archived, delivered and unbooked orders must not ship", () => {
  for (const over of [
    { order_status: "cancelled", cancel_reason: "Duplicate of DC-3572" },
    { archived_at: "2026-12-20T00:00:00Z" },
    { order_status: "delivered" },
    { order_status: "returned" },
    { order_status: "pending", tracking_id: null },
  ]) {
    const j = judgeScan({ code: "BEE08121", order: order(over) });
    assert.equal(j.verdict, "do_not_ship", JSON.stringify(over));
    assert.equal(j.tone, "stop");
    assert.equal(j.mark, false);
  }
  assert.match(judgeScan({ code: "X", order: order({ order_status: "cancelled", cancel_reason: "Duplicate of DC-3572" }) }).detail, /Duplicate of DC-3572/);
});

test("an old replaced waybill says which new label to use", () => {
  const j = judgeScan({ code: "BH514774", order: null, replacement: { order_no: "DC-3542", tracking_id: "BEE08121" } });
  assert.equal(j.verdict, "do_not_ship");
  assert.match(j.detail, /DC-3542 now ships as BEE08121/);
});

test("an unknown code stops the parcel", () => {
  const j = judgeScan({ code: "ZZZ999", order: null });
  assert.equal(j.verdict, "unknown");
  assert.equal(j.tone, "stop");
  assert.equal(j.mark, false);
});

test("same-customer parcels, notes and courier movement turn a ship amber", () => {
  const j = judgeScan({
    code: "BEE08121",
    order: order({ courier_checkpoint: "rescheduled — attempt 1 — back at branch" }),
    siblings: [{ order_no: "DC-3572", tracking_id: "BEE08419", order_status: "booked", total_cod: 0, shipped_at: null }],
    notes: [{ body: "Deliver after 3pm", remind_on: "2026-12-24" }],
  });
  assert.equal(j.verdict, "shipped");
  assert.equal(j.tone, "warn");
  assert.equal(j.mark, true);
  assert.equal(j.warnings.length, 3);
  assert.match(j.warnings[0], /Thu 24 Dec: Deliver after 3pm/);
  assert.match(j.warnings[1], /Courier already shows: rescheduled/);
  assert.match(j.warnings[2], /DC-3572, waybill BEE08419/);
});

test("typing the order number ships it but names the waybill to check", () => {
  const j = judgeScan({ code: "DC-3542", order: order() });
  assert.equal(j.verdict, "shipped");
  assert.match(j.warnings[0], /label on the parcel says BEE08121/);
});

// ---- End to end on the in-memory store -------------------------------------

const baseOrder = (over = {}) => ({
  customer_name: "Scan Test",
  phone_number: "0771112233",
  phone_2: "",
  raw_address: "1 Main St, Kandy",
  parsed_address: "1 Main St, Kandy",
  city: "Kandy",
  city_id: null,
  district: "Kandy",
  product_id: null,
  item_name: "Patches",
  items: null,
  product_price: 990,
  shipping_fee: 350,
  discount: 0,
  total_cod: 1340,
  ...over,
});

async function bookedOrder(waybill, over) {
  const o = await db.createOrder(baseOrder(over), undefined, crypto.randomUUID());
  await db.bookOrderOnce(o.id, async () => ({ courier_name: "Trans Express", tracking_id: waybill, pdf_label_url: null }));
  return o;
}

test("scanning marks the order, a rescan is caught, undo puts it back", async () => {
  const o = await bookedOrder("BEE90001");
  const before = await scan.getScanBoard(3);
  assert.ok(before.to_scan.some((i) => i.id === o.id));

  const first = await scan.scanParcel(" bee90001 ");
  assert.equal(first.verdict, "shipped");
  assert.equal(first.order.id, o.id);
  assert.ok(first.order.shipped_at);

  const again = await scan.scanParcel("BEE90001");
  assert.equal(again.verdict, "already_scanned");

  const after = await scan.getScanBoard(3);
  assert.ok(!after.to_scan.some((i) => i.id === o.id));
  assert.ok(after.scanned_today >= 1);
  assert.deepEqual(after.recent.slice(0, 2).map((r) => r.verdict), ["already_scanned", "shipped"]);

  assert.equal(await scan.undoScan(o.id), true);
  assert.equal(await scan.undoScan(o.id), false);
  assert.ok((await scan.getScanBoard(3)).to_scan.some((i) => i.id === o.id));
});

test("two phones scanning one parcel at once give one ship and one repeat", async () => {
  await bookedOrder("BEE90002", { phone_number: "0779998887" });
  const results = await Promise.all([scan.scanParcel("BEE90002"), scan.scanParcel("BEE90002")]);
  assert.deepEqual(results.map((r) => r.verdict).sort(), ["already_scanned", "shipped"]);
});

test("a cancelled order's label is stopped and left unmarked", async () => {
  const o = await bookedOrder("BEE90003", { phone_number: "0761231231" });
  await db.cancelOrder(o.id, "Customer called it off");
  const r = await scan.scanParcel("BEE90003");
  assert.equal(r.verdict, "do_not_ship");
  assert.equal(r.order.shipped_at, null);
});

test("open notes show on the scan; done notes don't", async () => {
  const o = await bookedOrder("BEE90004", { phone_number: "0751239876" });
  const note = await notes.addOrderNote(o.id, "Deliver on Christmas Eve", "2026-12-24");
  await notes.addOrderNote(o.id, "Old note", null);
  const done = (await notes.listOrderNotes(o.id)).find((n) => n.body === "Old note");
  await notes.updateOrderNote(done.id, { done: true });

  const r = await scan.scanParcel("BEE90004");
  assert.equal(r.tone, "warn");
  assert.deepEqual(r.warnings, ["📝 Thu 24 Dec: Deliver on Christmas Eve"]);

  const due = await notes.listReminders("2026-12-24");
  assert.ok(due.some((d) => d.id === note.id && d.order_no === o.order_no));
  assert.ok(!(await notes.listReminders("2026-12-23")).some((d) => d.id === note.id));
});

test("note input is validated", async () => {
  assert.equal(notes.cleanRemindOn(""), null);
  assert.equal(notes.cleanRemindOn("2026-12-24"), "2026-12-24");
  assert.throws(() => notes.cleanRemindOn("24/12/2026"), /Reminder date/);
  const o = await bookedOrder("BEE90005", { phone_number: "0741112222" });
  await assert.rejects(notes.addOrderNote(o.id, "   ", null), /Write the note/);
  await assert.rejects(notes.addOrderNote("00000000-0000-0000-0000-000000000000", "x", null), /Order not found/);
});

// ---- Recent parcels to the same customer, old bookings, courier check -------

test("a recent delivered or returned parcel to the same customer is flagged", () => {
  const j = judgeScan({
    code: "BEE08121",
    order: order(),
    siblings: [
      { order_no: "DC-3400", tracking_id: "BH1", order_status: "delivered", total_cod: 1340, shipped_at: null, created_at: "2026-12-15T05:00:00Z" },
      { order_no: "DC-3401", tracking_id: "BH2", order_status: "returned", total_cod: 1340, shipped_at: null, created_at: "2026-12-16T05:00:00Z" },
    ],
  });
  assert.equal(j.verdict, "shipped");
  assert.equal(j.tone, "warn");
  assert.match(j.warnings[0], /already received DC-3400 \(ordered 15 Dec\)\. Is this a new order or a duplicate\?/);
  assert.match(j.warnings[1], /sent back DC-3401 \(ordered 16 Dec\)/);
});

test("a booking 3+ days old is flagged; a fresh one or an already-scanned one isn't", () => {
  const now = new Date("2026-12-21T09:00:00Z");
  const old = judgeScan({ code: "BEE08121", order: order({ booked_at: "2026-12-18T08:00:00Z" }), now });
  assert.match(old.warnings[0], /Booked 3 days ago \(18 Dec\)/);
  assert.equal(old.mark, true);
  const fresh = judgeScan({ code: "BEE08121", order: order({ booked_at: "2026-12-19T10:00:00Z" }), now });
  assert.deepEqual(fresh.warnings, []);
  const scanned = judgeScan({
    code: "BEE08121",
    order: order({ booked_at: "2026-12-10T08:00:00Z", shipped_at: "2026-12-20T08:00:00Z" }),
    now,
  });
  assert.ok(!scanned.warnings.some((w) => /Booked/.test(w)));
});

const { CourierWaybillNotFoundError } = await import("../lib/public-tracking.ts");
const notFound = () => Promise.reject(new CourierWaybillNotFoundError("gone"));

test("courier check: found, missing (asked twice, stamp taken back), unreachable, flaky", async () => {
  const o = await bookedOrder("BEE91001", { phone_number: "0711000001" });
  await scan.scanParcel("BEE91001");

  const found = await scan.checkParcelAtCourier(o.id, async () => ({ currentStatus: "PROCESSING" }), { retryDelayMs: 0 });
  assert.deepEqual(found, { state: "found", status: "PROCESSING" });

  let calls = 0;
  const flaky = await scan.checkParcelAtCourier(
    o.id,
    () => (++calls === 1 ? notFound() : Promise.resolve({ currentStatus: "PROCESSING" })),
    { retryDelayMs: 0 }
  );
  assert.equal(flaky.state, "found");

  const down = await scan.checkParcelAtCourier(o.id, () => Promise.reject(new Error("502 Bad Gateway")), { retryDelayMs: 0 });
  assert.deepEqual(down, { state: "unreachable" });

  const missing = await scan.checkParcelAtCourier(o.id, notFound, { retryDelayMs: 0 });
  assert.deepEqual(missing, { state: "missing", unstamped: true });
  const board = await scan.getScanBoard(3);
  assert.ok(board.to_scan.some((i) => i.id === o.id), "back on the still-to-scan list");
  assert.equal(board.recent[0].verdict, "courier_missing");
});

test("courier check skips mock bookings and orders without a waybill", async () => {
  const o = await db.createOrder(baseOrder({ phone_number: "0711000002" }), undefined, crypto.randomUUID());
  assert.deepEqual(await scan.checkParcelAtCourier(o.id, notFound, { retryDelayMs: 0 }), { state: "skipped" });
  await db.bookOrderOnce(o.id, async () => ({ courier_name: "Trans Express (mock)", tracking_id: "TX-MOCK1", pdf_label_url: null }));
  assert.deepEqual(await scan.checkParcelAtCourier(o.id, notFound, { retryDelayMs: 0 }), { state: "skipped" });
});
