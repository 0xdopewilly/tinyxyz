import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SaltCounter, TinyClient } from "tinyxyz";
import { createTinyServer, optionsFromEnv } from "../src/server.ts";

// The docs' example identity (signing-orders.md). Never a real account.
const ADDRESS = "0x1a642f0e3c3af545e7acbd38b07251b3990914f1";
const SIGNER = `0x${"01".repeat(32)}`;
const WALLET = `0x${"22".repeat(20)}`;
const SECRET = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const API_KEY = "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f";
const M = "0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065";
const SUB = "0x2e3b32e80080965695f21b2336d78d8a212b214f";

const CARD = { market_id: M, state: "open", market_slug: "btc-2m", shard: 20, tags: [], event: null, trading_mode: "normal", opened_at_ms: "1788646200000", closes_at_ms: "1788649800000", tick_size: 1000, fee_rate_bps: 200, fee_exponent: 1, taker_delay_ms: 80, epoch: "4", update_seq: "1" };
const BALANCE = { anchor: { incarnation: "41", event_seq: "10" }, balance_seq: "41", available: "95850810", locked: "2075000", unverified: "810", withdrawable: "95850000", withdrawing: "0" };
const ORDER = { order_id: "281474976710663", salt: "7", market_id: M, side: "buy", kind: "gtc", reduce_only: false, price: 410000, amount: "10000000", remaining: "5000000", deadline: "0" };

interface Call { method: string; url: string; body?: string }

function fakeFetch(calls: Call[]) {
  return (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, url: url.pathname + url.search, body: init.body as string | undefined });
    const json = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    const path = url.pathname;
    if (method === "POST") {
      if (path === "/v1/orders") return json(202, { type: "order_submitted", ts_ms: "1", body: { account: ADDRESS, salt: "1", market_id: M, order_id: "99", balance_seq: "42" } });
      return json(202, { type: "cancel_accepted", ts_ms: "1", body: { account: ADDRESS, swept: 1 } });
    }
    if (url.host === "feed.tiny.xyz" && path === "/v1/markets") return json(200, { data: [CARD], unproven: [], timestamp: "1" });
    if (url.host === "feed.tiny.xyz" && path === "/v1/book") return json(200, { market_id: M, bids: [{ price: 410000, size: "1800000000", orders: 3 }], asks: [{ price: 420000, size: "1200500000", orders: 2 }], last_trade_price: 410000, timestamp: "1", epoch: "4", update_seq: "1" });
    if (path === "/v1/balance" || path === `/v1/accounts/${SUB}/balance`) return json(200, BALANCE);
    if (path === "/v1/orders" || path === `/v1/accounts/${SUB}/orders`) return json(200, { anchor: BALANCE.anchor, limit: 100, next_cursor: null, count: 1, orders: [ORDER] });
    if (path === "/v1/sub-wallets") return json(200, { anchor: BALANCE.anchor, parent: null, sub_wallets: [{ sub_account: SUB, wallet: WALLET, balance_seq: "3", available: "50000000", locked: "0", unverified: "0", withdrawable: "50000000", withdrawing: "0" }] });
    if (path === `/v1/accounts/${SUB}/snapshot`) {
      return json(200, [
        '{"type":"snapshot_begin","ts_ms":"1","body":{}}',
        `{"type":"snapshot_order","ts_ms":"1","body":${JSON.stringify({ account: SUB, ...ORDER })}}`,
        `{"type":"snapshot_balance","ts_ms":"1","body":{"account":"${SUB}","balance_seq":"3","available":"50000000","locked":"0","unverified":"0","withdrawable":"50000000","withdrawing":"0"}}`,
        `{"type":"snapshot_end","ts_ms":"1","body":{"account":"${SUB}","parent":"${WALLET}","orders":1,"locks":0,"uncleared":0,"balances":1,"sub_wallets":0,"incarnation":"41","event_seq":"5"}}`,
      ].join("\n"));
    }
    if (path.startsWith("/v1/public/accounts/")) return json(404, { error: "unknown_account" });
    return json(404, { error: "not_found" });
  }) as typeof fetch;
}

async function connect(options: { trading?: boolean; signer?: boolean; cap?: bigint } = {}) {
  const calls: Call[] = [];
  const client = new TinyClient({
    credentials: { address: ADDRESS, apiKey: API_KEY, secret: SECRET },
    signer: options.signer === false ? undefined : SIGNER,
    wallet: WALLET,
    fetch: fakeFetch(calls),
    sleep: async () => {},
    saltCounter: new SaltCounter(() => 1_797_970_611_185),
  });
  const server = createTinyServer({ client, allowTrading: options.trading, maxOrderMicro: options.cap, secrets: [SECRET, SIGNER] });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await mcp.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return { isError: result.isError === true, data: JSON.parse(content[0]!.text) };
  };
  return { mcp, call, calls };
}

const WRITE_TOOLS = ["place_order", "cancel_order", "cancel_market", "cancel_all"];

test("write tools are off by default", async () => {
  const { mcp } = await connect();
  const names = (await mcp.listTools()).tools.map((t) => t.name);
  for (const name of ["venue_status", "list_markets", "search_markets", "market_details", "order_book", "tops", "public_balance", "balance", "open_orders", "snapshot", "wallet_tree", "agents_overview"]) {
    assert.ok(names.includes(name), name);
  }
  for (const name of WRITE_TOOLS) assert.ok(!names.includes(name), name);
});

test("write tools stay off when trading is allowed but no signer key is set", async () => {
  const { mcp } = await connect({ trading: true, signer: false });
  const names = (await mcp.listTools()).tools.map((t) => t.name);
  for (const name of WRITE_TOOLS) assert.ok(!names.includes(name), name);
});

test("TINY_ALLOW_TRADING=1 with a signer registers the write tools, all marked as not read-only", async () => {
  const { mcp } = await connect({ trading: true });
  const tools = (await mcp.listTools()).tools;
  for (const name of WRITE_TOOLS) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, name);
    assert.equal(tool.annotations?.readOnlyHint, false);
  }
  assert.ok(tools.filter((t) => !WRITE_TOOLS.includes(t.name)).every((t) => t.annotations?.readOnlyHint === true));
});

test("place_order without confirm only previews: cost and fee in dollars, nothing sent", async () => {
  const { call, calls } = await connect({ trading: true, cap: 5_000_000n });
  const { data, isError } = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: 10, price_cents: 41 });
  assert.equal(isError, false);
  assert.equal(data.placed, false);
  assert.equal(data.preview, true);
  assert.equal(data.cost.stake_usd, "4.10");
  assert.equal(data.cost.fee_reserve_usd, "0.05");
  assert.equal(data.cost.max_total_usd, "4.15");
  assert.equal(data.cost.fee_if_filled_as_taker_usd, "0.04838");
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("place_order with confirm sends one signed order", async () => {
  const { call, calls } = await connect({ trading: true, cap: 5_000_000n });
  const { data } = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: "10", price_cents: "41", confirm: true });
  assert.equal(data.placed, true);
  assert.equal(data.order_id, "99");
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.match(posts[0]!.body!, /^\{"type":"new_order","body":\{"kind":"gtc","order":\{"account":"0x1a642f0e3c3af545e7acbd38b07251b3990914f1","market_id":"0x1dc1[0-9a-f]+","side":"buy","reduce_only":false,"price":410000,"amount":"10000000","salt":"\d+","deadline":"0"\},"sig":"0x[0-9a-f]{130}"\}\}$/);
});

test("the cap holds even with confirm: true (default $2)", async () => {
  const { call, calls } = await connect({ trading: true });
  const { data, isError } = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: 10, price_cents: 41, confirm: true });
  assert.equal(isError, true);
  assert.equal(data.placed, false);
  assert.match(data.problems.join(" "), /over the \$2\.00 cap/);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});

test("buying NO at 30c is sent as selling YES at 70c", async () => {
  const { call } = await connect({ trading: true });
  const { data } = await call("place_order", { market_id: M, outcome: "no", action: "buy", shares: 5, price_cents: 30 });
  assert.deepEqual([data.sent_as.side, data.sent_as.yes_price_cents], ["sell", "70"]);
  assert.equal(data.cost.stake_usd, "1.50");
});

test("orders the exchange would refuse are caught in the preview", async () => {
  const { call } = await connect({ trading: true });
  const small = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: 2, price_cents: 41 });
  assert.match(small.data.problems.join(" "), /below_min_amount/);
  const ioc = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: 2, price_cents: 41, kind: "ioc" });
  assert.match(ioc.data.problems.join(" "), /below_min_value/);
  const offGrid = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: 5, price_cents: "41.05" });
  assert.match(offGrid.data.problems.join(" "), /multiple of 1,000/);
  const confirmed = await call("place_order", { market_id: M, outcome: "yes", action: "buy", shares: 5, price_cents: "41.05", confirm: true });
  assert.equal(confirmed.isError, true);
  assert.equal(confirmed.data.placed, false);
});

test("cancel tools preview the orders they would cancel, then cancel on confirm", async () => {
  const { call, calls } = await connect({ trading: true });
  const preview = await call("cancel_all", {});
  assert.equal(preview.data.canceled, false);
  assert.equal(preview.data.would_cancel.length, 1);
  assert.equal(preview.data.would_cancel[0].order_id, "281474976710663");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  const done = await call("cancel_all", { confirm: true });
  assert.equal(done.data.canceled, true);
  const one = await call("cancel_order", { market_id: M, order_id: "281474976710663", confirm: true });
  assert.equal(one.data.canceled, true);
  const market = await call("cancel_market", { market_id: M, side: "sell" });
  assert.equal(market.data.would_cancel.length, 0, "the open order is a buy");
  const posts = calls.filter((c) => c.method === "POST").map((c) => c.url);
  assert.deepEqual(posts, ["/v1/orders/cancel-all", "/v1/orders/cancel"]);
});

test("balance, open orders, wallet tree and agents overview speak dollars, cents and shares", async () => {
  const { call } = await connect();
  const balance = await call("balance", {});
  assert.equal(balance.data.total_usd, "97.92581");
  assert.equal(balance.data.available_usd, "95.85081");
  const orders = await call("open_orders", { account: SUB });
  assert.equal(orders.data.orders[0].price_cents, "41");
  assert.equal(orders.data.orders[0].remaining_shares, "5");
  assert.equal(orders.data.orders[0].filled_shares, "5");
  const tree = await call("wallet_tree");
  assert.equal(tree.data.sub_wallets.length, 1);
  assert.equal(tree.data.combined_total_usd, "147.92581");
  const agents = await call("agents_overview");
  assert.equal(agents.data.agents[0].open_orders.length, 1);
  assert.equal(agents.data.agents[0].balance.total_usd, "50.00");
});

test("order book shows YES prices in cents", async () => {
  const { call } = await connect();
  const { data } = await call("order_book", { market_id: M, depth: 5 });
  assert.equal(data.best_bid_cents, "41");
  assert.equal(data.best_ask_cents, "42");
  assert.equal(data.spread_cents, "1");
  assert.equal(data.asks[0].shares, "1200.5");
});

test("errors come back as tool errors, with secrets scrubbed", async () => {
  const { call } = await connect();
  const { isError, data } = await call("public_balance", { account: `0x${"00".repeat(19)}01` });
  assert.equal(isError, true);
  assert.equal(data.reason, "unknown_account");
  assert.ok(!JSON.stringify(data).includes(SECRET));
});

test("account tools explain what is missing without credentials", async () => {
  const server = createTinyServer({ client: new TinyClient({ fetch: fakeFetch([]) }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);
  const result = await mcp.callTool({ name: "balance", arguments: {} });
  assert.equal(result.isError, true);
  assert.match((result.content as { text: string }[])[0]!.text, /TINY_ADDRESS, TINY_API_KEY and TINY_SECRET/);
});

test("environment: trading needs exactly TINY_ALLOW_TRADING=1; the cap parses dollars", () => {
  const base = { TINY_ADDRESS: ADDRESS, TINY_API_KEY: API_KEY, TINY_SECRET: SECRET, TINY_SIGNER_KEY: SIGNER, TINY_WALLET: WALLET };
  assert.equal(optionsFromEnv(base).allowTrading, false);
  assert.equal(optionsFromEnv({ ...base, TINY_ALLOW_TRADING: "true" }).allowTrading, false);
  assert.equal(optionsFromEnv({ ...base, TINY_ALLOW_TRADING: "1" }).allowTrading, true);
  assert.equal(optionsFromEnv(base).maxOrderMicro, 2_000_000n);
  assert.equal(optionsFromEnv({ ...base, TINY_MAX_ORDER_USD: "1.50" }).maxOrderMicro, 1_500_000n);
  assert.throws(() => optionsFromEnv({ ...base, TINY_MAX_ORDER_USD: "lots" }), /TINY_MAX_ORDER_USD/);
  assert.throws(() => optionsFromEnv({ ...base, TINY_MAX_ORDER_USD: "0" }), /above zero/);
});
