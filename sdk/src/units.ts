/**
 * Integer units used by the Tiny exchange API.
 *
 * - Prices are in parts per million (ppm) of a dollar, since a winning YES share
 *   pays $1. They run from 1,000 to 999,000 and travel as JSON numbers.
 * - Sizes are micro-shares (1 share = 1,000,000), in lots of 1,000, carried
 *   as quoted decimal strings.
 * - Money is micro-dollars ($1 = 1,000,000), carried as quoted strings.
 *
 * Nothing in this module uses floating point arithmetic. Human inputs such as
 * "40.1" cents or "2.062" shares are parsed as exact decimals and rejected if
 * they carry more precision than the unit allows.
 */

export const PPM = 1_000_000n;
export const MICRO = 1_000_000n;
export const LOT = 1_000n;
export const MIN_PRICE = 1_000;
export const MAX_PRICE = 999_000;
export const PRICE_GRID = 1_000;
/** The minimum resting order (gtc, gtd, post_only): 5 shares. */
export const MIN_RESTING_AMOUNT = 5_000_000n;
/** The minimum stake of an immediate order (ioc, fok, market): $1. */
export const MIN_IMMEDIATE_STAKE = 1_000_000n;

export type Side = "buy" | "sell";
export type Kind = "gtc" | "gtd" | "post_only" | "ioc" | "fok" | "market";
export const KINDS: readonly Kind[] = ["gtc", "gtd", "post_only", "ioc", "fok", "market"];
export type DecimalInput = string | number | bigint;

const CANONICAL_UINT = /^(0|[1-9][0-9]*)$/;

/** Parses a canonical unsigned decimal string (no sign, no leading zero) to bigint. */
export function parseUint(value: string, what = "value"): bigint {
  if (typeof value !== "string" || !CANONICAL_UINT.test(value)) {
    throw new RangeError(`${what} must be a canonical unsigned integer string, got ${JSON.stringify(value)}`);
  }
  return BigInt(value);
}

/** Formats a non-negative integer as the canonical quoted decimal the API expects. */
export function quote(value: bigint | number | string, what = "value"): string {
  const n = toBigInt(value, what);
  if (n < 0n) throw new RangeError(`${what} must not be negative`);
  return n.toString();
}

export function toBigInt(value: bigint | number | string, what = "value"): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${what} must be a safe integer, got ${value}`);
    return BigInt(value);
  }
  return parseUint(value, what);
}

/**
 * Parses an exact decimal ("41", "40.1", "0.005") and scales it by 10^decimals.
 * Throws when the input has more fraction digits than `decimals` would keep exactly.
 */
export function parseDecimal(input: DecimalInput, decimals: number, what = "value"): bigint {
  if (typeof input === "bigint") return input * 10n ** BigInt(decimals);
  let text = typeof input === "number" ? numberToPlainString(input, what) : input.trim();
  let negative = false;
  if (text.startsWith("-")) {
    negative = true;
    text = text.slice(1);
  } else if (text.startsWith("+")) {
    text = text.slice(1);
  }
  const match = /^([0-9]*)(?:\.([0-9]*))?$/.exec(text);
  if (!match || (match[1] === "" && (match[2] ?? "") === "")) {
    throw new RangeError(`${what} is not a decimal number: ${JSON.stringify(input)}`);
  }
  const whole = match[1] === "" ? "0" : match[1]!;
  let fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > decimals) {
    throw new RangeError(`${what} has more precision than allowed (${decimals} decimal places): ${JSON.stringify(input)}`);
  }
  fraction = fraction.padEnd(decimals, "0");
  const value = BigInt(whole) * 10n ** BigInt(decimals) + (decimals > 0 ? BigInt(fraction) : 0n);
  return negative ? -value : value;
}

function numberToPlainString(value: number, what: string): string {
  if (!Number.isFinite(value)) throw new RangeError(`${what} must be finite`);
  const text = String(value);
  if (/e/i.test(text)) throw new RangeError(`${what} must be given as a decimal string, not ${text}`);
  return text;
}

/** Formats `value / 10^decimals` as a plain decimal string, trimming trailing zeros. */
export function formatScaled(value: bigint, decimals: number, minFraction = 0): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let fraction = decimals > 0 ? (abs % base).toString().padStart(decimals, "0") : "";
  fraction = fraction.replace(/0+$/, "");
  if (fraction.length < minFraction) fraction = fraction.padEnd(minFraction, "0");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

// ---------------------------------------------------------------- prices

/** Cents (e.g. "41", "40.1") to ppm. 1 cent = 10,000 ppm. */
export function centsToPpm(cents: DecimalInput): number {
  return Number(parseDecimal(cents, 4, "price in cents"));
}

/** ppm to a cents string: 410000 -> "41", 401000 -> "40.1". */
export function ppmToCents(ppm: number | bigint): string {
  return formatScaled(BigInt(ppm), 4);
}

/** Dollars per share ("0.41") to ppm. */
export function dollarsToPpm(dollars: DecimalInput): number {
  return Number(parseDecimal(dollars, 6, "price in dollars"));
}

/** The YES price equivalent to a NO price: buying NO at p is selling YES at 1,000,000 - p. */
export function complementPrice(ppm: number): number {
  return 1_000_000 - ppm;
}

/** Checks a price is on the 1,000-ppm grid within range and, when given, on the market's tick. */
export function priceProblem(ppm: number, tickSize?: number | null): string | null {
  if (!Number.isInteger(ppm)) return "price must be an integer number of ppm";
  if (ppm < MIN_PRICE || ppm > MAX_PRICE) return `price must be between ${MIN_PRICE} and ${MAX_PRICE} ppm (0.1 to 99.9 cents)`;
  if (ppm % PRICE_GRID !== 0) return "price must be a multiple of 1,000 ppm (0.1 cent)";
  if (tickSize && ppm % tickSize !== 0) return `price must sit on the market's tick_size grid of ${tickSize} ppm`;
  return null;
}

// ---------------------------------------------------------------- sizes

/** Shares ("5", "2.062") to micro-shares. */
export function sharesToMicro(shares: DecimalInput): bigint {
  return parseDecimal(shares, 6, "shares");
}

/** Micro-shares to a shares string: 2062000n -> "2.062". */
export function microToShares(micro: bigint | string): string {
  return formatScaled(typeof micro === "string" ? parseUint(micro, "size") : micro, 6);
}

export function amountProblem(amount: bigint): string | null {
  if (amount <= 0n) return "amount must be positive";
  if (amount % LOT !== 0n) return "amount must be a multiple of 1,000 micro-shares (0.001 share)";
  if (amount >= 2n ** 64n) return "amount is too large";
  return null;
}

// ---------------------------------------------------------------- money

/** Dollars ("2.05") to micro-dollars. */
export function dollarsToMicro(dollars: DecimalInput): bigint {
  return parseDecimal(dollars, 6, "dollars");
}

/** Micro-dollars to dollars: 2050000n -> "2.05" (or "2.050000" with `fixed`). */
export function microToDollars(micro: bigint | string, options: { fixed?: boolean; minFraction?: number } = {}): string {
  const value = typeof micro === "string" ? BigInt(micro) : micro;
  if (options.fixed) return formatScaled(value, 6, 6);
  return formatScaled(value, 6, options.minFraction ?? 2);
}

/** The cost of `amount` micro-shares at `price` ppm, in micro-dollars: amount × price / 1,000,000. */
export function fillCost(amount: bigint, price: number | bigint): bigint {
  return (amount * BigInt(price)) / PPM;
}

/**
 * Your own stake in an order, the figure the $1 minimum looks at. A buy risks
 * the price of each share; a sell risks what is left of the $1.
 */
export function stake(side: Side, amount: bigint, price: number): bigint {
  return side === "buy" ? fillCost(amount, price) : fillCost(amount, 1_000_000 - price);
}

// ---------------------------------------------------------------- time

export function unixSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}
