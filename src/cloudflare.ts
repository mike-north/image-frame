import { DurableObject } from "cloudflare:workers";
import { demoFetch, switchDemo } from "./backends/demo.ts";
import { createBackends } from "./backends/index.ts";
import type { Checkup } from "./checkup.ts";
import type { Env } from "./env.ts";
import {
  type ApiKey,
  type KeyRights,
  Relay,
  type SetupForm,
  type SetupLink,
  type SetupResult,
} from "./relay.ts";
import { INSTALL_PAGE, type VersionInfo } from "./version.ts";

const DEMO_LOOK_MS = 60 * 60_000;

/**
 * The relay on Cloudflare: one object, so that every way in shares the credentials, the queue and the
 * limits. Only the Worker in front of it can reach it, after checking who asks.
 */
export class RelayObject extends DurableObject<Env> {
  readonly #relay: Relay;
  readonly #isDemo: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const demo = env.DEMO_FRAMES === "true";
    this.#isDemo = demo;
    const isSwitched = switchDemo(ctx.storage.sql, demo);
    this.#relay = new Relay({
      sql: ctx.storage.sql,
      wakeAt: (time) => ctx.waitUntil(ctx.storage.setAlarm(time)),
      background: (work) => ctx.waitUntil(work),
      backends: createBackends(demo),
      fetch: demo ? demoFetch(ctx.storage.sql) : (input, init) => fetch(input, init),
      // No maker that it can reach takes files alone.
      openLink: null,
      upgrade: INSTALL_PAGE,
    });
    // Pictures for frames that weren't there until now may have waited for long, and without an alarm.
    if (isSwitched) this.#relay.resume();
  }

  override async alarm(): Promise<void> {
    await this.#relay.alarm();
    // So that pictures for real frames go on once the made-up ones are off, even if nobody asks.
    if (this.#isDemo && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + DEMO_LOOK_MS);
    }
  }

  // ---- What the Worker may call

  isHealthy(): boolean {
    return this.#relay.isHealthy();
  }

  version(): VersionInfo {
    return this.#relay.version();
  }

  checkup(): Checkup {
    return this.#relay.checkup();
  }

  makers(): string[] {
    return this.#relay.makers();
  }

  handleMcp(request: Request): Promise<Response> {
    return this.#relay.handleMcp(request);
  }

  handleApi(request: Request): Promise<Response | null> {
    return this.#relay.handleApi(request);
  }

  createSetupLink(origin: string): Promise<SetupLink> {
    return this.#relay.createSetupLink(origin);
  }

  setupForms(secret: string): Promise<SetupForm[] | null> {
    return this.#relay.setupForms(secret);
  }

  setUp(secret: string, backend: string, sealed: string): Promise<SetupResult> {
    return this.#relay.setUp(secret, backend, sealed);
  }

  /** Not the name it had in older versions: those knew no limits, and would make a full key. */
  addApiKey(name: string, rights: KeyRights): Promise<string> {
    return this.#relay.addApiKey(name, rights);
  }

  apiKeys(): ApiKey[] {
    return this.#relay.apiKeys();
  }

  deleteApiKey(id: string): string | null {
    return this.#relay.deleteApiKey(id);
  }

  deleteApiKeys(): number {
    return this.#relay.deleteApiKeys();
  }

  allow(name: string, max: number, ms: number): boolean {
    return this.#relay.allow(name, max, ms);
  }

  takeBackTries(names: string[]): void {
    this.#relay.takeBackTries(names);
  }
}
