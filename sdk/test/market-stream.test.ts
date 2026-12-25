import assert from "node:assert/strict";
import { test } from "node:test";
import { MarketStream } from "../src/market-stream.ts";
import { ManualScheduler, flush, socketFactory } from "./fake-ws.ts";

const M = "0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065";
const M2 = `0x${"ab".repeat(32)}`;

// The three messages of the websocket-market-data.md walkthrough.
const CARD = `{"event_type":"market_status","market_id":"${M}","state":"open","market_slug":"btc-2m-2026-12-22-20-24","shard":20,"tags":[],"event":null,"trading_mode":"normal","opened_at_ms":"1788646200000","closes_at_ms":"1788649800000","tick_size":10000,"fee_rate_bps":350,"fee_exponent":1,"taker_delay_ms":80,"timestamp":"1788646262196","epoch":"4","update_seq":"30478","seq":"1"}`;
const BOOK = `{"event_type":"book","market_id":"${M}","bids":[{"price":450000,"size":"1800000000","orders":6},{"price":440000,"size":"3100500000","orders":9}],"asks":[{"price":460000,"size":"300000000","orders":2},{"price":470000,"size":"1200500000","orders":4}],"last_trade_price":460000,"timestamp":"1788646262196","epoch":"4","update_seq":"30478","seq":"2"}`;
const CHANGE = `{"event_type":"price_change","market_id":"${M}","price_changes":[{"side":"buy","price":450000,"size":"2000000000","orders":7}],"best_bid":450000,"best_ask":460000,"timestamp":"1788646262206","epoch":"4","update_seq":"30479","seq":"3"}`;
const take = (seq: number) =>
  `{"event_type":"price_change","market_id":"${M}","price_changes":[{"side":"sell","price":460000,"size":"0","orders":0},{"side":"sell","price":470000,"size":"1150500000","orders":4}],"best_bid":450000,"best_ask":470000,"timestamp":"1788646262704","epoch":"4","update_seq":"30548","seq":"${seq}"}`;

function setup(options: ConstructorParameters<typeof MarketStream>[0] = {}) {
  const { factory, sockets } = socketFactory();
  const scheduler = new ManualScheduler();
  const stream = new MarketStream({ webSocket: factory, scheduler, random: () => 0.5, ...options });
  return { stream, sockets, scheduler };
}

test("subscribes on open with the exact documented text and builds the book from the walkthrough", () => {
  const { stream, sockets } = setup();
  stream.subscribe([M]);
  stream.start();
  const ws = sockets[0]!;
  assert.equal(ws.url, "wss://feed.tiny.xyz/v1/ws/market");
  ws.open();
  assert.deepEqual(ws.sent, [`{"type":"market","market_ids":["${M}"]}`]);
  const cards: string[] = [];
  stream.on("card", (card, type) => cards.push(`${type}:${card.state}`));
  ws.receive(CARD);
  ws.receive(BOOK);
  ws.receive(CHANGE);
  assert.deepEqual(cards, ["market_status:open"]);
  assert.ok(stream.isReady(M));
  const book = stream.books.get(M)!;
  assert.equal(book.levels("bids")[0]!.size, 2_000_000_000n);
  ws.receive(take(4));
  assert.equal(book.bestAsk(), 470000);
  assert.equal(book.levels("asks")[0]!.size, 1_150_500_000n);
  assert.equal(stream.cards.get(M)!.fee_rate_bps, 350);
});

test("a skipped seq resubscribes every market and holds changes until the fresh book", () => {
  const { stream, sockets } = setup();
  stream.subscribe([M]);
  stream.start();
  const ws = sockets[0]!;
  ws.open();
  ws.receive(CARD);
  ws.receive(BOOK);
  const gaps: string[] = [];
  stream.on("gap", (g) => gaps.push(`${g.expected}->${g.got}`));
  ws.receive(take(66)); // seq 3 to 65 lost
  assert.deepEqual(gaps, ["3->66"]);
  assert.equal(ws.sent.at(-1), `{"operation":"subscribe","market_ids":["${M}"]}`);
  assert.equal(stream.isReady(M), false);
  // changes before the fresh book are ignored
  ws.receive(CHANGE.replace('"seq":"3"', '"seq":"67"'));
  assert.equal(stream.books.get(M)!.levels("bids")[0]!.size, 1_800_000_000n);
  ws.receive(CARD.replace('"seq":"1"', '"seq":"68"'));
  ws.receive(BOOK.replace('"seq":"2"', '"seq":"69"'));
  assert.ok(stream.isReady(M));
  ws.receive(CHANGE.replace('"seq":"3"', '"seq":"70"'));
  assert.equal(stream.books.get(M)!.levels("bids")[0]!.size, 2_000_000_000n);
  assert.equal(gaps.length, 1);
});

test("a price_change whose best prices disagree with the local book triggers a resubscribe", () => {
  const { stream, sockets } = setup();
  stream.subscribe([M]);
  stream.start();
  const ws = sockets[0]!;
  ws.open();
  ws.receive(CARD);
  ws.receive(BOOK);
  const desyncs: string[] = [];
  stream.on("desync", (id) => desyncs.push(id));
  ws.receive(CHANGE.replace('"best_ask":460000', '"best_ask":480000'));
  assert.deepEqual(desyncs, [M]);
  assert.equal(stream.isReady(M), false);
  assert.equal(ws.sent.at(-1), `{"operation":"subscribe","market_ids":["${M}"]}`);
});

test("trades are de-duplicated by market, book_seq and fill_index", () => {
  const { stream, sockets } = setup();
  stream.subscribe([M]);
  stream.start();
  const ws = sockets[0]!;
  ws.open();
  const trades: string[] = [];
  stream.on("trade", (t) => trades.push(`${t.book_seq}/${t.fill_index}`));
  const trade = (seq: number, fill: number) =>
    `{"event_type":"last_trade_price","market_id":"${M}","price":460000,"size":"300000000","side":"buy","book_seq":"88123","fill_index":${fill},"timestamp":"1788646262704","seq":"${seq}"}`;
  ws.receive(trade(1, 0));
  ws.receive(trade(2, 1));
  ws.receive(trade(3, 0));
  assert.deepEqual(trades, ["88123/0", "88123/1"]);
});

test("cards keep known values where a later card says null", () => {
  const { stream, sockets } = setup();
  stream.subscribe([M]);
  stream.start();
  const ws = sockets[0]!;
  ws.open();
  ws.receive(CARD.replace('"event":null', '"event":{"id":"e1","slug":"btc"}'));
  ws.receive(CARD.replace('"seq":"1"', '"seq":"2"').replace('"tick_size":10000', '"tick_size":null'));
  const card = stream.cards.get(M)!;
  assert.equal(card.tick_size, 10000);
  assert.equal(card.event, null, "event null means 'no event'");
});

test("reconnects with backoff after a drop and subscribes again; 1008 is fatal", async () => {
  const { stream, sockets, scheduler } = setup();
  stream.subscribe([M]);
  stream.start();
  sockets[0]!.open();
  sockets[0]!.receive(CARD);
  sockets[0]!.receive(BOOK);
  const closes: string[] = [];
  stream.on("close", (c) => closes.push(`${c.code}:${c.willReconnect}`));
  sockets[0]!.serverClose(1006);
  assert.equal(stream.isReady(M), false);
  await scheduler.advance(999);
  assert.equal(sockets.length, 1);
  await scheduler.advance(1);
  assert.equal(sockets.length, 2);
  sockets[1]!.open();
  assert.deepEqual(sockets[1]!.sent, [`{"type":"market","market_ids":["${M}"]}`]);
  // seq restarts per connection
  sockets[1]!.receive(CARD);
  sockets[1]!.receive(BOOK);
  assert.ok(stream.isReady(M));
  sockets[1]!.serverClose(1008, "invalid_subscription");
  await scheduler.advance(60_000);
  assert.equal(sockets.length, 2);
  assert.deepEqual(closes, ["1006:true", "1008:false"]);
});

test("a 1008 unknown_market close still reconnects (the other markets stay wanted)", async () => {
  const { stream, sockets, scheduler } = setup();
  stream.subscribe([M]);
  stream.start();
  sockets[0]!.open();
  sockets[0]!.serverClose(1008, "unknown_market");
  await scheduler.advance(2_000);
  assert.equal(sockets.length, 2);
});

test("stop closes quietly and never reconnects", async () => {
  const { stream, sockets, scheduler } = setup();
  stream.start();
  sockets[0]!.open();
  stream.stop();
  assert.equal(sockets[0]!.closedWith, 1000);
  await scheduler.advance(60_000);
  assert.equal(sockets.length, 1);
});

test("limits: 24 markets per connection, lowercase ids, each once", () => {
  const { stream } = setup();
  const ids = Array.from({ length: 24 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}`);
  stream.subscribe(ids);
  assert.throws(() => stream.subscribe([M]), /24/);
  const { stream: other } = setup();
  assert.throws(() => other.subscribe(["0x12"]), /market_id/);
  assert.throws(() => other.subscribe([M, M]), /once/);
  other.subscribe([M.toUpperCase().replace("0X", "0x")]);
  assert.deepEqual(other.markets, [M]);
});

test("initial_book false: the subscribe says so last, and books load over REST", async () => {
  const fetched: string[] = [];
  const { stream, sockets } = setup({
    initialBook: false,
    fetchBook: async (id) => {
      fetched.push(id);
      return JSON.parse(BOOK);
    },
  });
  stream.subscribe([M, M2]);
  stream.start();
  sockets[0]!.open();
  assert.equal(sockets[0]!.sent[0], `{"type":"market","market_ids":["${M}","${M2}"],"initial_book":false}`);
  sockets[0]!.receive(CARD);
  await flush();
  assert.deepEqual(fetched, [M]);
  assert.ok(stream.isReady(M));
  assert.equal(stream.books.get(M)!.bestBid(), 450000);
});

test("subscribeMessage builds both documented forms", () => {
  assert.equal(MarketStream.subscribeMessage([M], true), `{"type":"market","market_ids":["${M}"]}`);
  assert.equal(MarketStream.subscribeMessage([M], false, "operation"), `{"operation":"subscribe","market_ids":["${M}"],"initial_book":false}`);
});

test("PONG and non-JSON text do not break the stream", () => {
  const { stream, sockets } = setup();
  const errors: string[] = [];
  stream.on("error", (e) => errors.push(e.message));
  stream.start();
  sockets[0]!.open();
  sockets[0]!.receive("PONG");
  sockets[0]!.receive("not json");
  assert.equal(errors.length, 1);
});
