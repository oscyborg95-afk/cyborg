import assert from "node:assert/strict";
import test from "node:test";

delete process.env.DATABASE_URL;
const list = await import("../lib/order-list.ts");
const db = await import("../lib/db.ts");

const NOW = Date.parse("2026-12-25T06:00:00Z");
const order = (id, over = {}) => ({
  id,
  order_no: `DC-${id}`,
  customer_name: `Test ${id}`,
  phone_number: `07000000${id.padStart(2, "0")}`,
  phone_2: "",
  city: "Kandy",
  district: "Kandy",
  item_name: "Thing",
  items: null,
  total_cod: 1000,
  order_status: "pending",
  created_at: new Date(NOW).toISOString(),
  ...over,
});

test("the list search matches the order number and the waybill", () => {
  const o = order("7");
  assert.ok(list.matchesOrderSearch(o, "dc-7"));
  assert.ok(list.matchesOrderSearch(o, "  "));
  assert.ok(list.matchesOrderSearch(o, "bee123", { trackingId: "BEE123" }));
  assert.ok(!list.matchesOrderSearch(o, "dc-8"));
  assert.ok(list.matchesOrderSearch(order("9", { order_no: null }), "test 9"));
});

test("ticks on orders that left the screen are dropped", () => {
  const ticked = new Set(["1", "2", "3"]);
  assert.deepEqual([...list.pruneSelection(ticked, new Set(["1", "3", "9"]))], ["1", "3"]);
  assert.equal(list.pruneSelection(ticked, new Set(["1", "2", "3", "4"])), ticked, "same set when nothing changed");
});

test("bulk booking takes only pending orders and says what it skips", () => {
  const orders = [
    order("1"),
    order("2", { order_status: "booked" }),
    order("3", { order_status: "booked" }),
    order("4", { order_status: "cancelled" }),
    order("5"),
  ];
  const plan = list.planBulkBooking(orders, new Set(["1", "2", "3", "4"]));
  assert.deepEqual(plan.clear.map((o) => o.id), ["1"], "an unticked pending order is never pulled in");
  assert.deepEqual(plan.flagged, []);
  assert.deepEqual(plan.skipped, [
    { reason: "already booked", count: 2 },
    { reason: "cancelled", count: 1 },
  ]);
  assert.equal(list.describeSkipped(plan.skipped), "2 already booked, 1 cancelled");
});

test("duplicates inside the batch flag each other", () => {
  const same = { phone_number: "0700000001" };
  const plan = list.planBulkBooking([order("1", same), order("2", same), order("3")], new Set(["1", "2", "3"]));
  assert.deepEqual(plan.clear.map((o) => o.id), ["3"]);
  assert.deepEqual(plan.flagged.map((f) => [f.order.id, f.duplicates[0].order.id]), [["1", "2"], ["2", "1"]]);
});

test("a duplicate outside the batch, already shipped, still flags the order", () => {
  const orders = [
    order("1", { phone_number: "0700000001" }),
    order("2", { phone_number: "0711111111", phone_2: "+94 70 000 0001", order_status: "booked" }),
  ];
  const plan = list.planBulkBooking(orders, new Set(["1"]));
  assert.equal(plan.clear.length, 0);
  assert.equal(plan.flagged[0].duplicates[0].alreadyShipped, true);
});

test("an order whose booking failed earlier is never ticked by default", () => {
  const plan = list.planBulkBooking([order("1"), order("2")], new Set(["1", "2"]), new Set(["2"]));
  assert.deepEqual(plan.clear.map((o) => o.id), ["1"]);
  assert.equal(plan.flagged[0].failedBefore, true);
});

test("bookings run strictly one at a time, in order", async () => {
  let running = 0;
  let peak = 0;
  const calls = [];
  const result = await list.runBookings(["a", "b", "b", "c"], async (id) => {
    peak = Math.max(peak, ++running);
    calls.push(id);
    await new Promise((r) => setTimeout(r, 3));
    running--;
    return `W-${id}`;
  });
  assert.equal(peak, 1);
  assert.deepEqual(calls, ["a", "b", "c"], "a repeated id is booked once");
  assert.deepEqual(result.booked.map((b) => b.result), ["W-a", "W-b", "W-c"]);
  assert.equal(result.failed, null);
});

test("a failed booking stops the batch and is never retried", async () => {
  const calls = [];
  const result = await list.runBookings(["a", "b", "c", "d"], async (id) => {
    calls.push(id);
    if (id === "b") throw new Error("courier timed out");
    return id;
  });
  assert.deepEqual(calls, ["a", "b"]);
  assert.deepEqual(result.booked.map((b) => b.id), ["a"]);
  assert.deepEqual(result.failed, { id: "b", message: "courier timed out" });
  assert.deepEqual(result.notAttempted, ["c", "d"]);
});

test("'stop after this one' finishes the current booking and starts no other", async () => {
  let stop = false;
  const result = await list.runBookings(
    ["a", "b", "c"],
    async (id) => {
      stop = true; // pressed while "a" is with the courier
      return id;
    },
    { shouldStop: () => stop }
  );
  assert.deepEqual(result.booked.map((b) => b.id), ["a"]);
  assert.equal(result.failed, null);
  assert.deepEqual(result.notAttempted, ["b", "c"]);
});

test("printing takes ticked orders with a waybill that are not cancelled", () => {
  const orders = [
    order("1", { order_status: "booked" }),
    order("2"),
    order("3", { order_status: "cancelled" }),
    order("4", { order_status: "delivered" }),
  ];
  const manifests = new Map(["1", "3", "4"].map((id) => [id, { tracking_id: `W-${id}` }]));
  const plan = list.planPrint(orders, new Set(["1", "2", "3"]), manifests);
  assert.deepEqual(plan.ids, ["1"]);
  assert.deepEqual(plan.skipped, [
    { reason: "no waybill yet", count: 1 },
    { reason: "cancelled", count: 1 },
  ]);
});

test("picked invoice ids are validated and capped", () => {
  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  assert.deepEqual(list.parsePickedIds([id(1), id(1), id(2)]), [id(1), id(2)]);
  assert.equal(list.parsePickedIds([id(1), "1' or true"]), null);
  assert.equal(list.parsePickedIds([]), null);
  assert.equal(list.parsePickedIds("x"), null);
  assert.equal(list.parsePickedIds(Array.from({ length: list.MAX_PICKED_INVOICES + 1 }, (_, n) => id(n))), null);
});

test("an invoice batch can be read for exactly the picked orders", async () => {
  const make = async (n, book = true) => {
    const o = await db.createOrder({
      customer_name: `Picked ${n}`, phone_number: `07611200${String(n).padStart(2, "0")}`, phone_2: "", raw_address: "",
      parsed_address: "1 Road", city: "Galle", city_id: null, district: "Galle", product_id: null, item_name: "Thing",
      items: null, product_price: 1000, shipping_fee: 350, discount: 0, total_cod: 1350,
    });
    if (book) await db.bookOrderOnce(o.id, async () => ({ courier_name: "Mock", tracking_id: `PK-${n}`, pdf_label_url: null }));
    return o.id;
  };
  const [a, b, other] = [await make(1), await make(2), await make(3)];
  const unbooked = await make(4, false);
  await db.markInvoicesPrinted([b], true);
  const batch = await db.listInvoiceBatch({ from: null, to: null, ids: [a, b, unbooked], windowHours: 72 });
  assert.deepEqual(batch.orders.map((o) => o.id).sort(), [a, b].sort(), "no other order, and none without a waybill");
  assert.ok(!batch.orders.some((o) => o.id === other));
  assert.ok(batch.orders.find((o) => o.id === b).invoice_printed_at, "a printed one still says so");
});

test("COD totals leave out returned and cancelled orders", () => {
  const orders = [
    order("1"),
    order("2", { order_status: "booked", total_cod: "500" }),
    order("3", { order_status: "delivered", total_cod: 70 }),
    order("4", { order_status: "returned" }),
    order("5", { order_status: "cancelled" }),
    order("6", { payment_method: "bank_transfer", total_cod: 0 }),
  ];
  assert.deepEqual(list.codTotals(orders), { toCollect: 1500, delivered: 70 });
});

test("an unconfirmed booking is remembered across reloads until it is confirmed", async () => {
  const { markUnconfirmed, pendingUnconfirmed, readUnconfirmed } = await import("../lib/order-list.ts");
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  markUnconfirmed(storage, "a", true);
  markUnconfirmed(storage, "b", true);
  markUnconfirmed(storage, "b", false);
  assert.deepEqual(readUnconfirmed(storage), ["a"]);
  assert.deepEqual([...pendingUnconfirmed(["a", "x"], [{ id: "a", order_status: "pending" }])], ["a"]);
  assert.equal(pendingUnconfirmed(["a"], [{ id: "a", order_status: "booked" }]).size, 0);

  const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  markUnconfirmed(blocked, "a", true);
  assert.deepEqual(readUnconfirmed(blocked), []);
});
