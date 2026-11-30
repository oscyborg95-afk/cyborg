import assert from "node:assert/strict";
import test from "node:test";

delete process.env.DATABASE_URL;
const db = await import("../lib/db.ts");

const order = (name, phone, phone2 = "") => ({
  customer_name: name,
  phone_number: phone,
  phone_2: phone2,
  raw_address: "",
  parsed_address: "1 Road",
  city: "Kandy",
  city_id: null,
  district: "Kandy",
  product_id: null,
  item_name: "Thing",
  items: null,
  product_price: 1000,
  shipping_fee: 350,
  discount: 0,
  total_cod: 1350,
});

test("phone queries match however the number is written", () => {
  assert.equal(db.searchPhoneDigits("+94 77 123 4567"), "771234567");
  assert.equal(db.searchPhoneDigits("0771234567"), "771234567");
  assert.equal(db.searchPhoneDigits("771234567"), "771234567");
  assert.equal(db.searchPhoneDigits("4567"), "4567");
});

test("search finds orders by waybill, name, phone and order number", async () => {
  const kamala = await db.createOrder(order("Kamala Search", "0715550101", "0765550102"));
  await db.bookOrderOnce(kamala.id, async () => ({ courier_name: "Mock", tracking_id: "SR123456", pdf_label_url: null }));
  const nimal = await db.createOrder(order("Nimal Other", "0725550199"));

  const byWaybill = await db.searchOrders("sr123456");
  assert.equal(byWaybill[0]?.order.id, kamala.id);
  assert.equal(byWaybill[0]?.tracking_id, "SR123456");

  assert.deepEqual((await db.searchOrders("kamala")).map((hit) => hit.order.id), [kamala.id]);
  assert.deepEqual((await db.searchOrders("+94 71 555 0101")).map((hit) => hit.order.id), [kamala.id]);
  assert.deepEqual((await db.searchOrders("0765550102")).map((hit) => hit.order.id), [kamala.id], "second number");
  assert.deepEqual((await db.searchOrders("5550199")).map((hit) => hit.order.id), [nimal.id], "partial number");
  if (nimal.order_no) {
    assert.equal((await db.searchOrders(nimal.order_no))[0]?.order.id, nimal.id);
  }
  assert.deepEqual(await db.searchOrders("x"), [], "one character is too short to search");
});
