import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCredentials, credHeader, decodeSecret, signRequest, userAuthMessage } from "../src/cred.ts";
import { DOC_ACCOUNT, HMAC_HEADER, HMAC_SECRET, HMAC_TIMESTAMP, HMAC_VECTORS } from "./vectors.ts";

test("signing-requests.md: all three HMAC vectors reproduce exactly", () => {
  for (const v of HMAC_VECTORS) {
    assert.equal(signRequest(HMAC_SECRET, HMAC_TIMESTAMP, v.method, v.path, v.body), v.signature, `${v.method} ${v.path}`);
  }
});

test("signing-requests.md: the example header reproduces", () => {
  const creds = { address: DOC_ACCOUNT, apiKey: "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f", secret: HMAC_SECRET };
  assert.equal(credHeader(creds, 1_700_000_000, "GET", "/v1/orders"), HMAC_HEADER);
  assert.equal(credHeader(creds, 1_700_000_000, "get", "/v1/orders?limit=5"), HMAC_HEADER);
});

test("the signature is 44 chars of padded base64url and the secret decodes to 32 bytes", () => {
  const sig = signRequest(HMAC_SECRET, 1, "GET", "/v1/balance");
  assert.match(sig, /^[A-Za-z0-9_-]{43}=$/);
  assert.equal(decodeSecret(HMAC_SECRET).length, 32);
  assert.throws(() => decodeSecret("c2hvcnQ="), /32 bytes/);
});

test("user channel subscription request: key order, lowercase address, numeric timestamp", () => {
  const creds = { address: DOC_ACCOUNT.toUpperCase().replace("0X", "0x"), apiKey: "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f", secret: HMAC_SECRET };
  const msg = userAuthMessage(creds, 1_700_000_000);
  const sig = signRequest(HMAC_SECRET, 1_700_000_000, "GET", "/v1/ws/user", "");
  assert.equal(
    msg,
    `{"auth":{"address":"${DOC_ACCOUNT}","apiKey":"7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f","signature":"${sig}","timestamp":1700000000},"type":"user"}`,
  );
  assert.ok(!msg.includes(HMAC_SECRET));
});

test("credential checks", () => {
  assert.doesNotThrow(() => checkCredentials({ address: DOC_ACCOUNT, apiKey: "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f", secret: HMAC_SECRET }));
  assert.throws(() => checkCredentials({ address: "0x12", apiKey: "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f", secret: HMAC_SECRET }), /TINY_ADDRESS/);
  assert.throws(() => checkCredentials({ address: DOC_ACCOUNT, apiKey: "NOT-A-UUID", secret: HMAC_SECRET }), /TINY_API_KEY/);
});
