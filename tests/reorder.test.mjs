import assert from "node:assert/strict";
import test from "node:test";

const { pickReorderSource, reorderDetails, repriceItems } = await import("../lib/reorder.ts");

const order = (overrides = {}) => ({
  id: "o1",
  sales_account_id: "acct-1",
  order_no: "DC-1001",
  customer_name: "Nimal Perera",
  phone_number: "0771234567",
  phone_2: "0112345678",
  raw_address: "raw",
  parsed_address: "12 Temple Road",
  city: "Kandy",
  city_id: 42,
  district: "Kandy",
  product_id: null,
  item_name: "",
  items: [{ product_id: "p1", name: "Old name", qty: 2, price: 1500 }],
  product_price: 3000,
  shipping_fee: 400,
  discount: 0,
  total_cod: 3400,
  payment_method: "cod",
  replaces_order_id: null,
  order_status: "delivered",
  created_at: "2026-10-01T10:00:00.000Z",
  ...overrides,
});

test("picks the newest order that has an address", () => {
  const older = order({ id: "old", created_at: "2026-09-01T00:00:00.000Z" });
  const newer = order({ id: "new", created_at: "2026-11-01T00:00:00.000Z" });
  const noAddress = order({ id: "blank", parsed_address: " ", created_at: "2026-12-01T00:00:00.000Z" });
  assert.equal(pickReorderSource([older, noAddress, newer]).id, "new");
});

test("skips cancelled orders and replacement parcels when a normal order exists", () => {
  const normal = order({ id: "normal", created_at: "2026-09-01T00:00:00.000Z" });
  const cancelled = order({ id: "cancelled", order_status: "cancelled", created_at: "2026-11-01T00:00:00.000Z" });
  const replacement = order({ id: "repl", replaces_order_id: "normal", created_at: "2026-11-15T00:00:00.000Z" });
  assert.equal(pickReorderSource([cancelled, replacement, normal]).id, "normal");
  assert.equal(pickReorderSource([cancelled]).id, "cancelled");
  assert.equal(pickReorderSource([]), null);
});

test("copies delivery details and items, but not money", () => {
  const details = reorderDetails(order({ payment_method: "bank_transfer" }));
  assert.equal(details.customer_name, "Nimal Perera");
  assert.equal(details.phone_2, "0112345678");
  assert.equal(details.parsed_address, "12 Temple Road");
  assert.equal(details.city_id, 42);
  assert.equal(details.source_order_no, "DC-1001");
  assert.deepEqual(details.items, [{ product_id: "p1", name: "Old name", qty: 2, price: 1500 }]);
  assert.equal("payment_method" in details, false);
  assert.equal("shipping_fee" in details, false);
});

test("legacy single-item orders become one cart line", () => {
  const details = reorderDetails(order({ items: null, product_id: "p9", item_name: "Face cream", product_price: 2200 }));
  assert.deepEqual(details.items, [{ product_id: "p9", name: "Face cream", qty: 1, price: 2200 }]);
});

test("re-prices lines from today's products and unlinks missing ones", () => {
  const items = [
    { product_id: "p1", name: "Old name", qty: 2, price: 1500 },
    { product_id: "gone", name: "Discontinued", qty: 1, price: 900 },
  ];
  const products = [{ id: "p1", name: "Herbal oil", price: 1800, unit_cost: 600, stock_units: 10, created_at: "" }];
  assert.deepEqual(repriceItems(items, products), [
    { product_id: "p1", name: "Herbal oil", qty: 2, price: 1800 },
    { product_id: null, name: "Discontinued", qty: 1, price: 900 },
  ]);
});
