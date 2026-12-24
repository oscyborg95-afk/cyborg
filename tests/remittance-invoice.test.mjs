import assert from "node:assert/strict";
import test from "node:test";
import {
  filterInvoiceToOwnedWaybills,
  parseCourierInvoiceRows,
} from "../lib/remittance-invoice.ts";

test("courier invoice reconciles hidden percentage commission into net payable", () => {
  const headers = [
    "ORDER DATE", "WAYBILL ID", "INVOICE NO", "ORDER NO", "VAT %", "COMMISSION",
    "COD", "COLLECTED COD", "TOTAL VAT", "TOTAL COMMISSION", "DELIVERY CHARGE",
    "PAYABLE", "WEIGHT (KG)", "STATUS",
  ];
  const parsed = parseCourierInvoiceRows([
    headers,
    ["2026-07-08", "BE234457", "TRA-26-07-594215", "order-1", 0, 1, 1340, 1340, 0, 0, 475, 851.6, 1, "Delivered"],
    ["2026-07-07", "BE219730", "TRA-26-07-594215", "order-2", 0, 1, 2750, 2750, 0, 0, 475, 2247.5, 1, "Delivered"],
  ]);
  assert.equal(parsed.gross_cod, 4090);
  assert.equal(parsed.delivery_charges, 950);
  assert.equal(parsed.commission, 40.9);
  assert.equal(parsed.vat, 0);
  assert.equal(parsed.payable, 3099.1);
  assert.equal(parsed.collected_cod - parsed.delivery_charges - parsed.commission - parsed.vat, parsed.payable);
});

test("mixed courier invoice totals include only owned waybills", () => {
  const source = parseCourierInvoiceRows([
    ["ORDER DATE", "WAYBILL ID", "INVOICE NO", "ORDER NO", "VAT %", "COMMISSION", "COD", "COLLECTED COD", "TOTAL VAT", "TOTAL COMMISSION", "DELIVERY CHARGE", "PAYABLE", "WEIGHT (KG)", "STATUS"],
    ["2026-07-08", "MINE-1", "MIXED-1", "mine", 0, 1, 1340, 1340, 0, 0, 475, 851.6, 1, "Delivered"],
    ["2026-07-08", "OTHER-1", "MIXED-1", "other", 0, 1, 2750, 2750, 0, 0, 475, 2247.5, 1, "Delivered"],
  ]);
  const filtered = filterInvoiceToOwnedWaybills(source, [
    { waybill_id: "MINE-1", order_id: "order-1", order_status: "booked", remitted_at: null, sales_account_id: "seller-1" },
  ]);
  assert.equal(filtered.source_line_count, 2);
  assert.equal(filtered.matched_count, 1);
  assert.equal(filtered.ignored.length, 1);
  assert.equal(filtered.invoice.gross_cod, 1340);
  assert.equal(filtered.invoice.delivery_charges, 475);
  assert.equal(filtered.invoice.commission, 13.4);
  assert.equal(filtered.invoice.payable, 851.6);
  assert.equal(filtered.lines[0].matched_order_id, "order-1");
  assert.equal(filtered.lines[0].sales_account_id, "seller-1");
});

test("a parcel delivered after a return is paid; a real return is not", () => {
  const headers = ["ORDER DATE", "WAYBILL ID", "INVOICE NO", "ORDER NO", "VAT %", "COMMISSION", "COD", "COLLECTED COD", "TOTAL VAT", "TOTAL COMMISSION", "DELIVERY CHARGE", "PAYABLE", "WEIGHT (KG)", "STATUS"];
  const row = (waybill, status) => ["2026-12-20", waybill, "RESENT-1", waybill, 0, 1, 1340, 1340, 0, 0, 475, 851.6, 1, status];
  const source = parseCourierInvoiceRows([
    headers, row("A", "Delivered"), row("B", "PARTIALLY_DELIVERED"), row("C", "Returned"), row("D", "Delivered"),
  ]);
  const match = (waybill, order_status, remitted_at = null) => ({ waybill_id: waybill, order_id: waybill, order_status, remitted_at, sales_account_id: "s" });
  const filtered = filterInvoiceToOwnedWaybills(source, [
    match("A", "returned"), match("B", "returned"), match("C", "returned"), match("D", "returned", "2026-12-01"),
  ]);
  assert.deepEqual(filtered.lines.map((line) => line.waybill_id), ["A", "B"]);
  assert.deepEqual(filtered.ignored.map((line) => line.waybill_id), ["C", "D"]);
});

test("seller remittance lines can be paid exactly once", async () => {
  delete process.env.DATABASE_URL;
  const db = await import("../lib/db.ts");
  const sisterId = "00000000-0000-4000-8000-000000000002";
  const order = await db.createOrder({
    sales_account_id: sisterId,
    customer_name: "Sister customer", phone_number: "0771234567", phone_2: "",
    raw_address: "Test", parsed_address: "Test", city: "Colombo", city_id: null,
    district: "Colombo", product_id: null, item_name: "Item", items: null,
    product_price: 2000, shipping_fee: 0, discount: 0, total_cod: 2000,
    payment_method: "cod", replaces_order_id: null,
  });
  const invoice = parseCourierInvoiceRows([
    ["ORDER DATE", "WAYBILL ID", "INVOICE NO", "ORDER NO", "VAT %", "COMMISSION", "COD", "COLLECTED COD", "TOTAL VAT", "TOTAL COMMISSION", "DELIVERY CHARGE", "PAYABLE", "WEIGHT (KG)", "STATUS"],
    ["2026-09-20", "SISTER-WB-1", "SELLER-TEST-1", order.order_no, 0, 1, 2000, 2000, 0, 20, 350, 1630, 1, "Delivered"],
  ]);
  await db.createCourierRemittance({
    invoice,
    lines: invoice.lines.map((line) => ({ ...line, matched_order_id: order.id, sales_account_id: sisterId })),
    paid_at: "2026-09-21T00:00:00.000Z", source_filename: "seller.xlsx",
    source_mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    source_file: Buffer.from("seller workbook"), additional_tax: 0, other_deductions: 0,
    amount_received: 1630, cash_applied: false, notes: "",
  });
  const before = await db.listSellerPayouts();
  const sister = before.outstanding.find((entry) => entry.sales_account.id === sisterId);
  assert.equal(sister?.line_count, 1);
  assert.equal(sister?.amount_due, 1630);
  const settlement = await db.createSellerSettlement({
    sales_account_id: sisterId, paid_at: "2026-09-21T01:00:00.000Z",
    payment_reference: "BANK-1", notes: "", cash_applied: false,
  });
  assert.equal(settlement.amount_paid, 1630);
  const after = await db.listSellerPayouts();
  assert.equal(after.outstanding.find((entry) => entry.sales_account.id === sisterId)?.line_count, 0);
  await assert.rejects(
    db.createSellerSettlement({ sales_account_id: sisterId, paid_at: "2026-09-21T02:00:00.000Z", payment_reference: "", notes: "", cash_applied: false }),
    /no unpaid remittance lines/
  );
});

test("recorded settlement keeps actual receipt separate from invoice payable", async () => {
  delete process.env.DATABASE_URL;
  const db = await import("../lib/db.ts");
  const invoice = parseCourierInvoiceRows([
    ["ORDER DATE", "WAYBILL ID", "INVOICE NO", "ORDER NO", "VAT %", "COMMISSION", "COD", "COLLECTED COD", "TOTAL VAT", "TOTAL COMMISSION", "DELIVERY CHARGE", "PAYABLE", "WEIGHT (KG)", "STATUS"],
    ["2026-07-08", "BE234457", "TEST-INVOICE-1", "legacy-1", 0, 1, 1340, 1340, 0, 0, 475, 851.6, 1, "Delivered"],
  ]);
  const batch = await db.createCourierRemittance({
    invoice,
    lines: invoice.lines.map((line) => ({ ...line, matched_order_id: null })),
    paid_at: "2026-07-10T00:00:00.000Z",
    source_filename: "InvoiceDetails.xlsx",
    source_mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    source_file: Buffer.from("test workbook"),
    additional_tax: 100,
    other_deductions: 0,
    amount_received: 6800,
    cash_applied: false,
    notes: "Already included in manually entered bank balance",
  });
  assert.equal(batch.invoice_payable, 851.6);
  assert.equal(batch.expected_net, 751.6);
  assert.equal(batch.amount_received, 6800);
  assert.equal(batch.variance, 6048.4);
  assert.equal(batch.cash_applied, false);
  assert.ok((await db.listCourierRemittances()).some((entry) => entry.invoice_no === "TEST-INVOICE-1"));
  assert.equal((await db.getCourierRemittanceFile(batch.id))?.data.toString(), "test workbook");
});

const NEW_HEADERS = ["Order Date", "Waybill ID", "Order No", "City", "COD Amount", "Collected COD", "Delivery Charge", "Return Charge", "Commission", "Weight (kg)", "Payable", "Status"];
const NEW_FILE = "invoice-TRA-26-12-638155-orders.xlsx";
const NEW_ROWS = [
  NEW_HEADERS,
  ["21/12/2026", "PAID", "DC-1", "Digana", "1,340.00", "1,340.00", "475.00", "0.00", "13.40", 1, "851.60", "Delivered"],
  ["18/12/2026", "SHORT", "DC-2", "Galle", "1340.00", "0.00", "475.00", "0.00", "0.00", 1, "-475.00", "Delivered"],
  ["06/12/2026", "BACK", "DC-3", "Yakkala", "0.00", "0.00", "0.00", "1.00", "0.00", 1, "-1.00", "Returned to Client"],
  ["21/12/2026", "BANK", "DC-4", "Ragama", "0.00", "0.00", "475.00", "0.00", "0.00", 1, "-475.00", "Delivered"],
];

test("the December 2026 invoice layout is read, with its number from the file name", () => {
  const parsed = parseCourierInvoiceRows(NEW_ROWS, NEW_FILE);
  assert.equal(parsed.invoice_no, "TRA-26-12-638155");
  assert.equal(parsed.lines[0].order_date, "2026-12-21");
  assert.equal(parsed.gross_cod, 2680);
  assert.equal(parsed.collected_cod, 1340);
  assert.equal(parsed.commission, 13.4);
  assert.equal(parsed.delivery_charges, 1426);
  assert.equal(parsed.payable, -99.4);
  assert.throws(() => parseCourierInvoiceRows(NEW_ROWS, "december.xlsx"), /original name/);
});

test("returns and uncollected COD deduct their fee but never mark the order paid", async () => {
  delete process.env.DATABASE_URL;
  const db = await import("../lib/db.ts");
  const orders = {};
  for (const waybill of ["PAID", "SHORT", "BACK", "BANK"]) {
    const order = await db.createOrder({
      sales_account_id: "00000000-0000-4000-8000-000000000002",
      customer_name: waybill, phone_number: "0771234567", phone_2: "",
      raw_address: "Test", parsed_address: "Test", city: "Colombo", city_id: null,
      district: "Colombo", product_id: null, item_name: "Item", items: null,
      product_price: 1340, shipping_fee: 0, discount: 0, total_cod: 1340,
      payment_method: "cod", replaces_order_id: null,
    });
    await db.updateOrderStatus(order.id, "booked");
    orders[waybill] = order;
  }
  const filtered = filterInvoiceToOwnedWaybills(
    parseCourierInvoiceRows(NEW_ROWS, NEW_FILE),
    Object.entries(orders).map(([waybill_id, order]) => ({
      waybill_id, order_id: order.id, order_status: "booked", remitted_at: null, sales_account_id: order.sales_account_id,
    }))
  );
  assert.equal(filtered.invoice.payable, -99.4);
  assert.equal(filtered.return_count, 1);
  assert.deepEqual(filtered.uncollected, [{ waybill_id: "SHORT", order_no: "DC-2", cod: 1340 }]);
  const batch = await db.createCourierRemittance({
    invoice: filtered.invoice, lines: filtered.lines, paid_at: "2026-12-25T00:00:00.000Z",
    source_filename: NEW_FILE, source_mime: "", source_file: Buffer.from("x"),
    additional_tax: 0, other_deductions: 0, amount_received: 0, cash_applied: false, notes: "",
  });
  assert.equal(batch.matched_count, 2);
  const matches = await db.findRemittanceMatches(Object.values(orders).map((order) => order.id), []);
  const state = Object.fromEntries(matches.map(({ order }) => [order.customer_name, [order.order_status, Boolean(order.remitted_at)]]));
  assert.deepEqual(state, {
    PAID: ["delivered", true], BANK: ["delivered", true],
    SHORT: ["booked", false], BACK: ["booked", false],
  });
});
