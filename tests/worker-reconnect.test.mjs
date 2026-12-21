import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createReconnector } = require("../worker/reconnect.js");

// Manual timers: run() fires the pending timer and waits for its attempt.
function fakeTimers() {
  const pending = new Map();
  let nextId = 1;
  return {
    delays: [],
    setTimer(fn, delay) {
      const id = nextId++;
      pending.set(id, fn);
      this.delays.push(delay);
      return id;
    },
    clearTimer(id) {
      pending.delete(id);
    },
    get count() {
      return pending.size;
    },
    async run() {
      const [[id, fn]] = pending;
      pending.delete(id);
      await fn();
    },
  };
}

test("a reconnect that throws schedules the next attempt with backoff", async () => {
  const timers = fakeTimers();
  let calls = 0;
  const failures = [];
  const delays = [5_000, 10_000];
  const reconnector = createReconnector({
    connect: async () => {
      calls += 1;
      if (calls <= 2) throw new Error("Connection terminated due to connection timeout");
    },
    nextDelayMs: () => delays.shift(),
    onFailure: (err, delay) => failures.push([err.message, delay]),
    setTimer: timers.setTimer.bind(timers),
    clearTimer: timers.clearTimer.bind(timers),
  });

  reconnector.schedule(3_000);
  await timers.run(); // fails → retry in 5s
  await timers.run(); // fails → retry in 10s
  await timers.run(); // succeeds → nothing more scheduled

  assert.equal(calls, 3);
  assert.deepEqual(timers.delays, [3_000, 5_000, 10_000]);
  assert.deepEqual(failures.map(([, d]) => d), [5_000, 10_000]);
  assert.equal(timers.count, 0);
});

test("a failed attempt stops retrying when a newer connection has taken over", async () => {
  const timers = fakeTimers();
  let failures = 0;
  const reconnector = createReconnector({
    connect: async () => {
      throw new Error("boom");
    },
    isStale: () => true,
    nextDelayMs: () => 1_000,
    onFailure: () => (failures += 1),
    setTimer: timers.setTimer.bind(timers),
    clearTimer: timers.clearTimer.bind(timers),
  });

  reconnector.schedule(1_000);
  await timers.run();

  assert.equal(failures, 0);
  assert.equal(timers.count, 0);
});

test("scheduling again replaces the pending attempt, and cancel clears it", () => {
  const timers = fakeTimers();
  const reconnector = createReconnector({
    connect: async () => {},
    nextDelayMs: () => 1_000,
    onFailure: () => {},
    setTimer: timers.setTimer.bind(timers),
    clearTimer: timers.clearTimer.bind(timers),
  });

  reconnector.schedule(1_000);
  reconnector.schedule(2_000);
  assert.equal(timers.count, 1);
  reconnector.cancel();
  assert.equal(timers.count, 0);
});
