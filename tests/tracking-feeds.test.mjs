import assert from "node:assert/strict";
import test from "node:test";
import {
  addTrackingEvent,
  listSettlementEvents,
  listTrackingEventsForOrders,
} from "../lib/db.ts";
import { computeMetrics } from "../lib/metrics.ts";

// Both feeds replace a whole-table read that was capped at the 2000 OLDEST
// events, which silently hid every recent checkpoint once the table grew.
const ORDER_A = "11111111-1111-4111-8111-111111111111";
const ORDER_B = "22222222-2222-4222-8222-222222222222";

// Seeded once for the whole file: the in-memory store is shared.
{
  await addTrackingEvent(ORDER_A, "Picked up", "in_transit", null, "2026-01-02T00:00:00.000Z");
  await addTrackingEvent(ORDER_A, "Delivered", "delivered", null, "2026-01-05T00:00:00.000Z");
  await addTrackingEvent(ORDER_B, "Out for delivery", "in_transit", null, "2026-01-03T00:00:00.000Z");
  await addTrackingEvent(ORDER_B, "Returned to sender", "returned", null, "2026-01-01T00:00:00.000Z");
}

test("settlement feed carries only delivered/returned events, oldest first", async () => {
  const events = (await listSettlementEvents()).filter(
    (e) => e.order_id === ORDER_A || e.order_id === ORDER_B
  );
  assert.deepEqual(
    events.map((e) => [e.order_id, e.outcome]),
    [
      [ORDER_B, "returned"],
      [ORDER_A, "delivered"],
    ]
  );
});

test("the timeline feed is scoped to the orders asked for", async () => {
  const events = await listTrackingEventsForOrders([ORDER_B]);
  assert.deepEqual(
    events.map((e) => e.checkpoint),
    ["Returned to sender", "Out for delivery"]
  );
  assert.deepEqual(await listTrackingEventsForOrders([]), []);
});

test("a courier return stored as returned_to_ho reaches the reports as one return", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const now = new Date().toISOString();
  // The courier can log the same return twice.
  await addTrackingEvent(id, "returned to ho — attempt 3", "returned_to_ho", null, now);
  await addTrackingEvent(id, "returned to ho — attempt 3", "returned_to_ho", null, now);

  const events = (await listSettlementEvents()).filter((e) => e.order_id === id);
  assert.deepEqual(events.map((e) => e.outcome), ["returned", "returned"]);

  const settings = {
    bank_cash: 0,
    stock_units: 0,
    stock_unit_cost: 0,
    courier_cost_base: 350,
    courier_return_cost: 200,
    courier_cost_overrides: {},
  };
  const order = (order_status) => ({
    id,
    order_status,
    district: "Kandy",
    phone_number: "0771234567",
    items: [],
    product_price: 1000,
    shipping_fee: 0,
    discount: 0,
    total_cod: 1000,
    created_at: now,
  });
  const report = (status) => computeMetrics([order(status)], [], settings, [], events, []);

  const returned = report("returned");
  assert.equal(returned.pnl.month.returnedCount, 1);
  assert.equal(returned.returnLoss.monthLoss, 200);
  assert.equal(returned.days.at(-1).returned, 1);

  // Sent out again after the return: it no longer counts as one.
  const resent = report("booked");
  assert.equal(resent.pnl.month.returnedCount, 0);
  assert.equal(resent.days.at(-1).returned, 0);
});
