import assert from "node:assert/strict";
import test from "node:test";
import { applyLiveTotals, computeMetrics } from "../lib/metrics.ts";
import { isReusable, snapshotKey } from "../lib/metrics-snapshot.ts";

const DAY = 86_400_000;
const colombo = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" });
const today = colombo.format(new Date());
// Noon in Colombo, so "days ago" never slips over midnight.
const at = (daysAgo) => new Date(Date.parse(`${today}T06:30:00Z`) - daysAgo * DAY).toISOString();

const settings = {
  bank_cash: 50_000, stock_units: 10, stock_unit_cost: 100,
  courier_cost_base: 350, courier_return_cost: 200, courier_cost_overrides: {},
};
const products = [{ id: "p1", name: "Oil", price: 1500, unit_cost: 400, stock_units: 30, created_at: at(90) }];

const order = (n, status, daysAgo, remitted = false) => ({
  id: `o${n}`, customer_name: `C${n}`, phone_number: `0770000${String(n).padStart(3, "0")}`, phone_2: "",
  district: "Galle", product_id: "p1", item_name: "Oil",
  items: [{ product_id: "p1", name: "Oil", qty: 1, price: 1500 }],
  product_price: 1500, shipping_fee: 300, discount: 0, total_cod: 1800, payment_method: "cod",
  bank_payment_status: null, order_status: status, remitted_at: remitted ? at(0) : null, created_at: at(daysAgo),
});
const manifest = (n, daysAgo) => ({ id: "", order_id: `o${n}`, created_at: at(daysAgo), courier_name: "" });
const event = (n, outcome, daysAgo) => ({
  id: "", order_id: `o${n}`, checkpoint: outcome === "returned" ? "Returned to HO" : "", outcome, created_at: at(daysAgo),
});

// What the SQL in getMetricsLiveTotals answers, for the same rows.
const totals = (orders, manifests) => {
  const live = orders.filter((o) => o.order_status !== "cancelled");
  const is = (s) => live.filter((o) => o.order_status === s);
  const unpaid = is("delivered").filter((o) => !o.remitted_at);
  const sum = (list) => list.reduce((s, o) => s + o.total_cod, 0);
  const ids = new Set(live.map((o) => o.id));
  return {
    delivered: is("delivered").length, returned: is("returned").length,
    totalPackages: live.filter((o) => o.order_status !== "pending").length,
    cashInFlight: sum(is("booked")), awaitingPayout: sum(unpaid), awaitingPayoutCount: unpaid.length,
    shippedToday: manifests.filter((m) => ids.has(m.order_id) && colombo.format(new Date(m.created_at)) === today).length,
  };
};

// The parts that must never be stale.
const headline = (m) => {
  const report = new Set(["green-month", "first-fan", "fan-club", "cult-following", "first-lakh-sold", "money-machine", "rupee-rocket"]);
  return {
    ...Object.fromEntries(
      ["level", "levelTarget", "levelBase", "levelCount", "levelProgressPct", "delivered", "totalPackages",
        "dispatchStreakDays", "bestStreakDays", "streakAtRisk", "shippedToday", "dailyGoal", "bestDay", "bestDayBefore",
        "cashInFlight", "awaitingPayout", "awaitingPayoutCount", "stockUnits", "netWorth", "netWorthBreakdown", "quests", "cashFlow",
      ].map((k) => [k, m[k]])
    ),
    badges: m.badges.filter((b) => !report.has(b.id)),
    dispatched: m.days.map((d) => d.dispatched),
    monthShipped: m.months.map((x) => [x.key, x.shipped]),
  };
};

const base = () => ({
  orders: [
    ...Array.from({ length: 9 }, (_, i) => order(i, "delivered", 5, i < 3)),
    order(9, "returned", 4), order(10, "booked", 2), order(11, "booked", 1), order(12, "pending", 0), order(13, "pending", 0),
  ],
  manifests: [...Array.from({ length: 9 }, (_, i) => manifest(i, 5)), manifest(9, 4), manifest(10, 2), manifest(11, 1)],
  events: [...Array.from({ length: 9 }, (_, i) => event(i, "delivered", 3)), event(9, "returned", 2)],
});

const check = (before, after, afterSettings = settings, afterProducts = products) => {
  const run = (x, s, p) => computeMetrics(x.orders, x.manifests, s, p, x.events, []);
  const saved = JSON.parse(JSON.stringify(run(before, settings, products))); // as stored
  const overlaid = applyLiveTotals(saved, totals(after.orders, after.manifests), afterSettings, afterProducts);
  assert.deepEqual(headline(overlaid), headline(run(after, afterSettings, afterProducts)));
  return overlaid;
};

test("with nothing changed, the live layer gives back the full computation", () => {
  const x = base();
  const full = computeMetrics(x.orders, x.manifests, settings, products, x.events, []);
  assert.deepEqual(applyLiveTotals(full, totals(x.orders, x.manifests), settings, products), full);
});

test("first dispatches of the day move the headline numbers at once", () => {
  const after = base();
  after.orders[12].order_status = "booked";
  after.orders[13].order_status = "booked";
  after.manifests.push(manifest(12, 0), manifest(13, 0));
  const m = check(base(), after, settings, [{ ...products[0], stock_units: 28 }]);
  assert.equal(m.shippedToday, 2);
  assert.equal(m.dispatchStreakDays, 3);
  assert.equal(m.reorder[0].stockUnits, 28);
});

test("a dispatch cancelled after the save is taken back", () => {
  const before = base();
  before.orders[12].order_status = "booked";
  before.orders[13].order_status = "booked";
  before.manifests.push(manifest(12, 0), manifest(13, 0));
  const after = structuredClone(before);
  after.orders[13].order_status = "cancelled";
  assert.equal(check(before, after).shippedToday, 1);
});

test("deliveries, returns and a payout after the save are counted", () => {
  const after = base();
  after.orders[10].order_status = "delivered";
  after.orders[11].order_status = "returned";
  after.orders[4].remitted_at = at(0);
  check(base(), after, { ...settings, bank_cash: 51_800 });
});

test("a saved copy is reused while fresh or unchanged, and never across a key change", () => {
  const s = { key: "k", version: "v1", builtAt: 0 };
  const hour = 60 * 60_000;
  assert.equal(isReusable(s, "k", "v2", hour - 1), true);
  assert.equal(isReusable(s, "k", "v2", hour), false);
  assert.equal(isReusable(s, "k", "v1", 5 * hour), true);
  assert.equal(isReusable(s, "other", "v1", 1), false);
});

test("bookings and payouts keep the key; hand edits and a new day change it", () => {
  const key = snapshotKey(today, settings, products, []);
  assert.equal(snapshotKey(today, { ...settings, bank_cash: 1, stock_units: 9 }, [{ ...products[0], stock_units: 29 }], []), key);
  assert.notEqual(snapshotKey("2020-01-01", settings, products, []), key);
  assert.notEqual(snapshotKey(today, { ...settings, courier_cost_base: 400 }, products, []), key);
  assert.notEqual(snapshotKey(today, settings, [{ ...products[0], unit_cost: 450 }], []), key);
  assert.notEqual(snapshotKey(today, settings, products, [{ day: today, amount: 500 }]), key);
});
