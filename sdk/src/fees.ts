/**
 * Fee arithmetic, checked against the worked examples in `fees.md`.
 *
 * With p the price as a fraction of $1, a taker pays about
 * shares × rate × (p × (1 − p))^exponent dollars. It is computed here in whole
 * numbers and floored to a multiple of 10 micro-dollars.
 *
 * The fee reserve takes the worst fill price (min(limit, 500000) for a buy,
 * max(limit, 500000) for a sell), computes one share's unrounded fee there,
 * rounds it up to a multiple of 1,000 micro-dollars, then scales by size.
 */

import { MIN_IMMEDIATE_STAKE, MIN_RESTING_AMOUNT, type Kind, type Side, stake } from "./units.ts";

export interface FeeTerms {
  /** The fee rate, in basis points of a share's $1 payout (0 to 10,000). */
  feeRateBps: number;
  /** The shape of the fee curve: 0 is flat, 1 follows p × (1 − p), 2 follows that squared. */
  feeExponent: number;
}

function checkTerms({ feeRateBps, feeExponent }: FeeTerms): void {
  if (!Number.isInteger(feeRateBps) || feeRateBps < 0 || feeRateBps > 10_000) {
    throw new RangeError(`fee_rate_bps must be an integer from 0 to 10000, got ${feeRateBps}`);
  }
  if (feeExponent !== 0 && feeExponent !== 1 && feeExponent !== 2) {
    throw new RangeError(`fee_exponent must be 0, 1 or 2, got ${feeExponent}`);
  }
}

function factorAt(price: number): bigint {
  if (!Number.isInteger(price) || price < 1_000 || price > 999_000) {
    throw new RangeError(`price must be an integer from 1000 to 999000 ppm, got ${price}`);
  }
  const steps = BigInt(Math.floor(price / 1000));
  return steps * (1000n - steps);
}

/** What a taker pays on one fill, in micro-dollars. Rounds down to a multiple of 10. */
export function takerFee(input: FeeTerms & { amount: bigint; price: number }): bigint {
  checkTerms(input);
  if (input.amount < 0n) throw new RangeError("amount must not be negative");
  const e = BigInt(input.feeExponent);
  const raw = input.amount * BigInt(input.feeRateBps) * factorAt(input.price) ** e;
  const divisor = 10n * 10n ** (4n + 6n * e);
  return (raw / divisor) * 10n;
}

/** The fee price a reserve is computed at: the fee peaks at 50 cents. */
export function worstFeePrice(side: Side, limitPrice: number): number {
  return side === "buy" ? Math.min(limitPrice, 500_000) : Math.max(limitPrice, 500_000);
}

/** One share's fee reserve in micro-dollars: the unrounded fee at the worst price, rounded up to 1,000. */
export function feeReservePerShare(input: FeeTerms & { side: Side; limitPrice: number }): bigint {
  checkTerms(input);
  const e = BigInt(input.feeExponent);
  const numerator = 1_000_000n * BigInt(input.feeRateBps) * factorAt(worstFeePrice(input.side, input.limitPrice)) ** e;
  const denominator = 10n ** (4n + 6n * e) * 1_000n;
  return ceilDiv(numerator, denominator) * 1_000n;
}

/** An order's whole fee reserve in micro-dollars: reserve_per_share × amount / 1,000,000. */
export function feeReserve(input: FeeTerms & { side: Side; limitPrice: number; amount: bigint }): bigint {
  return (feeReservePerShare(input) * input.amount) / 1_000_000n;
}

export interface OrderCostEstimate {
  /** Your stake at the limit price: what the order costs if it fills in full at its limit. */
  stake: bigint;
  /** The fee reserve the order locks beside its stake (the most it can pay in fees). */
  feeReserve: bigint;
  /** The taker fee if the whole order filled as a taker at its limit price. */
  takerFeeAtLimit: bigint;
  /** stake + feeReserve: the most this order can lock or spend. */
  maxTotal: bigint;
}

/**
 * Estimates what an order can lock or spend. For a `market` order pass its signed
 * extreme price (999000 to buy, 1000 to sell): the estimate is then a worst-case bound.
 * A sell that closes a position you hold needs no new collateral; this estimate
 * assumes it opens one, so it never understates.
 */
export function estimateOrderCost(input: FeeTerms & { side: Side; price: number; amount: bigint }): OrderCostEstimate {
  const s = stake(input.side, input.amount, input.price);
  const reserve = feeReserve({ ...input, limitPrice: input.price });
  const fee = takerFee({ ...input });
  return { stake: s, feeReserve: reserve, takerFeeAtLimit: fee, maxTotal: s + reserve };
}

/** Returns a reason the exchange would refuse the order for its size, or null. */
export function minimumSizeProblem(kind: Kind, side: Side, amount: bigint, price: number): string | null {
  if (kind === "gtc" || kind === "gtd" || kind === "post_only") {
    return amount < MIN_RESTING_AMOUNT ? "below_min_amount: resting orders need at least 5 shares" : null;
  }
  return stake(side, amount, price) < MIN_IMMEDIATE_STAKE
    ? "below_min_value: ioc, fok and market orders need at least $1 of your own stake"
    : null;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}
