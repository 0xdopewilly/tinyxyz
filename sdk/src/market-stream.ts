/**
 * The public market channel, `wss://feed.tiny.xyz/v1/ws/market`, with correct
 * local books (`websocket-market-data.md`):
 *
 * - a `book` replaces the market's book; a `price_change` sets each level to its new state;
 * - messages are processed in `seq` order; when `seq` skips, every held market is
 *   subscribed again and its books wait for the fresh `book`;
 * - cards replace the stored card, keeping known values where a `null` means "not known yet";
 * - trades are de-duplicated by (market_id, book_seq, fill_index).
 */

import { OrderBook, type PriceChange } from "./orderbook.ts";
import type { Book, MarketCard } from "./types.ts";
import {
  BoundedSet,
  Emitter,
  OPEN,
  type Scheduler,
  type WebSocketFactory,
  type WebSocketLike,
  dataToText,
  defaultWebSocketFactory,
  realScheduler,
  reconnectDelay,
} from "./ws.ts";

export const MARKET_WS_URL = "wss://feed.tiny.xyz/v1/ws/market";
export const MAX_MARKETS_PER_CONNECTION = 24;

const MARKET_ID = /^0x[0-9a-f]{64}$/;

export interface Trade {
  market_id: string;
  price: number;
  size: string;
  side: "buy" | "sell";
  book_seq: string;
  fill_index: number;
  timestamp: string;
}

export type CardEventType = "market_status" | "new_market" | "tick_size_change" | "market_resolved";

export interface MarketStreamEvents {
  open: () => void;
  /** A book changed (after a whole `book` or `price_change` message). */
  book: (marketId: string, book: OrderBook) => void;
  card: (card: MarketCard & { payout?: number; old_tick_size?: number }, eventType: CardEventType) => void;
  trade: (trade: Trade) => void;
  /** `seq` skipped: the stream resubscribed. */
  gap: (info: { expected: string; got: string }) => void;
  /** A price_change's best prices disagreed with the local book: the market was resubscribed. */
  desync: (marketId: string) => void;
  close: (info: { code: number; reason: string; willReconnect: boolean }) => void;
  error: (error: Error) => void;
  /** Every parsed server message, for logging. */
  message: (message: Record<string, unknown>) => void;
}

export interface MarketStreamOptions {
  url?: string;
  webSocket?: WebSocketFactory;
  /** Ask for each market's book on subscribe (default true). With false, pass `fetchBook`. */
  initialBook?: boolean;
  /** Used to load a book over REST when `initialBook` is false and a card arrives. */
  fetchBook?: (marketId: string) => Promise<Book>;
  reconnect?: boolean;
  scheduler?: Scheduler;
  random?: () => number;
  /** Send a text PING this often (0 = never; the server pings and the platform answers). */
  pingIntervalMs?: number;
}

/** Keys whose `null` means "none", not "not known yet". */
const NULL_MEANS_NONE = new Set(["closes_at_ms", "market_slug", "event"]);

export class MarketStream extends Emitter<MarketStreamEvents> {
  readonly books = new Map<string, OrderBook>();
  readonly cards = new Map<string, MarketCard & { payout?: number }>();
  readonly #ready = new Map<string, boolean>();
  readonly #markets = new Set<string>();
  readonly #url: string;
  readonly #factory: WebSocketFactory;
  readonly #initialBook: boolean;
  readonly #fetchBook: ((marketId: string) => Promise<Book>) | undefined;
  readonly #reconnect: boolean;
  readonly #scheduler: Scheduler;
  readonly #random: () => number;
  readonly #pingIntervalMs: number;
  readonly #trades = new BoundedSet<string>(20_000);
  readonly #lastDesync = new Map<string, number>();
  readonly #pendingResync = new Set<string>();
  #ws: WebSocketLike | null = null;
  #lastSeq = 0n;
  #attempt = 0;
  #stopped = true;
  #lifecycle = false;
  #reconnectTimer: unknown = null;
  #pingTimer: unknown = null;

  constructor(options: MarketStreamOptions = {}) {
    super();
    this.#url = options.url ?? MARKET_WS_URL;
    this.#factory = options.webSocket ?? defaultWebSocketFactory();
    this.#initialBook = options.initialBook ?? true;
    this.#fetchBook = options.fetchBook;
    this.#reconnect = options.reconnect ?? true;
    this.#scheduler = options.scheduler ?? realScheduler;
    this.#random = options.random ?? Math.random;
    this.#pingIntervalMs = options.pingIntervalMs ?? 0;
  }

  /** The markets this stream holds. */
  get markets(): string[] {
    return [...this.#markets];
  }

  /** True once the market's book reflects a fresh `book` and every change since. */
  isReady(marketId: string): boolean {
    return this.#ready.get(marketId) === true;
  }

  get connected(): boolean {
    return this.#ws?.readyState === OPEN;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#reconnectTimer) this.#scheduler.clearTimeout(this.#reconnectTimer);
    if (this.#pingTimer) this.#scheduler.clearTimeout(this.#pingTimer);
    this.#reconnectTimer = this.#pingTimer = null;
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
    }
  }

  /** Adds markets (up to 24 per connection). Subscribing again to a held market resends its card and book. */
  subscribe(marketIds: readonly string[]): void {
    const ids = marketIds.map((id) => id.toLowerCase());
    for (const id of ids) if (!MARKET_ID.test(id)) throw new RangeError(`bad market_id: ${id}`);
    if (new Set(ids).size !== ids.length) throw new RangeError("name each market once");
    const total = new Set([...this.#markets, ...ids]).size;
    if (total > MAX_MARKETS_PER_CONNECTION) throw new RangeError(`a connection holds at most ${MAX_MARKETS_PER_CONNECTION} markets; open another stream`);
    for (const id of ids) {
      this.#markets.add(id);
      this.#ready.set(id, false);
      if (!this.books.has(id)) this.books.set(id, new OrderBook(id));
    }
    if (ids.length) this.#send(MarketStream.subscribeMessage(ids, this.#initialBook, "operation"));
  }

  unsubscribe(marketIds: readonly string[]): void {
    const ids = marketIds.map((id) => id.toLowerCase());
    for (const id of ids) {
      this.#markets.delete(id);
      this.#ready.delete(id);
    }
    if (ids.length) this.#send(`{"operation":"unsubscribe","market_ids":[${ids.map((id) => `"${id}"`).join(",")}]}`);
  }

  /** Joins (or leaves) the lifecycle channel, which hears every market's cards including `new_market`. */
  lifecycle(join = true): void {
    this.#lifecycle = join;
    this.#send(join ? `{"type":"lifecycle"}` : `{"type":"lifecycle","operation":"unsubscribe"}`);
  }

  /** The exact subscribe text: keys in order, no spaces, `initial_book` last and only when false. */
  static subscribeMessage(ids: readonly string[], initialBook: boolean, form: "type" | "operation" = "type"): string {
    const head = form === "type" ? `"type":"market"` : `"operation":"subscribe"`;
    return `{${head},"market_ids":[${ids.map((id) => `"${id}"`).join(",")}]${initialBook ? "" : `,"initial_book":false`}}`;
  }

  #send(text: string): void {
    if (this.#ws && this.#ws.readyState === OPEN) this.#ws.send(text);
  }

  #connect(): void {
    this.#lastSeq = 0n;
    for (const id of this.#markets) this.#ready.set(id, false);
    const ws = this.#factory(this.#url);
    this.#ws = ws;
    ws.onopen = () => {
      this.emit("open");
      if (this.#markets.size) ws.send(MarketStream.subscribeMessage([...this.#markets], this.#initialBook, "type"));
      if (this.#lifecycle) ws.send(`{"type":"lifecycle"}`);
      this.#schedulePing();
    };
    ws.onmessage = (event) => this.#onMessage(event.data);
    ws.onerror = () => {
      // the close event follows and carries the code
    };
    ws.onclose = (event) => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      if (this.#pingTimer) this.#scheduler.clearTimeout(this.#pingTimer);
      for (const id of this.#markets) this.#ready.set(id, false);
      const fatal = event.code === 1008 && event.reason !== "unknown_market";
      const willReconnect = !this.#stopped && this.#reconnect && !fatal;
      this.emit("close", { code: event.code, reason: event.reason, willReconnect });
      if (fatal) this.emit("error", new Error(`market channel refused the subscription: ${event.code} ${event.reason}`));
      if (willReconnect) {
        const wait = reconnectDelay(this.#attempt++, this.#random);
        this.#reconnectTimer = this.#scheduler.setTimeout(() => {
          this.#reconnectTimer = null;
          if (!this.#stopped) this.#connect();
        }, wait);
      }
    };
  }

  #schedulePing(): void {
    if (!this.#pingIntervalMs) return;
    this.#pingTimer = this.#scheduler.setTimeout(() => {
      this.#send("PING");
      this.#schedulePing();
    }, this.#pingIntervalMs);
  }

  /** Feeds one raw server message. Public for tests and custom transports. */
  handleMessage(data: unknown): void {
    this.#onMessage(data);
  }

  #onMessage(data: unknown): void {
    const text = dataToText(data);
    if (text === null || text === "PONG") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.emit("error", new Error("market channel sent a message that is not JSON"));
      return;
    }
    this.emit("message", msg);
    this.#attempt = 0;
    if (typeof msg.seq === "string") {
      const seq = BigInt(msg.seq);
      if (this.#lastSeq !== 0n && seq !== this.#lastSeq + 1n) {
        this.emit("gap", { expected: (this.#lastSeq + 1n).toString(), got: msg.seq });
        this.#lastSeq = seq;
        this.#resubscribeAll();
      } else {
        this.#lastSeq = seq;
      }
    }
    const marketId = msg.market_id as string;
    switch (msg.event_type) {
      case "book": {
        if (!this.#markets.has(marketId)) return;
        const book = this.books.get(marketId) ?? new OrderBook(marketId);
        this.books.set(marketId, book);
        book.replace(msg as unknown as Book);
        this.#ready.set(marketId, true);
        this.emit("book", marketId, book);
        return;
      }
      case "price_change": {
        const book = this.books.get(marketId);
        if (!book || !this.isReady(marketId)) return; // the next book replaces everything
        book.apply(msg.price_changes as PriceChange[], { epoch: msg.epoch as string, update_seq: msg.update_seq as string });
        if (book.bestBid() !== (msg.best_bid ?? null) || book.bestAsk() !== (msg.best_ask ?? null)) {
          this.#desync(marketId);
          return;
        }
        this.emit("book", marketId, book);
        return;
      }
      case "last_trade_price": {
        const key = `${marketId}:${msg.book_seq}:${msg.fill_index}`;
        if (this.#trades.has(key)) return;
        this.#trades.add(key);
        const book = this.books.get(marketId);
        if (book) book.lastTradePrice = msg.price as number;
        this.emit("trade", {
          market_id: marketId,
          price: msg.price as number,
          size: msg.size as string,
          side: msg.side as "buy" | "sell",
          book_seq: msg.book_seq as string,
          fill_index: msg.fill_index as number,
          timestamp: msg.timestamp as string,
        });
        return;
      }
      case "market_status":
      case "new_market":
      case "tick_size_change":
      case "market_resolved": {
        const card = this.#mergeCard(msg);
        this.emit("card", card, msg.event_type);
        // Without initial books, a resync only brings the card, so the book has to come from REST.
        if (!this.#initialBook && msg.event_type === "market_status" && this.#markets.has(marketId) && this.#fetchBook) {
          this.#ready.set(marketId, false);
          this.#fetchBook(marketId).then(
            (book) => {
              const local = this.books.get(marketId) ?? new OrderBook(marketId);
              this.books.set(marketId, local);
              local.replace(book);
              this.#ready.set(marketId, true);
              this.emit("book", marketId, local);
            },
            (error: Error) => this.emit("error", error),
          );
        }
        return;
      }
    }
  }

  #mergeCard(msg: Record<string, unknown>): MarketCard & { payout?: number } {
    const marketId = msg.market_id as string;
    const previous = this.cards.get(marketId) as Record<string, unknown> | undefined;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(msg)) {
      if (key === "event_type" || key === "seq" || key === "timestamp") continue;
      next[key] = value === null && !NULL_MEANS_NONE.has(key) && previous && previous[key] !== undefined ? previous[key] : value;
    }
    const card = next as unknown as MarketCard & { payout?: number };
    this.cards.set(marketId, card);
    return card;
  }

  #resubscribeAll(): void {
    for (const id of this.#markets) this.#ready.set(id, false);
    if (this.#markets.size) this.#send(MarketStream.subscribeMessage([...this.#markets], this.#initialBook, "operation"));
  }

  #desync(marketId: string): void {
    this.#ready.set(marketId, false);
    this.emit("desync", marketId);
    const now = this.#scheduler.now();
    const wait = 5_000 - (now - (this.#lastDesync.get(marketId) ?? -Infinity));
    const resubscribe = () => {
      this.#lastDesync.set(marketId, this.#scheduler.now());
      if (this.#markets.has(marketId)) this.#send(MarketStream.subscribeMessage([marketId], this.#initialBook, "operation"));
    };
    // At most one resubscribe per market every 5 s, so a persistent mismatch cannot loop.
    if (wait <= 0) resubscribe();
    else if (!this.#pendingResync.has(marketId)) {
      this.#pendingResync.add(marketId);
      this.#scheduler.setTimeout(() => {
        this.#pendingResync.delete(marketId);
        if (!this.#stopped) resubscribe();
      }, wait);
    }
  }
}
