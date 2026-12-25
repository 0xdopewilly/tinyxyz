import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateOrderCost, feeReserve, feeReservePerShare, minimumSizeProblem, takerFee, worstFeePrice } from "../src/fees.ts";

test("fees.md example 1: 100 shares at 60c, 400 bps, exponent 1", () => {
  const terms = { feeRateBps: 400, feeExponent: 1 };
  assert.equal(takerFee({ ...terms, amount: 100_000_000n, price: 600_000 }), 960_000n);
  assert.equal(worstFeePrice("buy", 600_000), 500_000);
  assert.equal(feeReservePerShare({ ...terms, side: "buy", limitPrice: 600_000 }), 10_000n);
  const reserve = feeReserve({ ...terms, side: "buy", limitPrice: 600_000, amount: 100_000_000n });
  assert.equal(reserve, 1_000_000n);
  assert.equal(reserve - 960_000n, 40_000n); // fee_refund
});

test("fees.md example 2: 12.345 shares at 33.3c, 250 bps, exponent 1", () => {
  const terms = { feeRateBps: 250, feeExponent: 1 };
  assert.equal(takerFee({ ...terms, amount: 12_345_000n, price: 333_000 }), 68_540n);
  assert.equal(feeReservePerShare({ ...terms, side: "buy", limitPrice: 333_000 }), 6_000n);
  const reserve = feeReserve({ ...terms, side: "buy", limitPrice: 333_000, amount: 12_345_000n });
  assert.equal(reserve, 74_070n);
  assert.equal(reserve - 68_540n, 5_530n);
});

test("index.md: 2.5% rate, 100 shares at $0.50 and $0.90", () => {
  const terms = { feeRateBps: 250, feeExponent: 1 };
  assert.equal(takerFee({ ...terms, amount: 100_000_000n, price: 500_000 }), 625_000n);
  assert.equal(takerFee({ ...terms, amount: 100_000_000n, price: 900_000 }), 225_000n);
});

test("account-events.md: 5 shares at 41c on a 200 bps market", () => {
  const terms = { feeRateBps: 200, feeExponent: 1 };
  assert.equal(takerFee({ ...terms, amount: 5_000_000n, price: 410_000 }), 24_190n);
  // 10-share bid: $4.10 cost plus a $0.05 reserve -> required 4150000
  const est = estimateOrderCost({ ...terms, side: "buy", price: 410_000, amount: 10_000_000n });
  assert.equal(est.stake, 4_100_000n);
  assert.equal(est.feeReserve, 50_000n);
  assert.equal(est.maxTotal, 4_150_000n);
  // half filled: refund 25000 - 24190 = 810, resting half holds 2075000
  assert.equal(feeReserve({ ...terms, side: "buy", limitPrice: 410_000, amount: 5_000_000n }) - 24_190n, 810n);
  assert.equal(2_050_000n + feeReserve({ ...terms, side: "buy", limitPrice: 410_000, amount: 5_000_000n }), 2_075_000n);
});

test("the fee is the same at p and 1 - p, and rounds down to the 10 micro-dollar grain", () => {
  const terms = { feeRateBps: 350, feeExponent: 1 };
  for (const p of [1_000, 123_000, 300_000, 499_000]) {
    assert.equal(takerFee({ ...terms, amount: 7_777_000n, price: p }), takerFee({ ...terms, amount: 7_777_000n, price: 1_000_000 - p }));
  }
  const fee = takerFee({ ...terms, amount: 1_000n, price: 500_000 }); // 0.001 share: 0.875 micro-dollars
  assert.equal(fee, 0n);
  assert.equal(takerFee({ ...terms, amount: 12_345_000n, price: 410_000 }) % 10n, 0n);
});

test("exponent 0 is flat and exponent 2 squares the curve", () => {
  assert.equal(takerFee({ feeRateBps: 100, feeExponent: 0, amount: 10_000_000n, price: 900_000 }), 100_000n);
  // 10 shares x 4% x (0.5 x 0.5)^2 = 0.025 dollars
  assert.equal(takerFee({ feeRateBps: 400, feeExponent: 2, amount: 10_000_000n, price: 500_000 }), 25_000n);
  assert.equal(takerFee({ feeRateBps: 0, feeExponent: 1, amount: 10_000_000n, price: 500_000 }), 0n);
});

test("a sell's reserve uses max(limit, 50c)", () => {
  const terms = { feeRateBps: 400, feeExponent: 1 };
  assert.equal(worstFeePrice("sell", 300_000), 500_000);
  assert.equal(worstFeePrice("sell", 700_000), 700_000);
  assert.equal(feeReservePerShare({ ...terms, side: "sell", limitPrice: 700_000 }), 9_000n); // 8400 rounded up
});

test("minimum sizes from orders.md", () => {
  assert.match(minimumSizeProblem("gtc", "buy", 4_999_000n, 10_000)!, /below_min_amount/);
  assert.equal(minimumSizeProblem("post_only", "buy", 5_000_000n, 10_000), null);
  assert.match(minimumSizeProblem("ioc", "buy", 2_000_000n, 400_000)!, /below_min_value/);
  assert.equal(minimumSizeProblem("ioc", "sell", 2_000_000n, 400_000), null); // stake 2 x 0.60 = $1.20
});

test("bad fee terms are refused", () => {
  assert.throws(() => takerFee({ feeRateBps: 10_001, feeExponent: 1, amount: 1n, price: 500_000 }), /fee_rate_bps/);
  assert.throws(() => takerFee({ feeRateBps: 1, feeExponent: 3, amount: 1n, price: 500_000 }), /fee_exponent/);
});
