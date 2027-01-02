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
  /** When the calls were made, as it is stored, and what the table looked like then. */
  #known: { mark: string; times: number[] } | null = null;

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
    return this.#lastDay().length;
  }

  /** When each of them was made. */
  #lastDay(): number[] {
    const after = this.#clock.now() - DAY_MS;
    return this.#times()
      .map((time) => this.#clock.since(time))
      .filter((time) => time > after);
  }

  /**
   * This is asked for each frame, many times a day, and Cloudflare's free plan has a limit on the rows
   * that are read. So the calls are read again only if something else has changed them.
   */
  #times(): number[] {
    const mark = this.#mark();
    if (this.#known?.mark !== mark) {
      const rows = this.#sql
        .exec<{ at: number }>("SELECT at FROM calls WHERE backend = ?", this.#backend)
        .toArray();
      this.#known = { mark, times: rows.map(({ at }) => at) };
    }
    return this.#known.times;
  }

  /** Differs when a call was added, or the first or last one has changed. It reads three rows. */
  #mark(): string {
    const end = (order: string) =>
      `(SELECT at FROM calls WHERE backend = ? ORDER BY at ${order} LIMIT 1)`;
    return JSON.stringify(
      this.#sql
        .exec(
          `SELECT (SELECT max(rowid) FROM calls) AS newest, ${end("ASC")} AS first, ${end("DESC")} AS last`,
          this.#backend,
          this.#backend,
        )
        .one(),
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
    const over = now - DAY_MS;
    const times = this.#times().filter((time) => time > over);
    this.#sql.exec("DELETE FROM calls WHERE backend = ? AND at <= ?", this.#backend, over);
    this.#sql.exec("INSERT INTO calls (backend, at) VALUES (?, ?)", this.#backend, now);
    this.#known = { mark: this.#mark(), times: [...times, now] };
  }

  /** When there will be a call for this purpose again. Null means there is one now. */
  freeAt(purpose: CallPurpose): number | null {
    const times = this.#lastDay();
    const over = times.length - this.#allowed(purpose);
    if (over < 0) return null;
    return (times.sort((a, b) => a - b)[over] as number) + DAY_MS;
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
