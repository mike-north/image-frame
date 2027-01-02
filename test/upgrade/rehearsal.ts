/**
 * Rehearses a release: the relay as it is here takes the place of each of the last releases, through the
 * real install page, in a real browser. Then it goes back to that release, and forward again. Pictures are
 * under way each time. Nothing leaves this computer but the download of the old releases: see stage.ts.
 * Run it with `pnpm test:upgrade`. It needs Chrome, or the path of a Chromium in CHROMIUM.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, before, describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type Browser, chromium, type Page } from "playwright-core";
import { later, pageSettings } from "../pretend.ts";
import { PAGE, RELAY, Stage } from "./stage.ts";

const root = join(import.meta.dirname, "../..");
/** Higher than any release, so that it is always an upgrade. */
const NEW = "v0.999.0";
/** What takes the place of a version that was stopped, this one too. */
const FIXED = "v0.999.1";
/** How many of the last releases people may still have. */
const HOW_MANY = 3;
const CALLBACK = "https://app.example/callback";
const JSON_TYPE = { "Content-Type": "application/json" };
const SPARE_MS = 60_000;

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const OLD = git("tag", "--list", "v0.*", "--sort=-version:refname").split("\n").slice(0, HOW_MANY);
assert.equal(OLD.filter(Boolean).length, HOW_MANY, "The tags are missing: git fetch --tags");

const folder = mkdtempSync(join(tmpdir(), "image-frame-upgrade-"));
const releases = new Map<string, string>();
let installPage = "";
const settings = pageSettings();

before(() => {
  for (const tag of OLD) {
    const url = `https://github.com/mike-north/image-frame/releases/download/${tag}/relay.js`;
    const options = ["--fail", "--silent", "--show-error", "--location", "--retry", "3"];
    releases.set(
      tag,
      execFileSync("curl", [...options, url], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
    );
  }
  for (const tag of [NEW, FIXED]) releases.set(tag, buildRelay(tag));
  const out = join(folder, "page");
  wrangler(root, "-c", "installer/wrangler.jsonc", "--outdir", out);
  installPage = readFileSync(join(out, "index.js"), "utf8");
});

const cleanUp = () => rmSync(folder, { recursive: true, force: true });
after(cleanUp);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    cleanUp();
    process.exit(1);
  });
}

function wrangler(cwd: string, ...args: string[]): void {
  execFileSync(
    process.execPath,
    [join(root, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", ...args],
    {
      cwd,
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
    },
  );
}

/** Builds the relay as it is here, in a copy, because its version is taken from package.json. */
function buildRelay(tag: string): string {
  const copy = join(folder, `relay-${tag}`);
  mkdirSync(copy);
  for (const name of ["src", "wrangler.jsonc", "tsconfig.json"]) {
    cpSync(join(root, name), join(copy, name), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  const about = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(join(copy, "package.json"), JSON.stringify({ ...about, version: tag.slice(1) }));
  wrangler(copy, "--minify", "--outdir", "out");
  return readFileSync(join(copy, "out/index.js"), "utf8");
}

/** A pretend internet of its own, and an owner with a browser that leads only there. */
async function open(t: TestContext, name: string): Promise<{ stage: Stage; owner: Owner }> {
  const stage = new Stage(join(folder, name), releases);
  let browser: Browser | undefined;
  t.after(async () => {
    await browser?.close();
    await stage.close();
  });
  const proxy = await stage.open();
  const path = process.env.CHROMIUM;
  browser = await chromium.launch({
    proxy: { server: proxy },
    args: ["--ignore-certificate-errors"],
    // Chrome would go past the pretend internet.
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/proxy/i.test(key)),
    ) as Record<string, string>,
    ...(path ? { executablePath: path } : { channel: "chrome" }),
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  context.setDefaultTimeout(SPARE_MS);
  context.on("request", (request) => {
    const { protocol, hostname } = new URL(request.url());
    const isPretended = [PAGE, RELAY, "dash.cloudflare.com"].includes(hostname);
    if (/^https?:$/.test(protocol) && !isPretended) stage.unexpected.push(request.url());
  });
  const page = await context.newPage();
  const owner = new Owner(stage, page);
  return { stage, owner };
}

describe("a new version", { concurrency: true }, () => {
  for (const old of OLD)
    it(`${old} can be upgraded, and back, and forward`, { timeout: 5 * SPARE_MS }, async (t) => {
      const { stage, owner } = await open(t, old);
      await stage.offer(old, installPage, settings);
      owner.passphrase = await owner.install(/Your relay is ready/);
      await owner.connectFrames();
      await owner.makeKey();
      await owner.signAppIn();
      await owner.api("PATCH", "/frames/hall", { room: "Made-up room", width: 1200, height: 1600 });
      const before = await owner.frames();
      assert.match(before, /Hall.*Made-up room.*Stairs/);

      const [first, second] = await owner.sendTwo(old, "first", "second");

      await stage.offer(NEW, installPage, settings);
      const bindings = structuredClone(stage.bindings);
      await owner.install(/Your relay is up to date/);
      assert.deepEqual(stage.bindings, bindings);
      await owner.hasEverything(NEW, before);
      await owner.stillWaits(second);
      await owner.seesCheckup();
      await owner.isShown("first", first);
      await owner.isShown("second", second);
      const limited = await owner.makeKey("pictures");
      const makesLinks = async () => (await owner.api("POST", "/setup-links", {}, limited)).status;
      assert.equal(await makesLinks(), 403);
      // Also with the setup page of the new version, whose script runs only in a browser.
      await owner.connectFrames();
      const [third, fourth] = await owner.sendTwo(NEW, "third", "fourth");

      await stage.swap(old);
      await owner.hasEverything(old, before);
      await owner.stillWaits(fourth);
      assert.ok([401, 403].includes(await makesLinks()), "A limited key can do more there.");
      await owner.isShown("third", third);
      await owner.isShown("fourth", fourth);
      const [fifth, sixth] = await owner.sendTwo(old, "fifth", "sixth");

      await owner.install(/Your relay is up to date/);
      await owner.hasEverything(NEW, before);
      await owner.stillWaits(sixth);
      assert.equal(await makesLinks(), 403);
      await owner.install(/Your relay is up to date/);
      await owner.isShown("fifth", fifth);
      await owner.isShown("sixth", sixth);

      const sent = stage.maker.uploads.map(({ image }) => image);
      assert.deepEqual(
        sent,
        ["first", "second", "third", "fourth", "fifth", "sixth"].map(pictureUrl),
      );
      assert.deepEqual(stage.maker.commands, []);
      assert.deepEqual(stage.unexpected, []);
    });
});

describe("a version that was stopped", { concurrency: true }, () => {
  // The one that people have now, and the one that comes next.
  for (const bad of [OLD[0] as string, NEW])
    it(`S18: ${bad} sends nothing and says why, and a fixed one goes on`, {
      timeout: 5 * SPARE_MS,
    }, async (t) => {
      const { stage, owner } = await open(t, `stopped-${bad}`);
      const nextHour = (database: DatabaseSync) => database.exec(later(61));
      const own = bad.slice(1);
      const noFix = /No fixed version is out yet/;
      // Releases before 0.4.0 send their owner to the install page also then.
      const wait = bad === NEW ? noFix : new RegExp(`${noFix.source}|upgrade it at`);

      await stage.offer(bad, installPage, settings);
      owner.passphrase = await owner.install(/Your relay is ready/);
      await owner.connectFrames();
      await owner.makeKey();
      await owner.signAppIn();
      const before = await owner.frames();

      // Neither a page that can't be reached nor a broken answer stops anything.
      const fault = { version: own, oldest_good: own, stopped: [own], leaked: [] };
      for (const broken of [
        () => new Response("Sorry", { status: 503 }),
        () => new Response(JSON.stringify(fault).slice(0, -1)),
        () => Response.json({ ...fault, version: "latest" }),
      ]) {
        stage.brokenAnswer = broken;
        const { lookUps } = stage;
        await stage.swap(bad, nextHour);
        await stage.relay("/health");
        await until(async () => stage.lookUps > lookUps);
        assert.equal(await owner.frames(), before);
      }
      const [first, second] = await owner.sendTwo(bad, "first", "second");
      stage.brokenAnswer = null;

      await stage.offer(bad, installPage, { ...settings, STOPPED: own, LEAKED: own });
      let calls = 0;
      await stage.swap(bad, (database) => {
        nextHour(database);
        calls = stage.maker.requestCount;
      });
      await owner.isStopped(wait);
      // Both pictures are due by now, so this is when it would send or ask.
      await sleep(3_000);
      await owner.isStopped(wait);
      assert.equal(stage.maker.requestCount, calls, "It asked the maker something.");

      await stage.offer(FIXED, installPage, { ...settings, STOPPED: own, LEAKED: own });
      await owner.install(/Your relay is up to date/);
      await owner.hasEverything(FIXED, before);
      await owner.isShown("first", first);
      await owner.isShown("second", second);
      const sent = stage.maker.uploads.map(({ image }) => image);
      assert.deepEqual(sent, ["first", "second"].map(pictureUrl));

      // Whoever goes back to the old one is told.
      await stage.swap(bad, nextHour);
      await owner.isStopped(/onboarding\.image-frame\.com/);
      assert.deepEqual(stage.unexpected, []);
    });
});

const pictureUrl = (name: string) => `https://art.example/${name}.png`;

async function until(isSo: () => Promise<boolean>): Promise<void> {
  for (const end = Date.now() + SPARE_MS; !(await isSo()); await sleep(250)) {
    assert.ok(Date.now() < end, `It never happened: ${isSo}`);
  }
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** What the owner and the apps do. */
class Owner {
  passphrase = "";
  #key = "";
  #app = { client_id: "", access_token: "", refresh_token: "" };
  readonly #stage: Stage;
  readonly #page: Page;

  constructor(stage: Stage, page: Page) {
    this.#stage = stage;
    this.#page = page;
  }

  /** Goes through the install page. Answers the passphrase, if it shows one. */
  async install(ending: RegExp): Promise<string> {
    const { revoked } = this.#stage;
    await this.#page.goto(`https://${PAGE}/`);
    await this.#page.click("text=Sign in with Cloudflare");
    await this.#page.click("#allow");
    await this.#page.waitForSelector("h1.result");
    const text = await this.#page.innerText("main");
    assert.match(text, ending);
    assert.equal(this.#stage.revoked, revoked + 1, "The page didn't give its access back.");
    return /([a-z2-9]{4}-){4}[a-z2-9]{4}/.exec(text)?.[0] ?? "";
  }

  /** In the browser, because the page seals the credentials there. */
  async connectFrames(): Promise<void> {
    await this.#page.goto(`https://${RELAY}/owner`);
    await this.#page.fill("input[type=password]", this.passphrase);
    await this.#page.click("button[value=setup]");
    const fields = this.#page.locator("input[data-field]");
    await fields.nth(0).fill(this.#stage.maker.token);
    await fields.nth(1).fill(this.#stage.maker.secret);
    await this.#page.click("form[data-key] button");
    await this.#page.waitForSelector("text=Your frames are connected");
  }

  #ask(fields: Record<string, string>): Promise<Response> {
    const body = new URLSearchParams({ passphrase: this.passphrase, ...fields });
    return this.#stage.relay("/owner", { method: "POST", body });
  }

  /** Releases before 0.4.0 make only keys that may do everything. */
  async makeKey(rights = "everything"): Promise<string> {
    const html = await (await this.#ask({ action: "key", name: "Made-up app", rights })).text();
    const key = /<code>([^<]+)</.exec(html)?.[1];
    assert.ok(key, "No API key was made.");
    this.#key ||= key;
    return key;
  }

  async api(method: string, path: string, body?: object, key = this.#key): Promise<Answer> {
    const response = await this.#stage.relay(`/api/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...JSON_TYPE },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Answer["body"] };
  }

  async frames(): Promise<string> {
    const { status, body } = await this.api("GET", "/frames");
    assert.equal(status, 200, `The API key gets ${status}: ${JSON.stringify(body)}`);
    const frames = body.frames as Record<string, unknown>[];
    return JSON.stringify(
      frames.map(({ frame_id, name, room, width, height }) => [
        frame_id,
        name,
        room,
        width,
        height,
      ]),
    );
  }

  /** The relay looks at frames when an app lists them. */
  async lookAtFrames(): Promise<void> {
    await this.frames();
  }

  /** Leaves the first one under way at the frame, and the second one waiting. */
  async sendTwo(tag: string, first: string, second: string): Promise<[string, string]> {
    await this.#stage.swap(tag, (database) => {
      database.exec(later(10));
      const mustRest = "UPDATE frames SET rested_from = ? WHERE frame_id = 'stairs'";
      database.prepare(mustRest).run(Date.now());
    });
    const ids: [string, string] = [
      await this.#send("hall", first),
      await this.#send("stairs", second),
    ];
    await this.lookAtFrames();
    await until(async () => (await this.task(ids[0])).state === "sent");
    return ids;
  }

  async #send(frame: string, name: string): Promise<string> {
    const { status, body } = await this.api("POST", `/frames/${frame}/pictures`, {
      image_url: pictureUrl(name),
      request_id: name,
      reference: name,
    });
    assert.equal(status, 202, JSON.stringify(body));
    return String(body.task_id);
  }

  async task(id: string): Promise<Answer["body"]> {
    return (await this.api("GET", `/tasks/${id}`)).body;
  }

  async stillWaits(id: string): Promise<void> {
    const { state, reference } = await this.task(id);
    assert.equal(state, "waiting");
    assert.equal(this.#uploads(String(reference)), 0);
  }

  #uploads(name: string): number {
    return this.#stage.maker.uploads.filter(({ image }) => image === pictureUrl(name)).length;
  }

  /** Lets the time pass that a picture needs. */
  async isShown(name: string, id: string): Promise<void> {
    await this.lookAtFrames();
    await until(async () => this.#uploads(name) > 0);
    await until(async () => (await this.task(id)).state !== "sending");
    // Until it is drawn. Otherwise the relay is right to send it again.
    await sleep(this.#stage.maker.drawMs * 2);
    await this.#stage.swap(await this.#version(), (database) => database.exec(later(10)));
    await this.lookAtFrames();
    await until(async () => (await this.task(id)).state === "probably_showing");
    assert.equal(this.#uploads(name), 1);
  }

  async #version(): Promise<string> {
    const { status, version } = (await (
      await this.#stage.relay("/health")
    ).json()) as Answer["body"];
    assert.equal(status, "ok");
    return `v${version}`;
  }

  async signAppIn(): Promise<void> {
    const registered = await this.#stage.relay("/oauth/register", {
      method: "POST",
      headers: JSON_TYPE,
      body: JSON.stringify({
        client_name: "Made-up AI app",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    this.#app = { ...this.#app, ...((await registered.json()) as { client_id: string }) };
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: this.#app.client_id,
      redirect_uri: CALLBACK,
      scope: "frames offline_access",
      state: "s",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: `https://${RELAY}/mcp`,
    });
    const asked = await this.#stage.relay(`/authorize?${query}`);
    const cookies = asked.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    const handle = /name="handle" value="([^"]+)"/.exec(await asked.text())?.[1] ?? "";
    const allowed = await this.#stage.relay(`/authorize?${query}`, {
      method: "POST",
      headers: { Cookie: cookies.join("; ") },
      body: new URLSearchParams({ handle, passphrase: this.passphrase, decision: "approve" }),
    });
    const code = new URL(allowed.headers.get("Location") ?? "").searchParams.get("code") ?? "";
    await this.#getToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
  }

  async #getToken(fields: Record<string, string>): Promise<void> {
    const body = new URLSearchParams({ client_id: this.#app.client_id, ...fields });
    const response = await this.#stage.relay("/oauth/token", { method: "POST", body });
    assert.equal(response.status, 200);
    this.#app = { ...this.#app, ...((await response.json()) as object) };
    assert.ok(this.#app.refresh_token);
  }

  #askAsApp(): Promise<Response> {
    return this.#stage.relay("/mcp", {
      method: "POST",
      headers: {
        ...JSON_TYPE,
        Authorization: `Bearer ${this.#app.access_token}`,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_frames", arguments: {} },
      }),
    });
  }

  async #appWorks(): Promise<void> {
    const response = await this.#askAsApp();
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Hall/);
  }

  /** What an owner must never lose by changing the version. */
  async hasEverything(tag: string, frames: string): Promise<void> {
    assert.equal(await this.#version(), tag);
    assert.equal(await this.frames(), frames);
    await this.#appWorks();
    await this.#getToken({ grant_type: "refresh_token", refresh_token: this.#app.refresh_token });
    await this.#appWorks();
    assert.equal((await this.#ask({ action: "setup" })).status, 303, "The passphrase has changed.");
  }

  /** The owner and the apps hear why. */
  async isStopped(next: RegExp): Promise<void> {
    const health = async () => (await this.#stage.relay("/health")).json() as Promise<object>;
    await until(async () => "stopped" in (await health()));
    // What it heard before may be told once more, while it looks up what is new.
    await until(async () => next.test(JSON.stringify(await this.api("GET", "/frames"))));
    assert.partialDeepStrictEqual(await health(), { status: "stopped" });
    const why = /was stopped.*may have leaked/;
    const image_url = pictureUrl("never");
    for (const { status, body } of [
      await this.api("GET", "/frames"),
      await this.api("POST", "/frames/hall/pictures", { image_url }),
    ]) {
      assert.equal(status, 503);
      assert.match(JSON.stringify(body), why);
      assert.match(JSON.stringify(body), next);
    }
    const told = await (await this.#askAsApp()).text();
    assert.match(told, why);
    assert.match(told, next);
    assert.match(await (await this.#stage.relay("/owner")).text(), why);
  }

  async seesCheckup(): Promise<void> {
    const before = this.#stage.maker.requestCount;
    const response = await this.#ask({ action: "check" });
    const html = await response.text();
    for (const words of [/is waiting for Stairs/, /Made-up AI app/, /1 API key/]) {
      assert.match(html, words);
    }
    assert.equal(this.#stage.maker.requestCount, before, "Looking asked the maker something.");
  }
}
