import assert from "node:assert/strict";
import test from "node:test";

delete process.env.DATABASE_URL;
const db = await import("../lib/db.ts");
const { bankPaymentOf, orderRevenue, owesRefund } = await import("../lib/payments.ts");
const { computeMetrics } = await import("../lib/metrics.ts");

const order = (name, over = {}) => ({
  customer_name: name, phone_number: "0771234567", phone_2: "", raw_address: "",
  parsed_address: "1 Road", city: "Galle", city_id: null, district: "Galle",
  product_id: null, item_name: "Cream", items: null,
  product_price: 2500, shipping_fee: 400, discount: 0, total_cod: 0,
  payment_method: "bank_transfer", ...over,
});
const ids = async () => (await db.listBankTransferOrders()).map((o) => o.id);

test("bank transfers list with their waybill; COD orders never appear", async () => {
  const bank = await db.createOrder(order("Nimal"));
  const cod = await db.createOrder(order("Kamal", { payment_method: "cod", total_cod: 2900 }));
  await db.bookOrderOnce(bank.id, async () => ({ courier_name: "Mock", tracking_id: "WB-1", pdf_label_url: null }));

  const list = await db.listBankTransferOrders();
  assert.equal(list.find((o) => o.id === bank.id)?.tracking_id, "WB-1");
  assert.ok(!list.some((o) => o.id === cod.id));
  assert.equal(await db.setBankPaymentStatus(cod.id, "paid"), null, "a COD order cannot be marked");
});

test("marking paid, not paid and back to unchecked", async () => {
  const o = await db.createOrder(order("Sunil"));
  assert.equal(bankPaymentOf(await db.getOrder(o.id)), "unchecked");

  assert.ok((await db.setBankPaymentStatus(o.id, "unpaid")).bank_checked_at);
  assert.equal(bankPaymentOf(await db.getOrder(o.id)), "unpaid");
  await db.setBankPaymentStatus(o.id, "paid");
  assert.equal(bankPaymentOf(await db.getOrder(o.id)), "paid");
  const cleared = await db.setBankPaymentStatus(o.id, null);
  assert.equal(cleared.bank_checked_at, null);
  assert.equal(bankPaymentOf(await db.getOrder(o.id)), "unchecked");
});

test("a cancelled order only stays listed when the customer had paid", async () => {
  const o = await db.createOrder(order("Ruwan"));
  await db.cancelOrder(o.id, "changed mind");
  assert.ok(!(await ids()).includes(o.id));
  await db.setBankPaymentStatus(o.id, "paid");
  assert.ok((await ids()).includes(o.id));
});

test("the paid list is capped but nothing left to settle is ever dropped", async () => {
  const a = await db.createOrder(order("Cap A"));
  const b = await db.createOrder(order("Cap B"));
  await db.setBankPaymentStatus(a.id, "paid");
  const capped = (await db.listBankTransferOrders(0)).map((o) => o.id);
  assert.ok(!capped.includes(a.id));
  assert.ok(capped.includes(b.id));
});

test("not paid removes the sale; unchecked and paid still count it", () => {
  const sale = { ...order("X"), order_status: "delivered" };
  assert.equal(orderRevenue(sale), 2900);
  assert.equal(orderRevenue({ ...sale, bank_payment_status: "paid" }), 2900);
  assert.equal(orderRevenue({ ...sale, bank_payment_status: "unpaid" }), 0);
  // A stray value on a COD order must not touch its revenue.
  assert.equal(orderRevenue({ ...sale, payment_method: "cod", total_cod: 2900, bank_payment_status: "unpaid" }), 2900);
});

test("no refund is owed on a returned parcel that was never paid for", () => {
  const back = { ...order("X"), order_status: "returned" };
  assert.equal(owesRefund(back), true);
  assert.equal(owesRefund({ ...back, bank_payment_status: "unpaid" }), false);
});

test("profit drops by exactly the unpaid sale; costs still count", () => {
  const settings = {
    bank_cash: 0, stock_units: 0, stock_unit_cost: 1000,
    courier_cost_base: 350, courier_return_cost: 200, courier_cost_overrides: {},
  };
  const now = new Date().toISOString();
  const run = (status) =>
    computeMetrics(
      [{ ...order("X"), id: "o1", order_status: "delivered", created_at: now, bank_payment_status: status }],
      [], settings, [],
      [{ id: "e1", order_id: "o1", checkpoint: "Delivered", outcome: "delivered", created_at: now }], []
    );
  const unchecked = run(null);
  const unpaid = run("unpaid");
  assert.equal(unpaid.pnl.month.revenue, 0);
  assert.equal(unchecked.pnl.month.netProfit - unpaid.pnl.month.netProfit, 2900);
  assert.equal(unpaid.cashFlow.prepaidThisMonthCount, 0);
  assert.equal(unchecked.cashFlow.prepaidThisMonthCount, 1);
});
