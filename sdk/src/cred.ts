/**
 * The X-Tiny-Cred request signature (`signing-requests.md`).
 *
 * HMAC-SHA256, keyed with the decoded secret, over four lines: the timestamp,
 * the METHOD, the path without its query, and the body. The result is written
 * as padded base64url, 44 characters long.
 */

import { createHmac } from "node:crypto";

export interface ApiCredentials {
  /** Your account address (the signer address), 0x and 40 hex. */
  address: string;
  /** Your API key, a lowercase UUID. */
  apiKey: string;
  /** Your API secret, base64url of 32 bytes. Never sent anywhere. */
  secret: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function decodeSecret(secret: string): Buffer {
  if (!/^[A-Za-z0-9_\-+/]+=*$/.test(secret)) throw new Error("TINY_SECRET is not base64url");
  const key = Buffer.from(secret, "base64url");
  if (key.length !== 32) throw new Error(`TINY_SECRET must decode to 32 bytes, got ${key.length}`);
  return key;
}

/** The HMAC signature for one request. `path` may carry a query string; it is cut off. */
export function signRequest(secret: string, timestamp: string | number, method: string, path: string, body = ""): string {
  const cleanPath = path.split("?")[0]!;
  const message = `${timestamp}\n${method.toUpperCase()}\n${cleanPath}\n${body}`;
  return createHmac("sha256", decodeSecret(secret)).update(message).digest("base64").replaceAll("+", "-").replaceAll("/", "_");
}

export function checkCredentials(creds: ApiCredentials): void {
  if (!ADDRESS.test(creds.address)) throw new Error("TINY_ADDRESS must be 0x and 40 hex digits");
  if (!UUID.test(creds.apiKey)) throw new Error("TINY_API_KEY must be a lowercase UUID");
  decodeSecret(creds.secret);
}

/** The X-Tiny-Cred header value. Build a new one for every request, including a retry. */
export function credHeader(creds: ApiCredentials, timestampSeconds: number, method: string, path: string, body = ""): string {
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0) throw new RangeError("timestamp must be unix seconds");
  const signature = signRequest(creds.secret, timestampSeconds, method, path, body);
  return `key ${creds.address.toLowerCase()} ${creds.apiKey} ${timestampSeconds} ${signature}`;
}

/**
 * The user channel's first message: keys in this order, no spaces, the address
 * lowercase, timestamp a JSON number, signed over GET /v1/ws/user with an empty body.
 */
export function userAuthMessage(creds: ApiCredentials, timestampSeconds: number): string {
  const signature = signRequest(creds.secret, timestampSeconds, "GET", "/v1/ws/user", "");
  return `{"auth":{"address":"${creds.address.toLowerCase()}","apiKey":"${creds.apiKey}","signature":"${signature}","timestamp":${timestampSeconds}},"type":"user"}`;
}
