import { DurableObject } from "cloudflare:workers";
import { handleApi } from "./api.ts";
import {
  type Backend,
  BackendError,
  type Connection,
  type Credentials,
} from "./backends/backend.ts";
import { createBackends } from "./backends/index.ts";
import { CallLimit, CallLimitError, LimitedConnection } from "./calls.ts";
import type { Env } from "./env.ts";
import { RelayError } from "./errors.ts";
import { createMcp } from "./mcp.ts";
import { sha256Hex, takePicture } from "./picture.ts";
import { FrameQueue, type FrameView, type Task, type TaskInput } from "./queue.ts";
import { SCHEMA } from "./schema.ts";

const MINUTE = 60_000;
const SETUP_LINK_MS = 15 * MINUTE;
/** The list of frames is asked for again when it is older than this and someone asks. */
const LIST_AGE_MS = 60 * MINUTE;

export type SendInput = TaskInput & {
  /** One of these two. */
  image_url?: string | undefined;
  image_base64?: string | undefined;
};

export interface FrameList {
  frames: FrameView[];
  limits: { backend: string; calls_per_day: number; calls_left: number; rest_minutes: number }[];
}

export interface SetupLink {
  url: string;
  expires_at: string;
}

/** What the setup page asks for. */
export type SetupForm = Pick<Backend, "id" | "title" | "fields" | "help">;

export type SetupResult = { ok: true; frames: number } | { ok: false; message: string };

const newSecret = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

/**
 * The whole relay: one object that holds the credentials, the queue and the limits, so that every
 * way in shares them. Only the Worker in front of it can reach it, after checking who asks.
 */
export class Relay extends DurableObject<Env> {
  readonly #sql: SqlStorage;
  readonly #clock = { now: () => Date.now() };
  readonly #backends: Map<string, Backend>;
  readonly #connections = new Map<string, LimitedConnection>();
  readonly #mcp: ReturnType<typeof createMcp>;
  readonly queue: FrameQueue;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#sql.exec(SCHEMA);
    this.#backends = createBackends(env);
    this.queue = new FrameQueue({
      sql: this.#sql,
      clock: this.#clock,
      connection: (backend) => this.#connections.get(backend) ?? null,
      traits: (backend) => this.#backend(backend).traits,
      wake: () => this.#schedule(),
    });
    for (const { backend, credentials } of this.#sql
      .exec<{ backend: string; credentials: string }>("SELECT * FROM connections")
      .toArray()) {
      const known = this.#backends.get(backend);
      if (known) {
        this.#connections.set(
          backend,
          this.#limited(known, known.connect(JSON.parse(credentials) as Credentials)),
        );
      }
    }
    this.#mcp = createMcp(this);
  }

  override async alarm(): Promise<void> {
    await this.queue.tick();
    this.#schedule();
  }

  /** MCP requests from an app that the owner signed in. */
  handleMcp(request: Request): Promise<Response> {
    return this.#mcp.fetch(request);
  }

  /** REST requests. Null means that the API key is missing or wrong. */
  async handleApi(request: Request): Promise<Response | null> {
    const key = /^Bearer (.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
    const known =
      key &&
      this.#sql.exec("SELECT 1 FROM api_keys WHERE hash = ?", await sha256Hex(key)).toArray()
        .length > 0;
    return known ? handleApi(this, request) : null;
  }

  // ---- What both MCP and REST offer

  async listFrames(): Promise<FrameList> {
    this.#mustBeSetUp();
    for (const [id, connection] of this.#connections) {
      const { listed_at } = this.#sql
        .exec<{ listed_at: number }>("SELECT listed_at FROM connections WHERE backend = ?", id)
        .one();
      if (this.#clock.now() - listed_at < LIST_AGE_MS) continue;
      // The list we have still serves when the maker doesn't answer.
      await this.#readList(id, connection).catch((error: unknown) =>
        console.warn("The list of frames could not be read.", String(error)),
      );
    }
    await this.queue.refresh();
    return {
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
    const { maxFileBytes } = this.queue.traitsOf(input.frame_id);
    return this.queue.add({ ...input, picture: await takePicture(input, maxFileBytes) });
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
    this.#sql.exec(
      "INSERT INTO setup_links (hash, expires_at) VALUES (?, ?)",
      await sha256Hex(secret),
      now + SETUP_LINK_MS,
    );
    return {
      url: `${origin}/setup/${secret}`,
      expires_at: new Date(now + SETUP_LINK_MS).toISOString(),
    };
  }

  /** What to ask for on the setup page. Null when the link has been used or has expired. */
  async setupForms(secret: string): Promise<SetupForm[] | null> {
    if (!this.#linkWorks(await sha256Hex(secret))) return null;
    return [...this.#backends.values()].map(({ id, title, fields, help }) => ({
      id,
      title,
      fields,
      help,
    }));
  }

  /** Tries the credentials and keeps them if they work. They never leave this object again. */
  async setUp(secret: string, backendId: string, given: Credentials): Promise<SetupResult> {
    const hash = await sha256Hex(secret);
    const gone = { ok: false, message: "This link has been used or has expired." } as const;
    if (!this.#linkWorks(hash)) return gone;
    const backend = this.#backends.get(backendId);
    const credentials = Object.fromEntries(
      (backend?.fields ?? []).map(({ name }) => [name, given[name]?.trim() ?? ""]),
    );
    if (!backend || Object.values(credentials).some((value) => value === "")) {
      return { ok: false, message: "Fill in every field." };
    }
    if (!this.allow(`setup:${hash}`, 10, SETUP_LINK_MS)) {
      return { ok: false, message: "Too many tries. Make a new link." };
    }
    const connection = this.#limited(backend, backend.connect(credentials));
    let devices: Awaited<ReturnType<Connection["listFrames"]>>;
    try {
      devices = await connection.listFrames();
    } catch (error) {
      const known = error instanceof BackendError || error instanceof CallLimitError;
      return { ok: false, message: known ? error.message : "The maker could not be reached." };
    }
    // Checked again, because someone else may have used it in the meantime.
    if (!this.#linkWorks(hash)) return gone;
    this.#sql.exec("DELETE FROM setup_links WHERE hash = ?", hash);
    this.#sql.exec(
      "INSERT OR REPLACE INTO connections (backend, credentials, listed_at) VALUES (?, ?, ?)",
      backendId,
      JSON.stringify(credentials),
      this.#clock.now(),
    );
    this.#connections.set(backendId, connection);
    this.queue.sync(backendId, devices);
    return { ok: true, frames: devices.length };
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
  async createApiKey(name: string): Promise<string> {
    const key = `ifr_${newSecret()}`;
    this.#sql.exec(
      "INSERT INTO api_keys (hash, name, created_at) VALUES (?, ?, ?)",
      await sha256Hex(key),
      name,
      this.#clock.now(),
    );
    return key;
  }

  deleteApiKeys(): number {
    return this.#sql.exec("DELETE FROM api_keys").rowsWritten;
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

  // ---- Inside

  #backend(id: string): Backend {
    const backend = this.#backends.get(id);
    if (!backend) throw new Error(`There is no adapter called ${id}.`);
    return backend;
  }

  #limited(backend: Backend, connection: Connection): LimitedConnection {
    const { id, traits } = backend;
    const calls = new CallLimit({
      sql: this.#sql,
      backend: id,
      clock: this.#clock,
      limit: traits.callsPerDay,
      frames: () => this.queue.countFrames(id),
    });
    return new LimitedConnection(connection, traits, calls);
  }

  async #readList(backend: string, connection: LimitedConnection): Promise<void> {
    // Noted before asking, so that a maker that is down isn't asked again and again.
    this.#sql.exec(
      "UPDATE connections SET listed_at = ? WHERE backend = ?",
      this.#clock.now(),
      backend,
    );
    this.queue.sync(backend, await connection.listFrames());
  }

  #schedule(): void {
    const at = this.queue.nextAt();
    if (at !== null) this.ctx.waitUntil(this.ctx.storage.setAlarm(Math.max(at, this.#clock.now())));
  }
}
