/**
 * Exact-bytes request bodies for the trading host (`signing-orders.md#body-bytes`).
 *
 * The exchange reads strict JSON byte for byte: keys in the documented order,
 * no whitespace, no extra keys, quoted integers in canonical decimal, `price`
 * and `window_ms` as bare integers, booleans bare, hex lowercase. These builders
 * write the bytes by hand and validate every value, so a retry can resend the
 * very same string.
 */

import type { Hex } from "viem";
import { KINDS, type Kind, type Side } from "./units.ts";

export const MAX_BODY_BYTES = 1082;
export const MAX_BATCH_BODY_BYTES = 7257;

const ADDRESS = /^0x[0-9a-f]{40}$/;
const MARKET = /^0x[0-9a-f]{64}$/;
const SIG = /^0x[0-9a-f]{130}$/;
const U64 = /^[1-9][0-9]{0,19}$/;
const U64_OR_ZERO = /^(0|[1-9][0-9]{0,19})$/;
const SECONDS = /^[1-9][0-9]{0,9}$/;
const SECONDS_OR_ZERO = /^(0|[1-9][0-9]{0,9})$/;
const U64_MAX = 2n ** 64n - 1n;

export class BodyError extends Error {
  override name = "BodyError";
}

function str(value: unknown): string {
  return typeof value === "bigint" || typeof value === "number" ? value.toString() : String(value);
}

function check(field: string, value: string, pattern: RegExp, hint: string): string {
  if (!pattern.test(value)) throw new BodyError(`${field} must be ${hint}, got ${JSON.stringify(value)}`);
  return value;
}

function u64(field: string, value: unknown, allowZero = false): string {
  const text = check(field, str(value), allowZero ? U64_OR_ZERO : U64, allowZero ? "a canonical unsigned integer" : "a nonzero canonical unsigned integer");
  if (BigInt(text) > U64_MAX) throw new BodyError(`${field} does not fit in 64 bits`);
  return text;
}

const address = (field: string, v: string) => check(field, v, ADDRESS, "0x and 40 lowercase hex digits");
const market = (field: string, v: string) => check(field, v, MARKET, "0x and 64 lowercase hex digits");
const sig = (v: string) => check("sig", v, SIG, "0x and 130 lowercase hex digits");
const seconds = (field: string, v: unknown, allowZero: boolean) =>
  check(field, str(v), allowZero ? SECONDS_OR_ZERO : SECONDS, allowZero ? "unix seconds or 0" : "nonzero unix seconds");
const side = (v: Side) => {
  if (v !== "buy" && v !== "sell") throw new BodyError(`side must be "buy" or "sell", got ${JSON.stringify(v)}`);
  return `"${v}"`;
};
const sideOrNull = (v: Side | null | undefined) => (v == null ? "null" : side(v));

function fit(body: string, limit = MAX_BODY_BYTES): string {
  const size = Buffer.byteLength(body, "utf8");
  if (size > limit) throw new BodyError(`body is ${size} bytes, over the ${limit}-byte limit`);
  return body;
}

export interface OrderFields {
  account: string;
  marketId: string;
  side: Side;
  reduceOnly: boolean;
  price: number;
  amount: bigint | string;
  kind: Kind;
  salt: bigint | string;
  deadline: bigint | string | number;
}

/** One `new_order` frame. */
export function newOrderBody(o: OrderFields, signature: Hex | string): string {
  if (!KINDS.includes(o.kind)) throw new BodyError(`kind must be one of ${KINDS.join(", ")}`);
  if (typeof o.reduceOnly !== "boolean") throw new BodyError("reduce_only must be a boolean");
  if (!Number.isSafeInteger(o.price) || o.price < 1_000 || o.price > 999_000 || o.price % 1_000 !== 0) {
    throw new BodyError(`price must be an integer multiple of 1000 from 1000 to 999000, got ${o.price}`);
  }
  const amount = u64("amount", o.amount);
  if (BigInt(amount) % 1000n !== 0n) throw new BodyError("amount must be a multiple of 1000 micro-shares");
  const order =
    `{"account":"${address("account", o.account)}","market_id":"${market("market_id", o.marketId)}",` +
    `"side":${side(o.side)},"reduce_only":${o.reduceOnly},"price":${o.price},"amount":"${amount}",` +
    `"salt":"${u64("salt", o.salt)}","deadline":"${seconds("deadline", o.deadline, true)}"}`;
  return fit(`{"type":"new_order","body":{"kind":"${o.kind}","order":${order},"sig":"${sig(signature)}"}}`);
}

/** An `order_batch` of 1 to 15 complete `new_order` frames, each with its own salt. */
export function orderBatchBody(frames: readonly string[]): string {
  if (frames.length < 1 || frames.length > 15) throw new BodyError("a batch takes 1 to 15 orders");
  const salts = new Set<string>();
  for (const frame of frames) {
    if (!frame.startsWith('{"type":"new_order","body":')) throw new BodyError("every batch member must be a new_order frame");
    const salt = /"salt":"([0-9]+)"/.exec(frame)?.[1];
    if (!salt) throw new BodyError("batch member has no salt");
    if (salts.has(salt)) throw new BodyError(`salt ${salt} appears twice in the batch`);
    salts.add(salt);
  }
  return fit(`{"type":"order_batch","body":{"orders":[${frames.join(",")}]}}`, MAX_BATCH_BODY_BYTES);
}

export interface CancelCommon {
  account: string;
  salt: bigint | string;
  deadline: bigint | string | number;
}

export function cancelOrderBody(c: CancelCommon & { marketId: string; orderId: bigint | string }, signature: string): string {
  return fit(
    `{"type":"cancel_order","body":{"account":"${address("account", c.account)}","market_id":"${market("market_id", c.marketId)}",` +
      `"order_id":"${u64("order_id", c.orderId)}","salt":"${u64("salt", c.salt)}","deadline":"${seconds("deadline", c.deadline, false)}",` +
      `"sig":"${sig(signature)}"}}`,
  );
}

export function cancelOrdersBody(c: CancelCommon & { marketId: string; orderIds: readonly (bigint | string)[] }, signature: string): string {
  if (c.orderIds.length < 1 || c.orderIds.length > 16) throw new BodyError("a cancel batch takes 1 to 16 order ids");
  const ids = c.orderIds.map((id) => u64("order_ids[]", id));
  if (new Set(ids).size !== ids.length) throw new BodyError("order ids must be distinct");
  return fit(
    `{"type":"cancel_orders","body":{"account":"${address("account", c.account)}","market_id":"${market("market_id", c.marketId)}",` +
      `"order_ids":[${ids.map((id) => `"${id}"`).join(",")}],"salt":"${u64("salt", c.salt)}",` +
      `"deadline":"${seconds("deadline", c.deadline, false)}","sig":"${sig(signature)}"}}`,
  );
}

export function cancelMarketBody(c: CancelCommon & { marketId: string; side: Side | null }, signature: string): string {
  return fit(
    `{"type":"cancel_market","body":{"account":"${address("account", c.account)}","market_id":"${market("market_id", c.marketId)}",` +
      `"side":${sideOrNull(c.side)},"salt":"${u64("salt", c.salt)}","deadline":"${seconds("deadline", c.deadline, false)}",` +
      `"sig":"${sig(signature)}"}}`,
  );
}

export function cancelAllBody(c: CancelCommon & { side: Side | null }, signature: string): string {
  return fit(
    `{"type":"cancel_all","body":{"account":"${address("account", c.account)}","side":${sideOrNull(c.side)},` +
      `"salt":"${u64("salt", c.salt)}","deadline":"${seconds("deadline", c.deadline, false)}","sig":"${sig(signature)}"}}`,
  );
}

export function heartbeatBody(c: { account: string; salt: bigint | string }): string {
  return fit(`{"type":"heartbeat","body":{"salt":"${u64("salt", c.salt)}","account":"${address("account", c.account)}"}}`);
}

/** Arms (window 3,000 to 600,000 ms, with consent) or disarms (window 0, consent null). */
export function setHeartbeatWindowBody(
  c: { account: string; salt: bigint | string; windowMs: number },
  consent: { deadline: bigint | string | number; sig: string } | null,
): string {
  const w = c.windowMs;
  if (!Number.isInteger(w) || !(w === 0 || (w >= 3_000 && w <= 600_000))) {
    throw new BodyError("window_ms must be 0 or 3000 to 600000");
  }
  if (w === 0 && consent !== null) throw new BodyError("a disarm (window_ms 0) carries consent null");
  if (w !== 0 && consent === null) throw new BodyError("arming a window needs consent");
  const consentJson = consent === null ? "null" : `{"deadline":"${seconds("consent.deadline", consent.deadline, false)}","sig":"${sig(consent.sig)}"}`;
  return fit(
    `{"type":"set_heartbeat_window","body":{"salt":"${u64("salt", c.salt)}","account":"${address("account", c.account)}",` +
      `"window_ms":${w},"consent":${consentJson}}}`,
  );
}
