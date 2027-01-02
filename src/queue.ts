import { createHash } from "node:crypto";
import {
  BACKEND_REASONS,
  BackendError,
  type BackendFailure,
  type BackendReason,
  type Device,
  type DeviceStatus,
  type FrameTraits,
  type Image,
  type MakerFields,
} from "./backends/backend.ts";
import { CallLimitError, type CallPurpose, type LimitedConnection } from "./calls.ts";
import { type Clock, WatchedClock } from "./clock.ts";
import { RelayError } from "./errors.ts";
import type { Sql, SqlValue } from "./host.ts";
import type { Picture } from "./picture.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

/** Looks nobody asked for are rare. A change made elsewhere is also noticed just before sending. */
const IDLE_LOOK_MS = 12 * 60 * MINUTE;
/** A look for someone who asks is skipped if the last one is more recent than this. */
const RECENT_LOOK_MS = 5 * MINUTE;
/** How long someone who asks waits for it. */
const LOOK_WAIT_MS = 5 * SECOND;
/** A look this recent serves for sending too. */
const SAME_LOOK_MS = 15 * SECOND;
/** Looks after sending a picture that may still show late, counted from then. */
const LATE_LOOKS_MS = [5 * MINUTE, 12 * MINUTE, 25 * MINUTE];
const RETRY_MS = MINUTE;
const MAX_RETRY_MS = 10 * MINUTE;
const GIVE_UP_MS = 60 * MINUTE;
/** A change within this time of sending may still be ours. */
const LATE_CHANGE_MS = 30 * MINUTE;
const KEEP_TASKS_MS = 30 * DAY;
/** When something that should have been done wasn't, for a reason nobody foresaw. */
const STUCK_MS = 10 * MINUTE;

/** Follows the problem in a message, so that #giveUp can find the problem again. */
const UNSURE = "It isn't known yet whether the frame got it.";
const SILENT = "The frame's maker doesn't say which picture is showing.";
const LEFT = "The frame is no longer in the account.";
const RESTORED = "The relay's data was put back from a copy, so this may be an old picture.";
const REPLACED = "A newer picture for this frame took its place, so this one was not sent.";

export const TASK_STATES = [
  /** Not sent yet: the frame rests, is offline, or the day's calls are used up. */
  "waiting",
  "sending",
  /** The maker accepted it. Drawing follows. */
  "sent",
  /** The maker reports it as the current picture. Only a look at the wall proves it. */
  "probably_showing",
  /** It was sent, but the maker never reported it as the current picture. */
  "unconfirmed",
  "failed",
  "cancelled",
  /** A newer picture took its place before it was sent. */
  "replaced",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** Why a picture was never shown, for programs. Each comes with one of the messages for people. */
export const TASK_ERRORS = [
  ...(Object.keys(BACKEND_REASONS) as BackendReason[]),
  /** The day's calls to the maker were used up for as long as it was tried. */
  "limit_reached",
  /** Its `send_before` came first. */
  "expired",
] as const;
export type TaskError = (typeof TASK_ERRORS)[number];

/** The picture is over, and may have reached the frame. */
const WAS_SENT = "state IN ('unconfirmed', 'probably_showing')";

const UNFINISHED: readonly TaskState[] = ["waiting", "sending", "sent"];
export const isFinished = (state: TaskState): boolean => !UNFINISHED.includes(state);

export interface Task {
  task_id: string;
  frame_id: string;
  state: TaskState;
  finished: boolean;
  /** For people. */
  message: string;
  /** The fingerprint of what the sender gave. See `Picture`. */
  etag: string;
  /** What the sender calls the picture. */
  reference: string | null;
  created_at: string;
  /** While it waits: when it will probably be sent. */
  sends_at: string | null;
  sent_at: string | null;
  finished_at: string | null;
  // The rest is only in the REST API, because the tools are frozen.
  send_before: string | null;
  /** Why it failed. Null if it didn't, or if the reason has no name. */
  error_code: TaskError | null;
  /** Tries that may have reached the frame. */
  attempts: number;
}

export type Receipt = Pick<Task, "task_id" | "reference" | "etag" | "sent_at">;

export interface FrameView {
  frame_id: string;
  /** As `backend` in the limits. Only REST says it, because the tools are frozen. */
  maker: string;
  name: string;
  room: string | null;
  model: string;
  /** The size of picture it takes, in pixels, if the owner has filled it in. */
  width: number | null;
  height: number | null;
  orientation: "portrait" | "landscape" | "square" | null;
  online: boolean | null;
  battery: number | null;
  needs_update: boolean | null;
  /** When the maker last answered about this frame. */
  checked_at: string | null;
  last_changed_at: string | null;
  last_changed_by: "relay" | "elsewhere" | null;
  /** A name for the picture that the maker last reported. Only in the REST API. */
  picture_key: string | null;
  offline_since: string | null;
  checks_failing_since: string | null;
  offline_is_normal: boolean;
  /** The earliest time at which a new picture could be sent. */
  next_send_at: string;
  /**
   * A receipt for the last picture the relay sent to it. Whether that is still showing is another
   * matter: see last_changed_by.
   */
  last_sent: Receipt | null;
  /** What else the maker reports, by its own names. */
  maker_fields: MakerFields;
  max_file_bytes: number;
  /** The picture waiting or being sent, or else the last one. */
  task: Task | null;
}

export interface TaskInput {
  frame_id: string;
  request_id?: string | undefined;
  reference?: string | undefined;
  /** From then on it isn't sent any more, nor sent again. */
  send_before?: number | undefined;
}

export interface FrameDetails {
  room?: string | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
}

// Type aliases, because the SQL types need an index signature.
type FrameRow = {
  frame_id: string;
  backend: string;
  device_id: string;
  present: number;
  name: string;
  model: string;
  room: string | null;
  width: number | null;
  height: number | null;
  online: number | null;
  battery: number | null;
  firmware: string | null;
  image_key: string | null;
  changed_at: number | null;
  changed_by: "relay" | "elsewhere" | null;
  /** When the current rest began. Null until the frame was first looked at. */
  rested_from: number | null;
  /** When a look was last tried. */
  polled_at: number;
  /** When a look last worked. */
  seen_at: number | null;
  /** JSON: what the maker's list and status say beyond the fields above. */
  listed_extra: string | null;
  status_extra: string | null;
  /** 1 if the maker stopped saying which picture is showing. */
  silent: number | null;
  /** The first of the looks in a row that found it offline. */
  offline_since: number | null;
  /** The first of the looks in a row that got no status. */
  failing_since: number | null;
  /** Made up when first needed, so that nobody can guess what a picture_key was made from. */
  salt: string | null;
};

type TaskRow = {
  seq: number;
  task_id: string;
  frame_id: string;
  request_id: string | null;
  etag: string;
  reference: string | null;
  state: TaskState;
  message: string;
  created_at: number;
  not_before: number;
  /** When the current run of refused tries began. Null again once one may have arrived. */
  failing_since: number | null;
  sent_at: number | null;
  ended_at: number | null;
  attempts: number;
  baseline_key: string | null;
  extra_etag: string | null;
  send_before: number | null;
  error_code: TaskError | null;
};
/** Everything but the picture, which is read only to send it. */
const TASK_COLUMNS =
  "seq, task_id, frame_id, request_id, etag, reference, state, message, created_at, not_before, failing_since, sent_at, ended_at, attempts, baseline_key, extra_etag, send_before, error_code";

type Plan = { at: number; what: "look" | "send" | "follow" | "expire" };

export interface QueueOptions {
  sql: Sql;
  clock: Clock;
  /** Null while that maker isn't set up. */
  connection(backend: string): LimitedConnection | null;
  traits(backend: string): FrameTraits;
  /** Whether this relay offers that maker. It may know frames from before, when it did. */
  offers(backend: string): boolean;
  /** Called when there may be something to do sooner than before. */
  wake(): void;
  /** Ends the message of every waiting task. */
  whileWaiting?: string | undefined;
}

const OFFLINE = "The frame is offline.";
const AGAIN = "It will be tried again.";

/** "a minute" or "5 minutes", rounded up. */
const inMinutes = (ms: number): string => {
  const minutes = Math.ceil(ms / MINUTE);
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
};

const iso = (time: number | null): string | null =>
  time === null ? null : new Date(time).toISOString();

const textOf = (error: unknown): string =>
  error instanceof BackendError || error instanceof CallLimitError
    ? error.message
    : "The frame's maker gave an answer that could not be used.";

/** Whether a picture was sent once, and then refused when it was sent again. */
const wasRefused = ({ state, attempts, failing_since }: TaskRow): boolean =>
  state === "sent" && attempts === 1 && failing_since !== null;

const codeOf = (error: unknown): TaskError | null =>
  error instanceof CallLimitError
    ? "limit_reached"
    : error instanceof BackendError
      ? error.reason
      : null;

const isOver = ({ send_before }: TaskRow, now: number): boolean =>
  send_before !== null && send_before <= now;

/** The whole chain, for the owner's own logs. */
function causesOf(error: unknown): string {
  const parts: string[] = [];
  for (let at = error; at instanceof Error; at = at.cause) parts.push(`${at.name}: ${at.message}`);
  return parts.join(" < ");
}

/** When to look at a frame after sending to it: once early for a stuck one, then when it's due. */
export function checkTimes({ drawMs, confirmMs, suspiciouslyFastMs }: FrameTraits): number[] {
  const times = suspiciouslyFastMs > 0 ? [suspiciouslyFastMs * 0.6] : [];
  let gap = Math.max(drawMs / 4, 5 * SECOND);
  for (let at = drawMs; at < GIVE_UP_MS; gap *= 2) {
    times.push(at);
    // At confirmMs it is decided whether to send again, so there is always a look then.
    at = at < confirmMs ? Math.min(at + gap, confirmMs) : at + gap;
  }
  return [...times, GIVE_UP_MS];
}

/** Whether a firmware version such as "V1.3-2.2" is older than another. */
export function isOlder(version: string, other: string): boolean {
  const numbers = (text: string) => (text.match(/\d+/g) ?? []).map(Number);
  const [a, b] = [numbers(version), numbers(other)];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/**
 * Sends pictures one at a time per frame, with the rest each frame needs. Everything is stored
 * before anything is sent, so the relay carries on where it stopped.
 */
export class FrameQueue {
  readonly #options: QueueOptions;
  readonly #sql: Sql;
  /** The frames that `tick` is working on. Each is worked on by itself, and only once at a time. */
  readonly #busy = new Set<string>();
  readonly #observing = new Map<string, Promise<DeviceStatus>>();
  readonly #lastLook = new Map<string, { at: number; status: DeviceStatus }>();
  readonly #waiters = new Map<string, Set<() => void>>();
  /** Tasks whose picture was sent so long before a start that a change no longer proves anything. */
  readonly #interrupted = new Set<string>();
  readonly #clock: WatchedClock;

  constructor(options: QueueOptions) {
    this.#options = options;
    this.#sql = options.sql;
    this.#clock = new WatchedClock(options.clock);
  }

  // ---- Frames

  /** Notes which frames an account has. Known ones keep their id, even when they are renamed. */
  sync(backend: string, devices: Device[]): void {
    // What was known of a frame before it left the account says nothing once it's back.
    this.#sql.exec(
      "UPDATE frames SET offline_since = NULL, failing_since = NULL WHERE backend = ? AND present = 0",
      backend,
    );
    this.#sql.exec("UPDATE frames SET present = 0 WHERE backend = ?", backend);
    for (const { device_id, name, model, room, extra } of devices) {
      const listed_extra = JSON.stringify(extra);
      const known = this.#frameRows(
        "SELECT * FROM frames WHERE backend = ? AND device_id = ?",
        backend,
        device_id,
      )[0];
      if (known) {
        this.#setFrame(known.frame_id, {
          present: 1,
          name,
          model,
          listed_extra,
          ...(room && { room }),
        });
      } else {
        this.#sql.exec(
          "INSERT INTO frames (frame_id, backend, device_id, name, model, room, listed_extra) VALUES (?, ?, ?, ?, ?, ?, ?)",
          this.#newFrameId(name),
          backend,
          device_id,
          name,
          model,
          room ?? null,
          listed_extra,
        );
      }
    }
    for (const row of this.#rows<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE state = 'waiting'
       AND frame_id IN (SELECT frame_id FROM frames WHERE present = 0)`,
    )) {
      this.#finishTask(row, "failed", `${LEFT} Nothing was sent.`, "frame_unknown");
    }
    this.#options.wake();
  }

  frames(): FrameView[] {
    const rows = this.#frameRows("SELECT * FROM frames WHERE present = 1 ORDER BY name").filter(
      ({ backend }) => this.#options.offers(backend),
    );
    return rows.map((row) => this.#toView(row, rows));
  }

  frame(frameId: string): FrameView {
    this.#frame(frameId);
    // Found above, so it is in the list.
    return this.frames().find((frame) => frame.frame_id === frameId) as FrameView;
  }

  /** Whether a device is one that displays art. One that has left the account still counts. */
  isFrame(backend: string, deviceId: string): boolean {
    return (
      this.#rows("SELECT 1 FROM frames WHERE backend = ? AND device_id = ?", backend, deviceId)
        .length > 0
    );
  }

  countFrames(backend: string): number {
    return this.#rows("SELECT 1 FROM frames WHERE backend = ? AND present = 1", backend).length;
  }

  backendOf(frameId: string): string {
    return this.#frame(frameId).backend;
  }

  /** What the maker's API doesn't say. Left out: unchanged. Null: forgotten. */
  describe(frameId: string, details: FrameDetails): FrameView {
    const { frame_id, width, height } = this.#frame(frameId);
    const given = Object.fromEntries(
      Object.entries(details).filter(([, value]) => value !== undefined),
    );
    const size = { width, height, ...given };
    if ((size.width === null) !== (size.height === null)) {
      throw new RelayError(
        "invalid_input",
        "A size needs both a width and a height.",
        "Give both, or leave both out.",
      );
    }
    this.#setFrame(frame_id, given);
    return this.frame(frameId);
  }

  /**
   * Looks at frames because someone asks, unless that was done minutes ago. It never rejects, and
   * a slow answer is noted when it comes.
   */
  async refresh(frameIds?: string[]): Promise<void> {
    const now = this.#clock.now();
    const old = this.#frameRows("SELECT * FROM frames WHERE present = 1").filter(
      (row) =>
        (frameIds?.includes(row.frame_id) ?? true) &&
        now - row.polled_at >= RECENT_LOOK_MS &&
        // While a picture is on its way, the usual checks follow it.
        !this.#active(row.frame_id),
    );
    if (old.length === 0) return;
    const looks = Promise.allSettled(old.map((row) => this.#observe(row, "look")));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise((resolve) => {
      timer = setTimeout(resolve, LOOK_WAIT_MS);
    });
    await Promise.race([looks, enough]);
    clearTimeout(timer);
  }

  /** Asks the maker for a fresh link to the picture that it believes is showing. */
  async currentPicture(frameId: string) {
    const row = this.#frame(frameId);
    let status: DeviceStatus;
    try {
      status = await this.#observe(row, "look");
    } catch (error) {
      throw new RelayError(
        error instanceof CallLimitError ? "limit_reached" : "backend_failed",
        textOf(error),
        "Try again later.",
      );
    }
    const frame = this.frame(frameId);
    const until = this.#clock.now() + this.#options.traits(row.backend).imageUrlMs;
    return {
      frame_id: frameId,
      image_url: status.image_url,
      image_url_expires_at: status.image_url ? iso(until) : null,
      last_changed_at: frame.last_changed_at,
      last_changed_by: frame.last_changed_by,
      picture_key: this.#pictureKey(this.#known(frameId), status.image_key),
    };
  }

  /**
   * Passes on something other than a picture. It isn't queued: it may well redraw the frame, so it is
   * refused while the frame rests, and the frame rests after it.
   */
  async command(frameId: string, command: string, parameter: unknown): Promise<MakerFields> {
    const row = this.#frame(frameId);
    this.#mustBeRested(frameId);
    try {
      const { online } = await this.#observe(row, "start");
      if (online === false) throw new BackendError("retry", "The frame is offline.");
      // From here to the call nothing else can run, so two commands can't both find it rested.
      this.#mustBeRested(frameId);
      // As it is stored, because it is put back or compared below.
      const restedFrom = () =>
        this.#rows<{ rested_from: number | null }>(
          "SELECT rested_from FROM frames WHERE frame_id = ?",
          frameId,
        )[0]?.rested_from ?? null;
      const rested_from = restedFrom();
      const sentAt = this.#clock.now();
      this.#setFrame(frameId, { rested_from: sentAt });
      this.#lastLook.delete(frameId);
      try {
        return await this.#connection(row).command(row.device_id, command, parameter);
      } catch (error) {
        const nothingDone = !(error instanceof BackendError) || error.failure !== "unknown";
        // A look in the meantime may have shown a change, and then the frame rests from that.
        if (nothingDone && restedFrom() === sentAt) {
          this.#setFrame(frameId, { rested_from });
          // A picture given in the meantime doesn't have to wait for that rest.
          this.#options.wake();
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof RelayError) throw error;
      const unsure = error instanceof BackendError && error.failure === "unknown";
      throw new RelayError(
        error instanceof CallLimitError ? "limit_reached" : "backend_failed",
        textOf(error),
        unsure
          ? "It may have been done, so look at the frame before trying again."
          : "The frame was not changed.",
        { cause: error },
      );
    }
  }

  // ---- Tasks

  add(input: TaskInput & { picture: Picture }): Task {
    const { picture, request_id } = input;
    const frame = this.#frame(input.frame_id);
    const now = this.#clock.now();
    const earlier = this.repeated(input, picture);
    if (earlier) return earlier;
    const { send_before = null } = input;
    if (send_before !== null && send_before <= now) {
      throw new RelayError(
        "invalid_input",
        "send_before is already over.",
        `Give a time after ${iso(now)}, or leave it out.`,
      );
    }
    const waiting = this.#waiting(frame.frame_id);
    if (waiting) this.#finishTask(waiting, "replaced", REPLACED);
    this.#sql.exec(
      `DELETE FROM tasks WHERE ended_at < ? AND seq NOT IN (SELECT max(seq) FROM tasks GROUP BY frame_id)
       AND seq NOT IN (SELECT max(seq) FROM tasks WHERE ${WAS_SENT} GROUP BY frame_id)`,
      now - KEEP_TASKS_MS,
    );
    const taskId = `task_${crypto.randomUUID()}`;
    this.#sql.exec(
      `INSERT INTO tasks (task_id, frame_id, request_id, etag, reference, kind, image, extra, extra_etag, send_before, state, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', '', ?)`,
      taskId,
      frame.frame_id,
      request_id ?? null,
      picture.etag,
      input.reference ?? null,
      picture.image.kind,
      picture.image.value,
      picture.extra?.json ?? null,
      picture.extra?.etag ?? null,
      send_before,
      now,
    );
    this.#options.wake();
    return this.task(taskId);
  }

  /** The task that an earlier call with the same request_id made. */
  repeated({ frame_id, request_id }: TaskInput, { etag, extra }: Picture): Task | undefined {
    if (request_id === undefined) return undefined;
    const row = this.#tasks("request_id = ?", request_id)[0];
    if (!row) return undefined;
    const same = row.etag === etag && row.extra_etag === (extra?.etag ?? null);
    if (same && row.frame_id === frame_id) return this.#toTask(row);
    throw new RelayError(
      "invalid_input",
      "That request_id was already used for another picture or frame.",
      "Use a new request_id for each new picture.",
    );
  }

  task(taskId: string): Task {
    return this.#toTask(this.#task(taskId));
  }

  /** Answers as soon as the task is finished, or after `ms` with where it stands. */
  async wait(taskId: string, ms: number): Promise<Task> {
    const task = this.task(taskId);
    if (task.finished || ms <= 0) return task;
    await new Promise<void>((resolve) => {
      const waiters = this.#waiters.get(taskId) ?? new Set();
      this.#waiters.set(taskId, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (waiters.size === 0) this.#waiters.delete(taskId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
    return this.task(taskId);
  }

  cancel(taskId: string): Task {
    const row = this.#task(taskId);
    if (row.state === "cancelled") return this.#toTask(row);
    if (row.state !== "waiting") {
      throw new RelayError(
        "too_late",
        `That picture can't be cancelled: its state is already "${row.state}".`,
        "To change the frame again, send another picture.",
      );
    }
    this.#finishTask(row, "cancelled", "Cancelled before it was sent. The frame was not changed.");
    return this.task(taskId);
  }

  // ---- Working through it

  /** Call it after a stop that may have been long, before anything else is done. */
  resume(): void {
    // The hour of tries starts again, because nothing was tried in the meantime.
    this.#sql.exec("UPDATE tasks SET failing_since = NULL, not_before = 0 WHERE state = 'waiting'");
    const longAgo = this.#clock.now() - LATE_CHANGE_MS;
    for (const { task_id } of this.#tasks(
      "state IN ('sending', 'sent') AND sent_at < ?",
      longAgo,
    )) {
      this.#interrupted.add(task_id);
    }
  }

  /**
   * Call it when the data is a copy from earlier, before anything else is done. Nobody knows what was sent
   * since, so nothing of then is sent any more, and each frame rests from the first look at it.
   */
  restored(): void {
    for (const row of this.#tasks("state = 'waiting'")) {
      this.#finishTask(
        row,
        "failed",
        `${RESTORED} It was not sent. Send it again if you still want it.`,
      );
    }
    for (const row of this.#tasks("state IN ('sending', 'sent')")) {
      this.#giveUp(row, `${RESTORED} It isn't known whether it is showing.`);
    }
    this.#sql.exec(
      "UPDATE frames SET rested_from = NULL, polled_at = 0, changed_by = NULL, silent = NULL",
    );
  }

  /** When `tick` next has something to do. Null when there are no frames. */
  nextAt(): number | null {
    const times = this.#frameRows("SELECT * FROM frames")
      .map((row) =>
        // It calls `wake` when it is done. If the relay stops before that, this is when it goes on.
        this.#busy.has(row.frame_id) ? this.#clock.now() + MINUTE : this.#plan(row)?.at,
      )
      .filter((at) => at !== undefined);
    return times.length > 0 ? Math.min(...times) : null;
  }

  /**
   * Does whatever is due by the clock, and ends when that is done. It may be called again before, because
   * a maker that hangs must not hold up the other frames. What is still under way is left alone then.
   */
  async tick(): Promise<void> {
    const steps: Promise<void>[] = [];
    for (const frame of this.#frameRows("SELECT * FROM frames")) {
      if (this.#busy.has(frame.frame_id)) continue;
      const plan = this.#plan(frame);
      if (!plan || plan.at > this.#clock.now()) continue;
      this.#busy.add(frame.frame_id);
      steps.push(
        this.#step(frame, plan)
          .finally(() => {
            this.#busy.delete(frame.frame_id);
            this.#options.wake();
          })
          .catch((error: unknown) => {
            console.warn("A frame could not be checked.", frame.frame_id, textOf(error));
          }),
      );
    }
    await Promise.all(steps);
  }

  /** The next thing to do for a frame, and when. */
  #plan(frame: FrameRow): Plan | null {
    const plan = this.#planFor(frame);
    const end = this.#waiting(frame.frame_id)?.send_before ?? null;
    if (end === null) return plan;
    // Without its maker, a picture can still run out of time.
    const mayEnd = plan ? plan.at >= end : !this.#options.offers(frame.backend);
    if (!mayEnd) return plan;
    return { what: "expire", at: end };
  }

  #planFor(frame: FrameRow): Plan | null {
    const connection = this.#options.connection(frame.backend);
    if (!connection) return null;
    const { calls, traits } = connection;
    const now = this.#clock.now();
    const next = (from: number, times: number[]) =>
      times.map((time) => from + time).find((at) => at > frame.polled_at);

    const active = this.#active(frame.frame_id);
    if (active) {
      const at = next(active.sent_at ?? now, checkTimes(traits)) ?? frame.polled_at + STUCK_MS;
      // A picture whose second try was refused gives way to a newer one.
      const givesWay = wasRefused(active) && this.#waiting(frame.frame_id);
      return { what: "follow", at: givesWay ? Math.min(at, frame.polled_at + MINUTE) : at };
    }
    if (!frame.present) return null;

    const waiting = this.#waiting(frame.frame_id);
    const look = (at: number): Plan => ({
      what: "look",
      at: Math.max(at, calls.freeAt("look") ?? 0),
    });
    // A frame can't get a picture before the first look at it.
    if (frame.rested_from === null) {
      return look(frame.polled_at && frame.polled_at + (waiting ? 5 * MINUTE : 60 * MINUTE));
    }
    if (waiting) {
      const rested = frame.rested_from + traits.restMs;
      return {
        what: "send",
        at: Math.max(rested, waiting.not_before, calls.freeAt("start") ?? 0),
      };
    }
    const last = this.#lastSent(frame.frame_id);
    const mayShowLate =
      last?.state === "unconfirmed" || (last?.state === "probably_showing" && last.attempts > 1);
    const late = mayShowLate ? next(last.sent_at ?? now, LATE_LOOKS_MS) : undefined;
    return look(Math.min(frame.polled_at + IDLE_LOOK_MS, late ?? Number.POSITIVE_INFINITY));
  }

  async #step(frame: FrameRow, plan: Plan): Promise<void> {
    if (plan.what === "follow") {
      const active = this.#active(frame.frame_id);
      if (active) await this.#follow(frame, active);
    } else if (plan.what === "expire") this.#expire(frame.frame_id);
    else if (plan.what === "look") await this.#observe(frame, "look");
    else await this.#start(frame);
  }

  /** Reads the status and notes a change nobody here is waiting for. Two at once share one read. */
  #observe(frame: FrameRow, purpose: "look" | "start"): Promise<DeviceStatus> {
    const running = this.#observing.get(frame.frame_id);
    if (running) return running;
    const observing = this.#readStatus(frame, purpose).finally(() => {
      this.#observing.delete(frame.frame_id);
      this.#options.wake();
    });
    this.#observing.set(frame.frame_id, observing);
    return observing;
  }

  async #readStatus(frame: FrameRow, purpose: "look" | "start"): Promise<DeviceStatus> {
    const now = this.#clock.now();
    const connection = this.#connection(frame);
    // Reading the frame's current link during a change must not count as one of its checks.
    if (!this.#active(frame.frame_id)) this.#setFrame(frame.frame_id, { polled_at: now });
    const status = await this.#status(frame, connection, purpose);
    // A picture was sent while this look was under way. The change may be ours, so #follow judges it.
    if (this.#active(frame.frame_id)) return status;
    this.#lastLook.set(frame.frame_id, { at: now, status });
    const row = this.#known(frame.frame_id);
    if (row.rested_from === null) {
      // It can't be known when this picture was drawn, so the rest counts from now.
      const { image_key } = status;
      // After a copy was put back, it is known what was there before.
      const hasChanged =
        row.image_key !== null && image_key !== null && image_key !== row.image_key;
      this.#setFrame(frame.frame_id, {
        image_key,
        rested_from: now,
        ...(hasChanged && { changed_at: now }),
      });
      return status;
    }
    if (status.image_key === null) {
      // The maker doesn't say. That is no change, but one may be under way, so the frame rests once.
      if (row.image_key !== null && !row.silent) {
        this.#setFrame(frame.frame_id, { silent: 1, rested_from: now });
      }
      return status;
    }
    if (row.silent) this.#setFrame(frame.frame_id, { silent: 0 });
    if (status.image_key === row.image_key) return status;

    const late = this.#lastSent(frame.frame_id);
    const recent = now - (late?.sent_at ?? 0) < LATE_CHANGE_MS;
    if (recent && late?.state === "unconfirmed" && late.baseline_key === row.image_key) {
      this.#noteShowing(
        frame,
        late,
        status,
        "The frame changed much later than usual, so this is probably the picture. Look at the wall to be sure.",
      );
      return status;
    }
    if (row.image_key === null) {
      // The first that is heard of it. It can't be known since when it has been there.
      this.#setFrame(frame.frame_id, { image_key: status.image_key, rested_from: now });
      return status;
    }
    const secondCopy = recent && late?.state === "probably_showing" && late.attempts > 1;
    this.#setFrame(frame.frame_id, {
      image_key: status.image_key,
      rested_from: now,
      changed_at: now,
      // The picture was sent twice, and now the other copy has been drawn too.
      changed_by: secondCopy ? "relay" : "elsewhere",
    });
    return status;
  }

  /** Ends a picture whose `send_before` is over. */
  #expire(frameId: string): boolean {
    const task = this.#waiting(frameId);
    if (!task || !isOver(task, this.#clock.now())) return false;
    this.#finishTask(
      task,
      "failed",
      "Its send_before came before it could be sent, so it isn't sent any more.",
      "expired",
    );
    return true;
  }

  async #start(frame: FrameRow): Promise<void> {
    let status: DeviceStatus;
    try {
      const last = this.#lastLook.get(frame.frame_id);
      status =
        last && Math.abs(this.#clock.now() - last.at) <= SAME_LOOK_MS
          ? last.status
          : await this.#observe(frame, "start");
    } catch (error) {
      const current = this.#waiting(frame.frame_id);
      if (current) this.#retryLater(current, textOf(error), codeOf(error));
      return;
    }
    // The person may have cancelled or replaced it while the status was being read.
    const task = this.#waiting(frame.frame_id);
    if (!task || this.#expire(frame.frame_id)) return;
    const now = this.#clock.now();
    // The look may have shown a change made elsewhere, and then the frame rests first.
    const { rested_from, image_key } = this.#known(frame.frame_id);
    if ((rested_from ?? now) + this.#options.traits(frame.backend).restMs > now) return;
    if (status.online === false) return this.#retryLater(task, OFFLINE, "offline");
    // An earlier try may have been under way while the computer slept. This one is new.
    this.#interrupted.delete(task.task_id);
    this.#setTask(task.task_id, {
      state: "sending",
      sent_at: now,
      attempts: 1,
      baseline_key: status.image_key ?? image_key,
      message: "Being sent to the frame.",
    });
    await this.#deliver(frame, task.task_id);
  }

  /** `first` is the task as it was after the first try, if this is the second. */
  async #deliver(frame: FrameRow, taskId: string, first?: TaskRow): Promise<void> {
    const note = first ? " This is the second try, because the first changed nothing." : "";
    this.#lastLook.delete(frame.frame_id);
    const { extra, ...image } = this.#sql
      .exec<{ kind: Image["kind"]; value: string; extra: string | null }>(
        "SELECT kind, image AS value, extra FROM tasks WHERE task_id = ?",
        taskId,
      )
      .one();
    const { drawMs } = this.#options.traits(frame.backend);
    try {
      await this.#connection(frame).send(frame.device_id, image, JSON.parse(extra ?? "{}"));
      this.#setTask(taskId, {
        state: "sent",
        failing_since: null,
        message: `It was accepted. Drawing takes about ${inMinutes(drawMs)}.${note}`,
      });
    } catch (error) {
      const failure =
        error instanceof CallLimitError
          ? "retry"
          : error instanceof BackendError
            ? error.failure
            : "unknown";
      if (failure === "unknown") {
        // It may have arrived. Watching the status is the only way to know.
        console.warn("A send wasn't confirmed.", frame.frame_id, causesOf(error));
        this.#setTask(taskId, {
          state: "sent",
          failing_since: null,
          message: `${textOf(error)} ${UNSURE}${note}`,
        });
      } else if (first) {
        this.#refusedAgain(first, failure, textOf(error));
      } else {
        this.#setTask(taskId, { attempts: 0 });
        const task = this.#task(taskId);
        if (failure === "retry") return this.#retryLater(task, textOf(error), codeOf(error));
        const message = `${textOf(error)} The frame was not changed.`;
        this.#finishTask(task, "failed", message, codeOf(error));
      }
    }
  }

  /**
   * The second try didn't reach the frame, but the first may have. So the picture is still followed, and
   * tried again at the next check if that can help. It is never said that nothing was changed.
   */
  #refusedAgain(first: TaskRow, failure: BackendFailure, problem: string): void {
    const refused = `The first try hasn't shown, and the second was refused. ${problem}`;
    const { sent_at, attempts } = first;
    this.#setTask(first.task_id, { state: "sent", sent_at, attempts });
    const mayTryAgain =
      failure === "retry" &&
      this.#known(first.frame_id).present === 1 &&
      !this.#waiting(first.frame_id);
    if (!mayTryAgain) {
      this.#giveUp({ ...first, message: "" }, refused);
      return;
    }
    this.#setTask(first.task_id, {
      failing_since: first.failing_since ?? this.#clock.now(),
      message: `${refused} It will be tried again.`,
    });
  }

  /** Watches a picture that was sent until the status changes, sending it once more if it doesn't. */
  async #follow(frame: FrameRow, active: TaskRow): Promise<void> {
    const now = this.#clock.now();
    const sentAt = active.sent_at ?? now;
    const connection = this.#connection(frame);
    const { traits, calls } = connection;
    this.#setFrame(frame.frame_id, { polled_at: now });
    let status: DeviceStatus;
    try {
      status = await this.#status(frame, connection, "follow");
    } catch (error) {
      // Without a status there's no telling whether it was drawn, so don't send it again blindly.
      const givesWay = wasRefused(active) && this.#waiting(frame.frame_id);
      if (now - sentAt < GIVE_UP_MS && !givesWay) throw error;
      return this.#giveUp(
        active,
        error instanceof CallLimitError
          ? "The day's calls ran out, so it isn't known whether it is showing."
          : "The frame stopped answering, so it isn't known whether it is showing.",
      );
    }
    if (this.#interrupted.delete(active.task_id)) {
      const silent = status.image_key === null;
      const changed = !silent && status.image_key !== active.baseline_key;
      this.#giveUp(
        active,
        changed
          ? "The relay wasn't running when it should have checked. The frame has changed since, probably to this picture."
          : silent
            ? `The relay wasn't running when it should have checked. ${SILENT}`
            : "The relay wasn't running when it should have checked. The frame hasn't changed since.",
      );
      // Who changed it can't be known any more.
      if (changed) {
        this.#setFrame(frame.frame_id, {
          image_key: status.image_key,
          silent: 0,
          changed_at: now,
          changed_by: null,
        });
      } else if (silent) this.#setFrame(frame.frame_id, { silent: 1 });
      return;
    }
    if (status.image_key === null) {
      // There's no telling whether to send it again. If it shows later, a late look notices.
      if (now - sentAt < traits.confirmMs) return;
      this.#setFrame(frame.frame_id, { silent: 1 });
      return this.#giveUp(active, SILENT);
    }
    if (status.image_key !== active.baseline_key) {
      const resent = active.attempts > 1 ? " It had to be sent twice." : "";
      return this.#noteShowing(
        frame,
        active,
        status,
        // Unless the clock was set back, and it can't be known how fast it was.
        now - sentAt < traits.suspiciouslyFastMs && this.#task(active.task_id).sent_at === sentAt
          ? `The frame reports that it is showing, but it changed unusually fast, which can mean the frame is stuck. Look at the wall to be sure.${resent}`
          : `The frame reports that it is showing. Only a look at the wall proves it.${resent}`,
      );
    }
    if (now - sentAt < traits.confirmMs) return;
    if (active.attempts > 1) {
      return this.#giveUp(
        active,
        "It was sent twice, but the frame never reported that it is showing.",
      );
    }
    if (!this.#known(frame.frame_id).present) {
      return this.#giveUp(active, `The frame never reported that it is showing. ${LEFT}`);
    }
    // The newest picture is the one meant to stay, so an older one isn't sent again before it.
    if (this.#waiting(frame.frame_id)) {
      return this.#giveUp(
        active,
        "The frame never reported that it is showing, and a newer picture is waiting.",
      );
    }
    if (wasRefused(active) && now - sentAt >= LATE_CHANGE_MS) {
      return this.#giveUp(
        active,
        "The first try never showed, and the second was refused each time.",
      );
    }
    if (calls.freeAt("follow") !== null) {
      return this.#giveUp(
        active,
        "The frame never reported that it is showing, and the day's calls ran out before it could be sent again.",
      );
    }
    // Reading the status may have taken a while.
    const again = this.#clock.now();
    if (isOver(active, again)) {
      return this.#giveUp(
        active,
        "The frame never reported that it is showing, and its send_before came before it could be sent again.",
      );
    }
    const first = this.#task(active.task_id);
    this.#setTask(active.task_id, { state: "sending", sent_at: again, attempts: 2 });
    await this.#deliver(frame, active.task_id, first);
  }

  #giveUp(task: TaskRow, reason: string): void {
    const [problem, unsure] = task.message.split(UNSURE);
    const why = unsure === undefined ? reason : `${reason} The last answer was: ${problem?.trim()}`;
    this.#finishTask(task, "unconfirmed", `${why} Look at the frame, or send it again later.`);
    // It may still have drawn, so the frame needs its rest.
    this.#setFrame(task.frame_id, { rested_from: this.#clock.now() });
  }

  #noteShowing(frame: FrameRow, task: TaskRow, status: DeviceStatus, message: string): void {
    const now = this.#clock.now();
    this.#finishTask(task, "probably_showing", message);
    this.#setFrame(frame.frame_id, {
      image_key: status.image_key,
      silent: 0,
      rested_from: now,
      changed_at: now,
      changed_by: "relay",
    });
  }

  /** Asks the maker about a frame, and notes what it says, or that its state couldn't be had. */
  async #status(
    frame: FrameRow,
    connection: LimitedConnection,
    purpose: CallPurpose,
  ): Promise<DeviceStatus> {
    const before = this.#known(frame.frame_id).seen_at;
    try {
      const status = await connection.status(frame.device_id, purpose);
      this.#noteHealth(frame, status);
      return status;
    } catch (error) {
      const { failing_since, seen_at } = this.#known(frame.frame_id);
      // Without a call left, the maker wasn't asked. And a newer look may have worked meanwhile.
      if (!(error instanceof CallLimitError) && seen_at === before) {
        const now = this.#clock.now();
        this.#setFrame(frame.frame_id, { failing_since: Math.min(failing_since ?? now, now) });
      }
      throw error;
    }
  }

  #noteHealth(frame: FrameRow, { online, battery, firmware, extra }: DeviceStatus): void {
    const now = this.#clock.now();
    const { offline_since } = this.#known(frame.frame_id);
    this.#setFrame(frame.frame_id, {
      offline_since: online === false ? Math.min(offline_since ?? now, now) : null,
      failing_since: null,
      online: online === null ? null : Number(online),
      battery,
      firmware,
      status_extra: JSON.stringify(extra),
      seen_at: now,
    });
  }

  #retryLater(task: TaskRow, reason: string, code: TaskError | null): void {
    const now = this.#clock.now();
    const failing_since = this.#task(task.task_id).failing_since ?? now;
    const since = this.#clock.since(failing_since);
    if (now - since >= GIVE_UP_MS) {
      this.#finishTask(
        task,
        "failed",
        `${reason} It was tried for an hour. The frame was not changed.`,
        code,
      );
      return;
    }
    if (!this.#known(task.frame_id).present) {
      this.#finishTask(task, "failed", `${reason} ${LEFT}`, "frame_unknown");
      return;
    }
    const newer = this.#waiting(task.frame_id);
    if (newer && newer.task_id !== task.task_id) {
      this.#finishTask(task, "replaced", `${reason} ${REPLACED}`);
      return;
    }
    this.#setTask(task.task_id, {
      state: "waiting",
      sent_at: null,
      attempts: 0,
      failing_since,
      // Less and less often, with a last try when the hour is over.
      not_before: Math.min(
        now + Math.min(Math.max(RETRY_MS, Math.round((now - since) / 2)), MAX_RETRY_MS),
        since + GIVE_UP_MS,
      ),
      message: `${reason} ${AGAIN}`,
    });
  }

  /** The picture itself is forgotten: the relay is not a place to keep pictures. */
  #finishTask(
    task: TaskRow,
    state: TaskState,
    message: string,
    error_code: TaskError | null = null,
  ): void {
    this.#setTask(task.task_id, {
      state,
      message,
      error_code,
      image: null,
      extra: null,
      ended_at: this.#clock.now(),
    });
    for (const done of this.#waiters.get(task.task_id) ?? []) done();
  }

  // ---- Reading and writing rows

  #connection(frame: FrameRow): LimitedConnection {
    const connection = this.#options.connection(frame.backend);
    if (!connection) throw new Error("This frame's maker is not set up.");
    return connection;
  }

  #rows<Row extends Record<string, SqlValue>>(query: string, ...values: unknown[]): Row[] {
    return this.#sql.exec<Row>(query, ...values).toArray();
  }

  /** With times to count from, also after the clock was set back. */
  #frameRows(query: string, ...values: unknown[]): FrameRow[] {
    return this.#rows<FrameRow>(query, ...values).map((row) => ({
      ...row,
      polled_at: this.#clock.since(row.polled_at),
      rested_from: row.rested_from === null ? null : this.#clock.since(row.rested_from),
    }));
  }

  /** One task, with times to count from, also after the clock was set back. */
  #counted(where: string, ...values: unknown[]): TaskRow | undefined {
    const row = this.#tasks(where, ...values)[0];
    return (
      row && {
        ...row,
        sent_at: row.sent_at === null ? null : this.#clock.since(row.sent_at),
        failing_since: row.failing_since === null ? null : this.#clock.since(row.failing_since),
        not_before: this.#notBefore(row),
      }
    );
  }

  /** No try is ever put off for longer than `MAX_RETRY_MS`, so a later time is from another clock. */
  #notBefore({ not_before }: TaskRow): number {
    return not_before > this.#clock.now() + MAX_RETRY_MS
      ? this.#clock.since(not_before)
      : not_before;
  }

  #tasks(where: string, ...values: unknown[]): TaskRow[] {
    return this.#rows<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE ${where}`, ...values);
  }

  /** A frame that someone asks for. One that has left the account is gone for them. */
  #frame(frameId: string): FrameRow {
    const row = this.#frameRows(
      "SELECT * FROM frames WHERE frame_id = ? AND present = 1",
      frameId,
    )[0];
    if (!row || !this.#options.offers(row.backend)) {
      const known = this.#rows<{ frame_id: string; backend: string }>(
        "SELECT frame_id, backend FROM frames WHERE present = 1 ORDER BY frame_id",
      ).filter(({ backend }) => this.#options.offers(backend));
      throw new RelayError(
        "frame_not_found",
        `There is no frame called "${frameId}".`,
        `The frames are: ${known.map(({ frame_id }) => frame_id).join(", ") || "none yet"}.`,
      );
    }
    return row;
  }

  /** A frame that the relay works on. One that has left is followed until its last picture is settled. */
  #known(frameId: string): FrameRow {
    const row = this.#frameRows("SELECT * FROM frames WHERE frame_id = ?", frameId)[0];
    if (!row) throw new Error(`There is no frame ${frameId}.`);
    return row;
  }

  #task(taskId: string): TaskRow {
    const row = this.#tasks("task_id = ?", taskId)[0];
    if (!row) {
      throw new RelayError(
        "task_not_found",
        "There is no such task.",
        "Finished tasks are kept for 30 days. List the frames to see each one's last task.",
      );
    }
    return row;
  }

  #active(frameId: string): TaskRow | undefined {
    return this.#counted("frame_id = ? AND state IN ('sending', 'sent')", frameId);
  }

  #waiting(frameId: string): TaskRow | undefined {
    return this.#counted("frame_id = ? AND state = 'waiting'", frameId);
  }

  #lastSent(frameId: string): TaskRow | undefined {
    return this.#counted(`frame_id = ? AND ${WAS_SENT} ORDER BY seq DESC LIMIT 1`, frameId);
  }

  /** The names of columns come from the code, never from a request. */
  #update(table: "frames" | "tasks", key: string, id: string, values: object): void {
    const entries = Object.entries(values);
    if (entries.length === 0) return;
    this.#sql.exec(
      `UPDATE ${table} SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE ${key} = ?`,
      ...entries.map(([, value]) => value),
      id,
    );
  }

  #setFrame(frameId: string, values: Partial<FrameRow>): void {
    this.#update("frames", "frame_id", frameId, values);
  }

  #setTask(taskId: string, values: Partial<TaskRow> & { image?: null; extra?: null }): void {
    this.#update("tasks", "task_id", taskId, values);
  }

  #newFrameId(name: string): string {
    const base =
      name
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "frame";
    for (let count = 1; ; count++) {
      const id = count === 1 ? base : `${base}-${count}`;
      if (this.#rows("SELECT 1 FROM frames WHERE frame_id = ?", id).length === 0) return id;
    }
  }

  /** The earliest time at which something new could go to a frame. */
  #nextSendAt(row: FrameRow): number {
    const now = this.#clock.now();
    const { restMs, drawMs } = this.#options.traits(row.backend);
    const active = this.#active(row.frame_id);
    const rested = active
      ? // Its rest starts when it is done with, and that can't be before now.
        Math.max((active.sent_at ?? now) + drawMs, now) + restMs
      : (row.rested_from ?? now) + restMs;
    return Math.max(now, rested, this.#options.connection(row.backend)?.calls.freeAt("start") ?? 0);
  }

  #mustBeRested(frameId: string): void {
    const frame = this.#known(frameId);
    const at = this.#nextSendAt(frame);
    if (at <= this.#clock.now()) return;
    const calls = this.#options.connection(frame.backend)?.calls;
    const cause = calls?.freeAt("start") === at ? calls.reached() : undefined;
    throw new RelayError(
      "resting",
      "The frame is still resting after its last change.",
      `Try again at ${iso(at)}.`,
      // The tools are frozen, so they say "resting" here too. REST looks at the cause.
      { cause },
    );
  }

  /**
   * Stays the same for as long as the picture does. The maker's own name for it can hold an address or a
   * device id, so it is mixed with something that nobody knows.
   */
  #pictureKey({ frame_id, salt }: FrameRow, imageKey: string | null): string | null {
    if (imageKey === null) return null;
    const secret = salt ?? crypto.randomUUID();
    if (!salt) this.#setFrame(frame_id, { salt: secret });
    return createHash("sha256").update(`${secret} ${imageKey}`).digest("hex");
  }

  #toView(row: FrameRow, all: FrameRow[]): FrameView {
    const traits = this.#options.traits(row.backend);
    const active = this.#active(row.frame_id);
    const task =
      this.#waiting(row.frame_id) ??
      active ??
      this.#tasks("frame_id = ? ORDER BY seq DESC LIMIT 1", row.frame_id)[0];
    const sent = active ?? this.#lastSent(row.frame_id);
    const others = all.filter(
      (other) =>
        other !== row &&
        other.backend === row.backend &&
        other.model === row.model &&
        other.firmware !== null,
    );
    return {
      frame_id: row.frame_id,
      maker: row.backend,
      name: row.name,
      room: row.room,
      model: row.model,
      width: row.width,
      height: row.height,
      orientation:
        row.width === null || row.height === null
          ? null
          : row.width === row.height
            ? "square"
            : row.width > row.height
              ? "landscape"
              : "portrait",
      online: row.online === null ? null : row.online === 1,
      battery: row.battery,
      needs_update:
        row.firmware === null || others.length === 0
          ? null
          : others.some(({ firmware }) => isOlder(row.firmware ?? "", firmware ?? "")),
      checked_at: iso(row.seen_at),
      last_changed_at: iso(row.changed_at),
      last_changed_by: row.changed_by,
      picture_key: this.#pictureKey(row, row.silent ? null : row.image_key),
      offline_since: iso(row.offline_since),
      checks_failing_since: iso(row.failing_since),
      offline_is_normal: traits.offlineIsNormal,
      next_send_at: new Date(this.#nextSendAt(row)).toISOString(),
      last_sent: sent
        ? {
            task_id: sent.task_id,
            reference: sent.reference,
            etag: sent.etag,
            sent_at: iso(this.#task(sent.task_id).sent_at),
          }
        : null,
      maker_fields: {
        ...JSON.parse(row.listed_extra ?? "{}"),
        ...JSON.parse(row.status_extra ?? "{}"),
      },
      max_file_bytes: traits.maxFileBytes,
      task: task ? this.task(task.task_id) : null,
    };
  }

  #toTask(row: TaskRow): Task {
    const task: Task = {
      task_id: row.task_id,
      frame_id: row.frame_id,
      state: row.state,
      finished: isFinished(row.state),
      message: row.message,
      etag: row.etag,
      reference: row.reference,
      created_at: new Date(row.created_at).toISOString(),
      sends_at: null,
      sent_at: iso(row.sent_at),
      finished_at: iso(row.ended_at),
      send_before: iso(row.send_before),
      error_code: row.error_code,
      attempts: row.attempts,
    };
    if (row.state !== "waiting") return task;

    const now = this.#clock.now();
    const frame = this.#known(row.frame_id);
    if (!this.#options.offers(frame.backend)) {
      return { ...task, message: "It waits, because this relay doesn't offer its maker now." };
    }
    const calls = this.#options.connection(frame.backend)?.calls;
    const callsFrom = calls?.freeAt("start") ?? 0;
    const at = Math.max(this.#nextSendAt(frame), this.#notBefore(row));
    task.sends_at = new Date(at).toISOString();
    if (isOver(row, at)) {
      task.message =
        "The frame can't take it before its send_before, so it will probably not be sent.";
      return task;
    }
    const { whileWaiting } = this.#options;
    const withNote = (message: string) => (whileWaiting ? `${message} ${whileWaiting}` : message);
    const limit =
      callsFrom === at && calls
        ? `The relay has reached its daily limit of ${calls.limit} calls to ${calls.maker}.`
        : null;
    if (row.message ? row.message === `${OFFLINE} ${AGAIN}` : frame.online === 0) {
      return { ...task, message: withNote(this.#whileOffline(row, frame, at, limit)) };
    }
    if (row.message) return { ...task, message: withNote(row.message) };
    if (limit) {
      task.message = `${limit} The picture waits, and is sent as soon as there are calls again.`;
    } else if (at > now) {
      task.message = `Waiting for the frame to rest. It will be sent in about ${inMinutes(at - now)}.`;
    } else task.message = "It is next to be sent, within seconds.";
    return { ...task, message: withNote(task.message) };
  }

  /** What to say of a picture that waits for an offline frame. The relay next tries `at`. */
  #whileOffline(row: TaskRow, frame: FrameRow, at: number, limit: string | null): string {
    const now = this.#clock.now();
    const next = limit
      ? `${limit} It tries as soon as there are calls again`
      : at > now
        ? `The relay tries in about ${inMinutes(at - now)}`
        : "The relay tries now";
    // It may be back since the last try, or its maker may say so and still refuse pictures for it.
    if (frame.online === 1)
      return `The frame was offline at the last try, but its maker reports it as online now. ${next}.`;

    const { offline_since } = frame;
    const seen =
      frame.online === null
        ? "The frame was offline at the last try."
        : offline_since === null || offline_since > now
          ? "The frame was offline when the relay last looked."
          : `The frame was offline when the relay last looked, and has been since ${iso(offline_since)} or earlier.`;
    // The hour of tries starts with the first one. A try that has to wait for longer is the last.
    const since = row.failing_since === null ? at : this.#clock.since(row.failing_since);
    const over = since + GIVE_UP_MS;
    const until = Math.min(over, row.send_before ?? over);
    const end =
      at >= over
        ? "for the last time. If the frame is still offline then, the picture isn't sent."
        : `and if the frame is still offline, again and again until about ${iso(until)}. If it isn't back by then, the picture isn't sent.`;
    const advice = this.#options.traits(frame.backend).offlineIsNormal
      ? "This is normal for a frame that is switched off or in use. Switch it on and let it show art."
      : "Charge the frame, or check its Wi-Fi.";
    return `${seen} ${next}, ${end} ${advice}`;
  }
}
