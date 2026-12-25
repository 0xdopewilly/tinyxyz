import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BodyError,
  cancelAllBody,
  cancelMarketBody,
  cancelOrderBody,
  cancelOrdersBody,
  heartbeatBody,
  newOrderBody,
  orderBatchBody,
  setHeartbeatWindowBody,
} from "../src/bodies.ts";
import { CANCEL_BODY, CANCEL_SIG, DISARM_BODY, DOC_ACCOUNT, HEARTBEAT_BODY, MARKET, ORDER_BODY, ORDER_SIG, SIGNER_ADDRESS } from "./vectors.ts";

const order = { account: SIGNER_ADDRESS, marketId: MARKET, side: "buy" as const, reduceOnly: false, price: 410_000, amount: "5000000", kind: "gtc" as const, salt: "1797970611185000000", deadline: "0" };

test("signing-orders.md: the order body bytes reproduce exactly", () => {
  assert.equal(newOrderBody(order, ORDER_SIG), ORDER_BODY);
});

test("signing-orders.md: the cancel body bytes reproduce exactly", () => {
  assert.equal(
    cancelOrderBody({ account: SIGNER_ADDRESS, marketId: MARKET, orderId: "281474976710663", salt: "1797970611185000001", deadline: "1797970731" }, CANCEL_SIG),
    CANCEL_BODY,
  );
});

test("heartbeat.md: heartbeat and disarm bodies reproduce exactly", () => {
  assert.equal(heartbeatBody({ account: DOC_ACCOUNT, salt: "8" }), HEARTBEAT_BODY);
  assert.equal(setHeartbeatWindowBody({ account: DOC_ACCOUNT, salt: "9", windowMs: 0 }, null), DISARM_BODY);
});

test("heartbeat.md: the arm body has the documented shape", () => {
  const body = setHeartbeatWindowBody({ account: DOC_ACCOUNT, salt: "7", windowMs: 30_000 }, { deadline: "1766400120", sig: CANCEL_SIG });
  assert.equal(body, `{"type":"set_heartbeat_window","body":{"salt":"7","account":"${DOC_ACCOUNT}","window_ms":30000,"consent":{"deadline":"1766400120","sig":"${CANCEL_SIG}"}}}`);
  assert.throws(() => setHeartbeatWindowBody({ account: DOC_ACCOUNT, salt: "7", windowMs: 2_999 }, { deadline: "1", sig: CANCEL_SIG }), /window_ms/);
  assert.throws(() => setHeartbeatWindowBody({ account: DOC_ACCOUNT, salt: "7", windowMs: 30_000 }, null), /consent/);
});

test("orders.md: the four cancel bodies keep the documented key order", () => {
  const common = { account: DOC_ACCOUNT, deadline: "1766400120" };
  const strip = (s: string) => s.replace(/"sig":"0x[0-9a-f]{130}"/, '"sig":"0x…"');
  assert.equal(
    strip(cancelOrdersBody({ ...common, marketId: MARKET, orderIds: ["281474976710663", "281474976710664"], salt: "9" }, CANCEL_SIG)),
    `{"type":"cancel_orders","body":{"account":"${DOC_ACCOUNT}","market_id":"${MARKET}","order_ids":["281474976710663","281474976710664"],"salt":"9","deadline":"1766400120","sig":"0x…"}}`,
  );
  assert.equal(
    strip(cancelMarketBody({ ...common, marketId: MARKET, side: null, salt: "10" }, CANCEL_SIG)),
    `{"type":"cancel_market","body":{"account":"${DOC_ACCOUNT}","market_id":"${MARKET}","side":null,"salt":"10","deadline":"1766400120","sig":"0x…"}}`,
  );
  assert.equal(
    strip(cancelAllBody({ ...common, side: null, salt: "11" }, CANCEL_SIG)),
    `{"type":"cancel_all","body":{"account":"${DOC_ACCOUNT}","side":null,"salt":"11","deadline":"1766400120","sig":"0x…"}}`,
  );
  assert.match(cancelAllBody({ ...common, side: "sell", salt: "11" }, CANCEL_SIG), /"side":"sell"/);
});

test("bodies refuse what the exchange would refuse", () => {
  assert.throws(() => newOrderBody({ ...order, account: SIGNER_ADDRESS.toUpperCase().replace("0X", "0x") }, ORDER_SIG), BodyError);
  assert.throws(() => newOrderBody({ ...order, marketId: MARKET.toUpperCase().replace("0X", "0x") }, ORDER_SIG), /market_id/);
  assert.throws(() => newOrderBody({ ...order, amount: "05000000" }, ORDER_SIG), /amount/);
  assert.throws(() => newOrderBody({ ...order, amount: "5000500" }, ORDER_SIG), /1000/);
  assert.throws(() => newOrderBody({ ...order, price: 410_000.5 }, ORDER_SIG), /price/);
  assert.throws(() => newOrderBody({ ...order, salt: "0" }, ORDER_SIG), /salt/);
  assert.throws(() => newOrderBody({ ...order, salt: "18446744073709551616" }, ORDER_SIG), /64 bits/);
  assert.throws(() => newOrderBody(order, ORDER_SIG.toUpperCase().replace("0X", "0x")), /sig/);
  assert.throws(() => cancelOrderBody({ account: SIGNER_ADDRESS, marketId: MARKET, orderId: "1", salt: "1", deadline: "0" }, CANCEL_SIG), /deadline/);
  assert.throws(() => cancelOrdersBody({ account: SIGNER_ADDRESS, marketId: MARKET, orderIds: ["1", "1"], salt: "1", deadline: "5" }, CANCEL_SIG), /distinct/);
  assert.throws(() => cancelOrdersBody({ account: SIGNER_ADDRESS, marketId: MARKET, orderIds: Array.from({ length: 17 }, (_, i) => String(i + 1)), salt: "1", deadline: "5" }, CANCEL_SIG), /1 to 16/);
});

test("batches: 1 to 15 new_order frames, distinct salts, 7,257 bytes at most", () => {
  const frames = Array.from({ length: 15 }, (_, i) => newOrderBody({ ...order, salt: String(100 + i) }, ORDER_SIG));
  const batch = orderBatchBody(frames);
  assert.ok(batch.startsWith('{"type":"order_batch","body":{"orders":[{"type":"new_order"'));
  assert.ok(Buffer.byteLength(batch) <= 7257, `batch is ${Buffer.byteLength(batch)} bytes`);
  assert.throws(() => orderBatchBody([...frames, frames[0]!]), /1 to 15/);
  assert.throws(() => orderBatchBody([frames[0]!, frames[0]!]), /twice/);
  assert.throws(() => orderBatchBody([]), /1 to 15/);
});

test("a full new_order body stays under the 1,082-byte limit", () => {
  const big = newOrderBody({ ...order, kind: "post_only", amount: "18446744073709551000", salt: "18446744073709551615", deadline: "9999999999", reduceOnly: true }, ORDER_SIG);
  assert.ok(Buffer.byteLength(big) < 1082);
});
