/**
 * tinyxyz-mcp: an unofficial MCP server for the Tiny exchange API (tiny.xyz).
 * Not affiliated with or endorsed by Tiny.
 *
 * Read tools are always on. The four write tools are registered only when
 * TINY_ALLOW_TRADING=1 and a signer key is configured, every order is capped
 * at TINY_MAX_ORDER_USD (default $2), and each write answers with a preview
 * unless it is called with `confirm: true`.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type BalanceFigures,
  type Book,
  type CatalogMarket,
  type Kind,
  type MarketCard,
  type OrderRow,
  type Side,
  TinyApiError,
  TinyClient,
  centsToPpm,
  complementPrice,
  dollarsToMicro,
  estimateOrderCost,
  microToDollars,
  microToShares,
  minimumSizeProblem,
  ppmToCents,
  priceProblem,
  redact,
  sharesToMicro,
  yesOrderFromOutcome,
} from "tinyxyz";
import { z } from "zod";

export const SERVER_NAME = "tinyxyz-mcp";
export const SERVER_VERSION = "0.1.1";
const DEFAULT_MAX_ORDER_USD = "2";

export interface TinyServerOptions {
  client: TinyClient;
  /** Register the write tools (place and cancel). Default false. */
  allowTrading?: boolean;
  /** Per-order cap on stake plus fee reserve, in micro-dollars. Default $2. */
  maxOrderMicro?: bigint;
  /** Values to scrub from any error text. */
  secrets?: string[];
}

/** Reads the server's settings from environment variables. */
export function optionsFromEnv(env: Record<string, string | undefined> = process.env): TinyServerOptions {
  const client = TinyClient.fromEnv(env);
  const rawCap = env.TINY_MAX_ORDER_USD?.trim() || DEFAULT_MAX_ORDER_USD;
  let maxOrderMicro: bigint;
  try {
    maxOrderMicro = dollarsToMicro(rawCap);
  } catch {
    throw new Error(`TINY_MAX_ORDER_USD must be a dollar amount such as 2 or 1.50 (got ${JSON.stringify(rawCap)})`);
  }
  if (maxOrderMicro <= 0n) throw new Error("TINY_MAX_ORDER_USD must be above zero");
  return {
    client,
    allowTrading: env.TINY_ALLOW_TRADING === "1",
    maxOrderMicro,
    secrets: [env.TINY_SECRET, env.TINY_SIGNER_KEY, env.TINY_API_KEY].filter((v): v is string => !!v),
  };
}

const ADDRESS = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an address: 0x and 40 hex digits");
const MARKET_ID = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "a market_id: 0x and 64 hex digits");
const STATUSES = ["MARKET_STATUS_APPROVED", "MARKET_STATUS_TRADING", "MARKET_STATUS_CLOSED", "MARKET_STATUS_SETTLED"] as const;

type Json = Record<string, unknown>;

function text(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] };
}

const usd = (micro: bigint | string) => microToDollars(micro);

function balanceView(b: BalanceFigures): Json {
  const total = BigInt(b.available) + BigInt(b.locked) + BigInt(b.withdrawing);
  return {
    total_usd: usd(total),
    available_usd: usd(b.available),
    locked_usd: usd(b.locked),
    withdrawing_usd: usd(b.withdrawing),
    withdrawable_usd: usd(b.withdrawable),
    unverified_usd: usd(b.unverified),
    balance_seq: b.balance_seq,
  };
}

function orderView(o: OrderRow): Json {
  const filled = BigInt(o.amount) - BigInt(o.remaining);
  return {
    order_id: o.order_id,
    market_id: o.market_id,
    side: o.side,
    as_outcome: o.side === "buy" ? `buy YES at ${ppmToCents(o.price)}c` : `buy NO at ${ppmToCents(complementPrice(o.price))}c (sell YES at ${ppmToCents(o.price)}c)`,
    kind: o.kind,
    price_cents: ppmToCents(o.price),
    shares: microToShares(o.amount),
    remaining_shares: microToShares(o.remaining),
    filled_shares: microToShares(filled),
    reduce_only: o.reduce_only,
    deadline: o.deadline === "0" ? "none (good till cancelled)" : new Date(Number(o.deadline) * 1000).toISOString(),
  };
}

function cardView(card: MarketCard): Json {
  return {
    market_id: card.market_id,
    slug: card.market_slug,
    state: card.state,
    trading_mode: card.trading_mode,
    tick_size_cents: card.tick_size === null ? null : ppmToCents(card.tick_size),
    fee_rate_bps: card.fee_rate_bps,
    fee_exponent: card.fee_exponent,
    opened_at: card.opened_at_ms ? new Date(Number(card.opened_at_ms)).toISOString() : null,
    closes_at: card.closes_at_ms ? new Date(Number(card.closes_at_ms)).toISOString() : null,
  };
}

function catalogView(m: CatalogMarket): Json {
  return {
    id: m.id,
    slug: m.slug,
    title: m.title,
    status: m.status,
    market_id: m.onchainMarketId,
    yes_label: m.yesLabel,
    no_label: m.noLabel,
    trading_start: m.plannedTradingStart,
    trading_end: m.plannedTradingEnd,
    tags: m.tags,
    payout_cents: m.payout === undefined ? undefined : ppmToCents(m.payout),
  };
}

function bookView(book: Book, depth: number): Json {
  const level = (l: { price: number; size: string; orders: number }) => ({ price_cents: ppmToCents(l.price), shares: microToShares(l.size), orders: l.orders });
  const bid = book.bids[0]?.price ?? null;
  const ask = book.asks[0]?.price ?? null;
  return {
    market_id: book.market_id,
    best_bid_cents: bid === null ? null : ppmToCents(bid),
    best_ask_cents: ask === null ? null : ppmToCents(ask),
    spread_cents: bid !== null && ask !== null ? ppmToCents(ask - bid) : null,
    last_trade_cents: book.last_trade_price === null ? null : ppmToCents(book.last_trade_price),
    bids: book.bids.slice(0, depth).map(level),
    asks: book.asks.slice(0, depth).map(level),
    note: "Prices are for YES. A NO price is 100 minus the YES price: the best NO bid is 100 minus the best YES ask.",
  };
}

export function createTinyServer(options: TinyServerOptions): McpServer {
  const { client } = options;
  const allowTrading = options.allowTrading === true;
  const maxOrderMicro = options.maxOrderMicro ?? dollarsToMicro(DEFAULT_MAX_ORDER_USD);
  const secrets = (options.secrets ?? []).filter(Boolean);
  const tradingOn = allowTrading && client.canSign;

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Unofficial tools for the Tiny prediction-market exchange (tiny.xyz). Prices are in cents of a dollar (YES side unless stated); sizes are in shares; money is in US dollars. " +
        (tradingOn
          ? `Trading tools are ON, capped at $${usd(maxOrderMicro)} per order. Always show the preview to the user and get a clear yes before calling again with confirm: true.`
          : "Trading tools are OFF; only read tools are available."),
    },
  );

  /** Runs a handler and turns any failure into a redacted tool error. */
  const guard =
    <A>(fn: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await fn(args);
      } catch (error) {
        const e = error as Error;
        const detail = e instanceof TinyApiError ? { error: e.name, status: e.status, reason: e.reason, message: e.message } : { error: e.name, message: e.message };
        const scrubbed = JSON.parse(redact(JSON.stringify(detail), secrets)) as Json;
        return { isError: true, content: [{ type: "text", text: JSON.stringify(scrubbed, null, 2) }] };
      }
    };

  const needAccount = () => {
    if (!client.canReadAccount) throw new Error("Account tools need TINY_ADDRESS, TINY_API_KEY and TINY_SECRET in the server's environment.");
  };
  const ownOrSub = (account?: string) => {
    if (!account) return undefined;
    const lower = account.toLowerCase();
    return lower === client.address ? undefined : lower;
  };

  async function resolveMarket(market: string): Promise<{ catalog?: CatalogMarket; marketId?: string }> {
    const m = market.trim();
    if (/^\d+$/.test(m)) {
      const catalog = await client.getMarket(Number(m));
      return { catalog, marketId: catalog.onchainMarketId };
    }
    if (/^0x[0-9a-fA-F]{64}$/.test(m)) {
      const marketId = m.toLowerCase();
      return { catalog: await client.findMarketByMarketId(marketId), marketId };
    }
    const catalog = await client.getMarketBySlug(m);
    return { catalog, marketId: catalog.onchainMarketId };
  }

  // ---------------------------------------------------------------- read tools

  server.registerTool(
    "venue_status",
    {
      title: "Venue status",
      description: "Whether the exchange is open, the clock offset, which credentials this server has, and whether trading tools are enabled.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async () => {
      const status = await client.status();
      const { offsetMs } = await client.syncClock();
      return text({
        exchange_mode: status.body.mode,
        clock_offset_ms: offsetMs,
        account_reads: client.canReadAccount,
        can_sign_orders: client.canSign,
        trading_tools: tradingOn ? "on" : allowTrading ? "off: TINY_SIGNER_KEY is missing" : "off: set TINY_ALLOW_TRADING=1 to enable",
        max_order_usd: usd(maxOrderMicro),
      });
    }),
  );

  server.registerTool(
    "list_markets",
    {
      title: "List markets",
      description: "List markets from Tiny's catalog. Filter by status and tag, and page with the returned cursor.",
      inputSchema: {
        status: z.enum(STATUSES).optional().describe("Default MARKET_STATUS_TRADING"),
        tag: z.string().optional().describe("A tag slug, such as crypto or sports"),
        page_size: z.number().int().min(1).max(100).optional().describe("Default 20"),
        cursor: z.string().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ status, tag, page_size, cursor }) => {
      const page = await client.listMarkets({ status: status ?? "MARKET_STATUS_TRADING", tags: tag, pageSize: page_size ?? 20, cursor });
      return text({ markets: page.markets.map(catalogView), next_cursor: page.nextCursor ?? null });
    }),
  );

  server.registerTool(
    "search_markets",
    {
      title: "Search markets",
      description: "Find markets whose title or slug contains every word of a query (the catalog has no text search, so this scans up to 5 pages of 100).",
      inputSchema: {
        query: z.string().min(1),
        status: z.enum(STATUSES).optional().describe("Default MARKET_STATUS_TRADING"),
        limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ query, status, limit }) => {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const found: CatalogMarket[] = [];
      let cursor: string | undefined;
      let scanned = 0;
      for (let page = 0; page < 5 && found.length < (limit ?? 10); page++) {
        const result = await client.listMarkets({ status: status ?? "MARKET_STATUS_TRADING", pageSize: 100, cursor });
        scanned += result.markets.length;
        for (const m of result.markets) {
          const hay = `${m.title ?? ""} ${m.slug ?? ""} ${(m.tags ?? []).join(" ")}`.toLowerCase();
          if (words.every((w) => hay.includes(w))) found.push(m);
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      return text({ matches: found.slice(0, limit ?? 10).map(catalogView), scanned });
    }),
  );

  server.registerTool(
    "market_details",
    {
      title: "Market details",
      description: "One market's catalog entry, live card (state, tick size, fees) and best prices. Accepts a catalog id, a slug or a 0x market_id.",
      inputSchema: { market: z.string().min(1).describe("Catalog id, slug, or 0x market_id") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ market }) => {
      const { catalog, marketId } = await resolveMarket(market);
      if (!marketId) return text({ catalog: catalog ? catalogView(catalog) : null, live: null, note: "This market has no market_id yet: it has not opened on the exchange." });
      const card = await client.marketCard(marketId);
      const top = (await client.tops([marketId])).data[0];
      return text({
        catalog: catalog ? { ...catalogView(catalog), rules: catalog.rules } : null,
        live: cardView(card),
        top: top
          ? {
              best_bid_cents: top.best_bid === null ? null : ppmToCents(top.best_bid),
              best_ask_cents: top.best_ask === null ? null : ppmToCents(top.best_ask),
              last_trade_cents: top.last_trade_price === null ? null : ppmToCents(top.last_trade_price),
            }
          : null,
      });
    }),
  );

  server.registerTool(
    "order_book",
    {
      title: "Order book",
      description: "A market's order book (YES side), best prices first.",
      inputSchema: { market_id: MARKET_ID, depth: z.number().int().min(1).max(100).optional().describe("Levels per side, default 10") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ market_id, depth }) => text(bookView(await client.book(market_id.toLowerCase()), depth ?? 10))),
  );

  server.registerTool(
    "tops",
    {
      title: "Best prices",
      description: "Best bid, best ask, mid and last trade for up to 64 markets at once.",
      inputSchema: { market_ids: z.array(MARKET_ID).min(1).max(64) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ market_ids }) => {
      const page = await client.tops(market_ids.map((id) => id.toLowerCase()));
      const c = (p: number | null) => (p === null ? null : ppmToCents(p));
      return text({
        tops: page.data.map((t) => ({ market_id: t.market_id, best_bid_cents: c(t.best_bid), best_ask_cents: c(t.best_ask), mid_cents: c(t.mid), last_trade_cents: c(t.last_trade_price) })),
        unproven: page.unproven,
      });
    }),
  );

  server.registerTool(
    "public_balance",
    {
      title: "Public balance",
      description: "Any Tiny account's total balance (available + locked + withdrawing). Needs no credentials.",
      inputSchema: { account: ADDRESS },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ account }) => {
      const answer = await client.publicBalance(account);
      return text({ account: answer.account, total_usd: usd(answer.balance) });
    }),
  );

  server.registerTool(
    "balance",
    {
      title: "Balance",
      description: "The balance of your account, or of one of your sub-wallets (such as a Tiny agent's wallet).",
      inputSchema: { account: ADDRESS.optional().describe("A sub-wallet address. Leave out for your own account") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ account }) => {
      needAccount();
      const b = await client.balance({ account: ownOrSub(account) });
      return text({ account: account?.toLowerCase() ?? client.address, ...balanceView(b) });
    }),
  );

  server.registerTool(
    "open_orders",
    {
      title: "Open orders",
      description: "Open orders of your account or of one of your sub-wallets, optionally in one market.",
      inputSchema: { account: ADDRESS.optional(), market_id: MARKET_ID.optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ account, market_id }) => {
      needAccount();
      const rows = await client.allOpenOrders({ account: ownOrSub(account), marketId: market_id?.toLowerCase() });
      return text({ account: account?.toLowerCase() ?? client.address, count: rows.length, orders: rows.map(orderView) });
    }),
  );

  server.registerTool(
    "snapshot",
    {
      title: "Account snapshot",
      description: "Everything open on an account at one moment: orders, money held per market, fills not yet cleared, balance and sub-wallets.",
      inputSchema: { account: ADDRESS.optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ account }) => {
      needAccount();
      const s = await client.snapshot({ account: ownOrSub(account) });
      return text({
        account: s.account,
        parent: s.parent,
        balance: s.balance ? balanceView(s.balance) : null,
        orders: s.orders.map(orderView),
        locked_by_market: s.locks.map((l) => ({ market_id: l.market_id, locked_usd: usd(l.required) })),
        uncleared_fills: s.uncleared.map((u) => ({ market_id: u.market_id, side: u.side, shares: microToShares(u.qty) })),
        sub_wallets: s.subWallets.map((w) => ({ sub_account: w.sub_account, wallet: w.wallet, ...balanceView(w) })),
        anchor: { incarnation: s.incarnation, event_seq: s.eventSeq },
      });
    }),
  );

  server.registerTool(
    "wallet_tree",
    {
      title: "Wallet tree",
      description: "Your account and every sub-wallet under it (such as your Tiny agents' wallets), with balances and a combined total.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async () => {
      needAccount();
      const own = await client.balance();
      const tree = await client.subWallets();
      const totals = [own, ...tree.sub_wallets].map((b) => BigInt(b.available) + BigInt(b.locked) + BigInt(b.withdrawing));
      return text({
        account: { address: client.address, ...balanceView(own) },
        sub_wallets: tree.sub_wallets.map((w) => ({ sub_account: w.sub_account, wallet: w.wallet, ...balanceView(w) })),
        combined_total_usd: usd(totals.reduce((a, b) => a + b, 0n)),
      });
    }),
  );

  server.registerTool(
    "agents_overview",
    {
      title: "Agents overview",
      description: "For each sub-wallet under your account (your Tiny agents): its balance, open orders and money held per market.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async () => {
      needAccount();
      const tree = await client.subWallets();
      const agents = [];
      for (const w of tree.sub_wallets) {
        const s = await client.snapshot({ account: w.sub_account });
        agents.push({
          sub_account: w.sub_account,
          wallet: w.wallet,
          balance: s.balance ? balanceView(s.balance) : balanceView(w),
          open_orders: s.orders.map(orderView),
          locked_by_market: s.locks.map((l) => ({ market_id: l.market_id, locked_usd: usd(l.required) })),
          uncleared_fills: s.uncleared.map((u) => ({ market_id: u.market_id, side: u.side, shares: microToShares(u.qty) })),
        });
      }
      return text({
        agents,
        note: "Positions and past fills are not in any REST read. Follow the user channel for fills, or check positions in the Tiny app.",
      });
    }),
  );

  if (!tradingOn) return server;

  // ---------------------------------------------------------------- write tools

  const confirmField = z.boolean().optional().describe("Leave out (or false) for a preview. Pass true only after the user approved the preview");

  server.registerTool(
    "place_order",
    {
      title: "Place order",
      description:
        `Buy or sell YES or NO shares in one market from your own account. Without confirm: true this only returns a preview of the cost and fee. Each order is capped at $${usd(maxOrderMicro)} of stake plus fee reserve.`,
      inputSchema: {
        market_id: MARKET_ID,
        outcome: z.enum(["yes", "no"]),
        action: z.enum(["buy", "sell"]).describe("Sell means sell shares you hold, or go short if you hold none"),
        shares: z.union([z.string(), z.number()]).describe("Number of shares, up to 3 decimals"),
        price_cents: z.union([z.string(), z.number()]).optional().describe("Limit price in cents for the chosen outcome, 0.1 to 99.9. Not used for kind market"),
        kind: z.enum(["gtc", "gtd", "post_only", "ioc", "fok", "market"]).optional().describe("Default gtc (rests until cancelled)"),
        reduce_only: z.boolean().optional(),
        confirm: confirmField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard(async ({ market_id, outcome, action, shares, price_cents, kind, reduce_only, confirm }) => {
      const marketId = market_id.toLowerCase();
      const orderKind: Kind = kind ?? "gtc";
      const amount = sharesToMicro(String(shares));
      let outcomePrice: number;
      if (orderKind === "market") {
        // A market order signs the extreme price: estimate at its worst.
        outcomePrice = action === "buy" ? 999_000 : 1_000;
      } else {
        if (price_cents === undefined) throw new Error("price_cents is required unless kind is market");
        outcomePrice = centsToPpm(String(price_cents));
      }
      const yes = yesOrderFromOutcome({ outcome, action, price: outcomePrice });
      const card = await client.marketCard(marketId);
      const problems: string[] = [];
      if (card.state !== "open") problems.push(`market is ${card.state}, not open`);
      if (card.trading_mode && card.trading_mode !== "normal" && !(card.trading_mode === "post_only" && orderKind === "post_only")) problems.push(`market trading mode is ${card.trading_mode}`);
      if (orderKind !== "market") {
        const p = priceProblem(yes.price, card.tick_size);
        if (p) problems.push(p);
      }
      const sizeProblem = minimumSizeProblem(orderKind, yes.side, amount, yes.price);
      if (sizeProblem) problems.push(sizeProblem);
      const cost = estimateOrderCost({ side: yes.side, price: yes.price, amount, feeRateBps: card.fee_rate_bps, feeExponent: card.fee_exponent });
      const overCap = cost.maxTotal > maxOrderMicro;
      if (overCap) problems.push(`stake plus fee reserve $${usd(cost.maxTotal)} is over the $${usd(maxOrderMicro)} cap (TINY_MAX_ORDER_USD)`);
      const preview = {
        market_id: marketId,
        order: `${action} ${microToShares(amount)} ${outcome.toUpperCase()} ${orderKind === "market" ? "at market" : `at ${ppmToCents(outcomePrice)}c`} (${orderKind})`,
        sent_as: { side: yes.side, yes_price_cents: ppmToCents(yes.price), shares: microToShares(amount), kind: orderKind, reduce_only: reduce_only ?? false },
        cost: {
          stake_usd: usd(cost.stake),
          fee_reserve_usd: usd(cost.feeReserve),
          fee_if_filled_as_taker_usd: usd(cost.takerFeeAtLimit),
          max_total_usd: usd(cost.maxTotal),
          note: "Makers pay no fee. Unused fee reserve comes back when the order fills or ends.",
        },
        cap_usd: usd(maxOrderMicro),
        problems,
      };
      if (problems.length) return { ...text({ placed: false, ...preview }), isError: confirm === true };
      if (confirm !== true) return text({ placed: false, preview: true, ...preview, next: "Show this to the user. Call again with confirm: true to place it." });
      const result = await client.placeOrder({ marketId, side: yes.side, price: yes.price, amount, kind: orderKind, reduceOnly: reduce_only ?? false, tickSize: card.tick_size });
      return text({
        placed: true,
        ...(result.status === "submitted"
          ? { order_id: result.orderId, balance_seq: result.balanceSeq }
          : { note: "An earlier send of this exact order was accepted; check open_orders for it." }),
        salt: result.salt,
        ...preview,
      });
    }),
  );

  async function cancelPreview(marketId?: string, side?: Side | null) {
    const rows = await client.allOpenOrders({ marketId });
    return rows.filter((o) => !side || o.side === side).map(orderView);
  }

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order",
      description: "Cancel one of your open orders. Without confirm: true this only shows the order.",
      inputSchema: { market_id: MARKET_ID, order_id: z.string().regex(/^[1-9][0-9]*$/), confirm: confirmField },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async ({ market_id, order_id, confirm }) => {
      const marketId = market_id.toLowerCase();
      if (confirm !== true) {
        const orders = (await cancelPreview(marketId)).filter((o) => o.order_id === order_id);
        return text({ canceled: false, preview: true, would_cancel: orders, note: orders.length ? "Call again with confirm: true to cancel it." : "No open order with this id in this market." });
      }
      const frame = await client.cancelOrder({ marketId, orderId: order_id });
      return text({ canceled: true, swept: frame.body.swept });
    }),
  );

  server.registerTool(
    "cancel_market",
    {
      title: "Cancel market",
      description: "Cancel all your open orders in one market, or only its buys or sells. Without confirm: true this only lists them.",
      inputSchema: { market_id: MARKET_ID, side: z.enum(["buy", "sell"]).optional().describe("YES-side buys or sells only"), confirm: confirmField },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async ({ market_id, side, confirm }) => {
      const marketId = market_id.toLowerCase();
      if (confirm !== true) {
        const orders = await cancelPreview(marketId, side ?? null);
        return text({ canceled: false, preview: true, would_cancel: orders, next: "Call again with confirm: true to cancel these." });
      }
      const frame = await client.cancelMarket({ marketId, side: side ?? null });
      return text({ canceled: true, swept: frame.body.swept });
    }),
  );

  server.registerTool(
    "cancel_all",
    {
      title: "Cancel all",
      description: "Cancel every open order on your account, or only buys or sells. Without confirm: true this only lists them.",
      inputSchema: { side: z.enum(["buy", "sell"]).optional(), confirm: confirmField },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async ({ side, confirm }) => {
      if (confirm !== true) {
        const orders = await cancelPreview(undefined, side ?? null);
        return text({ canceled: false, preview: true, would_cancel: orders, next: "Call again with confirm: true to cancel these." });
      }
      const frame = await client.cancelAll({ side: side ?? null });
      return text({ canceled: true, swept: frame.body.swept });
    }),
  );

  return server;
}
