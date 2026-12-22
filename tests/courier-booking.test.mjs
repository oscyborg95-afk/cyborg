import assert from "node:assert/strict";
import test from "node:test";

const { extractBookedWaybill } = await import("../lib/courier-booking.ts");

test("reads the waybill from the old `order` answer", () => {
  assert.equal(extractBookedWaybill({ order: { waybill_id: "BH515713" } }), "BH515713");
});

test("reads the waybill from the new `orders` answer, as an object or a list", () => {
  const order = { id: 1, cod: "1340", waybill_id: "BEE00001", order_no: "DC-1" };
  const success = "Record successfully added";
  assert.equal(extractBookedWaybill({ success, orders: order }), "BEE00001");
  assert.equal(extractBookedWaybill({ success, orders: [order] }), "BEE00001");
});

test("never guesses a waybill", () => {
  for (const data of [
    null,
    "ok",
    {},
    { success: "Record successfully added", orders: { id: 23382440 } },
    { orders: { waybill_id: "" } },
    { orders: [] },
    { orders: [{ waybill_id: "A" }, { waybill_id: "B" }] },
  ]) {
    assert.equal(extractBookedWaybill(data), null);
  }
});
