/**
 * TinyClient: REST access to every Tiny host, request signing, order and cancel
 * signing, safe retries and the salt counter.
 */

import type { Hex } from "viem";
import { orderBatchBody, cancelAllBody, cancelMarketBody, cancelOrderBody, cancelOrdersBody, heartbeatBody, newOrderBody, setHeartbeatWindowBody } from "./bodies.ts";
import { type ApiCredentials, checkCredentials, credHeader } from "./cred.ts";
import {
  ConfigError,
  type Host,
  OrderRejectedError,
  OrderValidationError,
  OutcomeUnknownError,
  ProtocolError,
  RateLimitedError,
  TinyApiError,
  UnavailableError,
  errorFromResponse,
  redact,
} from "./errors.ts";
import { minimumSizeProblem } from "./fees.ts";
import { SaltCounter } from "./salt.ts";
import { type ParsedSnapshot, parseSnapshot } from "./snapshot.ts";
import { type CancelTerms, type OrderTerms, type SigningIdentity, type TypedDataSigner, signCancel, signOrder, signerFromPrivateKey } from "./signing.ts";
import type {
  ApiKeysFrame,
  BalancePage,
  Book,
  BooksPage,
  CancelAcceptedFrame,
  CatalogMarket,
  CatalogQuery,
  HeartbeatOkFrame,
  ListMarketsResponse,
  MarketCard,
  MarketsPage,
  OrderBatchResultFrame,
  OrderPage,
  OrderRow,
  OrderSubmittedFrame,
  OrdersPage,
  PublicBalance,
  SubWalletsPage,
  TopPage,
  VenueStatusFrame,
  VenueTimeFrame,
} from "./types.ts";
import { type Kind, type Side, amountProblem, priceProblem } from "./units.ts";

export const DEFAULT_BASE_URLS: Record<Host, string> = {
  trade: "https://trade.tiny.xyz",
  account: "https://account.tiny.xyz",
  feed: "https://feed.tiny.xyz",
  catalog: "https://api.tiny.xyz",
};

export interface RetryEvent {
  host: Host;
  method: string;
  path: string;
  attempt: number;
  waitMs: number;
  why: string;
}

export interface TinyClientOptions {
  /** Address, API key and secret. Needed for the trading and account hosts. */
  credentials?: ApiCredentials;
  /** The signer key (hex) or any EIP-712 signer. Needed to place or cancel. */
  signer?: TypedDataSigner | string;
  /** Your custody wallet address. Needed to place or cancel. */
  wallet?: string;
  fetch?: typeof fetch;
  baseUrls?: Partial<Record<Host, string>>;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default 4. */
  maxRetries?: number;
  /** Longest server-asked wait the client sleeps on by itself; longer waits throw. Default 5 s. */
  maxAutoWaitMs?: number;
  /** Local clock in ms. Default Date.now. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Supply your own counter to share it between clients or resume a count. */
  saltCounter?: SaltCounter;
  /** Raise the salt counter and re-sign once after `salt_too_old` on a first send. Default true. */
  autoRaiseSalt?: boolean;
  onRetry?: (event: RetryEvent) => void;
  userAgent?: string;
}

export interface OrderInput {
  marketId: string;
  /** The YES side. To buy NO at p, sell YES at 1,000,000 − p (see `yesOrderFromOutcome`). */
  side: Side;
  /** ppm on the market's grid. Ignored for `market`, which signs 999000 to buy and 1000 to sell. */
  price?: number;
  /** micro-shares */
  amount: bigint | string;
  kind?: Kind;
  reduceOnly?: boolean;
  /** unix seconds; the default follows the kind (0, or about 5 or 10 minutes out) */
  deadline?: bigint | string | number;
  /** An explicit salt. Normally left to the counter. */
  salt?: string;
  /** The market's tick_size, for an extra local check. */
  tickSize?: number | null;
  /** Skip the local minimum-size and deadline checks. */
  skipChecks?: boolean;
}

export interface PreparedOrder {
  terms: OrderTerms;
  body: string;
  salt: string;
  sig: Hex;
}

export type PlaceResult =
  | { status: "submitted"; orderId: string; balanceSeq: string; salt: string; body: string; attempts: number }
  /** A resend after an unknown outcome drew `salt_reused`: an earlier send was accepted. */
  | { status: "accepted_earlier"; salt: string; body: string; attempts: number };

export interface BatchResult {
  /** 202 if every order was accepted, 422 if at least one was refused. Accepted orders stay live either way. */
  httpStatus: number;
  results: { salt: string; orderId?: string; reason?: string; mark?: string; body: string }[];
  attempts: number;
}

interface SendOutcome {
  status: number;
  text: string;
  json: unknown;
  headers: Headers;
  attempts: number;
  /** True when an earlier attempt may have executed (no answer, timeout, 5xx). */
  uncertain: boolean;
}

const ORDER_PATH = "/v1/orders";
const MARKET_ID = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function backoffMs(attempt: number): number {
  return Math.min(8_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
}

function lowerHex(value: string, what: string, pattern: RegExp): string {
  const lower = value.toLowerCase();
  if (!pattern.test(lower)) throw new OrderValidationError(`${what} is malformed: ${value}`);
  return lower;
}

export class TinyClient {
  readonly baseUrls: Record<Host, string>;
  readonly salts: SaltCounter;
  #credentials: ApiCredentials | undefined;
  #signer: TypedDataSigner | undefined;
  #wallet: string | undefined;
  #fetch: typeof fetch;
  #timeoutMs: number;
  #maxRetries: number;
  #maxAutoWaitMs: number;
  #clock: () => number;
  #sleep: (ms: number) => Promise<void>;
  #offsetMs = 0;
  #clockSynced = false;
  #autoRaiseSalt: boolean;
  #onRetry: ((event: RetryEvent) => void) | undefined;
  #userAgent: string;
  #secrets: string[];

  constructor(options: TinyClientOptions = {}) {
    this.baseUrls = { ...DEFAULT_BASE_URLS, ...options.baseUrls };
    this.#credentials = options.credentials;
    if (this.#credentials) checkCredentials(this.#credentials);
    this.#signer = typeof options.signer === "string" ? signerFromPrivateKey(options.signer) : options.signer;
    this.#wallet = options.wallet?.toLowerCase();
    if (this.#wallet && !ADDRESS.test(this.#wallet)) throw new ConfigError("TINY_WALLET must be 0x and 40 hex digits");
    if (this.#signer && this.#credentials && this.#signer.address.toLowerCase() !== this.#credentials.address.toLowerCase()) {
      throw new ConfigError("The signer key does not belong to TINY_ADDRESS: the signer's address must equal your account address");
    }
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#maxRetries = options.maxRetries ?? 4;
    this.#maxAutoWaitMs = options.maxAutoWaitMs ?? 5_000;
    this.#clock = options.clock ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.salts = options.saltCounter ?? new SaltCounter(() => this.now());
    this.#autoRaiseSalt = options.autoRaiseSalt ?? true;
    this.#onRetry = options.onRetry;
    this.#userAgent = options.userAgent ?? "tinyxyz-sdk (unofficial)";
    this.#secrets = [options.credentials?.secret, options.credentials?.apiKey, typeof options.signer === "string" ? options.signer : undefined].filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    );
  }

  /** Builds a client from TINY_ADDRESS, TINY_API_KEY, TINY_SECRET, TINY_SIGNER_KEY and TINY_WALLET. Missing values leave that part off. */
  static fromEnv(env: Record<string, string | undefined> = process.env, options: TinyClientOptions = {}): TinyClient {
    const { TINY_ADDRESS, TINY_API_KEY, TINY_SECRET, TINY_SIGNER_KEY, TINY_WALLET } = env;
    const credentials = TINY_ADDRESS && TINY_API_KEY && TINY_SECRET ? { address: TINY_ADDRESS, apiKey: TINY_API_KEY, secret: TINY_SECRET } : undefined;
    try {
      return new TinyClient({ credentials, signer: TINY_SIGNER_KEY || undefined, wallet: TINY_WALLET || undefined, ...options });
    } catch (error) {
      throw new ConfigError(redact(String((error as Error).message), [TINY_SECRET, TINY_SIGNER_KEY, TINY_API_KEY]));
    }
  }

  /** The account address in lowercase, or undefined without credentials. */
  get address(): string | undefined {
    return this.#credentials?.address.toLowerCase();
  }

  get canSign(): boolean {
    return Boolean(this.#credentials && this.#signer && this.#wallet);
  }

  get canReadAccount(): boolean {
    return Boolean(this.#credentials);
  }

  /** Venue-corrected now, in ms. Call `syncClock()` once to correct it. */
  now(): number {
    return this.#clock() + this.#offsetMs;
  }

  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Reads the exchange clock and corrects the local one by the difference. */
  async syncClock(): Promise<{ offsetMs: number; rttMs: number }> {
    const before = this.#clock();
    const frame = await this.time();
    const after = this.#clock();
    const venue = Number(frame.body.unix_ms);
    this.#offsetMs = Math.round(venue - (before + after) / 2);
    this.#clockSynced = true;
    return { offsetMs: this.#offsetMs, rttMs: after - before };
  }

  // ================================================================ low-level HTTP

  #redact(text: string): string {
    return redact(text, this.#secrets);
  }

  #requireCreds(): ApiCredentials {
    if (!this.#credentials) throw new ConfigError("This call needs TINY_ADDRESS, TINY_API_KEY and TINY_SECRET");
    return this.#credentials;
  }

  #requireSigning(): { signer: TypedDataSigner; id: SigningIdentity; creds: ApiCredentials } {
    const creds = this.#requireCreds();
    if (!this.#signer) throw new ConfigError("Placing or cancelling needs TINY_SIGNER_KEY");
    if (!this.#wallet) throw new ConfigError("Placing or cancelling needs TINY_WALLET (your custody wallet)");
    return { signer: this.#signer, creds, id: { account: creds.address.toLowerCase() as Hex, wallet: this.#wallet as Hex } };
  }

  async #request(host: Host, method: string, path: string, body: string | undefined, signed: boolean): Promise<Response> {
    const headers: Record<string, string> = { "User-Agent": this.#userAgent, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (signed) headers["X-Tiny-Cred"] = credHeader(this.#requireCreds(), this.nowSeconds(), method, path, body ?? "");
    try {
      return await this.#fetch(`${this.baseUrls[host]}${path}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const err = new Error(this.#redact(`${method} ${host}${path.split("?")[0]}: ${(error as Error)?.message ?? error}`));
      (err as Error & { cause?: unknown }).cause = (error as Error)?.name;
      throw err;
    }
  }

  #notify(event: RetryEvent): void {
    try {
      this.#onRetry?.(event);
    } catch {
      // a logging hook must never break a request
    }
  }

  /** GET with retries on 429 and 503 (and network errors): reads are idempotent. */
  async #get<T>(host: Host, path: string, signed: boolean, parse: "json" | "text" = "json"): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let res: Response;
      try {
        res = await this.#request(host, "GET", path, undefined, signed);
      } catch (error) {
        lastError = error;
        if (attempt === this.#maxRetries) break;
        const waitMs = backoffMs(attempt);
        this.#notify({ host, method: "GET", path, attempt, waitMs, why: "no answer" });
        await this.#sleep(waitMs);
        continue;
      }
      const text = await res.text();
      if (res.ok) {
        if (parse === "text") return text as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new ProtocolError(`GET ${host}${path.split("?")[0]}: answer is not JSON`);
        }
      }
      const error = errorFromResponse(host, "GET", path.split("?")[0]!, res.status, res.headers, text);
      lastError = error;
      const retryable = error instanceof RateLimitedError || error instanceof UnavailableError;
      if (!retryable || attempt === this.#maxRetries) throw error;
      const waitMs = error.retryAfterMs ?? backoffMs(attempt);
      if (waitMs > this.#maxAutoWaitMs) throw error;
      this.#notify({ host, method: "GET", path, attempt, waitMs, why: error.reason });
      await this.#sleep(waitMs);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * POSTs one exact body to the trading host and retries per `orders.md`:
   * the same bytes under a fresh header after 429, 503, 5xx, a timeout or no answer.
   * `batch` treats a 503 as an unknown outcome, as the docs ask.
   */
  async #postTrade(path: string, body: string, kind: "order" | "batch" | "cancel" | "heartbeat"): Promise<SendOutcome> {
    let uncertain = false;
    let resyncedClock = false;
    let lastStatus: number | undefined;
    let lastDetail = "no answer";
    let lastError: TinyApiError | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      let res: Response;
      try {
        res = await this.#request("trade", "POST", path, body, true);
      } catch (error) {
        uncertain = true;
        lastStatus = undefined;
        lastDetail = (error as Error).message;
        if (attempt === this.#maxRetries) break;
        const waitMs = backoffMs(attempt);
        this.#notify({ host: "trade", method: "POST", path, attempt, waitMs, why: "no answer" });
        await this.#sleep(waitMs);
        continue;
      }
      const text = await res.text();
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      const status = res.status;
      lastStatus = status;
      if (status === 200 || status === 202) return { status, text, json, headers: res.headers, attempts: attempt + 1, uncertain };
      if (status === 422 && (json as { type?: string } | undefined)?.type === "order_batch_result") {
        return { status, text, json, headers: res.headers, attempts: attempt + 1, uncertain };
      }
      const error = errorFromResponse("trade", "POST", path, status, res.headers, text);
      if (status === 401 && error.reason === "stale_timestamp" && !resyncedClock) {
        resyncedClock = true;
        await this.syncClock();
        this.#notify({ host: "trade", method: "POST", path, attempt, waitMs: 0, why: "stale_timestamp: clock resynced" });
        continue;
      }
      lastError = error;
      if (status === 429) {
        if (attempt === this.#maxRetries) break;
        const waitMs = error.retryAfterMs ?? backoffMs(attempt);
        if (waitMs > this.#maxAutoWaitMs) throw Object.assign(error, { uncertain });
        this.#notify({ host: "trade", method: "POST", path, attempt, waitMs, why: "rate_limited" });
        await this.#sleep(waitMs);
        lastDetail = "rate_limited";
        continue;
      }
      if (status >= 500) {
        if (status !== 503 || kind === "batch") uncertain = true;
        lastDetail = `${status}`;
        if (attempt === this.#maxRetries) break;
        const waitMs = Math.max(error.retryAfterMs ?? 0, backoffMs(attempt));
        this.#notify({ host: "trade", method: "POST", path, attempt, waitMs, why: `${status}` });
        await this.#sleep(waitMs);
        continue;
      }
      throw Object.assign(error, { uncertain });
    }
    if (uncertain) throw new OutcomeUnknownError("POST", path, body, lastStatus, lastDetail);
    throw lastError ?? new TinyApiError({ host: "trade", method: "POST", path, status: lastStatus ?? 0, reason: lastDetail });
  }

  // ================================================================ venue (public)

  status(): Promise<VenueStatusFrame> {
    return this.#get("trade", "/v1/status", false);
  }

  time(): Promise<VenueTimeFrame> {
    return this.#get("trade", "/v1/time", false);
  }

  // ================================================================ catalog (public)

  static catalogQueryString(query: CatalogQuery | Record<string, unknown> = {}): string {
    const params = new URLSearchParams();
    for (const [key, raw] of Object.entries(query)) {
      if (raw === undefined || raw === null) continue;
      const values = Array.isArray(raw) ? raw : [raw];
      for (const value of values) params.append(key, String(value));
    }
    const text = params.toString();
    return text ? `?${text}` : "";
  }

  /** One page of catalog markets. Always send a `status` filter: without one, most results are settled. */
  async listMarkets(query: CatalogQuery = {}): Promise<{ markets: CatalogMarket[]; nextCursor?: string }> {
    const page = await this.#get<ListMarketsResponse>("catalog", `/v1/silkroad/markets${TinyClient.catalogQueryString(query)}`, false);
    return { markets: page.markets ?? [], nextCursor: page.nextCursor };
  }

  /** Every catalog market matching the filters, following `nextCursor` (stops at `maxPages`). */
  async *iterateMarkets(query: CatalogQuery = {}, maxPages = 20): AsyncGenerator<CatalogMarket> {
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await this.listMarkets({ ...query, cursor });
      yield* result.markets;
      if (!result.nextCursor) return;
      cursor = result.nextCursor;
    }
  }

  async getMarket(id: number): Promise<CatalogMarket> {
    const answer = await this.#get<{ market: CatalogMarket }>("catalog", `/v1/silkroad/markets/${encodeURIComponent(String(id))}`, false);
    return answer.market;
  }

  async getMarketBySlug(slug: string): Promise<CatalogMarket> {
    const answer = await this.#get<{ market: CatalogMarket }>("catalog", `/v1/silkroad/markets/by-slug/${encodeURIComponent(slug)}`, false);
    return answer.market;
  }

  /** The catalog entry for an exchange `market_id`, archived ones included. */
  async findMarketByMarketId(marketId: string): Promise<CatalogMarket | undefined> {
    const id = lowerHex(marketId, "market_id", MARKET_ID);
    const page = await this.listMarkets({ onchainMarketId: id, includeArchived: true });
    return page.markets[0];
  }

  listQuestions(query: Record<string, unknown> = {}): Promise<unknown> {
    return this.#get("catalog", `/v1/silkroad/questions${TinyClient.catalogQueryString(query)}`, false);
  }

  listSeries(query: Record<string, unknown> = {}): Promise<unknown> {
    return this.#get("catalog", `/v1/silkroad/series${TinyClient.catalogQueryString(query)}`, false);
  }

  // ================================================================ market data (public)

  static #ids(ids: readonly string[], max: number): string {
    if (ids.length < 1 || ids.length > max) throw new RangeError(`name 1 to ${max} markets`);
    const lower = ids.map((id) => lowerHex(id, "market_id", MARKET_ID));
    if (new Set(lower).size !== lower.length) throw new RangeError("name each market once");
    return lower.join(",");
  }

  book(marketId: string): Promise<Book> {
    return this.#get("feed", `/v1/book?market_id=${TinyClient.#ids([marketId], 1)}`, false);
  }

  books(marketIds: readonly string[]): Promise<BooksPage> {
    return this.#get("feed", `/v1/books?market_id=${TinyClient.#ids(marketIds, 16)}`, false);
  }

  tops(marketIds: readonly string[]): Promise<TopPage> {
    return this.#get("feed", `/v1/top?market_id=${TinyClient.#ids(marketIds, 64)}`, false);
  }

  marketCards(marketIds: readonly string[]): Promise<MarketsPage> {
    return this.#get("feed", `/v1/markets?market_id=${TinyClient.#ids(marketIds, 64)}`, false);
  }

  /** One market's card. Retries a few times while the market is listed as `unproven`. */
  async marketCard(marketId: string, tries = 3): Promise<MarketCard> {
    for (let attempt = 0; attempt < tries; attempt++) {
      const page = await this.marketCards([marketId]);
      if (page.data[0]) return page.data[0];
      await this.#sleep(1_000);
    }
    throw new UnavailableError({ host: "feed", status: 200, method: "GET", path: "/v1/markets", reason: "unproven" }, `market ${marketId} stayed unproven`);
  }

  // ================================================================ account (signed reads)

  #accountPath(account: string | undefined, rest: string): string {
    if (!account) return `/v1${rest}`;
    return `/v1/accounts/${lowerHex(account, "account", ADDRESS)}${rest}`;
  }

  /** Your balance, or a sub-wallet's with `account`. `after` waits for a balance at or past that balance_seq. */
  balance(options: { account?: string; after?: string } = {}): Promise<BalancePage> {
    this.#requireCreds();
    if (options.after !== undefined && !/^(0|[1-9][0-9]{0,19})$/.test(options.after)) throw new RangeError("after must be a balance_seq");
    const query = options.after ? `?after=${options.after}` : "";
    return this.#get("account", `${this.#accountPath(options.account, "/balance")}${query}`, true);
  }

  /** One page of open orders, newest first. */
  orders(options: { account?: string; marketId?: string; limit?: number; cursor?: string } = {}): Promise<OrdersPage> {
    this.#requireCreds();
    const params: string[] = [];
    if (options.marketId) params.push(`market_id=${lowerHex(options.marketId, "market_id", MARKET_ID)}`);
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1000) throw new RangeError("limit must be 1 to 1000");
      params.push(`limit=${options.limit}`);
    }
    if (options.cursor) params.push(`next_cursor=${encodeURIComponent(options.cursor)}`);
    return this.#get("account", `${this.#accountPath(options.account, "/orders")}${params.length ? `?${params.join("&")}` : ""}`, true);
  }

  /** Every open order, following `next_cursor` to the end; restarts from page one if a cursor page answers 503. */
  async allOpenOrders(options: { account?: string; marketId?: string } = {}): Promise<OrderRow[]> {
    for (let restart = 0; restart < 3; restart++) {
      const rows: OrderRow[] = [];
      let cursor: string | undefined;
      try {
        for (let page = 0; page < 1000; page++) {
          const result = await this.orders({ ...options, limit: 1000, cursor });
          rows.push(...result.orders);
          if (!result.next_cursor) return rows;
          cursor = result.next_cursor;
        }
      } catch (error) {
        if (cursor && error instanceof UnavailableError) continue;
        throw error;
      }
    }
    throw new UnavailableError({ host: "account", status: 503, method: "GET", path: "/v1/orders", reason: "not_ready" }, "open orders kept changing while paging");
  }

  order(orderId: string, options: { account?: string } = {}): Promise<OrderPage> {
    this.#requireCreds();
    if (!/^[1-9][0-9]{0,19}$/.test(orderId)) throw new RangeError("order_id must be a canonical decimal");
    return this.#get("account", this.#accountPath(options.account, `/orders/${orderId}`), true);
  }

  /** The NDJSON snapshot, parsed and checked against its counts (read again once if they differ). */
  async snapshot(options: { account?: string } = {}): Promise<ParsedSnapshot> {
    this.#requireCreds();
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = await this.#get<string>("account", this.#accountPath(options.account, "/snapshot"), true, "text");
      try {
        return parseSnapshot(text);
      } catch (error) {
        lastError = error;
        await this.#sleep(1_000);
      }
    }
    throw lastError;
  }

  /** Your wallet tree (or a sub-wallet's, which lists your address as parent and no children). */
  subWallets(options: { account?: string } = {}): Promise<SubWalletsPage> {
    this.#requireCreds();
    return this.#get("account", this.#accountPath(options.account, "/sub-wallets"), true);
  }

  /** Any account's public balance (available + locked + withdrawing). No credentials needed. */
  publicBalance(account: string): Promise<PublicBalance> {
    return this.#get("account", `/v1/public/accounts/${lowerHex(account, "account", ADDRESS)}/balance`, false);
  }

  apiKeys(): Promise<ApiKeysFrame> {
    return this.#get("trade", "/v1/auth/api-keys", true);
  }

  // ================================================================ trading

  /** The default deadline a kind takes, from the venue-corrected clock. */
  defaultDeadline(kind: Kind): string {
    const now = this.nowSeconds();
    if (kind === "gtc" || kind === "post_only") return "0";
    if (kind === "gtd") return String(now + 600);
    return String(now + 300);
  }

  #checkOrder(input: OrderInput, kind: Kind, price: number, deadline: string): void {
    const amount = BigInt(input.amount);
    const problems = [priceProblem(price, input.tickSize), amountProblem(amount)].filter(Boolean);
    if (kind === "market" && price !== (input.side === "buy" ? 999_000 : 1_000)) problems.push("bad_kind_price: a market order signs 999000 to buy and 1000 to sell");
    if (kind === "gtc" && deadline !== "0") problems.push("bad_kind_deadline: gtc takes deadline 0");
    if ((kind === "gtd" || kind === "ioc" || kind === "fok" || kind === "market") && deadline === "0") problems.push(`zero_deadline: ${kind} needs a deadline`);
    if (!input.skipChecks) {
      if (kind !== "market") {
        const size = minimumSizeProblem(kind, input.side, amount, price);
        if (size) problems.push(size);
      }
      const ahead = Number(deadline) - this.nowSeconds();
      if (kind === "gtd" && (ahead <= 151 || ahead > 931)) problems.push("a gtd deadline has to be over 151 s away and no more than 931 s away");
      if (kind === "post_only" && deadline !== "0" && (ahead <= 151 || ahead > 931)) problems.push("a dated post_only follows the gtd deadline rule");
    }
    if (problems.length) throw new OrderValidationError(problems.join("; "));
  }

  /** Validates, signs and serialises an order without sending it. */
  async prepareOrder(input: OrderInput): Promise<PreparedOrder> {
    const { signer, id } = this.#requireSigning();
    const kind = input.kind ?? "gtc";
    const price = kind === "market" ? (input.side === "buy" ? 999_000 : 1_000) : input.price;
    if (price === undefined) throw new OrderValidationError("price is required except for market orders");
    const deadline = String(input.deadline ?? this.defaultDeadline(kind));
    this.#checkOrder(input, kind, price, deadline);
    const salt = input.salt ?? this.salts.next();
    const terms: OrderTerms = {
      marketId: lowerHex(input.marketId, "market_id", MARKET_ID) as Hex,
      side: input.side,
      reduceOnly: input.reduceOnly ?? false,
      price,
      amount: BigInt(input.amount),
      kind,
      salt,
      deadline,
    };
    const sig = await signOrder(signer, id, terms);
    const body = newOrderBody({ account: id.account, ...terms }, sig);
    return { terms, body, salt, sig };
  }

  async #resign(prepared: PreparedOrder): Promise<PreparedOrder> {
    const { signer, id } = this.#requireSigning();
    const terms = { ...prepared.terms, salt: this.salts.next() };
    const sig = await signOrder(signer, id, terms);
    return { terms, sig, salt: String(terms.salt), body: newOrderBody({ account: id.account, ...terms }, sig) };
  }

  /**
   * Places one order. A 202 means accepted, not filled: watch the user channel for
   * `placed`, fills or `rejected`. Retries resend the same bytes under a fresh header.
   * After `salt_too_old` on a first send, the counter is raised to `mark` and the
   * order is signed again once.
   */
  async placeOrder(input: OrderInput | PreparedOrder): Promise<PlaceResult> {
    let prepared = "body" in input ? input : await this.prepareOrder(input);
    let attempts = 0;
    for (let round = 0; round < 2; round++) {
      try {
        const out = await this.#postTrade(ORDER_PATH, prepared.body, "order");
        attempts += out.attempts;
        const frame = out.json as OrderSubmittedFrame;
        if (frame?.type !== "order_submitted") throw new ProtocolError(`expected order_submitted, got ${out.text.slice(0, 200)}`);
        return { status: "submitted", orderId: frame.body.order_id, balanceSeq: frame.body.balance_seq, salt: prepared.salt, body: prepared.body, attempts };
      } catch (error) {
        const uncertain = Boolean((error as { uncertain?: boolean }).uncertain);
        if (error instanceof OrderRejectedError && error.reason === "salt_reused" && uncertain) {
          return { status: "accepted_earlier", salt: prepared.salt, body: prepared.body, attempts };
        }
        if (error instanceof OrderRejectedError && error.reason === "salt_too_old" && error.mark) {
          if (uncertain) {
            error.message += " (an earlier send had no answer: look for this salt in your open orders and user channel before placing again)";
            throw error;
          }
          if (this.#autoRaiseSalt && round === 0) {
            this.salts.raise(error.mark);
            prepared = await this.#resign(prepared);
            continue;
          }
        }
        throw error;
      }
    }
    throw new Error("unreachable");
  }

  /**
   * Places 1 to 15 orders under one request. Each member is judged alone; accepted
   * members stand even when the answer is 422. Members refused `salt_too_old` on a
   * first send are signed again above the mark and sent once more as a follow-up batch.
   */
  async placeBatch(inputs: readonly (OrderInput | PreparedOrder)[]): Promise<BatchResult> {
    let prepared: PreparedOrder[] = [];
    for (const input of inputs) prepared.push("body" in input ? input : await this.prepareOrder(input));
    const results: BatchResult["results"] = [];
    let attempts = 0;
    let httpStatus = 202;
    for (let round = 0; round < 2 && prepared.length; round++) {
      const body = orderBatchBody(prepared.map((p) => p.body));
      const out = await this.#postTrade("/v1/orders/batch", body, "batch");
      attempts += out.attempts;
      const frame = out.json as OrderBatchResultFrame;
      if (frame?.type !== "order_batch_result") throw new ProtocolError(`expected order_batch_result, got ${out.text.slice(0, 200)}`);
      if (out.status !== 202) httpStatus = out.status;
      const bySalt = new Map(prepared.map((p) => [p.salt, p]));
      const redo: PreparedOrder[] = [];
      let highestMark = 0n;
      for (const member of frame.body.results) {
        const p = bySalt.get(member.salt);
        if (member.reason === "salt_too_old" && member.mark && !out.uncertain && this.#autoRaiseSalt && round === 0 && p) {
          redo.push(p);
          if (BigInt(member.mark) > highestMark) highestMark = BigInt(member.mark);
          continue;
        }
        results.push({ salt: member.salt, orderId: member.order_id, reason: member.reason, mark: member.mark, body: p?.body ?? "" });
      }
      if (!redo.length) break;
      this.salts.raise(highestMark);
      const resigned: PreparedOrder[] = [];
      for (const p of redo) resigned.push(await this.#resign(p));
      prepared = resigned;
      httpStatus = 202;
    }
    if (results.some((r) => r.reason)) httpStatus = 422;
    return { httpStatus, results, attempts };
  }

  async #cancel(path: string, terms: CancelTerms, build: (account: string, sig: Hex) => string): Promise<CancelAcceptedFrame> {
    const { signer, id } = this.#requireSigning();
    const sig = await signCancel(signer, id, terms);
    const out = await this.#postTrade(path, build(id.account, sig), "cancel");
    const frame = out.json as CancelAcceptedFrame;
    if (frame?.type !== "cancel_accepted") throw new ProtocolError(`expected cancel_accepted, got ${out.text.slice(0, 200)}`);
    return frame;
  }

  #cancelDeadline(deadline?: number | string): string {
    return String(deadline ?? this.nowSeconds() + 120);
  }

  /**
   * Cancels one order. Wait for the order's `placed` event first: a cancel that
   * overtakes the order is refused `unknown_order` and the order then lives on.
   */
  cancelOrder(input: { marketId: string; orderId: string; deadline?: number | string }): Promise<CancelAcceptedFrame> {
    const marketId = lowerHex(input.marketId, "market_id", MARKET_ID) as Hex;
    const salt = this.salts.next();
    const deadline = this.#cancelDeadline(input.deadline);
    return this.#cancel("/v1/orders/cancel", { verb: "cancel_order", marketId, orderId: input.orderId, salt, deadline }, (account, sig) =>
      cancelOrderBody({ account, marketId, orderId: input.orderId, salt, deadline }, sig),
    );
  }

  /** Cancels 1 to 16 distinct orders of one market. */
  cancelOrders(input: { marketId: string; orderIds: readonly string[]; deadline?: number | string }): Promise<CancelAcceptedFrame> {
    const marketId = lowerHex(input.marketId, "market_id", MARKET_ID) as Hex;
    const salt = this.salts.next();
    const deadline = this.#cancelDeadline(input.deadline);
    return this.#cancel("/v1/orders/cancel-batch", { verb: "cancel_orders", marketId, orderIds: input.orderIds, salt, deadline }, (account, sig) =>
      cancelOrdersBody({ account, marketId, orderIds: input.orderIds, salt, deadline }, sig),
    );
  }

  /** Cancels your open orders in one market: one side, or both with side null. */
  cancelMarket(input: { marketId: string; side?: Side | null; deadline?: number | string }): Promise<CancelAcceptedFrame> {
    const marketId = lowerHex(input.marketId, "market_id", MARKET_ID) as Hex;
    const side = input.side ?? null;
    const salt = this.salts.next();
    const deadline = this.#cancelDeadline(input.deadline);
    return this.#cancel("/v1/orders/cancel-market", { verb: "cancel_market", marketId, side, salt, deadline }, (account, sig) =>
      cancelMarketBody({ account, marketId, side, salt, deadline }, sig),
    );
  }

  /** Cancels your open orders in every market: one side, or both with side null. */
  cancelAll(input: { side?: Side | null; deadline?: number | string } = {}): Promise<CancelAcceptedFrame> {
    const side = input.side ?? null;
    const salt = this.salts.next();
    const deadline = this.#cancelDeadline(input.deadline);
    return this.#cancel("/v1/orders/cancel-all", { verb: "cancel_all", side, salt, deadline }, (account, sig) =>
      cancelAllBody({ account, side, salt, deadline }, sig),
    );
  }

  /** Arms (3,000 to 600,000 ms) or disarms (0) the heartbeat window. Arming signs consent (cancel verb 5). */
  async setHeartbeatWindow(windowMs: number): Promise<HeartbeatOkFrame> {
    const { signer, id } = this.#requireSigning();
    const salt = this.salts.next();
    let consent: { deadline: string; sig: Hex } | null = null;
    if (windowMs !== 0) {
      const deadline = String(this.nowSeconds() + 120);
      const sig = await signCancel(signer, id, { verb: "heartbeat_window", windowMs, salt, deadline });
      consent = { deadline, sig };
    }
    const out = await this.#postTrade("/v1/heartbeat/window", setHeartbeatWindowBody({ account: id.account, salt, windowMs }, consent), "heartbeat");
    const frame = out.json as HeartbeatOkFrame;
    if (frame?.type !== "heartbeat_ok") throw new ProtocolError(`expected heartbeat_ok, got ${out.text.slice(0, 200)}`);
    if (frame.body.window_ms !== windowMs) throw new ProtocolError(`the window is ${frame.body.window_ms} ms, not ${windowMs}`);
    return frame;
  }

  /** Restarts the heartbeat countdown. `window_ms` 0 in the answer means nothing is armed. */
  async heartbeat(): Promise<HeartbeatOkFrame> {
    const creds = this.#requireCreds();
    const out = await this.#postTrade("/v1/heartbeat", heartbeatBody({ account: creds.address.toLowerCase(), salt: this.salts.next() }), "heartbeat");
    const frame = out.json as HeartbeatOkFrame;
    if (frame?.type !== "heartbeat_ok") throw new ProtocolError(`expected heartbeat_ok, got ${out.text.slice(0, 200)}`);
    return frame;
  }

  /** True once `syncClock()` has run. */
  get clockSynced(): boolean {
    return this.#clockSynced;
  }
}

/**
 * Turns an outcome-level intent into the YES order the API takes.
 * Buying NO at p is selling YES at 1,000,000 − p; selling NO at p is buying YES at 1,000,000 − p.
 */
export function yesOrderFromOutcome(input: { outcome: "yes" | "no"; action: "buy" | "sell"; price: number }): { side: Side; price: number } {
  if (input.outcome === "yes") return { side: input.action, price: input.price };
  return { side: input.action === "buy" ? "sell" : "buy", price: 1_000_000 - input.price };
}
