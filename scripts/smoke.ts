/**
 * Live, read-only smoke test against Tiny's production hosts.
 *
 *   npm run smoke
 *
 * Without credentials it reads only the public surfaces: venue status and time,
 * the catalog, the market-data REST reads, the market channel, and the public
 * balance. With TINY_ADDRESS, TINY_API_KEY and TINY_SECRET in the environment
 * (or in a .env file next to package.json) it also makes signed GET reads on
 * account.tiny.xyz and opens the user channel.
 *
 * It never sends an order, a cancel, a heartbeat or any other POST, and it
 * never prints an address, API key or secret.
 */

import { existsSync } from "node:fs";
import { MarketStream, TinyClient, UserStream, microToDollars } from "../sdk/src/index.ts";

const ENV_FILE = new URL("../.env", import.meta.url);
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const env = process.env;
const hidden: [string, string][] = [];
for (const [key, label] of [["TINY_ADDRESS", "<address>"], ["TINY_API_KEY", "<api key>"], ["TINY_SECRET", "<secret>"], ["TINY_SIGNER_KEY", "<signer key>"], ["TINY_WALLET", "<wallet>"]] as const) {
  const value = env[key];
  if (value) hidden.push([value, label], [value.toLowerCase(), label]);
}
const hide = (text: string) => hidden.reduce((out, [value, label]) => out.split(value).join(label), text);

let failures = 0;
let passes = 0;
function check(ok: boolean, label: string, detail = ""): void {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${hide(detail)})` : ""}`);
}
const note = (label: string) => console.log(`      ${hide(label)}`);
const pause = (ms = 250) => new Promise((done) => setTimeout(done, ms));
async function step(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    check(false, label, (error as Error).message);
  }
  await pause();
}

const client = TinyClient.fromEnv(env);

console.log("Public surfaces");

await step("venue status", async () => {
  const frame = await client.status();
  check(["open", "post_only", "paused", "halted"].includes(frame.body.mode), "GET trade/v1/status", `mode ${frame.body.mode}`);
});

await step("venue time", async () => {
  const { offsetMs, rttMs } = await client.syncClock();
  check(Math.abs(offsetMs) < 5_000, "GET trade/v1/time within 5 s of this clock", `offset ${offsetMs} ms, round trip ${rttMs} ms`);
});

let marketIds: string[] = [];
await step("catalog", async () => {
  const page = await client.listMarkets({ status: "MARKET_STATUS_TRADING", pageSize: 20 });
  marketIds = page.markets.map((m) => m.onchainMarketId).filter((id): id is string => typeof id === "string");
  check(page.markets.length > 0, "catalog lists trading markets", `${page.markets.length} on the first page`);
  const first = page.markets[0];
  if (first) {
    const again = await client.getMarket(first.id);
    check(again.id === first.id, "catalog market by id");
    if (first.slug) check((await client.getMarketBySlug(first.slug)).id === first.id, "catalog market by slug");
  }
  const none = await client.listMarkets({ status: "MARKET_STATUS_CLOSED", pageSize: 3 });
  check(Array.isArray(none.markets), "an empty catalog answer comes back as an empty list", `${none.markets.length} closed`);
});

let busiest: string | undefined;
await step("market data REST", async () => {
  const ids = marketIds.slice(0, 16);
  if (!ids.length) throw new Error("no trading market to read");
  const tops = await client.tops(ids);
  check(tops.data.length + tops.unproven.length === ids.length, "GET feed/v1/top answers every market", `${tops.data.length} proven, ${tops.unproven.length} unproven`);
  busiest = tops.data.find((t) => t.best_bid !== null && t.best_ask !== null)?.market_id ?? ids[0];
  const book = await client.book(busiest!);
  const bidsSorted = book.bids.every((l, i, all) => i === 0 || all[i - 1]!.price > l.price);
  const asksSorted = book.asks.every((l, i, all) => i === 0 || all[i - 1]!.price < l.price);
  check(bidsSorted && asksSorted, "GET feed/v1/book levels sorted best first", `${book.bids.length} bids, ${book.asks.length} asks`);
  const books = await client.books(ids.slice(0, 4));
  check(books.data.length + books.unproven.length === Math.min(4, ids.length), "GET feed/v1/books");
  const cards = await client.marketCards(ids);
  check(cards.data.every((c) => c.state && typeof c.tick_size === "number"), "GET feed/v1/markets cards", `${cards.data.length} cards`);
});

await step("market channel", async () => {
  if (!busiest) throw new Error("no market to watch");
  const ids = marketIds.slice(0, 8);
  const stream = new MarketStream({ reconnect: false });
  let messages = 0;
  let gaps = 0;
  let lastSeq = 0n;
  let ordered = true;
  stream.on("message", (msg) => {
    messages++;
    if (typeof msg.seq === "string") {
      const seq = BigInt(msg.seq);
      if (lastSeq && seq !== lastSeq + 1n) ordered = false;
      lastSeq = seq;
    }
  });
  stream.on("gap", () => gaps++);
  stream.subscribe(ids);
  stream.start();
  await pause(8_000);
  const ready = ids.filter((id) => stream.isReady(id));
  check(ready.length === ids.length, "every subscribed market got a book", `${ready.length} of ${ids.length}`);
  check(ordered && gaps === 0, "seq rose by one on every message", `${messages} messages`);
  const local = stream.books.get(busiest)!;
  const top = (await client.tops([busiest])).data[0];
  stream.stop();
  if (top) {
    const same = top.best_bid === local.bestBid() && top.best_ask === local.bestAsk();
    check(same, "local book matches REST top", `local ${local.bestBid()}/${local.bestAsk()}, REST ${top.best_bid}/${top.best_ask}`);
  }
});

await step("public balance", async () => {
  const unknown = `0x${"00".repeat(19)}01`;
  try {
    await client.publicBalance(unknown);
    check(false, "unknown account answers 404 unknown_account");
  } catch (error) {
    check((error as { reason?: string }).reason === "unknown_account", "unknown account answers 404 unknown_account");
  }
});

if (!client.canReadAccount) {
  console.log("\nNo TINY_ADDRESS, TINY_API_KEY and TINY_SECRET: skipping signed reads and the user channel.");
} else {
  console.log("\nSigned reads (GET only)");
  const subs: string[] = [];

  await step("api keys", async () => {
    const frame = await client.apiKeys();
    check(frame.body.apiKeys.includes(env.TINY_API_KEY!.toLowerCase()), "GET trade/v1/auth/api-keys lists this key", `${frame.body.apiKeys.length} key(s)`);
  });

  await step("own account", async () => {
    const balance = await client.balance();
    const orders = await client.allOpenOrders();
    const snapshot = await client.snapshot();
    const tree = await client.subWallets();
    for (const [i, s] of tree.sub_wallets.entries()) {
      subs.push(s.sub_account);
      hidden.push([s.sub_account, `<sub-wallet ${i + 1}>`], [s.wallet, `<sub-wallet ${i + 1} custody>`]);
    }
    check(snapshot.orders.length === orders.length, "snapshot and /v1/orders agree on open orders", `${orders.length} open`);
    check(snapshot.subWallets.length === tree.sub_wallets.length, "snapshot and /v1/sub-wallets agree on sub-wallets", `${tree.sub_wallets.length} sub-wallets`);
    check(snapshot.incarnation === balance.anchor.incarnation, "anchors share one incarnation");
    const pub = await client.publicBalance(env.TINY_ADDRESS!);
    const total = BigInt(balance.available) + BigInt(balance.locked) + BigInt(balance.withdrawing);
    check(BigInt(pub.balance) === total, "public balance = available + locked + withdrawing", `$${microToDollars(total)}`);
  });

  for (const [i, sub] of subs.entries()) {
    await step(`sub-wallet ${i + 1}`, async () => {
      const balance = await client.balance({ account: sub });
      const orders = await client.allOpenOrders({ account: sub });
      const snapshot = await client.snapshot({ account: sub });
      check(snapshot.account === sub, `sub-wallet ${i + 1}: balance, orders and snapshot read`, `$${microToDollars(balance.available)} available, ${orders.length} open orders, parent ${snapshot.parent === null ? "null" : snapshot.parent === env.TINY_ADDRESS?.toLowerCase() ? "= TINY_ADDRESS" : snapshot.parent === env.TINY_WALLET?.toLowerCase() ? "= TINY_WALLET" : "other"}`);
      const pub = await client.publicBalance(sub);
      const total = BigInt(balance.available) + BigInt(balance.locked) + BigInt(balance.withdrawing);
      check(BigInt(pub.balance) === total, `sub-wallet ${i + 1}: public balance = available + locked + withdrawing`);
    });
  }

  console.log("\nUser channel");
  await step("user channel", async () => {
    const stream = new UserStream({
      credentials: { address: env.TINY_ADDRESS!, apiKey: env.TINY_API_KEY!, secret: env.TINY_SECRET! },
      readSnapshot: (account) => client.snapshot({ account }),
      subWallets: subs,
      clock: () => client.now(),
      reconnect: false,
    });
    let live = false;
    const confirmed = new Set<string>();
    let events = 0;
    stream.on("live", () => (live = true));
    stream.on("listen", (account, result) => result.ok && confirmed.add(account));
    stream.on("event", () => events++);
    stream.on("error", (error) => note(`user channel error: ${error.message}`));
    stream.start();
    await pause(6_000);
    check(live, "subscription accepted (PING answered PONG)");
    check(confirmed.size === subs.length, "every sub-wallet listen confirmed", `${confirmed.size} of ${subs.length}`);
    const synced = stream.accounts.filter((a) => stream.state(a) !== null);
    check(synced.length === subs.length + 1, "every account loaded from a snapshot", `${events} live events applied`);
    stream.stop();
  });
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exitCode = failures ? 1 : 0;
