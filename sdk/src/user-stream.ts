/**
 * The user channel, `wss://account.tiny.xyz/v1/ws/user` (`account-events.md`):
 *
 * 1. connect, send the signed subscription request first, send `PING`, wait for `PONG`;
 * 2. hold events, read the snapshot, drop held events of another incarnation or at or
 *    below the anchor, apply the rest in `event_seq` order;
 * 3. take a fresh snapshot when events are missing, the incarnation changes, or an
 *    `event_tail` is further along than this state (at most one a second per account);
 * 4. after a `1013` close, events were lost: recover every account from a snapshot.
 *
 * Sub-wallets are followed with `listen`; each account keeps its own `event_seq`.
 */

import { AccountState } from "./account-state.ts";
import { type ApiCredentials, userAuthMessage } from "./cred.ts";
import type { ParsedSnapshot } from "./snapshot.ts";
import type { UserEvent } from "./types.ts";
import {
  Emitter,
  OPEN,
  type Scheduler,
  type WebSocketFactory,
  type WebSocketLike,
  dataToText,
  defaultWebSocketFactory,
  realScheduler,
  reconnectDelay,
} from "./ws.ts";

export const USER_WS_URL = "wss://account.tiny.xyz/v1/ws/user";

export interface UserStreamEvents {
  /** The session is live (PONG answered the subscription request). */
  live: () => void;
  /** An event was applied to an account's state. */
  event: (event: UserEvent, state: AccountState) => void;
  /** An account's state was replaced by a snapshot. */
  resync: (account: string, why: string, state: AccountState) => void;
  /** A listen was confirmed (empty snapshot bracket) or refused. */
  listen: (account: string, result: { ok: true } | { ok: false; reason: string }) => void;
  /** A session frame other than an event (bad_request, rate_limited, unlisten_done, …). */
  frame: (frame: Record<string, unknown>) => void;
  close: (info: { code: number; reason: string; willReconnect: boolean; eventsLost: boolean }) => void;
  error: (error: Error) => void;
}

export interface UserStreamOptions {
  credentials: ApiCredentials;
  /** Reads a snapshot: no account for your own, a sub-wallet's address for that one (TinyClient.snapshot). */
  readSnapshot: (account?: string) => Promise<ParsedSnapshot>;
  /** Sub-wallets to follow with `listen`. */
  subWallets?: string[];
  /** Venue-corrected clock in ms, for the subscription timestamp (TinyClient.now). */
  clock?: () => number;
  url?: string;
  webSocket?: WebSocketFactory;
  scheduler?: Scheduler;
  random?: () => number;
  reconnect?: boolean;
  /** At most one snapshot per account this often. Default 1,000 ms, as the docs ask. */
  minSnapshotIntervalMs?: number;
  /** Send a text PING this often to watch the session (0 = never). Default 0. */
  pingIntervalMs?: number;
}

interface Tracker {
  account: string;
  state: AccountState | null;
  anchor: { incarnation: string; seq: bigint } | null;
  last: bigint;
  held: UserEvent[];
  syncing: boolean;
  lastSync: number;
}

export class UserStream extends Emitter<UserStreamEvents> {
  readonly #creds: ApiCredentials;
  readonly #own: string;
  readonly #readSnapshot: (account?: string) => Promise<ParsedSnapshot>;
  readonly #subWallets = new Set<string>();
  readonly #trackers = new Map<string, Tracker>();
  readonly #clock: () => number;
  readonly #url: string;
  readonly #factory: WebSocketFactory;
  readonly #scheduler: Scheduler;
  readonly #random: () => number;
  readonly #reconnect: boolean;
  readonly #minSnapshotIntervalMs: number;
  readonly #pingIntervalMs: number;
  #ws: WebSocketLike | null = null;
  #live = false;
  #stopped = true;
  #attempt = 0;
  #reconnectTimer: unknown = null;
  #pingTimer: unknown = null;

  constructor(options: UserStreamOptions) {
    super();
    this.#creds = options.credentials;
    this.#own = options.credentials.address.toLowerCase();
    this.#readSnapshot = options.readSnapshot;
    for (const sub of options.subWallets ?? []) this.#subWallets.add(sub.toLowerCase());
    this.#clock = options.clock ?? Date.now;
    this.#url = options.url ?? USER_WS_URL;
    this.#factory = options.webSocket ?? defaultWebSocketFactory();
    this.#scheduler = options.scheduler ?? realScheduler;
    this.#random = options.random ?? Math.random;
    this.#reconnect = options.reconnect ?? true;
    this.#minSnapshotIntervalMs = options.minSnapshotIntervalMs ?? 1_000;
    this.#pingIntervalMs = options.pingIntervalMs ?? 0;
    this.#tracker(this.#own);
    for (const sub of this.#subWallets) this.#tracker(sub);
  }

  get live(): boolean {
    return this.#live;
  }

  /** The current state of an account (your own by default), or null until its first snapshot. */
  state(account?: string): AccountState | null {
    return this.#trackers.get((account ?? this.#own).toLowerCase())?.state ?? null;
  }

  /** Every followed account, own first. */
  get accounts(): string[] {
    return [...this.#trackers.keys()];
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#live = false;
    if (this.#reconnectTimer) this.#scheduler.clearTimeout(this.#reconnectTimer);
    if (this.#pingTimer) this.#scheduler.clearTimeout(this.#pingTimer);
    this.#reconnectTimer = this.#pingTimer = null;
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
    }
  }

  /** Follows sub-wallets on this session (1 to 10 per message are sent; a session follows at most 64). */
  listen(accounts: readonly string[]): void {
    const fresh = accounts.map((a) => a.toLowerCase()).filter((a) => a !== this.#own);
    for (const account of fresh) {
      this.#subWallets.add(account);
      const tracker = this.#tracker(account);
      if (this.#live && !tracker.anchor) void this.#resync(tracker, "listen");
    }
    if (this.#live) this.#sendListens(fresh);
  }

  unlisten(accounts: readonly string[]): void {
    const gone = accounts.map((a) => a.toLowerCase()).filter((a) => a !== this.#own);
    for (const account of gone) {
      this.#subWallets.delete(account);
      this.#trackers.delete(account);
    }
    for (let i = 0; i < gone.length; i += 10) {
      this.#send(`{"type":"unlisten","body":{"accounts":[${gone.slice(i, i + 10).map((a) => `"${a}"`).join(",")}]}}`);
    }
  }

  #sendListens(accounts: readonly string[]): void {
    for (let i = 0; i < accounts.length; i += 10) {
      this.#send(`{"type":"listen","body":{"accounts":[${accounts.slice(i, i + 10).map((a) => `"${a}"`).join(",")}]}}`);
    }
  }

  #send(text: string): void {
    if (this.#ws && this.#ws.readyState === OPEN) this.#ws.send(text);
  }

  #tracker(account: string): Tracker {
    let tracker = this.#trackers.get(account);
    if (!tracker) {
      tracker = { account, state: null, anchor: null, last: 0n, held: [], syncing: false, lastSync: -Infinity };
      this.#trackers.set(account, tracker);
    }
    return tracker;
  }

  #connect(): void {
    this.#live = false;
    const ws = this.#factory(this.#url);
    this.#ws = ws;
    ws.onopen = () => {
      // The subscription request must be the first message, within 3 seconds.
      ws.send(userAuthMessage(this.#creds, Math.floor(this.#clock() / 1000)));
      ws.send("PING");
    };
    ws.onmessage = (event) => this.#onMessage(event.data);
    ws.onerror = () => {
      // the close event follows and carries the code
    };
    ws.onclose = (event) => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#live = false;
      if (this.#pingTimer) this.#scheduler.clearTimeout(this.#pingTimer);
      const fatal = event.code === 1008;
      const eventsLost = event.code === 1013;
      if (eventsLost) {
        for (const tracker of this.#trackers.values()) {
          tracker.anchor = null;
          tracker.held = [];
        }
      }
      const willReconnect = !this.#stopped && this.#reconnect && !fatal;
      this.emit("close", { code: event.code, reason: event.reason, willReconnect, eventsLost });
      if (fatal) this.emit("error", new Error(`user channel refused the credential: ${event.code} ${event.reason}`));
      if (willReconnect) {
        const wait = eventsLost ? 1_000 + Math.round(this.#random() * 4_000) : reconnectDelay(this.#attempt, this.#random);
        this.#attempt++;
        this.#reconnectTimer = this.#scheduler.setTimeout(() => {
          this.#reconnectTimer = null;
          if (!this.#stopped) this.#connect();
        }, wait);
      }
    };
  }

  #schedulePing(): void {
    if (!this.#pingIntervalMs) return;
    this.#pingTimer = this.#scheduler.setTimeout(() => {
      this.#send("PING");
      this.#schedulePing();
    }, this.#pingIntervalMs);
  }

  /** Feeds one raw server message. Public for tests and custom transports. */
  handleMessage(data: unknown): void {
    this.#onMessage(data);
  }

  #onMessage(data: unknown): void {
    const text = dataToText(data);
    if (text === null) return;
    if (text === "PONG") {
      if (!this.#live) {
        this.#live = true;
        this.#attempt = 0;
        this.emit("live");
        this.#schedulePing();
        for (const tracker of this.#trackers.values()) if (!tracker.anchor) void this.#resync(tracker, "connected");
        this.#sendListens([...this.#subWallets]);
      }
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.emit("error", new Error("user channel sent a message that is not JSON"));
      return;
    }
    if (typeof frame.event_type === "string") {
      this.#onEvent(frame as unknown as UserEvent);
      return;
    }
    const body = (frame.body ?? {}) as Record<string, unknown>;
    if (frame.type === "snapshot_end" && typeof body.account === "string") {
      this.emit("listen", body.account, { ok: true });
    } else if (frame.type === "listen_rejected" && typeof body.account === "string") {
      this.emit("listen", body.account, { ok: false, reason: String(body.reason) });
    }
    if (frame.type !== "snapshot_begin" && frame.type !== "snapshot_end") this.emit("frame", frame);
  }

  #onEvent(event: UserEvent): void {
    const account = (event.account ?? this.#own).toLowerCase();
    const tracker = this.#tracker(account);
    if (!tracker.anchor) {
      tracker.held.push(event);
      if (!tracker.syncing && this.#live) void this.#resync(tracker, "first events");
      return;
    }
    const seq = BigInt(event.event_seq);
    const tail = event.event_type === "event_tail";
    if (event.incarnation !== tracker.anchor.incarnation || seq > tracker.last + (tail ? 0n : 1n)) {
      if (!tail) tracker.held.push(event);
      const why = event.incarnation !== tracker.anchor.incarnation ? "new incarnation" : tail ? "event_tail ahead" : `gap after ${tracker.last}`;
      void this.#resync(tracker, why);
      return;
    }
    // In step (a tail), inside the snapshot, or a repeat. Equal numbers are allowed: one market close shares one.
    if (tail || seq <= tracker.anchor.seq || seq < tracker.last) return;
    tracker.last = seq;
    const state = tracker.state!;
    if (state.apply(event)) this.emit("event", event, state);
  }

  async #resync(tracker: Tracker, why: string): Promise<void> {
    if (tracker.syncing) return;
    tracker.syncing = true;
    tracker.anchor = null;
    {
      for (let attempt = 0; !this.#stopped; attempt++) {
        const wait = tracker.lastSync + this.#minSnapshotIntervalMs - this.#scheduler.now();
        if (wait > 0) await this.#delay(wait);
        tracker.lastSync = this.#scheduler.now();
        try {
          const snapshot = await this.#readSnapshot(tracker.account === this.#own ? undefined : tracker.account);
          const state = AccountState.fromSnapshot(snapshot, tracker.state ?? undefined);
          tracker.state = state;
          tracker.anchor = { incarnation: snapshot.incarnation, seq: BigInt(snapshot.eventSeq) };
          tracker.last = tracker.anchor.seq;
          tracker.syncing = false;
          const pending = tracker.held.filter((e) => e.incarnation === snapshot.incarnation);
          tracker.held = [];
          pending.sort((a, b) => (BigInt(a.event_seq) < BigInt(b.event_seq) ? -1 : BigInt(a.event_seq) > BigInt(b.event_seq) ? 1 : 0));
          this.emit("resync", tracker.account, why, state);
          for (const event of pending) this.#onEvent(event);
          return;
        } catch (error) {
          this.emit("error", error instanceof Error ? error : new Error(String(error)));
          await this.#delay(reconnectDelay(attempt, this.#random, 10_000));
        }
      }
      tracker.syncing = false; // stopped before a snapshot arrived
    }
  }

  #delay(ms: number): Promise<void> {
    return new Promise((done) => this.#scheduler.setTimeout(done, ms));
  }
}
