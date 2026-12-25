# Tiny tools (unofficial)

TypeScript tools for the [Tiny](https://tiny.xyz) exchange API, built by an
independent developer.

**This is not an official Tiny project.** Tiny did not make it, has not checked
it and does not support it. Use it at your own risk.

| Package | What it is |
| - | - |
| [`tinyxyz`](sdk) | The SDK: units, fees, signing, REST, market and user channels |
| [`tinyxyz-mcp`](mcp) | An MCP server on top of the SDK, so an AI agent can read Tiny. Read-only unless you turn trading on |

```bash
npm install tinyxyz      # the SDK
npx -y tinyxyz-mcp       # the MCP server
```

## Before you trade with it

- Real orders use real money, and Tiny's API is still changing.
- Reads, live streams and request signing have been run against the live API.
  So has one small post-only order, placed and cancelled without filling.
  Fills, the other order kinds, batches and the heartbeat have only been tested
  offline, against the examples in Tiny's docs, so start with the smallest order
  you can.
- Keep your signer key on a machine you control. Everything except placing,
  cancelling and setting the heartbeat window works without it.

## Work on it

```bash
npm install
npm run build
npm test             # offline
npm run smoke        # live, read-only; uses .env if present
```

Credentials go in `.env` at the repository root (it is git-ignored):
`TINY_ADDRESS`, `TINY_API_KEY`, `TINY_SECRET`, and for trading `TINY_SIGNER_KEY`
and `TINY_WALLET`. Scripts never print them.

## License

MIT
