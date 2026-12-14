import assert from "node:assert/strict";
import test from "node:test";
import { splitIntoStacks, stackOf } from "../lib/invoice-stacks.ts";

const item = (qty) => ({ product_id: null, name: "Cream", qty, price: 1000 });
const o = (id, total_cod, items = null) => ({ id, total_cod, items });

test("invoices split into zero, multi-quantity and other stacks, in that order", () => {
  const stacks = splitIntoStacks([
    o("a", 1350),
    o("b", 0, [item(1)]),
    o("c", 2350, [item(2)]),
    o("d", 0, [item(3)]),
    o("e", 1350, [item(1)]),
    o("f", 2350, [item(1), item(1)]),
    o("g", 0),
  ]);
  assert.deepEqual(
    stacks.map((s) => [s.key, s.orders.map((x) => x.id)]),
    [
      ["zero", ["b", "g", "d"]], // the multi-quantity zero parcel goes last
      ["multi", ["c", "f"]],
      ["regular", ["a", "e"]],
    ]
  );
});

test("a zero parcel stays with the zero parcels whatever its quantity", () => {
  assert.equal(stackOf(o("x", 0, [item(5)])), "zero");
  assert.equal(stackOf(o("x", "0", [item(1)])), "zero");
});

test("empty stacks are left out, so they never print a blank sheet", () => {
  assert.deepEqual(splitIntoStacks([o("a", 1350)]).map((s) => s.key), ["regular"]);
  assert.deepEqual(splitIntoStacks([]), []);
});
