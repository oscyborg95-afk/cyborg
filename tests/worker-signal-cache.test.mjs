import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { SignalKeyCache } = createRequire(import.meta.url)("../worker/signal-cache.js");

test("a full cache drops the least recently used key instead of throwing", () => {
  const cache = new SignalKeyCache({ ttlMs: 1000, maxKeys: 2 });
  cache.set("a", 1);
  cache.set("b", 2);
  cache.get("a");
  cache.set("c", 3);
  assert.deepEqual([cache.get("a"), cache.get("b"), cache.get("c")], [1, undefined, 3]);
});

test("updating a key works when the cache is full", () => {
  const cache = new SignalKeyCache({ ttlMs: 1000, maxKeys: 2 });
  cache.set("a", 1);
  cache.set("b", 2);
  cache.set("a", 9);
  assert.deepEqual([cache.get("a"), cache.get("b")], [9, 2]);
});

test("keys expire, and a deleted key is remembered as null", () => {
  let now = 0;
  const cache = new SignalKeyCache({ ttlMs: 1000, maxKeys: 5, now: () => now });
  cache.set("gone", null); // Baileys caches deletions so it does not refetch them
  assert.equal(cache.get("gone"), null);
  now = 1000;
  assert.equal(cache.get("gone"), undefined);
  cache.set("x", 1);
  cache.flushAll();
  assert.equal(cache.get("x"), undefined);
});
