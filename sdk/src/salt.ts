/**
 * The order salt counter (`signing-orders.md#salts`).
 *
 * Salts are 64-bit numbers that have to keep rising. This counter starts from
 * the clock in nanoseconds and goes up by one per signature, without looking at
 * the clock again. A `salt_too_old` refusal carries a `mark`: `raise(mark)`
 * moves the counter past it.
 */

const U64_MAX = 2n ** 64n - 1n;

export class SaltCounter {
  #last: bigint | null;
  readonly #clockMs: () => number;

  /**
   * @param clockMs the clock read once, at the first signature (use the venue-corrected
   *   clock so salts are never refused `salt_ahead`).
   * @param start an explicit starting point, for tests or to resume a saved count.
   */
  constructor(clockMs: () => number = Date.now, start?: bigint | string) {
    this.#clockMs = clockMs;
    this.#last = start === undefined ? null : BigInt(start);
  }

  /** The newest salt handed out, or null before the first. */
  get last(): bigint | null {
    return this.#last;
  }

  /** The next salt as a quoted decimal string. */
  next(): string {
    if (this.#last === null) this.#last = BigInt(Math.floor(this.#clockMs())) * 1_000_000n;
    this.#last += 1n;
    if (this.#last <= 0n || this.#last > U64_MAX) throw new RangeError("salt counter left the 64-bit range");
    return this.#last.toString();
  }

  /** After `salt_too_old`, raise the counter to the refusal's `mark`; the next salt is above it. */
  raise(mark: bigint | string): void {
    const value = BigInt(mark);
    if (this.#last === null || value > this.#last) this.#last = value;
  }
}
