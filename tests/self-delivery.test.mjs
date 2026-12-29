import assert from "node:assert/strict";
import test from "node:test";

// In-memory data layer — same rules as Postgres, no database needed.
delete process.env.DATABASE_URL;
const db = await import("../lib/db.ts");
const { computeMetrics } = await import("../lib/metrics.ts");
const { checkParcelAtCourier } = await import("../lib/parcel-scan.ts");
const { planBulkBooking } = await import("../lib/order-list.ts");

let n = 0;
async function make(extra = {}) {
  n += 1;
  const product = await db.createProduct({ name: `Cream ${n}`, price: 1000, unit_cost: 300, stock_units: 10 });
  const order = await db.createOrder({
    customer_name: `Neighbour ${n}`, phone_number: `07711111${String(n).padStart(2, "0")}`, phone_2: "",
    raw_address: "", parsed_address: "1 Near Road", city: "Kandy", city_id: null, district: "Kandy",
    product_id: product.id, item_name: "Cream", items: [{ product_id: product.id, name: "Cream", qty: 2, price: 1000 }],
    product_price: 2000, shipping_fee: 350, discount: 0, total_cod: 2350, ...extra,
  });
  const stock = async () => (await db.listProducts()).find((p) => p.id === product.id).stock_units;
  return { order, stock };
}
const settled = async (id) => (await db.listSettlementEvents()).filter((e) => e.order_id === id).map((e) => e.outcome);
const sister = async () => (await db.listSalesAccounts()).find((a) => !a.is_default);

test("deliver myself gives a label number, takes stock and keeps the courier out", async () => {
  const { order, stock } = await make();
  const { manifest } = await db.bookSelfDelivery(order.id);
  assert.equal(manifest.tracking_id, `SELF-${order.order_no}`);
  assert.equal(manifest.courier_name, "Own delivery");
  assert.equal((await db.getOrder(order.id)).order_status, "booked");
  assert.equal(await stock(), 8);
  assert.equal((await db.bookSelfDelivery(order.id)).reused, true, "a second tap changes nothing");
  assert.equal(await stock(), 8);
  assert.ok(!(await db.listInFlightTrackedOrders()).some((t) => t.order.id === order.id), "never tracked");
  let asked = 0;
  assert.deepEqual(await checkParcelAtCourier(order.id, async () => { asked += 1; }), { state: "skipped" });
  assert.equal(asked, 0);
  const batch = await db.listInvoiceBatch({ from: null, to: null, windowHours: 72, unprinted: true });
  assert.ok(batch.orders.some((o) => o.id === order.id), "its label is waiting to be printed");
});

test("delivered counts as paid, and a wrong tap can be taken back", async () => {
  const { order } = await make();
  await db.bookSelfDelivery(order.id);
  await db.setOrderStatusByHand(order.id, "delivered");
  const first = (await db.getOrder(order.id)).remitted_at;
  assert.ok(first);
  assert.deepEqual(await settled(order.id), ["delivered"]);
  await db.setOrderStatusByHand(order.id, "delivered");
  assert.equal((await db.getOrder(order.id)).remitted_at, first);
  assert.deepEqual(await settled(order.id), ["delivered"]);
  await db.setOrderStatusByHand(order.id, "booked");
  assert.equal((await db.getOrder(order.id)).remitted_at, null);
  assert.deepEqual(await settled(order.id), []);
});

test("returned puts the stock back and brings in nothing", async () => {
  const { order, stock } = await make();
  await db.bookSelfDelivery(order.id);
  await db.setOrderStatusByHand(order.id, "returned");
  assert.equal(await stock(), 10);
  assert.equal((await db.getOrder(order.id)).remitted_at, null);
  assert.deepEqual(await settled(order.id), ["returned"]);
});

test("back to pending frees the order for the courier with a fresh label", async () => {
  const { order, stock } = await make();
  await db.bookSelfDelivery(order.id);
  await db.markInvoicesPrinted([order.id], true);
  await db.setOrderStatusByHand(order.id, "pending");
  assert.equal(await stock(), 10);
  assert.equal((await db.getOrder(order.id)).invoice_printed_at, null);
  const { manifest, reused } = await db.bookOrderOnce(order.id, async () => ({
    courier_name: "Trans Express", tracking_id: "BEE-SELF-1", pdf_label_url: null,
  }));
  assert.equal(reused, false);
  assert.equal(manifest.tracking_id, "BEE-SELF-1");
});

test("a courier parcel cannot become a self delivery, and still waits for its payout", async () => {
  const { order } = await make();
  await db.bookOrderOnce(order.id, async () => ({ courier_name: "Trans Express", tracking_id: "BEE-SELF-2", pdf_label_url: null }));
  await assert.rejects(db.bookSelfDelivery(order.id), db.OrderBookingConflictError);
  await db.setOrderStatusByHand(order.id, "delivered");
  assert.equal((await db.getOrder(order.id)).remitted_at, null);
});

test("another seller's order is refused, before and after", async () => {
  const other = await sister();
  const { order, stock } = await make({ sales_account_id: other.id });
  await assert.rejects(db.bookSelfDelivery(order.id), db.OrderBookingConflictError);
  assert.equal((await db.getOrder(order.id)).order_status, "pending");
  assert.equal(await stock(), 10);
  const own = await make();
  await db.bookSelfDelivery(own.order.id);
  await assert.rejects(db.updateOrderSalesAccount(own.order.id, other.id), /cannot be changed/);
  const plan = planBulkBooking([order], new Set([order.id]), new Set(), () => "for another seller");
  assert.deepEqual([plan.clear, plan.flagged, plan.skipped], [[], [], [{ reason: "for another seller", count: 1 }]]);
});

test("reports charge no courier fee for own deliveries", async () => {
  const settings = { ...(await db.getSettings()), courier_cost_base: 350, courier_return_cost: 200, courier_cost_overrides: {} };
  const now = new Date().toISOString();
  const run = (courier_name) => {
    const base = { district: "Kandy", items: null, item_name: "x", product_id: null, product_price: 2000, shipping_fee: 350,
      discount: 0, total_cod: 2350, phone_number: "0771234567", phone_2: "", city: "Kandy", created_at: now, payment_method: "cod" };
    const orders = [
      { ...base, id: "a", order_status: "delivered", remitted_at: now },
      { ...base, id: "b", order_status: "returned", remitted_at: null },
    ];
    const manifests = orders.map((o) => ({ id: o.id, order_id: o.id, courier_name, tracking_id: "", created_at: now }));
    const events = orders.map((o) => ({ id: o.id, order_id: o.id, checkpoint: "", outcome: o.order_status, created_at: now }));
    return computeMetrics(orders, manifests, settings, [], events);
  };
  // Delivery 350 + 1% of the 2350 collected + return 200.
  assert.equal(run("Trans Express").pnl.month.courierCost, 573.5);
  const own = run("Own delivery");
  assert.equal(own.pnl.month.courierCost, 0);
  assert.equal(own.pnl.month.revenue, 2350);
  assert.equal(own.returnLoss.monthLoss, 0);
  assert.equal(own.awaitingPayout, 0);
});
