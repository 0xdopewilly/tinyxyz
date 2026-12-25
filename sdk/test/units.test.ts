import assert from "node:assert/strict";
import { test } from "node:test";
import {
  amountProblem,
  centsToPpm,
  complementPrice,
  dollarsToMicro,
  dollarsToPpm,
  fillCost,
  microToDollars,
  microToShares,
  parseDecimal,
  parseUint,
  ppmToCents,
  priceProblem,
  quote,
  sharesToMicro,
  stake,
} from "../src/units.ts";

test("api-overview: 5 shares at 41 cents cost $2.05", () => {
  assert.equal(fillCost(5_000_000n, 410_000), 2_050_000n);
  assert.equal(microToDollars(2_050_000n), "2.05");
});

test("cents, dollars and ppm convert exactly", () => {
  assert.equal(centsToPpm("41"), 410_000);
  assert.equal(centsToPpm("40.1"), 401_000);
  assert.equal(centsToPpm(47.2), 472_000);
  assert.equal(centsToPpm("0.1"), 1_000);
  assert.equal(ppmToCents(410_000), "41");
  assert.equal(ppmToCents(401_000), "40.1");
  assert.equal(dollarsToPpm("0.41"), 410_000);
  assert.equal(complementPrice(410_000), 590_000);
});

test("shares and money convert exactly", () => {
  assert.equal(sharesToMicro("2.062"), 2_062_000n);
  assert.equal(sharesToMicro(5), 5_000_000n);
  assert.equal(microToShares(1_800_000_000n), "1800");
  assert.equal(microToShares("1200500000"), "1200.5");
  assert.equal(dollarsToMicro("2.05"), 2_050_000n);
  assert.equal(microToDollars(24_190n), "0.02419");
  assert.equal(microToDollars(1_000_000n, { fixed: true }), "1.000000");
});

test("precision beyond the unit is refused, never rounded", () => {
  assert.throws(() => centsToPpm("40.12345"), /precision/);
  assert.throws(() => sharesToMicro("1.0000001"), /precision/);
  assert.throws(() => parseDecimal("abc", 2), /not a decimal/);
  assert.throws(() => parseDecimal(1e-7, 6), /decimal string/);
});

test("canonical integers", () => {
  assert.equal(parseUint("0"), 0n);
  assert.throws(() => parseUint("01"), /canonical/);
  assert.throws(() => parseUint("1.0"), /canonical/);
  assert.equal(quote(5_000_000n), "5000000");
  assert.throws(() => quote(-1n), /negative/);
});

test("price and amount checks follow the grid and the lot", () => {
  assert.equal(priceProblem(410_000), null);
  assert.match(priceProblem(999)!, /between/);
  assert.match(priceProblem(410_500)!, /multiple of 1,000/);
  assert.match(priceProblem(411_000, 10_000)!, /tick_size/);
  assert.equal(amountProblem(5_000_000n), null);
  assert.match(amountProblem(1_500n)!, /multiple/);
  assert.match(amountProblem(0n)!, /positive/);
});

test("stake follows orders.md: buy pays price, sell posts 1 - price", () => {
  assert.equal(stake("buy", 10_000_000n, 410_000), 4_100_000n);
  assert.equal(stake("sell", 10_000_000n, 700_000), 3_000_000n);
});
