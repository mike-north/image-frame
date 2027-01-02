export interface Clock {
  /** Milliseconds since 1970. */
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Clocks are corrected by less than this all the time. */
const SMALL_STEP_MS = 60_000;

/**
 * Notices when a clock is set back. Times stored before can then lie ahead, and waiting for them could take
 * days. They are never changed, because the clock may be put right again, and then they are true.
 */
export class WatchedClock implements Clock {
  readonly #clock: Clock;
  #latest = Number.NEGATIVE_INFINITY;
  #setBackAt: number | null = null;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  now(): number {
    const now = this.#clock.now();
    // The first time counts too, because nobody knows what happened before.
    if (this.#setBackAt === null || now < this.#latest - SMALL_STEP_MS) {
      this.#setBackAt = now;
      this.#latest = now;
    }
    this.#latest = Math.max(this.#latest, now);
    return now;
  }

  /** What to count from: a stored time, or if that lies ahead, when the clock was found to be set back. */
  since(time: number): number {
    const now = this.now();
    return time > now + SMALL_STEP_MS ? (this.#setBackAt ?? now) : time;
  }

  /** The same in SQL, for a column. Give it the values of `sqlValues`. */
  static readonly SINCE = (column: string) => `CASE WHEN ${column} > ? THEN ? ELSE ${column} END`;
  sqlValues(): [number, number] {
    const now = this.now();
    return [now + SMALL_STEP_MS, this.#setBackAt ?? now];
  }
}
