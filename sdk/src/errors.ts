/**
 * Typed errors mapped from `errors.md`, `rate-limits.md` and the OpenAPI specs.
 *
 * The trading host answers with frames (`{"type":…,"ts_ms":…,"body":{…}}`);
 * the account and market hosts with `{"error":"<word>"}`; the catalog with
 * `{"error":"<word>","fieldPaths":[…]}` (and a 429 whose body may not be JSON).
 */

export type Host = "trade" | "account" | "feed" | "catalog";

export interface ApiErrorInit {
  host: Host;
  status: number;
  method: string;
  path: string;
  reason: string;
  body?: unknown;
  retryAfterMs?: number;
}

/** Base class for every refusal an API host answered. */
export class TinyApiError extends Error {
  override name = "TinyApiError";
  readonly host: Host;
  readonly status: number;
  readonly method: string;
  readonly path: string;
  /** The reason word (`insufficient_funds`, `rate_limited`, `not_ready`, …). */
  readonly reason: string;
  /** The parsed response body, when there was one. */
  readonly body: unknown;
  /** How long to wait before the same request is admitted, when the server said. */
  readonly retryAfterMs: number | undefined;

  constructor(init: ApiErrorInit, message?: string) {
    super(message ?? `${init.method} ${init.host}${init.path}: ${init.status} ${init.reason}`);
    this.host = init.host;
    this.status = init.status;
    this.method = init.method;
    this.path = init.path;
    this.reason = init.reason;
    this.body = init.body;
    this.retryAfterMs = init.retryAfterMs;
  }
}

/** 400: the request is malformed. Nothing happened. */
export class BadRequestError extends TinyApiError {
  override name = "BadRequestError";
}

/** 413: the body is over 1,082 bytes (7,257 for a batch). Nothing happened. */
export class BodyTooLargeError extends BadRequestError {
  override name = "BodyTooLargeError";
}

/** 401: no X-Tiny-Cred header, or one the host did not accept (`stale_timestamp`, `bad_signature`, …). */
export class AuthError extends TinyApiError {
  override name = "AuthError";
}

/** 403: the API key named an account it cannot read. */
export class ForbiddenError extends TinyApiError {
  override name = "ForbiddenError";
}

/** 404: unknown path, order, account or market. */
export class NotFoundError extends TinyApiError {
  override name = "NotFoundError";
}

/** 405: wrong method for the path. */
export class MethodNotAllowedError extends TinyApiError {
  override name = "MethodNotAllowedError";
}

/** 429: over a rate limit. `retryAfterMs` says when the same request is admitted. */
export class RateLimitedError extends TinyApiError {
  override name = "RateLimitedError";
  get bucket(): string | undefined {
    return (this.body as { body?: { bucket?: string } } | undefined)?.body?.bucket;
  }
}

/** 503 (and the catalog's 500/504): the host did not take the request in. Safe to retry. */
export class UnavailableError extends TinyApiError {
  override name = "UnavailableError";
}

/** 422 `order_rejected`: the trading host refused the command. Nothing was placed or locked. */
export class OrderRejectedError extends TinyApiError {
  override name = "OrderRejectedError";
  private get frameBody(): Record<string, unknown> {
    return ((this.body as { body?: Record<string, unknown> } | undefined)?.body ?? {}) as Record<string, unknown>;
  }
  /** Present after `salt_too_old`: sign the next salt above it. */
  get mark(): string | undefined {
    return this.frameBody.mark as string | undefined;
  }
  get command(): string | undefined {
    return this.frameBody.command as string | undefined;
  }
  get salt(): string | undefined {
    return this.frameBody.salt as string | undefined;
  }
}

/** 422 `protection_rejected`: a heartbeat window command was refused. */
export class ProtectionRejectedError extends TinyApiError {
  override name = "ProtectionRejectedError";
}

/**
 * 504, another 5xx, a timeout or no answer from the trading host: the command
 * may have executed. Resend the identical bytes under a fresh header.
 */
export class OutcomeUnknownError extends Error {
  override name = "OutcomeUnknownError";
  readonly method: string;
  readonly path: string;
  readonly status: number | undefined;
  /** The exact body that was sent, so the caller can resend or look it up by salt. */
  readonly sentBody: string;
  constructor(method: string, path: string, sentBody: string, status: number | undefined, detail: string) {
    super(`${method} trade${path}: outcome unknown (${detail}). The command may have executed: resend the same body, or look for its salt in your open orders and user channel.`);
    this.method = method;
    this.path = path;
    this.status = status;
    this.sentBody = sentBody;
  }
}

/** The answer did not parse as the documented shape. */
export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/** Raised when an order must not be sent, before anything is signed (bad size, price, cap…). */
export class OrderValidationError extends Error {
  override name = "OrderValidationError";
}

/** Missing or malformed configuration, such as an absent TINY_SIGNER_KEY. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function retryAfterHeaderMs(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
}

/** Maps a non-success HTTP answer to a typed error. */
export function errorFromResponse(host: Host, method: string, path: string, status: number, headers: Headers, text: string): TinyApiError {
  const body = parseJson(text);
  const frame = body as { type?: string; body?: Record<string, unknown>; error?: string } | undefined;
  let reason: string = frame?.error ?? (frame?.body?.reason as string | undefined) ?? frame?.type ?? "";
  let retryAfterMs = retryAfterHeaderMs(headers);
  if (host === "trade" && frame?.type === "rate_limited") {
    const ms = Number(frame.body?.retry_after_ms);
    if (Number.isFinite(ms) && ms > 0) retryAfterMs = Math.max(retryAfterMs ?? 0, ms);
    reason = "rate_limited";
  }
  if (!reason) reason = defaultReason(status);
  const init: ApiErrorInit = { host, status, method, path, reason, body, retryAfterMs };

  if (status === 429) {
    if (host === "catalog" && retryAfterMs === undefined) init.retryAfterMs = 60_000;
    return new RateLimitedError({ ...init, reason: "rate_limited" });
  }
  if (status === 422) {
    if (frame?.type === "protection_rejected") return new ProtectionRejectedError(init);
    return new OrderRejectedError(init);
  }
  if (status === 401) return new AuthError(init);
  if (status === 403) return new ForbiddenError(init);
  if (status === 404) return new NotFoundError(init);
  if (status === 405) return new MethodNotAllowedError(init);
  if (status === 413) return new BodyTooLargeError({ ...init, reason: reason || "too_large" });
  if (status === 400) return new BadRequestError(init);
  if (status === 503 || (host === "catalog" && (status === 500 || status === 504))) return new UnavailableError(init);
  return new TinyApiError(init);
}

function defaultReason(status: number): string {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 405:
      return "method_not_allowed";
    case 413:
      return "too_large";
    case 429:
      return "rate_limited";
    case 503:
      return "unavailable";
    default:
      return `http_${status}`;
  }
}

/** Replaces every occurrence of the given secret values with "[redacted]". */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join("[redacted]");
    const bare = secret.startsWith("0x") ? secret.slice(2) : null;
    if (bare && bare.length >= 6) out = out.split(bare).join("[redacted]");
  }
  return out;
}
