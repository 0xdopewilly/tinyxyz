import { TinyClient, type TinyClientOptions } from "../src/client.ts";
import { SaltCounter } from "../src/salt.ts";
import { HMAC_SECRET, SIGNER_ADDRESS, SIGNER_KEY, WALLET } from "./vectors.ts";

export interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export type Reply = { status: number; body?: string; headers?: Record<string, string> } | Error;

/** A fetch that answers from a queue (or a handler) and records every request. */
export function fakeFetch(replies: Reply[] | ((req: Recorded) => Reply)) {
  const calls: Recorded[] = [];
  const fetch = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    const req: Recorded = {
      url: String(url),
      method: init.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body as string | undefined,
    };
    calls.push(req);
    const reply = typeof replies === "function" ? replies(req) : replies.shift();
    if (!reply) throw new Error(`no reply queued for ${req.method} ${req.url}`);
    if (reply instanceof Error) throw reply;
    return new Response(reply.body ?? "", { status: reply.status, headers: reply.headers });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

export const API_KEY = "7d2e4f10-3b9a-4c6e-8f21-5a7b9c0d1e2f";

/** A client signing with the docs' example key, a fixed clock and no real sleeps. */
export function testClient(fetch: typeof globalThis.fetch, options: TinyClientOptions = {}) {
  const sleeps: number[] = [];
  const client = new TinyClient({
    credentials: { address: SIGNER_ADDRESS, apiKey: API_KEY, secret: HMAC_SECRET },
    signer: SIGNER_KEY,
    wallet: WALLET,
    fetch,
    clock: () => 1_797_970_611_185,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    saltCounter: new SaltCounter(() => 1_797_970_611_185, "1797970611184999999"),
    ...options,
  });
  return { client, sleeps };
}

export const submitted = (salt: string, orderId = "281474976710663") => ({
  status: 202,
  body: `{"type":"order_submitted","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","salt":"${salt}","market_id":"0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065","order_id":"${orderId}","balance_seq":"42"}}`,
});

export const rejected = (reason: string, extra = "") => ({
  status: 422,
  body: `{"type":"order_rejected","ts_ms":"1","body":{"account":"${SIGNER_ADDRESS}","salt":"7","command":"new_order","market_id":"0x1dc12646cf5dd73c1647baa714b5f21a393a14e43d41536c7089c66e8ed39065","order_id":"0","reason":"${reason}"${extra}}}`,
});
