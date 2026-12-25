# tinyxyz-mcp

**Unofficial.** An MCP server for the [Tiny](https://tiny.xyz) prediction-market
exchange, built on the [`tinyxyz`](https://www.npmjs.com/package/tinyxyz) SDK.
This is not an official Tiny package: Tiny did not make it, has not checked it
and does not support it. Use it at your own risk.

It lets any MCP client read markets, order books and your account, watch the
sub-wallets your Tiny agents trade from, and, only if you turn it on, place and
cancel small orders.

**Status.** The read tools have been run against the live API. So have
`place_order` and `cancel_order`, once: one small post-only order, placed and
cancelled without filling. The other order kinds, `cancel_market` and
`cancel_all` have only been tested offline.

## Setup

Needs Node 22.18 or later.

```json
{
  "mcpServers": {
    "tiny": {
      "command": "npx",
      "args": ["-y", "tinyxyz-mcp"],
      "env": {
        "TINY_ADDRESS": "0x...",
        "TINY_API_KEY": "...",
        "TINY_SECRET": "..."
      }
    }
  }
}
```

| Variable | Needed for | Notes |
| - | - | - |
| `TINY_ADDRESS` | account tools | Your account's signer address, from the Tiny app |
| `TINY_API_KEY` | account tools | Your API key |
| `TINY_SECRET` | account tools | Your API secret. Never shared with the MCP client |
| `TINY_SIGNER_KEY` | trading tools | The private key that signs orders. Leave it out for read-only use |
| `TINY_WALLET` | trading tools | Your custody wallet address |
| `TINY_ALLOW_TRADING` | trading tools | Set to `1` to register the write tools. Anything else keeps them off |
| `TINY_MAX_ORDER_USD` | trading tools | Most an order may cost (stake plus fee reserve), in dollars. Default `2` |

With no variables at all, the market tools still work: they read public data.

## Tools

Read tools, always on:

| Tool | What it returns |
| - | - |
| `venue_status` | Exchange mode, clock offset, which credentials are set, whether trading tools are on |
| `list_markets` | Catalog markets by status and tag, with a cursor |
| `search_markets` | Markets whose title or slug contains your words |
| `market_details` | Catalog entry, live card (state, tick, fees) and best prices, by id, slug or market_id |
| `order_book` | YES order book in cents and shares |
| `tops` | Best bid, ask, mid and last trade for up to 64 markets |
| `public_balance` | Any account's total balance; needs no credentials |
| `balance` | Your balance, or a sub-wallet's |
| `open_orders` | Your open orders, or a sub-wallet's, optionally in one market |
| `snapshot` | Everything open on an account: orders, money held per market, uncleared fills, balance |
| `wallet_tree` | Your account and every sub-wallet under it, with a combined total |
| `agents_overview` | Each sub-wallet (each Tiny agent): balance, open orders, money held |

Write tools, only with `TINY_ALLOW_TRADING=1` and a signer key:

| Tool | What it does |
| - | - |
| `place_order` | Buy or sell YES or NO shares in one market |
| `cancel_order` | Cancel one open order |
| `cancel_market` | Cancel your open orders in one market |
| `cancel_all` | Cancel every open order on your account |

Prices are in cents (`41` is 41¢), sizes in shares, money in dollars. Buying
NO at 30¢ is sent to the exchange as selling YES at 70¢; the preview shows both.

## Safety

- Trading is off unless `TINY_ALLOW_TRADING` is exactly `1` and a signer key is set.
- Without `confirm: true`, a write tool only answers with a preview: the order,
  its stake, its fee reserve, the fee if it fills as a taker, and the total.
  Cancels list the orders they would cancel. Agents are told to show you the
  preview first, but the server cannot check that they did.
- An order whose stake plus fee reserve is over `TINY_MAX_ORDER_USD` is refused,
  even with `confirm: true`. The cap is per order. There is no daily limit, so
  only keep money in the account that you can afford to lose.
- Keep `TINY_SIGNER_KEY` on a machine you control. For an agent that runs on
  someone else's servers, leave it out and stay read-only.
- Orders are only placed for your own account. Sub-wallets can be read, not traded.
- Errors are passed back with your secret, API key and signer key removed.
- The server talks to Tiny's production hosts. Real orders use real money.

## License

MIT
