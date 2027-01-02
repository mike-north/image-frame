import { AsyncLocalStorage } from "node:async_hooks";
import { handleApi } from "./api.ts";
import {
  type Backend,
  BackendError,
  type Connection,
  type Credentials,
  type MakerFields,
} from "./backends/backend.ts";
import { CallLimit, CallLimitError, LimitedConnection } from "./calls.ts";
import { type Checkup, MAKER_TROUBLES, type MakerTrouble } from "./checkup.ts";
import { download } from "./download.ts";
import { RelayError } from "./errors.ts";
import { fenced } from "./fence.ts";
import type { Host, Sql } from "./host.ts";
import { createMcp } from "./mcp.ts";
import { MAX_EXTRA_LENGTH, sha256Hex, takePicture } from "./picture.ts";
import { FrameQueue, type FrameView, type Task, type TaskInput } from "./queue.ts";
import { setUpTables } from "./schema.ts";
import { createKeyPair, type KeyPair, open, seal } from "./seal.ts";
import {
  advice,
  compare,
  LATEST_URL,
  type Latest,
  newKeys,
  nextStep,
  notice,
  readLatest,
  type VersionInfo,
  whyStopped,
} from "./version.ts";

const MINUTE = 60_000;
/** How long an answer waits for the makers' lists. */
const LIST_WAIT_MS = 5_000;
/** How long an alarm waits for the frames that are due, before it lets the next one come. */
const ROUND_WAIT_MS = 5_000;
const SETUP_LINK_MS = 15 * MINUTE;
/** The list of frames is asked for again when it is older than this and someone asks. */
const LIST_AGE_MS = 60 * MINUTE;
/** How often it is looked up which versions are out, and which were stopped. */
const LATEST_AGE_MS = 60 * MINUTE;
/** When to ask again after that failed. */
const LATEST_RETRY_MS = 5 * MINUTE;
/** At home, a call to a maker asks again sooner: the network often comes back after the computer. */
const LATEST_RETRY_AT_HOME_MS = 30_000;
/** How long a request waits for it, where the relay doesn't run all the time. */
const LATEST_WAIT_MS = 3000;
/** How exactly it is noted when an app last used the relay, so that not every request writes. */
const USED_STEP_MS = MINUTE;
/** In the table of uses. An API key has its id after "key ". */
const MCP_USE = "mcp";
const keyUse = (id: string) => `key ${id}`;

export type SendInput = TaskInput & {
  /** One of these two. */
  image_url?: string | undefined;
  image_base64?: string | undefined;
  maker_fields?: MakerFields | undefined;
};

export interface CommandInput {
  frame_id: string;
  command: string;
  parameter?: unknown;
}

export interface CommandAnswer {
  frame_id: string;
  command: string;
  maker_answer: MakerFields;
}

export interface FrameList {
  /** Something to tell the owner about the relay itself. */
  notice: string | null;
  frames: FrameView[];
  limits: { backend: string; calls_per_day: number; calls_left: number; rest_minutes: number }[];
}

/** What an API key may do: everything, or only look at frames and send pictures. */
export type KeyRights = "everything" | "pictures";

export interface ApiKey {
  /** Names the key without giving it away. */
  id: string;
  name: string;
  rights: KeyRights;
  created_at: string;
}

export interface SetupLink {
  url: string;
  expires_at: string;
}

/** What the setup page asks for. */
export type SetupForm = Pick<Backend, "id" | "title" | "fields" | "help"> & {
  /** The browser seals the credentials for the relay with this. */
  publicKey: string;
  /** How many frames are connected. Null if this maker isn't. */
  frames: number | null;
};

export type SetupResult = { ok: true; frames: number } | { ok: false; message: string };

/**
 * The hash of a limited key has its limit in front: `pictures:<hash>`. A version that doesn't know a limit
 * doesn't find the key at all, so going back to an older version never turns a limited key into a full one.
 */
type KeyRow = { hash: string; name: string; created_at: number };
const LIMITED = "pictures:";

const rightsOf = ({ hash }: KeyRow): KeyRights => (hash.includes(":") ? "pictures" : "everything");

const idOf = ({ hash }: KeyRow): string => hash.slice(hash.lastIndexOf(":") + 1).slice(0, 16);

const newSecret = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

/** Waits for some work, but not longer than this. */
async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enough = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work, enough]);
  clearTimeout(timer);
}

/**
 * The whole relay, wherever it runs: it holds the credentials, the queue and the limits, so that every
 * way in shares them. Whoever gives it a request has checked who asks.
 */
export class Relay {
  readonly #host: Host;
  readonly #sql: Sql;
  readonly #clock = { now: () => Date.now() };
  readonly #backends: Map<string, Backend>;
  readonly #fetch: typeof fetch;
  readonly #connections = new Map<string, LimitedConnection>();
  readonly #mcp: ReturnType<typeof createMcp>;
  /**
   * What the makers gave out during a setup, still sealed, by the setup link's hash and the maker. It is
   * stored only together with the connection. Until then it is there for another try with the same link.
   */
  readonly #given = new Map<string, Map<string, string>>();
  /** The setup that the work at hand belongs to. */
  readonly #setup = new AsyncLocalStorage<Map<string, string>>();
  #asking: Promise<void> | null = null;
  /** Whether the last look-up since the start worked. */
  #heard = false;
  readonly queue: FrameQueue;

  constructor(host: Host) {
    this.#host = host;
    this.#sql = host.sql;
    setUpTables(this.#sql);
    this.#backends = host.backends;
    this.#fetch = async (input, init) => {
      this.mustNotBeStopped();
      return host.fetch(input, init);
    };
    this.queue = new FrameQueue({
      sql: this.#sql,
      clock: this.#clock,
      // Without a connection, everything in the queue waits.
      connection: (backend) =>
        whyStopped(this.#latest()) ? null : (this.#connections.get(backend) ?? null),
      traits: (backend) => this.#backend(backend).traits,
      offers: (backend) => this.#backends.has(backend),
      wake: () => this.#schedule(),
      whileWaiting: host.whileWaiting,
    });
    for (const { backend, sealed } of this.#sql
      .exec<{ backend: string; sealed: string }>("SELECT backend, sealed FROM connections")
      .toArray()) {
      const known = this.#backends.get(backend);
      if (known) {
        this.#connections.set(backend, this.#connect(known, sealed));
      }
    }
    this.#mcp = createMcp(this);
  }

  /** For a host that forgets its alarms when it stops. Call it once, after starting. */
  resume(): void {
    this.queue.resume();
    this.#schedule();
  }

  async alarm(): Promise<void> {
    // First, so that a version that was stopped doesn't send anything more.
    await this.#newsBeforeCalls();
    const round = this.queue.tick();
    this.#host.background(round);
    // A frame that hangs is left behind, so that the next alarm can come for the others.
    await within(ROUND_WAIT_MS, round);
    this.#schedule();
  }

  /** Whether this object and its storage work. */
  isHealthy(): boolean {
    return this.#sql.exec("SELECT 1").toArray().length === 1;
  }

  /** This version, and whether a newer one is out. */
  version(): VersionInfo {
    return compare(this.#latest(), this.#host.upgrade);
  }

  /** The names of the makers whose frames this version works with. */
  makers(): string[] {
    return [...this.#backends.values()].map(({ title }) => title);
  }

  /** What the relay knows about itself, for its owner. It asks no maker anything. `own` is the version to judge, if not this one. */
  checkup(own?: string): Checkup {
    const latest = this.#latest();
    const frames = this.queue.frames();
    const { runsAs, system } = this.#host;
    const placeOf = (id: string | null) => {
      const place = frames.findIndex(({ frame_id }) => frame_id === id);
      return place < 0 ? null : place;
    };
    return {
      version: compare(latest, this.#host.upgrade, own),
      advice: advice(latest, this.#host.upgrade, own),
      has_problem: notice(latest, this.#host.upgrade, own) !== null,
      new_keys: newKeys(latest, own),
      makers: [...this.#connections].map(([id, { calls }]) => ({
        id,
        title: calls.maker,
        frames: this.queue.countFrames(id),
        when_refused: this.#backend(id).whenRefused ?? null,
        troubles: this.#troubles(id).map(({ frame_id, ...trouble }) => ({
          ...trouble,
          place: placeOf(frame_id),
        })),
        calls_per_day: calls.limit,
        calls_free_at: calls.freeAt("start"),
      })),
      frames: frames.map((frame) => ({
        name: frame.name,
        model: frame.model,
        firmware: this.queue.firmware(frame.frame_id),
        maker: frame.maker,
        online: frame.online,
        offline_since: frame.offline_since,
        offline_is_normal: frame.offline_is_normal,
        checks_failing_since: frame.checks_failing_since,
        checked_at: frame.checked_at,
        battery: frame.battery,
        needs_update: frame.needs_update,
        next_send_at: frame.next_send_at,
        last_changed_at: frame.last_changed_at,
        task: frame.task && {
          state: frame.task.state,
          message: frame.task.message,
          error_code: frame.task.error_code,
          sends_at: frame.task.sends_at,
          sent_at: frame.task.sent_at,
          finished_at: frame.task.finished_at,
        },
      })),
      mcp_used_at: this.#usedAt(MCP_USE),
      keys: this.apiKeys().map(({ id, name }) => ({ name, used_at: this.#usedAt(keyUse(id)) })),
      runs_on: [runsAs ?? "Cloudflare", system].filter(Boolean).join(", "),
      errors: this.queue
        .lastErrors()
        .map(({ frame_id, ...error }) => ({ frame: placeOf(frame_id), ...error })),
      // Last, so that no time above is still to come only because this took a moment.
      now: this.#clock.now(),
    };
  }

  /** How to get the newer version that is out. Null if there is none. */
  upgradeAdvice(): string | null {
    return advice(this.#latest(), this.#host.upgrade);
  }

  /** Call it before doing anything for an app. At home, what was last heard may be days old. */
  async mustBeReady(): Promise<void> {
    if (this.#host.runsAs) await within(LATEST_WAIT_MS, this.#newsBeforeCalls());
    this.mustNotBeStopped();
  }

  /** Refuses to do anything while this version is stopped. */
  mustNotBeStopped(): void {
    const latest = this.#latest();
    const why = whyStopped(latest);
    if (why) throw new RelayError("stopped", why, nextStep(latest, this.#host.upgrade));
  }

  /** Call it before answering whoever asked for a change. */
  mustBeStored(): void {
    this.#host.store?.();
  }

  /** What was last heard. It never waits: an old answer is renewed for whoever asks next. */
  #latest(): Latest | null {
    if (!this.#asking) this.#host.background(this.#news());
    const answer = this.#latestRow()?.answer;
    return answer ? readLatest(JSON.parse(answer)) : null;
  }

  #latestRow() {
    return this.#sql
      .exec<{ asked_at: number; answer: string | null }>("SELECT asked_at, answer FROM latest")
      .toArray()[0];
  }

  #latestDueAt(): number {
    if (this.#host.lookUpVersions === false) return Number.POSITIVE_INFINITY;
    const row = this.#latestRow();
    // A time still to come means that the clock was wrong, then or now.
    return row && row.asked_at <= this.#clock.now() ? row.asked_at + LATEST_AGE_MS : 0;
  }

  /** Looks up what is new if that is due. Everyone who waits shares one look-up. */
  #news(early = 0): Promise<void> {
    if (!this.#asking && this.#latestDueAt() - early <= this.#clock.now()) {
      this.#asking = this.#askLatest().finally(() => {
        this.#asking = null;
      });
    }
    return this.#asking ?? Promise.resolve();
  }

  #newsBeforeCalls(): Promise<void> {
    const soon = this.#host.runsAs && !this.#heard;
    return this.#news(soon ? LATEST_RETRY_MS - LATEST_RETRY_AT_HOME_MS : 0);
  }

  /** When there is no answer, the last one still counts, and without any the relay just works. */
  async #askLatest(): Promise<void> {
    // Noted before asking, as if it had failed, so that nobody can make the relay ask more often.
    this.#sql.exec(
      "INSERT INTO latest (id, asked_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET asked_at = excluded.asked_at",
      this.#clock.now() - LATEST_AGE_MS + LATEST_RETRY_MS,
    );
    this.#heard = false;
    try {
      const response = await fetch(LATEST_URL, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const latest = response.ok ? readLatest(await response.json(), this.#host.runsAs) : null;
      if (!latest) return;
      this.#sql.exec(
        "UPDATE latest SET answer = ?, asked_at = ?",
        JSON.stringify(latest),
        this.#clock.now(),
      );
      this.#heard = true;
      this.#schedule();
    } catch (error) {
      console.warn("The latest version could not be looked up.", String(error));
    }
  }

  /** MCP requests from an app that the owner signed in. */
  handleMcp(request: Request): Promise<Response> {
    this.#noteUse(MCP_USE);
    return this.#mcp.fetch(request);
  }

  /** REST requests. Null means that the API key is missing or wrong. */
  async handleApi(request: Request): Promise<Response | null> {
    const key = /^Bearer (.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!key) return null;
    const hash = await sha256Hex(key);
    const known = this.#sql
      .exec<KeyRow>("SELECT * FROM api_keys WHERE hash IN (?, ?)", hash, LIMITED + hash)
      .toArray()[0];
    if (!known) return null;
    this.#noteUse(keyUse(idOf(known)));
    return handleApi(this, request, rightsOf(known));
  }

  // ---- What both MCP and REST offer

  async listFrames(): Promise<FrameList> {
    this.#mustBeSetUp();
    const old = [...this.#connections].filter(([id]) => {
      const { listed_at } = this.#sql
        .exec<{ listed_at: number }>("SELECT listed_at FROM connections WHERE backend = ?", id)
        .one();
      // A list from hours ahead is one from before the clock was set back.
      return Math.abs(this.#clock.now() - listed_at) >= LIST_AGE_MS;
    });
    if (old.length > 0) {
      // All at once, so that no maker holds up the others. The list we have still serves when one
      // doesn't answer, or not in time.
      const reading = Promise.all(
        old.map(([id, connection]) =>
          this.#readList(id, connection).catch((error: unknown) =>
            console.warn("The list of frames could not be read.", id, String(error)),
          ),
        ),
      );
      this.#host.background(reading);
      await within(LIST_WAIT_MS, reading);
    }
    await this.queue.refresh();
    return {
      notice: notice(this.#latest(), this.#host.upgrade),
      frames: this.queue.frames(),
      limits: [...this.#connections].map(([backend, { calls, traits }]) => ({
        backend,
        calls_per_day: calls.limit,
        calls_left: Math.max(0, calls.limit - calls.used()),
        rest_minutes: traits.restMs / MINUTE,
      })),
    };
  }

  async send(input: SendInput): Promise<Task> {
    this.#mustBeSetUp();
    const { traits, pictureFields } = this.#backend(this.queue.backendOf(input.frame_id));
    const picture = await takePicture(input, traits.maxFileBytes, pictureFields);
    const task = this.queue.add({ ...input, picture });
    this.mustBeStored();
    return task;
  }

  /** Passes on a command other than a picture, whether or not the relay knows it. */
  async sendCommand({ frame_id, command, parameter }: CommandInput): Promise<CommandAnswer> {
    this.#mustBeSetUp();
    const refusal = this.#backend(this.queue.backendOf(frame_id)).refusal(command);
    if (refusal) throw new RelayError("invalid_input", refusal, "Nothing was sent.");
    if (JSON.stringify(parameter ?? "").length > MAX_EXTRA_LENGTH) {
      throw new RelayError("invalid_input", "The parameter is too long.", "Send a shorter one.");
    }
    const maker_answer = await this.queue.command(frame_id, command, parameter ?? "default");
    return { frame_id, command, maker_answer };
  }

  #mustBeSetUp(): void {
    if (this.#connections.size > 0) return;
    throw new RelayError(
      "not_set_up",
      "The relay isn't connected to any frames yet.",
      "Make a setup link, and ask the owner to open it and fill in the form.",
    );
  }

  // ---- Setting up

  /** A link that works once, for the owner to fill in the maker's credentials. */
  async createSetupLink(origin: string): Promise<SetupLink> {
    const now = this.#clock.now();
    const secret = newSecret();
    this.#sql.exec("DELETE FROM setup_links WHERE expires_at <= ?", now);
    this.#forgetGiven();
    this.#sql.exec(
      "INSERT INTO setup_links (hash, expires_at) VALUES (?, ?)",
      await sha256Hex(secret),
      now + SETUP_LINK_MS,
    );
    this.mustBeStored();
    return {
      url: `${origin}/setup/${secret}`,
      expires_at: new Date(now + SETUP_LINK_MS).toISOString(),
    };
  }

  /** What to ask for on the setup page. Null when the link has been used or has expired. */
  async setupForms(secret: string): Promise<SetupForm[] | null> {
    if (!this.#linkWorks(await sha256Hex(secret))) return null;
    const { publicKey } = await this.#keyPair();
    return [...this.#backends.values()].map(({ id, title, fields, help }) => ({
      id,
      title,
      fields,
      help,
      publicKey,
      frames: this.#connections.has(id) ? this.queue.countFrames(id) : null,
    }));
  }

  /** Tries the sealed credentials and keeps them, still sealed, if they work. */
  async setUp(secret: string, backendId: string, sealed: string): Promise<SetupResult> {
    const hash = await sha256Hex(secret);
    const gone = { ok: false, message: "This link has been used or has expired." } as const;
    if (!this.#linkWorks(hash)) return gone;
    if (this.#host.runsAs) await within(LATEST_WAIT_MS, this.#newsBeforeCalls());
    const stopped = whyStopped(this.#latest());
    if (stopped) return { ok: false, message: stopped };
    const backend = this.#backends.get(backendId);
    if (!backend) return { ok: false, message: "There is no such maker." };
    if (!this.allow(`setup:${hash}`, 10, SETUP_LINK_MS)) {
      return { ok: false, message: "Too many tries. Make a new link." };
    }
    let credentials: Credentials;
    try {
      await this.#openKeyPair();
    } catch (error) {
      console.error("The relay's own key could not be read.", String(error));
      return {
        ok: false,
        message:
          error instanceof BackendError
            ? error.message
            : "The relay can't get at its own key, so it can't open this. Try again.",
      };
    }
    try {
      credentials = await this.#open(backendId, sealed);
    } catch {
      return {
        ok: false,
        message: "The form didn't arrive sealed. Reload this page and try again.",
      };
    }
    if (backend.fields.some(({ name }) => !credentials[name])) {
      return { ok: false, message: "Fill in every field." };
    }
    const connection = this.#connect(backend, sealed);
    const attempt = `${hash} ${backendId}`;
    const given = this.#given.get(attempt) ?? new Map<string, string>();
    this.#given.set(attempt, given);
    let devices: Awaited<ReturnType<Connection["listFrames"]>>;
    try {
      devices = await this.#setup.run(given, async () => {
        await connection.pair();
        return connection.listFrames();
      });
    } catch (error) {
      const known = error instanceof BackendError || error instanceof CallLimitError;
      return { ok: false, message: known ? error.message : "The maker could not be reached." };
    }
    // Checked again, because someone else may have used it in the meantime.
    if (!this.#linkWorks(hash)) return gone;
    this.#sql.exec("DELETE FROM setup_links WHERE hash = ?", hash);
    this.#forgetGiven();
    for (const [name, value] of given) {
      this.#sql.exec("INSERT OR REPLACE INTO secrets (name, sealed) VALUES (?, ?)", name, value);
    }
    this.#sql.exec(
      "INSERT OR REPLACE INTO connections (backend, sealed, listed_at) VALUES (?, ?, ?)",
      backendId,
      sealed,
      this.#clock.now(),
    );
    this.#sql.exec("DELETE FROM troubles WHERE backend = ?", backendId);
    this.#connections.set(backendId, connection);
    this.queue.sync(backendId, devices);
    this.mustBeStored();
    return { ok: true, frames: devices.length };
  }

  /** What was given out with links that don't work any more is of no use. */
  #forgetGiven(): void {
    for (const attempt of this.#given.keys()) {
      if (!this.#linkWorks(attempt.split(" ")[0] ?? "")) this.#given.delete(attempt);
    }
  }

  #linkWorks(hash: string): boolean {
    return (
      this.#sql
        .exec(
          "SELECT 1 FROM setup_links WHERE hash = ? AND expires_at > ?",
          hash,
          this.#clock.now(),
        )
        .toArray().length > 0
    );
  }

  // ---- API keys and limits on tries

  /** Shown once. Only its fingerprint is kept. */
  async addApiKey(name: string, rights: KeyRights): Promise<string> {
    const key = `ifr_${newSecret()}`;
    const hash = await sha256Hex(key);
    this.#sql.exec(
      "INSERT INTO api_keys (hash, name, created_at) VALUES (?, ?, ?)",
      rights === "everything" ? hash : LIMITED + hash,
      name,
      this.#clock.now(),
    );
    this.mustBeStored();
    return key;
  }

  /** The newest first. */
  apiKeys(): ApiKey[] {
    return this.#sql
      .exec<KeyRow>("SELECT * FROM api_keys ORDER BY created_at DESC, hash")
      .toArray()
      .map((row) => ({
        id: idOf(row),
        name: row.name,
        rights: rightsOf(row),
        created_at: new Date(row.created_at).toISOString(),
      }));
  }

  /** Gives the name of the key that lost its access, or null if there is no such key. */
  deleteApiKey(id: string): string | null {
    const row = this.#sql
      .exec<KeyRow>("SELECT * FROM api_keys")
      .toArray()
      .find((each) => idOf(each) === id);
    if (!row) return null;
    this.#sql.exec("DELETE FROM api_keys WHERE hash = ?", row.hash);
    this.#sql.exec("DELETE FROM used WHERE what = ?", keyUse(id));
    // It may have made a link, and whoever opens that can replace the maker's credentials.
    if (rightsOf(row) === "everything") this.#sql.exec("DELETE FROM setup_links");
    this.mustBeStored();
    return row.name;
  }

  deleteApiKeys(): number {
    const { rowsWritten } = this.#sql.exec("DELETE FROM api_keys");
    this.#sql.exec("DELETE FROM used WHERE what <> ?", MCP_USE);
    this.#sql.exec("DELETE FROM setup_links");
    this.mustBeStored();
    return rowsWritten;
  }

  /** Whether something may be tried again: at most `max` times within `ms`. */
  allow(name: string, max: number, ms: number): boolean {
    const now = this.#clock.now();
    this.#sql.exec("DELETE FROM tries WHERE at <= ?", now - 24 * 60 * MINUTE);
    const { count } = this.#sql
      .exec<{ count: number }>(
        "SELECT count(*) AS count FROM tries WHERE name = ? AND at > ?",
        name,
        now - ms,
      )
      .one();
    if (count >= max) return false;
    this.#sql.exec("INSERT INTO tries (name, at) VALUES (?, ?)", name, now);
    return true;
  }

  /** Takes back the newest try of each name, for a try that turned out to be fine. */
  takeBackTries(names: string[]): void {
    for (const name of names) {
      this.#sql.exec(
        "DELETE FROM tries WHERE rowid = (SELECT rowid FROM tries WHERE name = ? ORDER BY at DESC LIMIT 1)",
        name,
      );
    }
  }

  // ---- What the owner's check-up shows

  #usedAt(what: string): number | null {
    return (
      this.#sql.exec<{ at: number }>("SELECT at FROM used WHERE what = ?", what).toArray()[0]?.at ??
      null
    );
  }

  #noteUse(what: string): void {
    this.#note(() => {
      const now = this.#clock.now();
      if (Math.abs(now - (this.#usedAt(what) ?? 0)) < USED_STEP_MS) return;
      this.#sql.exec("INSERT OR REPLACE INTO used (what, at) VALUES (?, ?)", what, now);
    });
  }

  /** A note must never change how the thing ends that it is about. */
  #note(write: () => void): void {
    try {
      write();
    } catch (error) {
      console.warn("A note for the owner could not be kept.", String(error));
    }
  }

  #troubles(backend: string) {
    return this.#sql
      .exec<{
        reason: MakerTrouble;
        since: number;
        last_at: number;
        name: string | null;
        frame_id: string | null;
      }>(
        `SELECT reason, since, last_at, name, frame_id FROM troubles
         LEFT JOIN frames ON frames.backend = troubles.backend AND frames.device_id = troubles.device_id
         WHERE troubles.backend = ? AND (troubles.device_id = '' OR present = 1) ORDER BY name`,
        backend,
      )
      .toArray()
      .map(({ name, ...trouble }) => ({ ...trouble, frame: name }));
  }

  /** Any answer that isn't a trouble with the maker ends the one that was noted. */
  #noteAnswer(backend: string, deviceId: string, error?: unknown): void {
    const reason = error instanceof BackendError ? error.reason : null;
    // Without a reason, it isn't known whether the maker was reached at all.
    if (error !== undefined && !reason) return;
    const trouble = MAKER_TROUBLES.find((each) => each === reason);
    if (trouble) {
      const now = this.#clock.now();
      this.#sql.exec(
        `INSERT INTO troubles (backend, device_id, reason, since, last_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET last_at = excluded.last_at, reason = excluded.reason,
         since = CASE WHEN reason = excluded.reason THEN since ELSE excluded.since END`,
        backend,
        deviceId,
        trouble,
        now,
        now,
      );
      return;
    }
    const all = this.#backend(backend).oneKeyForAll ?? false;
    const over = `FROM troubles WHERE backend = ? AND (device_id IN (?, '') OR ${all})`;
    if (this.#sql.exec(`SELECT 1 ${over}`, backend, deviceId).toArray().length === 0) return;
    this.#sql.exec(`DELETE ${over}`, backend, deviceId);
  }

  // ---- Inside

  #backend(id: string): Backend {
    const backend = this.#backends.get(id);
    if (!backend) throw new Error(`There is no adapter called ${id}.`);
    return backend;
  }

  /** Made when first needed, and kept for as long as the relay exists. */
  async #keyPair(): Promise<KeyPair> {
    const read = () =>
      this.#sql
        .exec<{ publicKey: string; privateKey: string }>(
          "SELECT public_key AS publicKey, private_key AS privateKey FROM key_pair",
        )
        .toArray()[0];
    const known = read();
    if (known) return known;
    const { publicKey, privateKey } = await createKeyPair();
    const { vault } = this.#host;
    const stored = vault ? await fromVault(vault.put(publicKey, privateKey)) : privateKey;
    // Another request may have made one in the meantime. The first one stays.
    this.#sql.exec(
      "INSERT OR IGNORE INTO key_pair (id, public_key, private_key) VALUES (1, ?, ?)",
      publicKey,
      stored,
    );
    return read() ?? { publicKey, privateKey: stored };
  }

  /** With the private key itself, wherever it is kept. */
  async #openKeyPair(): Promise<KeyPair> {
    const { publicKey, privateKey } = await this.#keyPair();
    const { vault } = this.#host;
    if (!vault) return { publicKey, privateKey };
    return { publicKey, privateKey: await fromVault(vault.get(publicKey, privateKey)) };
  }

  async #open(backend: string, sealed: string): Promise<Credentials> {
    return JSON.parse(await open(await this.#openKeyPair(), backend, sealed)) as Credentials;
  }

  /** What a maker gives out only after the setup, such as a TV's token. Kept sealed too. */
  readonly secrets = {
    get: async (name: string): Promise<string | null> => {
      const sealed =
        this.#setup.getStore()?.get(name) ??
        this.#sql
          .exec<{ sealed: string }>("SELECT sealed FROM secrets WHERE name = ?", name)
          .toArray()[0]?.sealed;
      return sealed ? open(await this.#openKeyPair(), `secret ${name}`, sealed) : null;
    },
    /** Only during a setup, when a maker may give out something. */
    set: async (name: string, value: string): Promise<void> => {
      const given = this.#setup.getStore();
      if (!given) throw new Error("A maker gave out a secret outside of a setup.");
      const { publicKey } = await this.#keyPair();
      given.set(name, await seal(publicKey, `secret ${name}`, value));
    },
  };

  /** The credentials stay sealed here, and are opened for each call. */
  #connect(backend: Backend, sealed: string): LimitedConnection {
    const connection = backend.connect(
      () => this.#open(backend.id, sealed),
      fenced(backend.reach, (deviceId) => this.queue.isFrame(backend.id, deviceId), this.#fetch),
    );
    const { id, title, traits } = backend;
    const calls = new CallLimit({
      sql: this.#sql,
      backend: id,
      maker: title,
      clock: this.#clock,
      limit: traits.callsPerDay,
      frames: () => this.queue.countFrames(id),
    });
    const limited: LimitedConnection = new LimitedConnection(
      this.#withLinks(
        backend,
        // While the owner tries new credentials, those say nothing about the ones in use.
        this.#withNotes(connection, (deviceId, error) => {
          if (this.#connections.get(id) !== limited) return;
          this.#note(() => this.#noteAnswer(id, deviceId, error));
        }),
      ),
      traits,
      calls,
    );
    return limited;
  }

  /** Tells `note` how each call to the maker ended. */
  #withNotes(
    connection: Connection,
    note: (deviceId: string, error?: unknown) => void,
  ): Connection {
    const noted = <T>(deviceId: string, call: Promise<T>): Promise<T> =>
      call.then(
        (answer) => {
          note(deviceId);
          return answer;
        },
        (error: unknown) => {
          note(deviceId, error);
          throw error;
        },
      );
    return {
      ...connection,
      listFrames: () => noted("", connection.listFrames()),
      status: (deviceId) => noted(deviceId, connection.status(deviceId)),
      send: (deviceId, image, extra) => noted(deviceId, connection.send(deviceId, image, extra)),
      command: (deviceId, command, parameter) =>
        noted(deviceId, connection.command(deviceId, command, parameter)),
    };
  }

  /** For a maker that takes files alone, downloads what is behind a link when it is sent. */
  #withLinks({ takes, traits }: Backend, connection: Connection): Connection {
    const { openLink } = this.#host;
    if (takes.includes("url") || !openLink) return connection;
    return {
      ...connection,
      send: async (deviceId, image, extra) => {
        const file =
          image.kind === "url"
            ? await download(image.value, openLink, { maxBytes: traits.maxFileBytes })
            : image;
        await connection.send(deviceId, file, extra);
      },
    };
  }

  async #readList(backend: string, connection: LimitedConnection): Promise<void> {
    // Noted before asking, so that a maker that is down isn't asked again and again.
    this.#sql.exec(
      "UPDATE connections SET listed_at = ? WHERE backend = ?",
      this.#clock.now(),
      backend,
    );
    const devices = await connection.listFrames();
    // Meanwhile the owner may have connected another account, whose frames these aren't.
    if (this.#connections.get(backend) === connection) this.queue.sync(backend, devices);
  }

  #schedule(): void {
    if (this.#connections.size === 0) return;
    const at = Math.min(this.queue.nextAt() ?? Number.POSITIVE_INFINITY, this.#latestDueAt());
    this.#host.wakeAt(Math.max(at, this.#clock.now()));
  }
}

/** Nothing was asked of a maker when this fails, and the owner may still unlock the vault. */
async function fromVault(answer: Promise<string>): Promise<string> {
  try {
    return await answer;
  } catch (cause) {
    throw new BackendError(
      "retry",
      "The relay couldn't use its key in this computer's keychain. The owner may have to unlock the keychain, or allow it there.",
      { cause },
    );
  }
}
