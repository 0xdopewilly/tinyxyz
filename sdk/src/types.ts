/** Response and event shapes, from the OpenAPI and AsyncAPI specs. Large integers are quoted strings. */

import type { Kind, Side } from "./units.ts";

// ------------------------------------------------------------------ catalog

export type MarketStatus =
  | "MARKET_STATUS_APPROVED"
  | "MARKET_STATUS_TRADING"
  | "MARKET_STATUS_CLOSED"
  | "MARKET_STATUS_SETTLED"
  | "MARKET_STATUS_CANCELLED";

/** A catalog market. Fields at their default value are left out by the catalog, so most are optional. */
export interface CatalogMarket {
  id: number;
  questionId?: number;
  slug?: string;
  title?: string;
  rules?: string;
  status?: MarketStatus;
  onchainMarketId?: string;
  plannedTradingStart?: string;
  plannedTradingEnd?: string;
  exchangeOpenedAt?: string;
  exchangeClosedAt?: string;
  exchangeSettledAt?: string;
  yesLabel?: string;
  noLabel?: string;
  tags?: string[];
  payout?: number;
  feeTerms?: { feeCategory?: string; takerFeeBps?: number; [key: string]: unknown };
  openPrice?: CapturedPrice;
  closePrice?: CapturedPrice;
  [key: string]: unknown;
}

export interface CapturedPrice {
  value?: string;
  mantissa?: string;
  exponent?: number;
  priceAt?: string;
  feedUpdatedAt?: string;
  capturedAt?: string;
}

export interface ListMarketsResponse {
  /** Absent (not empty) when nothing matches: the catalog omits empty lists. */
  markets?: CatalogMarket[];
  nextCursor?: string;
}

export interface CatalogQuery {
  status?: MarketStatus | MarketStatus[];
  tags?: string | string[];
  questionId?: number;
  seriesId?: number;
  ids?: number[];
  onchainMarketId?: string;
  includeArchived?: boolean;
  plannedTradingStartFrom?: string;
  plannedTradingStartTo?: string;
  plannedTradingEndFrom?: string;
  plannedTradingEndTo?: string;
  pageSize?: number;
  cursor?: string;
}

// ------------------------------------------------------------------ market data

export interface BookLevel {
  /** ppm */
  price: number;
  /** micro-shares, quoted */
  size: string;
  orders: number;
}

export interface Book {
  market_id: string;
  bids: BookLevel[];
  asks: BookLevel[];
  last_trade_price: number | null;
  timestamp: string;
  epoch: string | null;
  update_seq: string | null;
}

export interface BooksPage {
  data: Book[];
  unproven: string[];
}

export interface TopEntry {
  market_id: string;
  best_bid: number | null;
  best_ask: number | null;
  mid: number | null;
  spread: number | null;
  last_trade_price: number | null;
  epoch: string | null;
  update_seq: string | null;
}

export interface TopPage {
  data: TopEntry[];
  unproven: string[];
  timestamp: string;
}

export type MarketState = "created" | "open" | "closed" | "redeeming";
export type TradingMode = "normal" | "post_only" | "cancel_only";

/** A market's card: the same on REST `/v1/markets` and the market channel. */
export interface MarketCard {
  market_id: string;
  state: MarketState;
  market_slug: string | null;
  shard: number | null;
  tags: { id: number; slug: string }[];
  event: { id: number; slug: string } | null;
  trading_mode: TradingMode | null;
  opened_at_ms: string | null;
  closes_at_ms: string | null;
  tick_size: number | null;
  fee_rate_bps: number;
  fee_exponent: number;
  taker_delay_ms: number | null;
  epoch: string | null;
  update_seq: string | null;
}

export interface MarketsPage {
  data: MarketCard[];
  unproven: string[];
  timestamp: string;
}

// ------------------------------------------------------------------ trading

export interface Frame<T extends string, B> {
  type: T;
  ts_ms: string;
  body: B;
}

export type VenueMode = "open" | "post_only" | "paused" | "halted";
export type VenueStatusFrame = Frame<"venue_status", { mode: VenueMode }>;
export type VenueTimeFrame = Frame<"venue_time", { unix_ms: string }>;
export type OrderSubmittedFrame = Frame<
  "order_submitted",
  { account: string; salt: string; market_id: string; order_id: string; balance_seq: string }
>;
export interface BatchMemberResult {
  salt: string;
  order_id?: string;
  reason?: string;
  mark?: string;
}
export type OrderBatchResultFrame = Frame<"order_batch_result", { account: string; results: BatchMemberResult[] }>;
export type CancelAcceptedFrame = Frame<"cancel_accepted", { account: string; swept: number }>;
export type HeartbeatOkFrame = Frame<"heartbeat_ok", { account: string; window_ms: number }>;
export type ApiKeysFrame = Frame<"api_keys", { account: string; apiKeys: string[] }>;

// ------------------------------------------------------------------ account

export interface Anchor {
  incarnation: string;
  event_seq: string;
}

export interface OrderRow {
  order_id: string;
  salt: string;
  market_id: string;
  side: Side;
  kind: Extract<Kind, "gtc" | "gtd" | "post_only">;
  reduce_only: boolean;
  price: number;
  amount: string;
  remaining: string;
  deadline: string;
}

export interface OrdersPage {
  anchor: Anchor;
  limit: number;
  next_cursor: string | null;
  count: number;
  orders: OrderRow[];
}

export interface OrderPage {
  anchor: Anchor;
  order: OrderRow;
}

export interface BalanceFigures {
  balance_seq: string;
  available: string;
  locked: string;
  unverified: string;
  withdrawable: string;
  withdrawing: string;
}

export interface BalancePage extends BalanceFigures {
  anchor: Anchor;
}

export interface PublicBalance {
  account: string;
  /** available + locked + withdrawing, micro-dollars */
  balance: string;
}

export interface SubWalletRow extends BalanceFigures {
  sub_account: string;
  wallet: string;
}

export interface SubWalletsPage {
  anchor: Anchor;
  parent: string | null;
  sub_wallets: SubWalletRow[];
}

export type SnapshotLine =
  | Frame<"snapshot_begin", Record<string, never>>
  | Frame<"snapshot_order", OrderRow & { account: string }>
  | Frame<"snapshot_lock", { account: string; market_id: string; required: string }>
  | Frame<"snapshot_uncleared", { account: string; market_id: string; side: Side; qty: string }>
  | Frame<"snapshot_balance", BalanceFigures & { account: string }>
  | Frame<"snapshot_sub_wallet", BalanceFigures & { account: string; sub_account: string; wallet: string }>
  | Frame<
      "snapshot_end",
      {
        account: string;
        parent: string | null;
        orders: number;
        locks: number;
        uncleared: number;
        balances: number;
        sub_wallets: number;
        incarnation: string;
        event_seq: string;
      }
    >;

// ------------------------------------------------------------------ user channel events

interface EventTail {
  timestamp: string;
  incarnation: string;
  event_seq: string;
}

export interface OrderEvent extends EventTail {
  event_type: "order";
  status: "placed" | "reduced" | "canceled" | "rejected" | "cancel_rejected";
  order_id: string;
  market_id: string;
  account: string;
  side?: Side;
  price?: number;
  original_size?: string;
  size_matched?: string;
  remaining?: string;
  kind?: Kind;
  deadline?: string;
  reduce_only?: boolean;
  required?: string;
  salt?: string;
  book_seq?: string;
  cause?: string;
  reason?: string;
}

export interface TradeEvent extends EventTail {
  event_type: "trade";
  status: "matched" | "cleared" | "voided" | "failed";
  id: string;
  market_id: string;
  order_id: string;
  account: string;
  side: Side;
  size: string;
  price: number;
  trader_side: "taker" | "maker";
  match_time: string;
  remaining?: string;
  uncleared_qty?: string;
  required?: string;
  fee?: string;
  position?: string;
  proceeds?: string;
  price_improvement?: string;
  fee_refund?: string;
  collateral_released?: string;
  salt?: string;
  book_seq: string;
  fill_index: number;
  fault?: string;
}

export interface BalanceEvent extends EventTail, BalanceFigures {
  event_type: "balance";
  account: string;
}

export interface GenericEvent extends EventTail {
  event_type: "transfer" | "position" | "market_state" | "balance_correction" | "sub_wallet_bound" | "event_tail";
  account: string;
  [key: string]: unknown;
}

export type UserEvent = OrderEvent | TradeEvent | BalanceEvent | GenericEvent;
