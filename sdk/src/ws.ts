/** Small shared pieces for the two WebSocket channels. */

/** The subset of the WHATWG WebSocket both streams use (Node 22+ ships one as `globalThis.WebSocket`). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export const OPEN = 1;

export function defaultWebSocketFactory(): WebSocketFactory {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!Ctor) throw new Error("No global WebSocket: use Node 22 or later, or pass a webSocket factory");
  return (url) => new Ctor(url);
}

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export const realScheduler: Scheduler = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

type Listener = (...args: any[]) => void;

/** A minimal typed event emitter. Unlike node's, an unheard "error" never throws. */
export class Emitter<Events extends { [K in keyof Events]: (...args: any[]) => void }> {
  #listeners = new Map<keyof Events, Set<Listener>>();

  on<K extends keyof Events>(event: K, listener: Events[K]): () => void {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(listener);
    return () => this.off(event, listener);
  }

  once<K extends keyof Events>(event: K, listener: Events[K]): () => void {
    const wrapped = ((...args: unknown[]) => {
      this.off(event, wrapped as Events[K]);
      (listener as Listener)(...args);
    }) as Events[K];
    return this.on(event, wrapped);
  }

  off<K extends keyof Events>(event: K, listener: Events[K]): void {
    this.#listeners.get(event)?.delete(listener);
  }

  protected emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      try {
        listener(...args);
      } catch {
        // a listener's failure must not break the stream
      }
    }
  }
}

/** Reconnect wait: min(cap, 1 s × 2^attempt) × (0.5 to 1.5). */
export function reconnectDelay(attempt: number, random: () => number = Math.random, capMs = 30_000): number {
  return Math.round(Math.min(capMs, 1_000 * 2 ** attempt) * (0.5 + random()));
}

/** A set that forgets its oldest entries past `limit`. */
export class BoundedSet<T> {
  #items = new Set<T>();
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  has(item: T): boolean {
    return this.#items.has(item);
  }
  add(item: T): void {
    this.#items.add(item);
    if (this.#items.size > this.limit) {
      const oldest = this.#items.values().next().value as T;
      this.#items.delete(oldest);
    }
  }
  get size(): number {
    return this.#items.size;
  }
  clear(): void {
    this.#items.clear();
  }
}

export function dataToText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data as Uint8Array);
  return null;
}
