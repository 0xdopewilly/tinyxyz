import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountState } from "../src/account-state.ts";
import { signRequest } from "../src/cred.ts";
import type { ParsedSnapshot } from "../src/snapshot.ts";
import { UserStream } from "../src/user-stream.ts";
import { ManualScheduler, flush, socketFactory } from "./fake-ws.ts";
import { HMAC_SECRET } from "./vectors.ts";

const ME = "0x7377d554604e4d1cbe2f096fd7c2c6fa80033557";
const SUB = "0x2e3b32e80080965695f21b2336d78d8a212b214f";
const M = "0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065";
const API_KEY = "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f";

// The account-events.md walkthrough: placed (7), a matched fill (8), cleared (9), balance (10).
const placed = (seq: number, inc = "41", account = ME) =>
  `{"event_type":"order","status":"placed","order_id":"281474976710663","market_id":"${M}","account":"${account}","side":"buy","price":410000,"original_size":"10000000","size_matched":"0","remaining":"10000000","kind":"gtc","deadline":"0","reduce_only":false,"required":"4150000","salt":"7","book_seq":"90400","timestamp":"1730000000000","incarnation":"${inc}","event_seq":"${seq}"}`;
const trade = (status: string, seq: number) =>
  `{"event_type":"trade","status":"${status}","id":"${M}:90412:0","market_id":"${M}","order_id":"281474976710663","account":"${ME}","side":"buy","size":"5000000","price":410000,"trader_side":"taker","match_time":"1730000000498","remaining":"5000000","uncleared_qty":"${status === "cleared" ? "0" : "5000000"}","required":"2075000","fee":"24190"${status === "cleared" ? ',"position":"5000000"' : ""},"salt":"7","book_seq":"90412","fill_index":0,"timestamp":"1730000000900","incarnation":"41","event_seq":"${seq}"}`;
const balance = (seq: number, bseq = "41", available = "95850810") =>
  `{"event_type":"balance","account":"${ME}","balance_seq":"${bseq}","available":"${available}","locked":"2075000","unverified":"810","withdrawable":"95850000","withdrawing":"0","timestamp":"1730000000950","incarnation":"41","event_seq":"${seq}"}`;
const tail = (seq: number, inc = "41") => `{"event_type":"event_tail","account":"${ME}","timestamp":"1","incarnation":"${inc}","event_seq":"${seq}"}`;

function snapshot(account: string, eventSeq: string, incarnation = "41", orders: ParsedSnapshot["orders"] = []): ParsedSnapshot {
  return {
    account,
    parent: account === SUB ? ME : null,
    incarnation,
    eventSeq,
    orders,
    locks: [],
    uncleared: [],
    balance: { account, balance_seq: "40", available: "100000000", locked: "0", unverified: "0", withdrawable: "100000000", withdrawing: "0" },
    subWallets: [],
    lines: [],
  };
}

function setup(seqs: Record<string, string[]> = {}, subWallets: string[] = []) {
  const { factory, sockets } = socketFactory();
  const scheduler = new ManualScheduler();
  const reads: string[] = [];
  const stream = new UserStream({
    credentials: { address: ME, apiKey: API_KEY, secret: HMAC_SECRET },
    readSnapshot: async (account) => {
      const who = account ?? ME;
      reads.push(who);
      const next = seqs[who]?.shift() ?? "6";
      const [seq, inc] = next.split("@");
      return snapshot(who, seq!, inc ?? "41");
    },
    subWallets,
    clock: () => 1_788_649_860_000,
    webSocket: factory,
    scheduler,
    random: () => 0.5,
  });
  return { stream, sockets, scheduler, reads };
}

async function goLive(stream: UserStream, sockets: ReturnType<typeof socketFactory>["sockets"], index = 0) {
  const ws = sockets[index]!;
  ws.open();
  ws.receive("PONG");
  await flush();
  return ws;
}

test("the first message is the signed subscription request, then PING", () => {
  const { stream, sockets } = setup();
  stream.start();
  const ws = sockets[0]!;
  assert.equal(ws.url, "wss://account.tiny.xyz/v1/ws/user");
  ws.open();
  const sig = signRequest(HMAC_SECRET, 1_788_649_860, "GET", "/v1/ws/user", "");
  assert.deepEqual(ws.sent, [`{"auth":{"address":"${ME}","apiKey":"${API_KEY}","signature":"${sig}","timestamp":1788649860},"type":"user"}`, "PING"]);
  assert.equal(stream.live, false);
});

test("events held before the snapshot are filtered by its anchor and applied in order", async () => {
  const { stream, sockets, scheduler } = setup({ [ME]: ["7"] });
  scheduler.time = 10_000;
  stream.start();
  const ws = sockets[0]!;
  ws.open();
  // arrives before PONG: held
  ws.receive(trade("matched", 8));
  ws.receive(placed(7)); // at the anchor: dropped
  ws.receive("PONG");
  ws.receive(balance(10));
  ws.receive(trade("cleared", 9));
  await flush();
  const state = stream.state()!;
  assert.equal(state.eventSeq, "10");
  assert.equal(state.balance!.available, "95850810");
  assert.deepEqual(state.positions.get(M), { position: "5000000", known: true });
});

test("the walkthrough builds the documented state: order, partial fill, lock, balance", async () => {
  const { stream, sockets } = setup({ [ME]: ["6"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  const applied: string[] = [];
  stream.on("event", (e) => applied.push(`${e.event_type}:${e.event_seq}`));
  ws.receive(placed(7));
  ws.receive(trade("matched", 8));
  ws.receive(trade("cleared", 9));
  ws.receive(balance(10));
  assert.deepEqual(applied, ["order:7", "trade:8", "trade:9", "balance:10"]);
  const state = stream.state()!;
  assert.equal(state.orders.get("281474976710663")!.remaining, "5000000");
  assert.equal(state.locks.get(M), "2075000");
  assert.equal(state.uncleared.size, 0);
  assert.equal(state.balance!.locked, "2075000");
});

test("a repeated event_seq is not a gap; a lower one is dropped; trades repeat by id and status", async () => {
  const { stream, sockets, reads } = setup({ [ME]: ["6"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  const applied: string[] = [];
  stream.on("event", (e) => applied.push(`${e.event_type}:${e.event_seq}`));
  ws.receive(placed(7));
  ws.receive(trade("matched", 8));
  ws.receive(trade("matched", 8)); // same id, same status: dropped
  ws.receive(placed(7)); // below the newest applied: dropped
  ws.receive(balance(8)); // same number as the last (one market close): applied
  assert.deepEqual(applied, ["order:7", "trade:8", "balance:8"]);
  assert.equal(reads.length, 1);
});

test("a jump of more than one takes a new snapshot and applies the held events above it", async () => {
  const { stream, sockets, scheduler, reads } = setup({ [ME]: ["6", "9"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  const resyncs: string[] = [];
  stream.on("resync", (account, why) => resyncs.push(`${account === ME ? "me" : account}:${why}`));
  ws.receive(placed(7));
  ws.receive(trade("cleared", 9)); // 8 missed
  ws.receive(balance(10));
  await scheduler.advance(1_000); // a second between snapshots
  assert.deepEqual(reads, [ME, ME]);
  assert.deepEqual(resyncs, ["me:gap after 7"]);
  const state = stream.state()!;
  assert.equal(state.eventSeq, "10");
  assert.equal(state.balance!.available, "95850810");
  assert.deepEqual(state.positions.get(M), undefined, "fills inside the snapshot are not replayed");
});

test("after a gap, positions carried over are marked unknown until the next cleared trade", () => {
  const before = AccountState.fromSnapshot(snapshot(ME, "6"));
  before.apply(JSON.parse(trade("cleared", 9)));
  assert.equal(before.positions.get(M)!.known, true);
  const after = AccountState.fromSnapshot(snapshot(ME, "20"), before);
  assert.deepEqual(after.positions.get(M), { position: "5000000", known: false });
});

test("snapshots are spaced at least a second apart", async () => {
  const { stream, sockets, scheduler, reads } = setup({ [ME]: ["6", "7", "8"] });
  scheduler.time = 5_000;
  stream.start();
  const ws = await goLive(stream, sockets);
  ws.receive(placed(9)); // gap
  await flush();
  assert.equal(reads.length, 1, "the second snapshot waits");
  await scheduler.advance(999);
  assert.equal(reads.length, 1);
  await scheduler.advance(1);
  assert.equal(reads.length, 2);
});

test("a new incarnation takes a new snapshot", async () => {
  const { stream, sockets, scheduler, reads } = setup({ [ME]: ["6", "3@42"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  ws.receive(placed(4, "42"));
  await scheduler.advance(1_000);
  assert.equal(reads.length, 2);
  const state = stream.state()!;
  assert.equal(state.incarnation, "42");
  assert.equal(state.eventSeq, "4");
});

test("an event_tail ahead of us means we missed one; in step it changes nothing", async () => {
  const { stream, sockets, scheduler, reads } = setup({ [ME]: ["6", "12"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  ws.receive(tail(6));
  await flush();
  assert.equal(reads.length, 1);
  assert.equal(stream.state()!.eventSeq, "6");
  ws.receive(tail(12));
  await scheduler.advance(1_000);
  assert.equal(reads.length, 2);
  assert.equal(stream.state()!.eventSeq, "12");
});

test("1013 means events were lost: reconnect after 1 to 5 s and recover from a snapshot", async () => {
  const { stream, sockets, scheduler, reads } = setup({ [ME]: ["6", "15"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  const closes: string[] = [];
  stream.on("close", (c) => closes.push(`${c.code}:${c.willReconnect}:${c.eventsLost}`));
  ws.serverClose(1013, "slow_consumer");
  await scheduler.advance(3_000); // 1000 + 0.5 x 4000
  assert.equal(sockets.length, 2);
  await goLive(stream, sockets, 1);
  assert.equal(reads.length, 2);
  assert.equal(stream.state()!.eventSeq, "15");
  assert.deepEqual(closes, ["1013:true:true"]);
});

test("any other drop reconnects and keeps the state, with no new snapshot", async () => {
  const { stream, sockets, scheduler, reads } = setup({ [ME]: ["6"] });
  stream.start();
  const ws = await goLive(stream, sockets);
  ws.receive(placed(7));
  ws.serverClose(1001, "draining");
  await scheduler.advance(1_000);
  const ws2 = await goLive(stream, sockets, 1);
  ws2.receive(trade("matched", 8));
  assert.equal(reads.length, 1);
  assert.equal(stream.state()!.eventSeq, "8");
});

test("1008 means the credential was refused: never reconnect", async () => {
  const { stream, sockets, scheduler } = setup();
  const errors: string[] = [];
  stream.on("error", (e) => errors.push(e.message));
  stream.start();
  sockets[0]!.open();
  sockets[0]!.serverClose(1008, "bad_signature");
  await scheduler.advance(120_000);
  assert.equal(sockets.length, 1);
  assert.match(errors[0]!, /bad_signature/);
});

test("sub-wallets: listen after PONG in batches of 10, each with its own snapshot and event_seq", async () => {
  const subs = Array.from({ length: 11 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
  const { stream, sockets, reads } = setup({}, [SUB]);
  stream.start();
  const ws = await goLive(stream, sockets);
  assert.equal(ws.sent.at(-1), `{"type":"listen","body":{"accounts":["${SUB}"]}}`);
  assert.deepEqual(reads.sort(), [SUB, ME].sort());
  const confirmations: string[] = [];
  stream.on("listen", (account, r) => confirmations.push(`${account}:${r.ok}`));
  ws.receive(`{"type":"snapshot_begin","ts_ms":"1730000002000","body":{}}`);
  ws.receive(`{"type":"snapshot_end","ts_ms":"1730000002000","body":{"account":"${SUB}","parent":null,"orders":0,"locks":0,"uncleared":0,"balances":0,"sub_wallets":0,"incarnation":"0","event_seq":"0"}}`);
  ws.receive(`{"type":"listen_rejected","ts_ms":"1","body":{"account":"0x${"9".repeat(40)}","reason":"unknown_account"}}`);
  assert.deepEqual(confirmations, [`${SUB}:true`, `0x${"9".repeat(40)}:false`]);
  // the sub-wallet's own numbering
  ws.receive(placed(7, "41", SUB));
  assert.equal(stream.state(SUB)!.eventSeq, "7");
  assert.equal(stream.state()!.eventSeq, "6");
  stream.listen(subs);
  const listens = ws.sent.filter((m) => m.startsWith('{"type":"listen"'));
  assert.equal(listens.length, 3);
  assert.equal(JSON.parse(listens[1]!).body.accounts.length, 10);
  assert.equal(JSON.parse(listens[2]!).body.accounts.length, 1);
  stream.unlisten([SUB]);
  assert.equal(ws.sent.at(-1), `{"type":"unlisten","body":{"accounts":["${SUB}"]}}`);
});

test("listens are sent again on every new session", async () => {
  const { stream, sockets, scheduler } = setup({}, [SUB]);
  stream.start();
  await goLive(stream, sockets);
  sockets[0]!.serverClose(1006);
  await scheduler.advance(1_000);
  const ws2 = await goLive(stream, sockets, 1);
  assert.equal(ws2.sent.at(-1), `{"type":"listen","body":{"accounts":["${SUB}"]}}`);
});

test("cancel_rejected never overwrites an order; canceled removes it; balance keeps the highest balance_seq", () => {
  const state = AccountState.fromSnapshot(snapshot(ME, "6"));
  state.apply(JSON.parse(placed(7)));
  state.apply(JSON.parse(`{"event_type":"order","status":"cancel_rejected","order_id":"281474976710663","market_id":"${M}","account":"${ME}","reason":"unknown_order","timestamp":"1","incarnation":"41","event_seq":"8"}`));
  assert.equal(state.orders.get("281474976710663")!.remaining, "10000000");
  state.apply(JSON.parse(balance(9, "50", "1")));
  state.apply(JSON.parse(balance(10, "49", "2")));
  assert.equal(state.balance!.available, "1");
  state.apply(JSON.parse(`{"event_type":"order","status":"canceled","order_id":"281474976710663","market_id":"${M}","account":"${ME}","side":"buy","price":410000,"original_size":"10000000","size_matched":"0","remaining":"0","kind":"gtc","deadline":"0","required":"0","cause":"user_canceled","timestamp":"1","incarnation":"41","event_seq":"11"}`));
  assert.equal(state.orders.size, 0);
  assert.equal(state.locks.has(M), false);
});

test("position events record settlement and payout", () => {
  const state = AccountState.fromSnapshot(snapshot(ME, "6"));
  state.apply(JSON.parse(`{"event_type":"position","status":"settled","market_id":"${M}","account":"${ME}","payout":1000000,"timestamp":"1","incarnation":"41","event_seq":"7"}`));
  state.apply(JSON.parse(`{"event_type":"position","status":"redeemed","market_id":"${M}","account":"${ME}","amount":"5000000","timestamp":"1","incarnation":"41","event_seq":"8"}`));
  assert.deepEqual(state.settlements.get(M), { payout: 1000000, redeemed: "5000000" });
});

test("the subscription request never carries the secret", () => {
  const { stream, sockets } = setup();
  stream.start();
  sockets[0]!.open();
  assert.ok(sockets[0]!.sent.every((m) => !m.includes(HMAC_SECRET)));
});
