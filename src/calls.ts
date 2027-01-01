import type {
  Connection,
  Device,
  DeviceStatus,
  FrameTraits,
  Image,
  MakerFields,
} from "./backends/backend.ts";
import { type Clock, WatchedClock } from "./clock.ts";
import type { Sql } from "./host.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MADE_AT = WatchedClock.SINCE("at");
/** One picture that has to be sent twice takes about this many calls after the look before it. */
const RESERVE_PER_FRAME = 15;

/**
 * What a call is for, the first to stop first: looking at a frame, starting to send a picture, or
 * sending and following one that was started.
 */
export type CallPurpose = "look" | "start" | "follow";

export class CallLimitError extends Error {
  override readonly name = "CallLimitError";
}

/** Counts every call to one maker, and stops them at a daily limit. */
export class CallLimit {
  readonly limit: number;
  /** The maker's name, for people. */
  readonly maker: string;
  readonly #sql: Sql;
  readonly #backend: string;
  readonly #clock: WatchedClock;
  readonly #frames: () => number;

  constructor(options: {
    sql: Sql;
    backend: string;
    maker: string;
    clock: Clock;
    limit: number;
    /** How many frames there are now. Each has some calls kept back for it. */
    frames: () => number;
  }) {
    this.limit = options.limit;
    this.maker = options.maker;
    this.#sql = options.sql;
    this.#backend = options.backend;
    this.#clock = new WatchedClock(options.clock);
    this.#frames = options.frames;
  }

  /** Calls made in the last 24 hours. */
  used(): number {
    return Number(
      this.#sql
        .exec(
          `SELECT count(*) AS used FROM calls WHERE backend = ? AND ${MADE_AT} > ?`,
          this.#backend,
          ...this.#clock.sqlValues(),
          this.#clock.now() - DAY_MS,
        )
        .one().used,
    );
  }

  reached(): CallLimitError {
    return new CallLimitError(
      `The daily limit of ${this.limit} calls to ${this.maker} is reached.`,
    );
  }

  /** Counts a call that is about to be made. Throws if there is none left for this purpose. */
  take(purpose: CallPurpose): void {
    if (this.freeAt(purpose) !== null) throw this.reached();
    const now = this.#clock.now();
    this.#sql.exec("DELETE FROM calls WHERE at <= ?", now - DAY_MS);
    this.#sql.exec("INSERT INTO calls (backend, at) VALUES (?, ?)", this.#backend, now);
  }

  /** When there will be a call for this purpose again. Null means there is one now. */
  freeAt(purpose: CallPurpose): number | null {
    const over = this.used() - this.#allowed(purpose);
    if (over < 0) return null;
    const row = this.#sql
      .exec(
        `SELECT ${MADE_AT} AS made_at FROM calls WHERE backend = ? AND made_at > ? ORDER BY made_at LIMIT 1 OFFSET ?`,
        ...this.#clock.sqlValues(),
        this.#backend,
        this.#clock.now() - DAY_MS,
        over,
      )
      .one();
    return Number(row.made_at) + DAY_MS;
  }

  #allowed(purpose: CallPurpose): number {
    const reserve = Math.min(this.#frames() * RESERVE_PER_FRAME, Math.floor(this.limit / 4));
    if (purpose === "look") return this.limit - 2 * reserve;
    return purpose === "start" ? this.limit - reserve : this.limit;
  }
}

/**
 * The only way to the frames for the rest of the relay. Whoever asks, a call is counted before it
 * is made, and isn't made when the day's calls are used up.
 */
export class LimitedConnection {
  readonly traits: FrameTraits;
  readonly calls: CallLimit;
  readonly #connection: Connection;

  constructor(connection: Connection, traits: FrameTraits, calls: CallLimit) {
    this.traits = traits;
    this.calls = calls;
    this.#connection = connection;
  }

  /** Only while the owner sets the relay up, because the frames may ask the owner something. */
  async pair(): Promise<void> {
    if (!this.#connection.pair) return;
    this.calls.take("look");
    await this.#connection.pair();
  }

  async listFrames(): Promise<Device[]> {
    this.calls.take("look");
    return this.#connection.listFrames();
  }

  async status(deviceId: string, purpose: CallPurpose): Promise<DeviceStatus> {
    this.calls.take(purpose);
    return this.#connection.status(deviceId);
  }

  /** Only follows a look that was counted as "start", so it may use the calls kept back. */
  async send(deviceId: string, image: Image, extra: MakerFields): Promise<void> {
    this.calls.take("follow");
    await this.#connection.send(deviceId, image, extra);
  }

  /** Something other than a picture. Only follows a look too. */
  async command(deviceId: string, command: string, parameter: unknown): Promise<MakerFields> {
    this.calls.take("start");
    return this.#connection.command(deviceId, command, parameter);
  }
}
