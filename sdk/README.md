# tinyxyz

**Unofficial.** A TypeScript SDK for the [Tiny](https://tiny.xyz) exchange API
(prediction markets settled in USDC on Monad). This is not an official Tiny
package: Tiny did not make it, has not checked it and does not support it. Use
it at your own risk.

```bash
npm install tinyxyz
```

Needs Node 22.18 or later. One runtime dependency: `viem`, for EIP-712 signing.

**Status.** Reads, live streams and request signing have been run against the
live API. So has one small post-only order, placed and cancelled without
filling. Fills, the other order kinds, batches and the heartbeat have only been
tested offline, against the examples in Tiny's docs, so start with the smallest
order you can.

## What it covers

- **Units.** Prices in parts per million, sizes in micro-shares, money in
  micro-dollars, as `bigint` or quoted strings. Exact converters to and from
  cents, shares and dollars that refuse extra precision instead of rounding.
- **Fees.** The taker fee, the fee reserve an order locks, and a cost estimate,
  matching every worked example in the fee docs.
- **Signing.** `X-Tiny-Cred` request headers, and EIP-712 signatures for orders
  and all five cancel verbs. Both signatures in the docs reproduce byte for byte.
- **Exact bodies.** Order, batch, cancel and heartbeat bodies built with keys
  in order, no spaces and lowercase hex.
- **Salts.** A counter seeded once from the clock, with `raise(mark)` and
  automatic recovery from `salt_too_old`.
- **Retries.** A send whose outcome is unknown is retried with the same bytes
  under a fresh header. `salt_reused` on a retry is reported as accepted.
- **REST.** Catalog, market data, trading, account reads, sub-wallets and the
  public balance, with typed errors and rate-limit waits.
- **Market channel.** Local order books with `seq` gap detection and resync.
- **User channel.** Authentication, events applied in `event_seq` order, gap and
  incarnation recovery from snapshots, and sub-wallet `listen`.

## Quick look

```ts
import { TinyClient, centsToPpm, sharesToMicro, microToDollars } from "tinyxyz";

// TINY_ADDRESS, TINY_API_KEY, TINY_SECRET; add TINY_SIGNER_KEY and TINY_WALLET to trade.
const tiny = TinyClient.fromEnv();
await tiny.syncClock();

const { markets } = await tiny.listMarkets({ status: "MARKET_STATUS_TRADING", pageSize: 5 });
const marketId = markets[0]!.onchainMarketId!;
const book = await tiny.book(marketId);

const balance = await tiny.balance();
console.log(microToDollars(balance.available));

// 5 shares of YES at 41 cents, resting until cancelled
const placed = await tiny.placeOrder({
  marketId,
  side: "buy",
  price: centsToPpm("41"),
  amount: sharesToMicro("5"),
  kind: "gtc",
});
```

Following live data:

```ts
import { MarketStream, UserStream } from "tinyxyz";

const market = new MarketStream();
market.on("book", (id, book) => console.log(id, book.bestBid(), book.bestAsk()));
market.subscribe([marketId]);
market.start();

const user = new UserStream({
  credentials: { address: process.env.TINY_ADDRESS!, apiKey: process.env.TINY_API_KEY!, secret: process.env.TINY_SECRET! },
  readSnapshot: (account) => tiny.snapshot({ account }),
  clock: () => tiny.now(),
});
user.on("event", (event, state) => console.log(event.event_type, state.balance?.available));
user.start();
```

## Tests

`npm test` runs the unit tests offline. They include the HMAC vectors, both
EIP-712 signatures and the exact request bodies from the docs, and every fee
example. `npm run smoke` at the repository root runs a short read-only check
against the live hosts; it never sends an order.

## License

MIT
