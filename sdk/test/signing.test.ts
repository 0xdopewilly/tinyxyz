import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, concat, keccak256, recoverTypedDataAddress } from "viem";
import {
  CANCEL_DOMAIN,
  VENUE_SALT,
  type CancelTerms,
  cancelSide,
  cancelTypedData,
  kindMetadata,
  orderIdsHash,
  orderTypedData,
  signCancel,
  signOrder,
  signerFromPrivateKey,
  word,
} from "../src/signing.ts";
import { CANCEL_SIG, MARKET, ORDER_SIG, SIGNER_ADDRESS, SIGNER_KEY, WALLET } from "./vectors.ts";

const signer = signerFromPrivateKey(SIGNER_KEY);
const id = { account: SIGNER_ADDRESS as Hex, wallet: WALLET as Hex };

test("the docs' signer key derives the example account", () => {
  assert.equal(signer.address.toLowerCase(), SIGNER_ADDRESS);
});

test("signing-orders.md: the venue salt is keccak256('tiny')", () => {
  assert.equal(VENUE_SALT, "0xde0d57187dea0d160978c1e7a2d2c7bb848a3ca894850f745da0e5042416f4c0");
  assert.equal(CANCEL_DOMAIN.salt, VENUE_SALT);
});

test("signing-orders.md: the order signature reproduces exactly", async () => {
  const sig = await signOrder(signer, id, {
    marketId: MARKET, side: "buy", reduceOnly: false, price: 410_000, amount: "5000000", kind: "gtc", salt: "1797970611185000000", deadline: "0",
  });
  assert.equal(sig, ORDER_SIG);
});

test("signing-orders.md: the cancel signature reproduces exactly", async () => {
  const sig = await signCancel(signer, id, { verb: "cancel_order", marketId: MARKET, orderId: "281474976710663", salt: "1797970611185000001", deadline: "1797970731" });
  assert.equal(sig, CANCEL_SIG);
});

test("both doc signatures recover to the example account", async () => {
  const order = orderTypedData(id, { marketId: MARKET, side: "buy", reduceOnly: false, price: 410_000, amount: "5000000", kind: "gtc", salt: "1797970611185000000", deadline: "0" });
  assert.equal((await recoverTypedDataAddress({ ...order, signature: ORDER_SIG })).toLowerCase(), SIGNER_ADDRESS);
  const cancel = cancelTypedData(id, { verb: "cancel_order", marketId: MARKET, orderId: "281474976710663", salt: "1797970611185000001", deadline: "1797970731" });
  assert.equal((await recoverTypedDataAddress({ ...cancel, signature: CANCEL_SIG })).toLowerCase(), SIGNER_ADDRESS);
});

test("signatures are 65 bytes, lowercase, v 1b or 1c", async () => {
  const sig = await signCancel(signer, id, { verb: "cancel_all", side: null, salt: "5", deadline: "1797970731" });
  assert.match(sig, /^0x[0-9a-f]{128}(1b|1c)$/);
});

test("all five cancel verbs sign distinct digests that recover to the signer", async () => {
  const base = { salt: "77", deadline: "1797970731" };
  const all: CancelTerms[] = [
    { verb: "cancel_order", marketId: MARKET, orderId: "281474976710663", ...base },
    { verb: "cancel_orders", marketId: MARKET, orderIds: ["281474976710664", "281474976710663"], ...base },
    { verb: "cancel_market", marketId: MARKET, side: null, ...base },
    { verb: "cancel_all", side: "sell", ...base },
    { verb: "heartbeat_window", windowMs: 30_000, ...base },
  ];
  const sigs = new Set<string>();
  for (const terms of all) {
    const sig = await signCancel(signer, id, terms);
    sigs.add(sig);
    const typed = cancelTypedData(id, terms);
    assert.equal((await recoverTypedDataAddress({ ...typed, signature: sig })).toLowerCase(), SIGNER_ADDRESS, terms.verb);
  }
  assert.equal(sigs.size, 5);
});

test("a cancel signature for one verb never verifies as another", async () => {
  const sig = await signCancel(signer, id, { verb: "cancel_all", side: null, salt: "9", deadline: "1797970731" });
  const other = cancelTypedData(id, { verb: "cancel_market", marketId: `0x${"0".repeat(64)}` as Hex, side: null, salt: "9", deadline: "1797970731" });
  assert.notEqual((await recoverTypedDataAddress({ ...other, signature: sig })).toLowerCase(), SIGNER_ADDRESS);
});

test("cancel struct fields per verb", () => {
  const zero = `0x${"0".repeat(64)}`;
  const m = (t: CancelTerms) => cancelTypedData(id, t).message;
  const one = m({ verb: "cancel_order", marketId: MARKET, orderId: "281474976710663", salt: "1", deadline: "2" });
  assert.equal(one.verb, 1);
  assert.equal(one.orderId, word(281474976710663n));
  assert.equal(one.orderIds, zero);
  const many = m({ verb: "cancel_orders", marketId: MARKET, orderIds: ["9", "3"], salt: "1", deadline: "2" });
  assert.equal(many.verb, 2);
  assert.equal(many.orderIds, keccak256(concat([word(3n), word(9n)])));
  assert.equal(many.orderId, zero);
  assert.equal(m({ verb: "cancel_market", marketId: MARKET, side: "sell", salt: "1", deadline: "2" }).side, 2);
  const all = m({ verb: "cancel_all", side: "buy", salt: "1", deadline: "2" });
  assert.equal(all.verb, 4);
  assert.equal(all.side, 1);
  assert.equal(all.marketId, zero);
  const hb = m({ verb: "heartbeat_window", windowMs: 30_000, salt: "1", deadline: "2" });
  assert.equal(hb.verb, 5);
  assert.equal(hb.windowMs, 30_000);
  assert.equal(hb.marketId, zero);
});

test("order ids hash sorts ascending numerically, side maps 0/1/2, kinds hash their names", () => {
  assert.equal(orderIdsHash(["10", "9"]), orderIdsHash(["9", "10"]));
  assert.equal(orderIdsHash(["10", "9"]), keccak256(concat([word(9n), word(10n)])));
  assert.equal(cancelSide(null), 0);
  assert.equal(cancelSide("buy"), 1);
  assert.equal(cancelSide("sell"), 2);
  assert.notEqual(kindMetadata("gtc"), kindMetadata("gtd"));
  const order = orderTypedData(id, { marketId: MARKET, side: "sell", reduceOnly: true, price: 1_000, amount: "1000", kind: "market", salt: "3", deadline: "4" });
  assert.equal(order.message.side, 1);
  assert.equal(order.message.reduceOnly, true);
});
