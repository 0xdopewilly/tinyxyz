import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AuthError,
  BadRequestError,
  BodyTooLargeError,
  ForbiddenError,
  NotFoundError,
  OrderRejectedError,
  ProtectionRejectedError,
  RateLimitedError,
  UnavailableError,
  errorFromResponse,
  redact,
} from "../src/errors.ts";

const h = (init: Record<string, string> = {}) => new Headers(init);

test("trading host frames map to typed errors", () => {
  const rejected = errorFromResponse("trade", "POST", "/v1/orders", 422, h(),
    '{"type":"order_rejected","ts_ms":"1","body":{"account":"0xa","salt":"7","command":"new_order","market_id":"0xb","order_id":"0","reason":"salt_too_old","mark":"1797970611185000999"}}');
  assert.ok(rejected instanceof OrderRejectedError);
  assert.equal(rejected.reason, "salt_too_old");
  assert.equal((rejected as OrderRejectedError).mark, "1797970611185000999");
  assert.equal((rejected as OrderRejectedError).command, "new_order");

  const auth = errorFromResponse("trade", "POST", "/v1/orders", 401, h(), '{"type":"auth_failed","ts_ms":"1","body":{"reason":"stale_timestamp"}}');
  assert.ok(auth instanceof AuthError);
  assert.equal(auth.reason, "stale_timestamp");

  const noHeader = errorFromResponse("trade", "POST", "/v1/orders", 401, h(), '{"type":"bad_request","ts_ms":"1","body":{"reason":"unauthenticated"}}');
  assert.ok(noHeader instanceof AuthError);
  assert.equal(noHeader.reason, "unauthenticated");

  const prot = errorFromResponse("trade", "POST", "/v1/heartbeat/window", 422, h(), '{"type":"protection_rejected","ts_ms":"1","body":{"account":"0xa","reason":"consent_required","salt":"7"}}');
  assert.ok(prot instanceof ProtectionRejectedError);
  assert.equal(prot.reason, "consent_required");

  const bad = errorFromResponse("trade", "POST", "/v1/orders", 400, h(), '{"type":"bad_request","ts_ms":"1","body":{"reason":"not_canonical"}}');
  assert.ok(bad instanceof BadRequestError);
  assert.equal(bad.reason, "not_canonical");
  assert.ok(errorFromResponse("trade", "POST", "/v1/orders", 413, h(), "") instanceof BodyTooLargeError);
});

test("rate limits carry the wait, from the body or Retry-After", () => {
  const trade = errorFromResponse("trade", "POST", "/v1/orders", 429, h({ "retry-after": "1" }),
    '{"type":"rate_limited","ts_ms":"1730000000000","body":{"bucket":"order","interval_ns":"25000000","burst":60,"retry_after_ms":25}}');
  assert.ok(trade instanceof RateLimitedError);
  assert.equal(trade.retryAfterMs, 1000);
  assert.equal((trade as RateLimitedError).bucket, "order");
  const account = errorFromResponse("account", "GET", "/v1/balance", 429, h({ "retry-after": "2" }), '{"error":"rate_limited"}');
  assert.equal(account.retryAfterMs, 2000);
  const catalog = errorFromResponse("catalog", "GET", "/v1/silkroad/markets", 429, h(), "<html>slow down</html>");
  assert.ok(catalog instanceof RateLimitedError);
  assert.equal(catalog.retryAfterMs, 60_000);
});

test("account, feed and catalog words map by status", () => {
  assert.ok(errorFromResponse("account", "GET", "/v1/accounts/0x1/balance", 403, h(), '{"error":"forbidden"}') instanceof ForbiddenError);
  const notReady = errorFromResponse("account", "GET", "/v1/balance", 503, h({ "retry-after": "1" }), '{"error":"not_ready"}');
  assert.ok(notReady instanceof UnavailableError);
  assert.equal(notReady.reason, "not_ready");
  assert.equal(notReady.retryAfterMs, 1000);
  const unknown = errorFromResponse("feed", "GET", "/v1/book", 404, h(), '{"error":"unknown_market"}');
  assert.ok(unknown instanceof NotFoundError);
  assert.equal(unknown.reason, "unknown_market");
  assert.ok(errorFromResponse("catalog", "GET", "/v1/silkroad/markets", 504, h(), '{"error":"deadline_exceeded"}') instanceof UnavailableError);
  const invalid = errorFromResponse("catalog", "GET", "/v1/silkroad/markets", 400, h(), '{"error":"invalid_input","fieldPaths":["bogus"]}');
  assert.equal(invalid.reason, "invalid_input");
  assert.deepEqual((invalid.body as { fieldPaths: string[] }).fieldPaths, ["bogus"]);
});

test("redact removes secrets, with or without 0x", () => {
  const key = `0x${"ab".repeat(32)}`;
  assert.equal(redact(`key=${key} and ${key.slice(2)} secret=s3cr3tvalue`, [key, "s3cr3tvalue"]), "key=[redacted] and [redacted] secret=[redacted]");
});
