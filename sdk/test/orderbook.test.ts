import assert from "node:assert/strict";
import { test } from "node:test";
import { OrderBook } from "../src/orderbook.ts";

const MARKET = "0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065";

function docBook() {
  const book = new OrderBook(MARKET);
  book.replace({
    bids: [{ price: 410000, size: "1800000000", orders: 3 }, { price: 400000, size: "2500000000", orders: 5 }],
    asks: [{ price: 420000, size: "1200500000", orders: 2 }, { price: 430000, size: "3000000000", orders: 4 }],
    last_trade_price: 410000,
    epoch: "4",
    update_seq: "30478",
  });
  return book;
}

test("a book message replaces the whole book; best prices come from the levels", () => {
  const book = docBook();
  assert.equal(book.bestBid(), 410000);
  assert.equal(book.bestAsk(), 420000);
  assert.deepEqual(book.levels("bids").map((l) => l.price), [410000, 400000]);
  assert.deepEqual(book.levels("asks", 1).map((l) => l.price), [420000]);
  book.replace({ bids: [], asks: [{ price: 500000, size: "5000000", orders: 1 }], last_trade_price: null });
  assert.equal(book.bestBid(), null);
  assert.equal(book.bestAsk(), 500000);
  assert.equal(book.lastTradePrice, 410000, "a null last price keeps the one known");
});

test("websocket-market-data.md price_change: levels are set to the new size, not adjusted", () => {
  const book = docBook();
  book.apply([
    { price: 410000, side: "buy", size: "1500000000", orders: 2 },
    { price: 420000, side: "sell", size: "0", orders: 0 },
  ], { epoch: "4", update_seq: "30479" });
  assert.equal(book.bestBid(), 410000);
  assert.equal(book.levels("bids")[0]!.size, 1_500_000_000n);
  assert.equal(book.bestAsk(), 430000);
  assert.equal(book.updateSeq, "30479");
});

test("a new level is inserted in price order", () => {
  const book = docBook();
  book.apply([{ price: 415000, side: "buy", size: "5000000", orders: 1 }]);
  assert.deepEqual(book.levels("bids").map((l) => l.price), [415000, 410000, 400000]);
  assert.equal(book.isCrossed(), false);
  book.apply([{ price: 425000, side: "buy", size: "5000000", orders: 1 }]);
  assert.equal(book.isCrossed(), true);
});

test("depthTo sums what a taker could reach up to a limit", () => {
  const book = docBook();
  assert.equal(book.depthTo("buy", 420000), 1_200_500_000n);
  assert.equal(book.depthTo("buy", 430000), 4_200_500_000n);
  assert.equal(book.depthTo("sell", 405000), 1_800_000_000n);
  assert.equal(book.depthTo("sell", 500000), 0n);
});

test("toJSON keeps sizes as quoted strings", () => {
  const json = docBook().toJSON();
  assert.equal(json.bids[0]!.size, "1800000000");
  assert.equal(json.market_id, MARKET);
});
