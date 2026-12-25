import assert from "node:assert/strict";
import { test } from "node:test";
import { TinyClient, yesOrderFromOutcome } from "../src/client.ts";
import { signRequest } from "../src/cred.ts";
import { ConfigError, NotFoundError, OrderRejectedError, OrderValidationError, OutcomeUnknownError, RateLimitedError } from "../src/errors.ts";
import { API_KEY, fakeFetch, rejected, submitted, testClient } from "./helpers.ts";
import { CANCEL_BODY, HMAC_SECRET, MARKET, ORDER_BODY, SIGNER_ADDRESS, SIGNER_KEY } from "./vectors.ts";

const DOC_ORDER = { marketId: MARKET, side: "buy" as const, price: 410_000, amount: "5000000", kind: "gtc" as const, salt: "1797970611185000000" };

function credParts(header: string) {
  const [scheme, address, apiKey, timestamp, signature] = header.split(" ");
  return { scheme, address, apiKey, timestamp, signature };
}

test("placeOrder sends the docs' exact body bytes under a valid X-Tiny-Cred", async () => {
  const { fetch, calls } = fakeFetch([submitted("1797970611185000000")]);
  const { client } = testClient(fetch);
  const result = await client.placeOrder(DOC_ORDER);
  assert.deepEqual(result.status, "submitted");
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, "https://trade.tiny.xyz/v1/orders");
  assert.equal(call.method, "POST");
  assert.equal(call.body, ORDER_BODY);
  const cred = credParts(call.headers["x-tiny-cred"]!);
  assert.equal(cred.scheme, "key");
  assert.equal(cred.address, SIGNER_ADDRESS);
  assert.equal(cred.apiKey, API_KEY);
  assert.equal(cred.timestamp, "1797970611");
  assert.equal(cred.signature, signRequest(HMAC_SECRET, "1797970611", "POST", "/v1/orders", ORDER_BODY));
  if (result.status === "submitted") assert.equal(result.orderId, "281474976710663");
});

test("cancelOrder sends the docs' exact cancel bytes", async () => {
  const { fetch, calls } = fakeFetch([{ status: 202, body: `{"type":"cancel_accepted","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","swept":1}}` }]);
  const { client } = testClient(fetch, { saltCounter: undefined });
  client.salts.raise("1797970611185000000");
  const frame = await client.cancelOrder({ marketId: MARKET, orderId: "281474976710663", deadline: "1797970731" });
  assert.equal(frame.body.swept, 1);
  assert.equal(calls[0]!.url, "https://trade.tiny.xyz/v1/orders/cancel");
  assert.equal(calls[0]!.body, CANCEL_BODY);
});

test("retries resend the same bytes under a freshly signed header (503, 504, no answer)", async () => {
  let now = 1_797_970_611_185;
  const { fetch, calls } = fakeFetch([{ status: 503 }, { status: 504 }, new TypeError("fetch failed"), submitted("1797970611185000000")]);
  const { client, sleeps } = testClient(fetch, { clock: () => (now += 1_000) });
  const result = await client.placeOrder(DOC_ORDER);
  assert.equal(result.status, "submitted");
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.body === calls[0]!.body), "body bytes never change");
  const headers = new Set(calls.map((c) => c.headers["x-tiny-cred"]));
  assert.equal(headers.size, 4, "every attempt is signed afresh");
  assert.equal(sleeps.length, 3);
});

test("salt_reused on a resend after an unknown outcome means an earlier send was accepted", async () => {
  const { fetch } = fakeFetch([{ status: 504 }, rejected("salt_reused")]);
  const { client } = testClient(fetch);
  const result = await client.placeOrder(DOC_ORDER);
  assert.equal(result.status, "accepted_earlier");
  assert.equal(result.salt, "1797970611185000000");
});

test("salt_reused on a first send is an error, never 'not placed'", async () => {
  const { fetch } = fakeFetch([rejected("salt_reused")]);
  const { client } = testClient(fetch);
  await assert.rejects(client.placeOrder(DOC_ORDER), (e: unknown) => e instanceof OrderRejectedError && e.reason === "salt_reused");
});

test("salt_too_old on a first send raises the counter to mark and signs again once", async () => {
  const { fetch, calls } = fakeFetch([rejected("salt_too_old", ',"mark":"1797970700000000000"'), submitted("1797970700000000001")]);
  const { client } = testClient(fetch);
  const result = await client.placeOrder({ ...DOC_ORDER, salt: undefined });
  assert.equal(result.status, "submitted");
  assert.equal(result.salt, "1797970700000000001");
  assert.match(calls[1]!.body!, /"salt":"1797970700000000001"/);
  assert.notEqual(calls[0]!.body, calls[1]!.body);
  assert.equal(client.salts.next(), "1797970700000000002");
});

test("salt_too_old after an unknown outcome is not re-signed: it may already be placed", async () => {
  const { fetch, calls } = fakeFetch([new TypeError("socket hang up"), rejected("salt_too_old", ',"mark":"1797970700000000000"')]);
  const { client } = testClient(fetch);
  await assert.rejects(client.placeOrder(DOC_ORDER), (e: unknown) => e instanceof OrderRejectedError && /look for this salt/.test(e.message));
  assert.equal(calls.length, 2);
});

test("an exhausted unknown outcome surfaces as OutcomeUnknownError with the sent bytes", async () => {
  const { fetch } = fakeFetch(() => ({ status: 504 }));
  const { client } = testClient(fetch, { maxRetries: 2 });
  await assert.rejects(client.placeOrder(DOC_ORDER), (e: unknown) => e instanceof OutcomeUnknownError && e.sentBody === ORDER_BODY);
});

test("429 waits retry_after_ms (or Retry-After) and resends", async () => {
  const limited = { status: 429, headers: { "retry-after": "1" }, body: '{"type":"rate_limited","ts_ms":"1","body":{"bucket":"order","interval_ns":"25000000","burst":60,"retry_after_ms":25}}' };
  const { fetch, calls } = fakeFetch([limited, submitted("1797970611185000000")]);
  const { client, sleeps } = testClient(fetch);
  await client.placeOrder(DOC_ORDER);
  assert.equal(calls.length, 2);
  assert.equal(sleeps[0], 1000);
});

test("a wait longer than maxAutoWaitMs is thrown, not slept", async () => {
  const { fetch } = fakeFetch([{ status: 429, headers: { "retry-after": "60" }, body: '{"type":"rate_limited","ts_ms":"1","body":{"bucket":"heartbeat_window","interval_ns":"300000000000","burst":6,"retry_after_ms":60000}}' }]);
  const { client } = testClient(fetch);
  await assert.rejects(client.placeOrder(DOC_ORDER), RateLimitedError);
});

test("401 stale_timestamp resyncs the clock from /v1/time and resends", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 401, body: '{"type":"auth_failed","ts_ms":"1","body":{"reason":"stale_timestamp"}}' },
    { status: 200, body: '{"type":"venue_time","ts_ms":"1","body":{"unix_ms":"1797970671185"}}' },
    submitted("1797970611185000000"),
  ]);
  const { client } = testClient(fetch);
  await client.placeOrder(DOC_ORDER);
  assert.equal(calls[1]!.url, "https://trade.tiny.xyz/v1/time");
  assert.equal(calls[1]!.headers["x-tiny-cred"], undefined, "/v1/time is unsigned");
  assert.equal(credParts(calls[2]!.headers["x-tiny-cred"]!).timestamp, "1797970671");
  assert.equal(calls[2]!.body, ORDER_BODY);
});

test("a batch 503 counts as an unknown outcome; members placed earlier come back salt_reused", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 503 },
    { status: 422, body: `{"type":"order_batch_result","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","results":[{"salt":"1797970611185000000","reason":"salt_reused"},{"salt":"1797970611185000001","order_id":"9"}]}}` },
  ]);
  const { client } = testClient(fetch);
  const result = await client.placeBatch([
    { ...DOC_ORDER, kind: "post_only" },
    { ...DOC_ORDER, kind: "post_only", salt: "1797970611185000001", price: 400_000 },
  ]);
  assert.equal(calls[0]!.body, calls[1]!.body);
  assert.equal(result.httpStatus, 422);
  assert.equal(result.results[1]!.orderId, "9");
});

test("batch members refused salt_too_old are re-signed above the mark and sent again", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 422, body: `{"type":"order_batch_result","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","results":[{"salt":"1797970611185000000","reason":"salt_too_old","mark":"1797970800000000000"},{"salt":"1797970611185000001","order_id":"5"}]}}` },
    { status: 202, body: `{"type":"order_batch_result","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","results":[{"salt":"1797970800000000001","order_id":"6"}]}}` },
  ]);
  const { client } = testClient(fetch);
  const result = await client.placeBatch([{ ...DOC_ORDER, salt: undefined }, { ...DOC_ORDER, salt: undefined, price: 400_000 }]);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.body!, /"salt":"1797970800000000001"/);
  assert.equal(result.httpStatus, 202);
  assert.deepEqual(result.results.map((r) => r.orderId).sort(), ["5", "6"]);
});

test("cancels resend freely after no answer", async () => {
  const ok = { status: 202, body: `{"type":"cancel_accepted","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","swept":0}}` };
  const { fetch, calls } = fakeFetch([new TypeError("reset"), ok]);
  const { client } = testClient(fetch);
  await client.cancelAll({ side: "buy" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.body, calls[1]!.body);
  assert.match(calls[0]!.body!, /^\{"type":"cancel_all","body":\{"account":"0x1a642f0e3c3af545e7acbd38b07251b3990914f1","side":"buy","salt":"\d+","deadline":"1797970731","sig":"0x[0-9a-f]{130}"\}\}$/);
});

test("cancelMarket and cancelOrders build their bodies and paths", async () => {
  const ok = () => ({ status: 202, body: `{"type":"cancel_accepted","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","swept":2}}` });
  const { fetch, calls } = fakeFetch([ok(), ok()]);
  const { client } = testClient(fetch);
  await client.cancelMarket({ marketId: MARKET });
  await client.cancelOrders({ marketId: MARKET, orderIds: ["2", "1"] });
  assert.equal(calls[0]!.url, "https://trade.tiny.xyz/v1/orders/cancel-market");
  assert.match(calls[0]!.body!, /"side":null/);
  assert.equal(calls[1]!.url, "https://trade.tiny.xyz/v1/orders/cancel-batch");
  assert.match(calls[1]!.body!, /"order_ids":\["2","1"\]/);
});

test("heartbeat window arm checks the applied window; heartbeat body matches the docs", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: `{"type":"heartbeat_ok","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","window_ms":30000}}` },
    { status: 200, body: `{"type":"heartbeat_ok","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","window_ms":30000}}` },
  ]);
  const { client } = testClient(fetch);
  await client.setHeartbeatWindow(30_000);
  assert.match(calls[0]!.body!, /^\{"type":"set_heartbeat_window","body":\{"salt":"\d+","account":"0x1a64[0-9a-f]+","window_ms":30000,"consent":\{"deadline":"1797970731","sig":"0x[0-9a-f]{130}"\}\}\}$/);
  await client.heartbeat();
  assert.match(calls[1]!.body!, /^\{"type":"heartbeat","body":\{"salt":"\d+","account":"0x1a64[0-9a-f]+"\}\}$/);
});

test("orders are checked before anything is signed", async () => {
  const { fetch, calls } = fakeFetch([]);
  const { client } = testClient(fetch);
  await assert.rejects(client.placeOrder({ ...DOC_ORDER, amount: "4000000" }), (e: unknown) => e instanceof OrderValidationError && /below_min_amount/.test(e.message));
  await assert.rejects(client.placeOrder({ ...DOC_ORDER, price: 410_500 }), OrderValidationError);
  await assert.rejects(client.placeOrder({ ...DOC_ORDER, kind: "gtc", deadline: "1797970999" }), /bad_kind_deadline/);
  await assert.rejects(client.placeOrder({ ...DOC_ORDER, kind: "gtd", deadline: String(1_797_970_611 + 100) }), /151/);
  await assert.rejects(client.placeOrder({ ...DOC_ORDER, kind: "ioc", amount: "1000000", price: 500_000 }), /below_min_value/);
  await assert.rejects(client.placeOrder({ ...DOC_ORDER, price: 410_000, tickSize: 20_000 }), /tick_size/);
  assert.equal(calls.length, 0);
});

test("market orders sign the extreme price and get a deadline about 5 minutes out", async () => {
  const { fetch } = fakeFetch([]);
  const { client } = testClient(fetch);
  const buy = await client.prepareOrder({ marketId: MARKET, side: "buy", amount: "2000000", kind: "market" });
  assert.equal(buy.terms.price, 999_000);
  assert.equal(buy.terms.deadline, String(1_797_970_611 + 300));
  const sell = await client.prepareOrder({ marketId: MARKET, side: "sell", amount: "2000000", kind: "market" });
  assert.equal(sell.terms.price, 1_000);
});

test("account reads: signed path without the query, sub-wallet paths, after=", async () => {
  const sub = "0x2e3b32e80080965695f21b2336d78d8a212b214f";
  const balance = '{"anchor":{"incarnation":"41","event_seq":"10"},"balance_seq":"41","available":"1","locked":"0","unverified":"0","withdrawable":"1","withdrawing":"0"}';
  const { fetch, calls } = fakeFetch([
    { status: 200, body: balance },
    { status: 200, body: balance },
    { status: 200, body: '{"anchor":{"incarnation":"41","event_seq":"10"},"limit":5,"next_cursor":null,"count":0,"orders":[]}' },
  ]);
  const { client } = testClient(fetch);
  await client.balance({ after: "42" });
  await client.balance({ account: sub.toUpperCase().replace("0X", "0x") });
  await client.orders({ account: sub, marketId: MARKET, limit: 5 });
  assert.equal(calls[0]!.url, "https://account.tiny.xyz/v1/balance?after=42");
  assert.equal(credParts(calls[0]!.headers["x-tiny-cred"]!).signature, signRequest(HMAC_SECRET, "1797970611", "GET", "/v1/balance"));
  assert.equal(calls[1]!.url, `https://account.tiny.xyz/v1/accounts/${sub}/balance`);
  assert.equal(calls[2]!.url, `https://account.tiny.xyz/v1/accounts/${sub}/orders?market_id=${MARKET}&limit=5`);
  assert.equal(credParts(calls[2]!.headers["x-tiny-cred"]!).signature, signRequest(HMAC_SECRET, "1797970611", "GET", `/v1/accounts/${sub}/orders`));
});

test("allOpenOrders follows next_cursor, and restarts from page one after a 503 on a cursor page", async () => {
  const page = (cursor: string | null, ids: string[]) => ({
    status: 200,
    body: JSON.stringify({ anchor: { incarnation: "1", event_seq: "1" }, limit: 1000, next_cursor: cursor, count: ids.length, orders: ids.map((order_id) => ({ order_id })) }),
  });
  const { fetch, calls } = fakeFetch([
    page("00000000000000aa", ["1"]),
    { status: 503, headers: { "retry-after": "1" }, body: '{"error":"not_ready"}' },
    { status: 503, body: '{"error":"not_ready"}' },
    { status: 503, body: '{"error":"not_ready"}' },
    { status: 503, body: '{"error":"not_ready"}' },
    { status: 503, body: '{"error":"not_ready"}' },
    page("00000000000000bb", ["1"]),
    page(null, ["2"]),
  ]);
  const { client } = testClient(fetch);
  const rows = await client.allOpenOrders();
  assert.deepEqual(rows.map((r) => r.order_id), ["1", "2"]);
  assert.match(calls[1]!.url, /next_cursor=00000000000000aa/);
  assert.doesNotMatch(calls[6]!.url, /next_cursor/);
});

test("GET retries 503 not_ready after Retry-After", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 503, headers: { "retry-after": "1" }, body: '{"error":"not_ready"}' },
    { status: 200, body: '{"anchor":{"incarnation":"1","event_seq":"1"},"balance_seq":"1","available":"0","locked":"0","unverified":"0","withdrawable":"0","withdrawing":"0"}' },
  ]);
  const { client, sleeps } = testClient(fetch);
  await client.balance({ after: "1" });
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [1000]);
});

test("snapshot is parsed and its counts checked; an incomplete one is read again", async () => {
  const complete = [
    '{"type":"snapshot_begin","ts_ms":"1","body":{}}',
    `{"type":"snapshot_order","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","salt":"7","market_id":"${MARKET}","order_id":"281474976710663","side":"buy","kind":"gtc","reduce_only":false,"price":410000,"amount":"10000000","remaining":"5000000","deadline":"0"}}`,
    `{"type":"snapshot_lock","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","market_id":"${MARKET}","required":"2075000"}}`,
    `{"type":"snapshot_balance","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","balance_seq":"41","available":"95850810","locked":"2075000","unverified":"810","withdrawable":"95850000","withdrawing":"0"}}`,
    `{"type":"snapshot_end","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","parent":null,"orders":1,"locks":1,"uncleared":0,"balances":1,"sub_wallets":0,"incarnation":"41","event_seq":"10"}}`,
  ];
  const truncated = [complete[0], complete[2], complete[3], complete[4]].join("\n");
  const { fetch } = fakeFetch([{ status: 200, body: truncated }, { status: 200, body: `${complete.join("\n")}\n` }]);
  const { client } = testClient(fetch);
  const snap = await client.snapshot();
  assert.equal(snap.orders.length, 1);
  assert.equal(snap.incarnation, "41");
  assert.equal(snap.eventSeq, "10");
  assert.equal(snap.balance?.available, "95850810");
});

test("catalog: an empty result is {} and comes back as an empty list; filters repeat keys", async () => {
  const { fetch, calls } = fakeFetch([{ status: 200, body: "{}" }]);
  const { client } = testClient(fetch);
  const page = await client.listMarkets({ status: ["MARKET_STATUS_APPROVED", "MARKET_STATUS_TRADING"], pageSize: 100 });
  assert.deepEqual(page.markets, []);
  assert.equal(calls[0]!.url, "https://api.tiny.xyz/v1/silkroad/markets?status=MARKET_STATUS_APPROVED&status=MARKET_STATUS_TRADING&pageSize=100");
  assert.equal(calls[0]!.headers["x-tiny-cred"], undefined);
});

test("feed reads are unsigned, lowercase and comma separated", async () => {
  const { fetch, calls } = fakeFetch([{ status: 404, body: '{"error":"unknown_market"}' }]);
  const { client } = testClient(fetch);
  await assert.rejects(client.tops([MARKET.toUpperCase().replace("0X", "0x")]), NotFoundError);
  assert.equal(calls[0]!.url, `https://feed.tiny.xyz/v1/top?market_id=${MARKET}`);
  assert.throws(() => client.books([MARKET, MARKET]), /once/);
});

test("public balance needs no credentials", async () => {
  const { fetch, calls } = fakeFetch([{ status: 200, body: `{"account":"${SIGNER_ADDRESS}","balance":"97925810"}` }]);
  const client = new TinyClient({ fetch });
  const answer = await client.publicBalance(SIGNER_ADDRESS);
  assert.equal(answer.balance, "97925810");
  assert.equal(calls[0]!.url, `https://account.tiny.xyz/v1/public/accounts/${SIGNER_ADDRESS}/balance`);
});

test("config: the signer must own TINY_ADDRESS; missing pieces say what is missing", async () => {
  assert.throws(
    () => new TinyClient({ credentials: { address: "0x7377d554604e4d1cbe2f096fd7c2c6fa80033557", apiKey: API_KEY, secret: HMAC_SECRET }, signer: SIGNER_KEY }),
    ConfigError,
  );
  const readOnly = TinyClient.fromEnv({ TINY_ADDRESS: SIGNER_ADDRESS, TINY_API_KEY: API_KEY, TINY_SECRET: HMAC_SECRET });
  assert.equal(readOnly.canSign, false);
  assert.equal(readOnly.canReadAccount, true);
  await assert.rejects(readOnly.placeOrder(DOC_ORDER), /TINY_SIGNER_KEY/);
});

test("secrets never appear in configuration errors", () => {
  const badKey = `0x${"zz".repeat(32)}`;
  try {
    TinyClient.fromEnv({ TINY_ADDRESS: SIGNER_ADDRESS, TINY_API_KEY: API_KEY, TINY_SECRET: HMAC_SECRET, TINY_SIGNER_KEY: badKey });
    assert.fail("should throw");
  } catch (error) {
    assert.ok(!String((error as Error).message).includes(HMAC_SECRET));
    assert.ok(!String((error as Error).message).includes("zzzz"));
  }
});

test("network errors from fetch are redacted", async () => {
  const { fetch } = fakeFetch(() => new Error(`connect failed for ${HMAC_SECRET}`));
  const { client } = testClient(fetch, { maxRetries: 0 });
  await assert.rejects(client.balance(), (e: unknown) => !String((e as Error).message).includes(HMAC_SECRET));
});

test("outcome helper: buying NO at 30c is selling YES at 70c", () => {
  assert.deepEqual(yesOrderFromOutcome({ outcome: "no", action: "buy", price: 300_000 }), { side: "sell", price: 700_000 });
  assert.deepEqual(yesOrderFromOutcome({ outcome: "no", action: "sell", price: 300_000 }), { side: "buy", price: 700_000 });
  assert.deepEqual(yesOrderFromOutcome({ outcome: "yes", action: "buy", price: 410_000 }), { side: "buy", price: 410_000 });
});

test("syncClock corrects the clock used for timestamps and default deadlines", async () => {
  const { fetch } = fakeFetch([{ status: 200, body: '{"type":"venue_time","ts_ms":"1","body":{"unix_ms":"1797970621185"}}' }]);
  const { client } = testClient(fetch);
  const { offsetMs } = await client.syncClock();
  assert.equal(offsetMs, 10_000);
  assert.equal(client.nowSeconds(), 1_797_970_621);
  assert.equal(client.defaultDeadline("ioc"), String(1_797_970_621 + 300));
});

test("signs with any EIP-712 signer object", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { fetch } = fakeFetch([]);
  const { client } = testClient(fetch, { signer: privateKeyToAccount(SIGNER_KEY) });
  const prepared = await client.prepareOrder(DOC_ORDER);
  assert.equal(prepared.body, ORDER_BODY);
});
