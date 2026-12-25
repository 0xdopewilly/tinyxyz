import assert from "node:assert/strict";
import { test } from "node:test";
import { SaltCounter } from "../src/salt.ts";

test("reads the clock once, in nanoseconds, then counts up by one", () => {
  let reads = 0;
  const counter = new SaltCounter(() => {
    reads++;
    return 1_797_970_611_185;
  });
  assert.equal(counter.next(), "1797970611185000001");
  assert.equal(counter.next(), "1797970611185000002");
  assert.equal(reads, 1);
});

test("raiseSalt(mark) continues from above the mark, and never lowers the count", () => {
  const counter = new SaltCounter(() => 1_000, "1000000005");
  counter.raise("1000000500");
  assert.equal(counter.next(), "1000000501");
  counter.raise("7");
  assert.equal(counter.next(), "1000000502");
});

test("raise before the first salt starts above the mark", () => {
  const counter = new SaltCounter(() => 1);
  counter.raise("42");
  assert.equal(counter.next(), "43");
});
