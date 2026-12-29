import assert from "node:assert/strict";
import test from "node:test";
import { computeMetrics } from "../lib/metrics.ts";

// In-memory data layer, no database needed.
delete process.env.DATABASE_URL;
const db = await import("../lib/db.ts");

const DAY = 86_400_000;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date());
const daysAgo = (n) => new Date(Date.parse(`${today}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);
const settings = {
  bank_cash: 0, stock_units: 0, stock_unit_cost: 0,
  courier_cost_base: 0, courier_return_cost: 0, courier_cost_overrides: {},
};
const report = (adSpend) => computeMetrics([], [], settings, [], [], adSpend);

test("profit counts every logged day of ad spend, not just the latest 60", async () => {
  for (let i = 0; i < 100; i++) await db.upsertAdSpend(daysAgo(i), 10);
  const spend = await db.listAdSpendForMetrics(today);
  assert.equal(spend.reduce((sum, s) => sum + s.amount, 0), 1000);
  assert.equal(report(spend).months.reduce((sum, m) => sum + m.netProfit, 0), -1000);
});

test("adding older months up into one total changes no report", () => {
  const daily = Array.from({ length: 150 }, (_, i) => ({ day: daysAgo(i), amount: i + 1 }));
  const cutoff = `${daysAgo(14).slice(0, 7)}-01`; // same rule as the SQL
  const merged = new Map();
  for (const s of daily) {
    const day = s.day >= cutoff ? s.day : `${s.day.slice(0, 7)}-01`;
    merged.set(day, (merged.get(day) ?? 0) + s.amount);
  }
  const rows = [...merged].map(([day, amount]) => ({ day, amount }));
  assert.ok(rows.length < 60);
  assert.deepEqual(report(rows), report(daily));
});
