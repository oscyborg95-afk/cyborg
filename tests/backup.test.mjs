import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const { BACKUP_TABLES, chunkRows, oldestFirst, readBackupFile } = await import("../lib/backup-format.ts");

const file = (over = {}) => ({
  app: "daily-cart", version: 1, created_at: "2026-12-25T00:00:00.000Z",
  tenant_id: "t1", business_name: "Shop", tables: { orders: [{ id: "a" }] }, ...over,
});

test("only a sound backup file is accepted", () => {
  assert.equal(readBackupFile(file()).tables.orders.length, 1);
  assert.throws(() => readBackupFile(null), /isn't a Daily Cart backup/);
  assert.throws(() => readBackupFile({ hello: 1 }), /isn't a Daily Cart backup/);
  assert.throws(() => readBackupFile(file({ version: 2 })), /newer version/);
  assert.throws(() => readBackupFile(file({ tables: { orders: [{ name: "no id" }] } })), /damaged/);
  assert.throws(() => readBackupFile(file({ created_at: "soon" })), /damaged/);
});

test("logins, chats and message queues are never part of a backup", () => {
  const names = BACKUP_TABLES.map((t) => t.name);
  for (const banned of [
    "wa_auth", "wa_messages", "wa_chats", "app_users", "app_tenants", "app_tenant_memberships",
    "tracking_notification_jobs", "follow_up_sends", "follow_up_enrollments", "business_settings",
  ]) assert.ok(!names.includes(banned), banned);
});

test("every parent table is restored before its children", () => {
  const names = BACKUP_TABLES.map((t) => t.name);
  const schema = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
  let checked = 0;
  for (const [, child, body] of schema.matchAll(/create table if not exists (\w+) \(([\s\S]*?)\n\);/gi)) {
    if (!names.includes(child)) continue;
    for (const [, parent] of body.matchAll(/references (\w+)/gi)) {
      if (parent === child || !names.includes(parent)) continue;
      checked += 1;
      assert.ok(names.indexOf(parent) < names.indexOf(child), `${parent} before ${child}`);
    }
  }
  assert.ok(checked > 5, `only ${checked} links found`);
});

test("chunks respect both limits and keep every row in order", () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ i, pad: "x".repeat(50) }));
  const chunks = chunkRows(rows, 10, 300);
  assert.deepEqual(chunks.flat(), rows);
  assert.ok(chunks.every((c) => c.length <= 10 && JSON.stringify(c).length <= 310));
  assert.equal(chunkRows([{ pad: "x".repeat(999) }], 10, 300).length, 1, "one oversized row still goes");
  assert.deepEqual(chunkRows([], 10, 300), []);
});

test("originals are restored before the orders that replace them", () => {
  const sorted = oldestFirst([{ id: "b", created_at: "2026-02-01" }, { id: "a", created_at: "2026-01-01" }]);
  assert.deepEqual(sorted.map((r) => r.id), ["a", "b"]);
});
