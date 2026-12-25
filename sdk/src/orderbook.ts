/** A local aggregated order book for one market (`websocket-market-data.md#keep-a-local-order-book`). */

import type { BookLevel } from "./types.ts";

export interface Level {
  price: number;
  size: bigint;
  orders: number;
}

export interface PriceChange {
  side: "buy" | "sell";
  price: number;
  size: string;
  orders: number;
}

export class OrderBook {
  readonly marketId: string;
  readonly bids = new Map<number, Level>();
  readonly asks = new Map<number, Level>();
  lastTradePrice: number | null = null;
  epoch: string | null = null;
  updateSeq: string | null = null;

  constructor(marketId: string) {
    this.marketId = marketId;
  }

  /** Replaces the whole book with a `book` message (or a REST book page). */
  replace(book: { bids: BookLevel[]; asks: BookLevel[]; last_trade_price: number | null; epoch?: string | null; update_seq?: string | null }): void {
    this.bids.clear();
    this.asks.clear();
    for (const level of book.bids) this.bids.set(level.price, { price: level.price, size: BigInt(level.size), orders: level.orders });
    for (const level of book.asks) this.asks.set(level.price, { price: level.price, size: BigInt(level.size), orders: level.orders });
    // null means "not known": keep a price you already have.
    if (book.last_trade_price !== null) this.lastTradePrice = book.last_trade_price;
    this.epoch = book.epoch ?? null;
    this.updateSeq = book.update_seq ?? null;
  }

  /**
   * Applies one `price_change`. An entry carries the whole new size of its level,
   * so a repeated message changes nothing. Size "0" removes the level.
   */
  apply(changes: readonly PriceChange[], coords?: { epoch?: string | null; update_seq?: string | null }): void {
    for (const change of changes) {
      const side = change.side === "buy" ? this.bids : this.asks;
      const size = BigInt(change.size);
      if (size === 0n) side.delete(change.price);
      else side.set(change.price, { price: change.price, size, orders: change.orders });
    }
    if (coords?.epoch !== undefined) this.epoch = coords.epoch;
    if (coords?.update_seq !== undefined) this.updateSeq = coords.update_seq;
  }

  bestBid(): number | null {
    let best: number | null = null;
    for (const price of this.bids.keys()) if (best === null || price > best) best = price;
    return best;
  }

  bestAsk(): number | null {
    let best: number | null = null;
    for (const price of this.asks.keys()) if (best === null || price < best) best = price;
    return best;
  }

  /** True while the best bid sits at or above the best ask (a mid-update moment: do not trade on it). */
  isCrossed(): boolean {
    const bid = this.bestBid();
    const ask = this.bestAsk();
    return bid !== null && ask !== null && bid >= ask;
  }

  /** Levels best first. */
  levels(side: "bids" | "asks", depth = Infinity): Level[] {
    const list = [...(side === "bids" ? this.bids : this.asks).values()];
    list.sort((a, b) => (side === "bids" ? b.price - a.price : a.price - b.price));
    return list.slice(0, depth);
  }

  /** Total micro-shares available at or better than `limit` on the side a taker would hit. */
  depthTo(takerSide: "buy" | "sell", limit: number): bigint {
    let total = 0n;
    if (takerSide === "buy") {
      for (const level of this.asks.values()) if (level.price <= limit) total += level.size;
    } else {
      for (const level of this.bids.values()) if (level.price >= limit) total += level.size;
    }
    return total;
  }

  toJSON() {
    const out = (levels: Level[]) => levels.map((l) => ({ price: l.price, size: l.size.toString(), orders: l.orders }));
    return {
      market_id: this.marketId,
      bids: out(this.levels("bids")),
      asks: out(this.levels("asks")),
      last_trade_price: this.lastTradePrice,
      epoch: this.epoch,
      update_seq: this.updateSeq,
    };
  }
}
