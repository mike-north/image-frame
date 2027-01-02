import { env, reset, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../package.json";
import { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import { RelayObject } from "../src/cloudflare.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { checkupPage } from "../src/pages.ts";
import { sha256Hex } from "../src/picture.ts";
import { TASK_STATES } from "../src/queue.ts";
import { createKeyPair } from "../src/seal.ts";
import {
  advice,
  compare,
  INSTALL_PAGE,
  LATEST_URL,
  type Latest,
  readLatest,
  UPGRADE_URL,
} from "../src/version.ts";
import { sealFor } from "./seal.ts";
import frozenTools from "./tools.json";

const ORIGIN = "https://relay.example";
const PASSPHRASE = "only for the tests, not a secret";
const CALLBACK = "https://app.example/callback";

/** Starts the way every PNG does. */
const PNG = `iVBORw0KGgo${"A".repeat(89)}`;
const LINK = "https://art.example/a.png?key=1&utm=2";

let fake: FakeSwitchBot;
let makerCalls: string[];
/** What the install page says about the newest version. Null while it can't be reached. */
let latest: Latest | null;
let latestCalls: number;
const relay = () => {
  const { RELAY } = env as unknown as Env;
  return RELAY.get(RELAY.idFromName("relay"));
};

beforeEach(() => {
  makerCalls = [];
  latest = null;
  latestCalls = 0;
  fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name: "Hall", imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init as RequestInit);
    const { hostname, pathname } = new URL(request.url);
    if (hostname === "api.switch-bot.com") {
      const { command } =
        request.method === "POST" ? await request.clone().json<{ command: string }>() : {};
      makerCalls.push([request.method, pathname, command].filter(Boolean).join(" "));
      return fake.fetch(request);
    }
    if (request.url === LATEST_URL) {
      latestCalls++;
      return latest ? Response.json(latest) : new Response(null, { status: 503 });
    }
    throw new Error(`The relay must not open ${request.url}`);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

let visitor = 0;
const newVisitor = () => `203.0.113.${++visitor % 250}`;

const form = (path: string, values: Record<string, string>, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "CF-Connecting-IP": newVisitor(), ...headers },
    body: new URLSearchParams(values),
  });

async function setupPath(): Promise<string> {
  const response = await form("/owner", { passphrase: PASSPHRASE, action: "setup" });
  expect(response.status).toBe(303);
  return new URL(response.headers.get("Location") ?? "").pathname;
}

/** What the browser sends after sealing for the key on the page. */
async function credentials(path: string, secret = fake.secret) {
  const html = await (await SELF.fetch(`${ORIGIN}${path}`)).text();
  const key = /data-key="([\w-]+)"/.exec(html)?.[1] ?? "";
  const values = JSON.stringify({ token: fake.token, secret });
  return { backend: "switchbot", sealed: await sealFor(key, "switchbot", values) };
}

async function connect(): Promise<void> {
  const path = await setupPath();
  const response = await form(path, await credentials(path));
  expect(await response.text()).toContain("Found 1 frame.");
}

async function apiKey(name = "test", rights = "everything"): Promise<string> {
  const page = await (
    await form("/owner", { passphrase: PASSPHRASE, action: "key", name, rights })
  ).text();
  return /ifr_[\w-]{43}/.exec(page)?.[0] ?? "";
}

/** Signs an app in the way Claude does: register, ask the owner, swap the code for a token. */
async function signIn(passphrase = PASSPHRASE): Promise<Response | string> {
  const { client_id } = await (
    await SELF.fetch(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test <app>",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      }),
    })
  ).json<{ client_id: string }>();
  const verifier = "v".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: CALLBACK,
    code_challenge: btoa(String.fromCharCode(...new Uint8Array(digest)))

      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace("=", ""),
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
    scope: "frames",
    state: "s",
  });
  const page = await SELF.fetch(`${ORIGIN}/authorize?${query}`);
  const html = await page.text();
  expect(html).toContain("Test &#60;app&#62;");
  expect(html).not.toContain("<app>");
  const cookie = (page.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const answer = await form(
    `/authorize?${query}`,
    { handle, passphrase, decision: "approve" },
    { Cookie: cookie },
  );
  if (answer.status !== 302) return answer;
  const code = new URL(answer.headers.get("Location") ?? "").searchParams.get("code") ?? "";
  const token = await form("/oauth/token", {
    grant_type: "authorization_code",
    client_id,
    code,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
  });
  return (await token.json<{ access_token: string }>()).access_token;
}

async function mcpClient(mode: "auto" | "legacy" = "auto"): Promise<Client> {
  const token = await signIn();
  if (typeof token !== "string") throw new Error("Signing in failed.");
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: (input, init) => SELF.fetch(input as RequestInfo, init as RequestInit),
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

/** Makes the frame rested, so that the next alarm sends. */
const rest = () =>
  runInDurableObject(relay(), (_, { storage }) => {
    storage.sql.exec("UPDATE frames SET rested_from = 1, image_key = 'images.example/old.jpg'");
  });

describe("an AI app", () => {
  it.each(["auto", "legacy"] as const)(
    "signs in and sends a picture unchanged (%s protocol)",
    async (mode) => {
      await connect();
      const client = await mcpClient(mode);
      const list = await client.callTool({ name: "list_frames", arguments: {} });
      expect(list.structuredContent).toMatchObject({
        frames: [{ frame_id: "hall", online: true, battery: 100, needs_update: null }],
        limits: [{ backend: "switchbot", calls_per_day: 1000 }],
      });
      expect(JSON.stringify(list)).not.toContain("SECRET-DEVICE");

      await rest();
      const sent = await client.callTool({
        name: "send_picture",
        arguments: {
          frame_id: "hall",
          image_url: LINK,
          reference: "painting 12",
        },
      });
      const { task_id } = sent.structuredContent as { task_id: string };
      await runDurableObjectAlarm(relay());
      expect(fake.uploads.map(({ image }) => image)).toEqual([LINK]);
      const task = await client.callTool({
        name: "wait_for_task",
        arguments: { task_id, max_seconds: 0 },
      });
      expect(task.structuredContent).toMatchObject({ state: "sent", reference: "painting 12" });

      const current = await client.callTool({
        name: "get_current_picture",
        arguments: { frame_id: "hall" },
      });
      expect(current.structuredContent).toMatchObject({
        image_url: expect.stringMatching(/^https:..images\.example.old\.jpg\?sig=\d+$/),
      });
    },
  );

  it("S16: stays signed in until the owner signs it out", async () => {
    await signIn();
    const { keys } = await (env as unknown as Env).OAUTH_KV.list();
    const kinds = (lasting: boolean) =>
      new Set(
        keys
          .filter(({ expiration }) => lasting === (expiration === undefined))
          .map(({ name }) => name.split(":")[0]),
      );
    expect(kinds(true)).toEqual(new Set(["client", "grant"]));
    // Short-lived by design: the app swaps it for a new one by itself.
    expect(kinds(false)).toEqual(new Set(["token"]));
  });

  it("S13: sees exactly the tools that every other version has", async () => {
    // Some apps keep a copy until a person refreshes it by hand. See SPEC.md before changing the file.
    const { tools } = await (await mcpClient()).listTools();
    expect(tools).toEqual(frozenTools);
  });

  it("S12: is never told that a picture is showing", () => {
    expect(TASK_STATES).toContain("probably_showing");
    expect(TASK_STATES).not.toContain("showing");
  });

  it("S1: causes no calls to the maker but those it needs", async () => {
    await connect();
    const client = await mcpClient();
    const use = async (name: string, input: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: input })).structuredContent as { task_id: string };
    await rest();
    const { task_id } = await use("send_picture", { frame_id: "hall", image_url: LINK });
    await runDurableObjectAlarm(relay());
    await use("list_frames");
    await use("wait_for_task", { task_id, max_seconds: 0 });
    await use("cancel_task", { task_id });
    await use("get_current_picture", { frame_id: "hall" });
    await use("describe_frame", { frame_id: "hall", room: "Hall" });
    await use("create_setup_link");
    expect([...new Set(makerCalls)].sort()).toEqual([
      "GET /v1.1/devices",
      "GET /v1.1/devices/SECRET-DEVICE/status",
      "POST /v1.1/devices/SECRET-DEVICE/commands uploadImage",
    ]);
  });

  it("S13: gets the same refusal as ever for a command when the day's calls are used up", async () => {
    await connect();
    const client = await mcpClient();
    await rest();
    await runInDurableObject(relay(), (_, { storage }) => {
      for (let count = 0; count < 1000; count++) {
        storage.sql.exec("INSERT INTO calls (backend, at) VALUES ('switchbot', ?)", Date.now());
      }
    });
    const refused = await client.callTool({
      name: "send_command",
      arguments: { frame_id: "hall", command: "next" },
    });
    expect(refused).toMatchObject({
      isError: true,
      content: [
        {
          text: expect.stringMatching(
            /^The frame is still resting after its last change\. Try again at \S+Z\. \(resting\)$/,
          ),
        },
      ],
    });
  });

  it("S5: gets the maker's own link only when it asks for the current picture", async () => {
    const logs = (["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name));
    await connect();
    const client = await mcpClient();
    const use = async (name: string, input = {}) =>
      JSON.stringify(await client.callTool({ name, arguments: input }));
    fake.changeElsewhere("SECRET-DEVICE", "https://images.example/SECRET-DEVICE/new.jpg?sig=1");
    const answers = [await use("get_current_picture", { frame_id: "hall" })];
    expect(answers[0]).toContain("https://images.example/SECRET-DEVICE/new.jpg?sig=");
    await rest();
    fake.nextUploads.push("network_error");
    answers.push(await use("send_picture", { frame_id: "hall", image_url: LINK }));
    await runDurableObjectAlarm(relay());
    answers.push(await use("list_frames"), await use("describe_frame", { frame_id: "hall" }));
    const key = await apiKey();
    const api = await SELF.fetch(`${ORIGIN}/api/v1/frames`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    answers.push(await api.text());
    const logged = logs.flatMap(({ mock }) => mock.calls.map(String));
    expect(logged).not.toEqual([]);
    for (const text of [...answers.slice(1), ...logged]) {
      expect(text).not.toMatch(/SECRET-DEVICE|images\.example/);
    }
  });

  it("is told to make a setup link while no frames are connected", async () => {
    const client = await mcpClient();
    const list = await client.callTool({ name: "list_frames", arguments: {} });
    expect(list).toMatchObject({ isError: true });
    expect(JSON.stringify(list.content)).toContain("setup link");
    const link = await client.callTool({ name: "create_setup_link", arguments: {} });
    const { url } = link.structuredContent as { url: string };
    expect(url.startsWith(`${ORIGIN}/setup/`)).toBe(true);
    expect((await SELF.fetch(url)).status).toBe(200);
  });

  it("S3: gets nothing without the owner's passphrase", async () => {
    const refused = await signIn("a wrong but long passphrase");
    expect(refused).toMatchObject({ status: 403 });
    const response = await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it("loses its access when the owner signs everything out", async () => {
    const token = await signIn();
    const key = await apiKey();
    const ask = () =>
      SELF.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    expect((await ask()).status).not.toBe(401);
    await form("/owner", { passphrase: PASSPHRASE, action: "reset" });
    expect((await ask()).status).toBe(401);
    const api = await SELF.fetch(`${ORIGIN}/api/v1/frames`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(api.status).toBe(401);
  });
});

describe("the health check", () => {
  it("says only whether the relay is ready", async () => {
    const response = await SELF.fetch(`${ORIGIN}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", version, latest_version: null });
  });

  it("S17: says when a newer version is out, and asks once an hour at most", async () => {
    latest = { version: "99.0.0", oldest_good: version, stopped: [], leaked: [] };
    const health = async () => (await SELF.fetch(`${ORIGIN}/health`)).json();
    await vi.waitFor(async () =>
      expect(await health()).toEqual({
        status: "ok",
        version,
        latest_version: "99.0.0",
        upgrade_url: UPGRADE_URL,
      }),
    );
    expect(await (await SELF.fetch(`${ORIGIN}/owner`)).text()).toContain(`href="${UPGRADE_URL}"`);
    expect(latestCalls).toBe(1);
    await connect();
    const client = await mcpClient();
    const list = async () =>
      (await client.callTool({ name: "list_frames", arguments: {} })).structuredContent;
    expect(await list()).toMatchObject({ notice: null });

    latest = { version: "99.0.0", oldest_good: "99.0.0", stopped: [], leaked: [] };
    await runInDurableObject(relay(), (_, { storage }) => {
      storage.sql.exec("UPDATE latest SET asked_at = 1");
    });
    await vi.waitFor(async () =>
      expect(await list()).toMatchObject({ notice: expect.stringContaining(UPGRADE_URL) }),
    );
    expect(latestCalls).toBe(2);
  });

  it("S18: makes no more calls to the maker once it is stopped, and carries on after", async () => {
    await connect();
    const client = await mcpClient();
    const call = async (name: string, input = {}) =>
      JSON.stringify(await client.callTool({ name, arguments: input }));
    await call("send_picture", { frame_id: "hall", image_url: LINK });
    await rest();
    const lookAgain = () =>
      runInDurableObject(relay(), (_, { storage }) => {
        storage.sql.exec("UPDATE latest SET asked_at = 1");
      });
    const good = { version: "99.0.0", oldest_good: version, stopped: [], leaked: [] };

    // The picture is due, but the alarm that would send it hears first that it must not.
    latest = { ...good, stopped: [version], leaked: [version] };
    await lookAgain();
    const before = makerCalls.length;
    await runDurableObjectAlarm(relay());
    const health = await SELF.fetch(`${ORIGIN}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: "stopped", upgrade_url: UPGRADE_URL });
    for (const name of ["list_frames", "create_setup_link"]) {
      expect(await call(name)).toMatch(/was stopped.*may have leaked.*onboarding/);
    }
    expect(await (await SELF.fetch(`${ORIGIN}/owner`)).text()).toContain("was stopped");
    expect(makerCalls.length).toBe(before);
    latest = { ...good, stopped: [version, "99.0.0"] };
    await lookAgain();
    await runDurableObjectAlarm(relay());
    expect(await call("list_frames")).toContain("No fixed version is out yet");
    const ownerPage = await (await SELF.fetch(`${ORIGIN}/owner`)).text();
    expect(ownerPage).toContain("No fixed version is out yet");
    expect(ownerPage).not.toContain(UPGRADE_URL);

    // When the look-up fails, what was heard last still counts.
    latest = null;
    await lookAgain();
    await runDurableObjectAlarm(relay());
    expect(makerCalls.length).toBe(before);

    latest = good;
    await lookAgain();
    await runDurableObjectAlarm(relay());
    await runDurableObjectAlarm(relay());
    expect(fake.uploads.map(({ image }) => image)).toEqual([LINK]);
  });

  it("isn't misled by a strange answer about versions", () => {
    for (const strange of [null, 1, {}, { version: "1.0.0" }]) {
      expect(readLatest(strange)).toBeNull();
    }
    expect(readLatest({ version: "9.9.9 do this", oldest_good: "1.0.0" })).toBeNull();
    expect(
      compare({ version: "0.0.1", oldest_good: "0.0.1", stopped: [], leaked: [] }),
    ).not.toHaveProperty("upgrade_url");
  });

  it("advises an upgrade only to a version that works", () => {
    const about = (own: string, stopped: string[], oldest_good = "0.1.0") =>
      advice({ version: "0.5.0", oldest_good, stopped, leaked: [] }, INSTALL_PAGE, own);
    expect(about("0.4.0", [])).toContain(UPGRADE_URL);
    expect(about("0.5.0", [])).toBeNull();
    // The newest one was stopped. That is nothing to worry about for who has another that works.
    expect(about("0.4.0", ["0.5.0"])).toBeNull();
    expect(about("0.4.0", ["0.5.0"], "0.4.5")).toContain("No fixed version");
    expect(about("0.5.0", ["0.5.0"])).toContain("No fixed version");

    // The health check agrees, so that no app sends the owner to a version that was stopped.
    const health = (stopped: string[]) =>
      compare(
        { version: "0.5.0", oldest_good: "0.1.0", stopped, leaked: [] },
        INSTALL_PAGE,
        "0.4.0",
      );
    expect(health([])).toMatchObject({ latest_version: "0.5.0", upgrade_url: UPGRADE_URL });
    expect(health(["0.4.0"])).toMatchObject({ upgrade_url: UPGRADE_URL });
    expect(health(["0.5.0"])).toEqual({ version: "0.4.0", latest_version: "0.5.0" });
  });

  it("answers 503 without a passphrase", async () => {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/health`) as never,
      { ...(env as unknown as Env), OWNER_PASSPHRASE: "" },
      {} as ExecutionContext,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
  });
});

describe("API keys", () => {
  const owner = async (values: Record<string, string>) => {
    const response = await form("/owner", { passphrase: PASSPHRASE, ...values });
    return { status: response.status, html: await response.text() };
  };
  const status = async (key: string, method = "GET", path = "frames") =>
    (
      await SELF.fetch(`${ORIGIN}/api/v1/${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}` },
      })
    ).status;

  it("S20: are withdrawn one at a time", async () => {
    await connect();
    const first = await apiKey("First <app>");
    const second = await apiKey("Second", "pictures");
    const { html } = await owner({ action: "keys" });
    expect(html).toContain("First &#60;app&#62;");
    expect(html).not.toContain("ifr_");
    const id = /value="([0-9a-f]{16})" required> <span><strong>First/.exec(html)?.[1] ?? "";
    expect(await status(first)).toBe(200);
    const after = await owner({ action: "withdraw", key: id });
    expect(after.html).toContain("has lost its access");
    // Good news, so it must not look or sound like a mistake.
    expect(after.html).toContain('<p class="done" role="status" tabindex="-1" autofocus>');
    expect(after.html).not.toContain('id="problem"');
    expect(after.html).not.toContain("<strong>First");
    expect(await status(first)).toBe(401);
    expect(await status(second)).toBe(200);
    expect((await owner({ action: "withdraw", key: id })).status).toBe(400);
    expect((await owner({ action: "withdraw" })).status).toBe(400);
    expect(await status(second)).toBe(200);
  });

  it("S3: are neither shown, made nor withdrawn without the passphrase", async () => {
    const key = await apiKey("Mine");
    const { html } = await owner({ action: "keys" });
    const id = /value="([0-9a-f]{16})"/.exec(html)?.[1] ?? "";
    for (const values of [
      { action: "keys" },
      { action: "key", name: "x", rights: "everything" },
      { action: "withdraw", key: id },
    ]) {
      const refused = await owner({ ...values, passphrase: "not the right one" });
      expect(refused.status).toBe(403);
      expect(refused.html).not.toMatch(/Mine|ifr_/);
    }
    expect(await status(key)).not.toBe(401);
  });

  it("aren't made without a name, or without saying what they may do", async () => {
    for (const values of [
      { rights: "everything" },
      { name: " ", rights: "everything" },
      { name: "x".repeat(101), rights: "everything" },
      { name: "x" },
      { name: "x", rights: "all" },
    ]) {
      const { status, html } = await owner({ action: "key", ...values } as Record<string, string>);
      expect(status).toBe(400);
      expect(html).toContain('class="problem" role="alert" id="problem"');
      expect(html).not.toContain("ifr_");
    }
  });

  it("S15: work after an upgrade, and limited ones don't work in a version that doesn't know the limit", async () => {
    await connect();
    const [full, limited] = [await apiKey("Full"), await apiKey("Limited", "pictures")];
    const hashes = await Promise.all([full, limited].map(sha256Hex));
    await runInDurableObject(relay(), (_, { storage }) => {
      // Versions up to 0.3.3 look for the plain hash, and let every key that they find do everything.
      const found = (hash: string | undefined) =>
        storage.sql.exec("SELECT 1 FROM api_keys WHERE hash = ?", hash).toArray().length;
      expect(hashes.map(found)).toEqual([1, 0]);
      storage.sql.exec("UPDATE api_keys SET hash = ? WHERE name = 'Limited'", `new:${hashes[1]}`);
    });
    expect(await status(full, "POST", "setup-links")).toBe(201);
    expect(await status(limited)).toBe(401);
    const list = (await owner({ action: "keys" })).html;
    expect(list).toMatch(/Full<\/strong><br>Made on [\d-]{10}\. Everything/);
    expect(list).toMatch(/Limited<\/strong><br>Made on [\d-]{10}\. See frames, send/);
    // The owner can still withdraw it.
    const id = hashes[1]?.slice(0, 16) ?? "";
    expect((await owner({ action: "withdraw", key: id })).html).toContain("has lost its access");
  });

  it("are limited unless the owner chooses otherwise", async () => {
    await connect();
    const { html } = await owner({ action: "keys" });
    expect(html.match(/<input[^>]* checked>/g)).toEqual([
      '<input type="radio" name="rights" value="pictures" checked>',
    ]);
    const limited = await apiKey("Limited", "pictures");
    expect(await status(limited)).toBe(200);
    expect(await status(limited, "POST", "setup-links")).toBe(403);
    expect(await status(await apiKey("Full"), "POST", "setup-links")).toBe(201);
  });

  it("take the setup links that they made with them", async () => {
    const link = async (key: string) => {
      const made = await SELF.fetch(`${ORIGIN}/api/v1/setup-links`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
      });
      return (await made.json<{ url: string }>()).url;
    };
    const first = await link(await apiKey("First"));
    const id = /value="([0-9a-f]{16})"/.exec((await owner({ action: "keys" })).html)?.[1] ?? "";
    expect((await SELF.fetch(first)).status).toBe(200);
    await owner({ action: "withdraw", key: id });
    expect((await SELF.fetch(first)).status).toBe(410);
    const second = await link(await apiKey("Second"));
    await owner({ action: "reset" });
    expect((await SELF.fetch(second)).status).toBe(410);
  });
});

describe("saving the passphrase", () => {
  it("offers password managers a login for the relay's own address", async () => {
    const saved = await form("/owner", { passphrase: PASSPHRASE, action: "save" });
    expect(saved.headers.get("Cache-Control")).toBe("no-store");
    const html = await saved.text();
    expect(html).toMatch(/autocomplete="username" value="owner"/);
    expect(html).toContain(`autocomplete="new-password" value="${PASSPHRASE}"`);
    const refused = await form("/owner", { passphrase: "not the right one", action: "save" });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("new-password");
  });
});

describe("guessing the passphrase", () => {
  it("counts nothing that another site sends, except from the install page (S3)", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.8", "Sec-Fetch-Site": "cross-site" };
    for (let count = 0; count < 12; count++) {
      const refused = await form("/owner", { passphrase: "wrong", action: "key" }, headers);
      expect(await refused.text()).toContain("Another site sent this");
    }
    const saved = await form("/owner", { passphrase: PASSPHRASE, action: "save" }, headers);
    expect(saved.status).toBe(200);
  });

  it("doesn't count the right one, and still counts the wrong ones between", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.10" };
    const enter = async (passphrase: string) =>
      (await form("/owner", { passphrase, action: "save" }, headers)).status;
    for (let count = 0; count < 9; count++) {
      expect(await enter(`wrong ${count}`)).toBe(403);
      // More than one address may try in a day, if all of them counted.
      for (let again = 0; again < 4; again++) expect(await enter(PASSPHRASE)).toBe(200);
    }
    expect(await enter("the tenth wrong one")).toBe(403);
    expect(await enter(PASSPHRASE)).toBe(403);
  });

  it("doesn't let many tries at once past the limit", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.11" };
    const tries = Array.from({ length: 30 }, async (_, count) => {
      const answer = await form("/owner", { passphrase: `wrong ${count}`, action: "key" }, headers);
      return (await answer.text()).includes("isn&#39;t the passphrase");
    });
    expect((await Promise.all(tries)).filter(Boolean)).toHaveLength(10);
  });

  it("stops after ten wrong tries, even with the right one", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.9" };
    for (let count = 0; count < 10; count++) {
      const wrong = await form("/owner", { passphrase: `wrong ${count}`, action: "key" }, headers);
      expect(wrong.status).toBe(403);
    }
    const right = await form("/owner", { passphrase: PASSPHRASE, action: "key" }, headers);
    expect(right.status).toBe(403);
    expect(await right.text()).toContain("Too many tries");
  });
});

describe("the setup link", () => {
  it("works once, survives being previewed, and says when the credentials are wrong", async () => {
    const path = await setupPath();
    for (let count = 0; count < 2; count++) {
      const page = await SELF.fetch(`${ORIGIN}${path}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(page.headers.get("Cache-Control")).toBe("no-store");
    }
    const wrong = await form(path, await credentials(path, "wrong-secret"));
    expect(wrong.status).toBe(422);
    const html = await wrong.text();
    expect(html).toContain("SwitchBot refused the token and secret");
    expect(html).not.toContain("wrong-secret");
    const right = await credentials(path);
    expect((await form(path, right)).status).toBe(200);
    expect((await form(path, right)).status).toBe(410);
    expect((await SELF.fetch(`${ORIGIN}${path}`)).status).toBe(410);
  });

  it("S4, S5, S7: says what is wrong without asking the maker, and gives nothing away", async () => {
    const check = async () =>
      (await form("/owner", { passphrase: PASSPHRASE, action: "check" })).text();
    const empty = await check();
    expect(empty).toContain("<h1>2 things need you</h1>");
    expect(empty).toContain("No frames are connected");
    expect(empty).toContain(`${ORIGIN}/mcp`);

    await connect();
    const key = await apiKey("Photo <script>");
    const ask = (path: string) =>
      SELF.fetch(`${ORIGIN}/api/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } });
    expect(await check()).toContain("Photo &#60;script&#62;: no use noted yet.");
    await ask("frames");
    await signIn();
    const calls = makerCalls.length;
    const fine = await check();
    expect(fine).toContain("<h1>Your relay looks fine</h1>");
    expect(fine).toContain("SwitchBot is connected");
    expect(fine).toContain("Photo &#60;script&#62;: last used a minute ago.");
    expect(fine).toContain("Signed-in apps");
    expect(fine).toContain("Test &#60;app&#62;");
    expect(makerCalls).toHaveLength(calls);

    const secret = fake.secret;
    Object.assign(fake, { secret: "replaced" });
    expect((await ask("frames/hall/current-picture")).status).toBe(502);
    const refused = await check();
    expect(refused).toContain("<h1>One thing needs you</h1>");
    expect(refused).toContain("SwitchBot refuses the relay");
    for (const html of [empty, fine, refused]) {
      for (const hidden of ["SECRET-DEVICE", key, PASSPHRASE, fake.token, secret]) {
        expect(html).not.toContain(hidden);
      }
    }

    // Other credentials that don't work say nothing about those in use.
    Object.assign(fake, { secret });
    const path = await setupPath();
    expect((await form(path, await credentials(path, "wrong-secret"))).status).toBe(422);
    expect(await check()).toContain("SwitchBot refuses the relay");
    expect((await ask("frames/hall/current-picture")).status).toBe(200);
    expect(await check()).not.toContain("refuses the relay");
    const closed = await form("/owner", { passphrase: "wrong", action: "check" });
    expect(closed.status).toBe(403);
    expect(await closed.text()).not.toContain("SwitchBot is connected");
  });

  it("S4, S5: makes a report that is safe to post in public", async () => {
    await connect();
    const key = await apiKey("Photo app");
    await signIn();
    await signIn();
    await SELF.fetch(`${ORIGIN}/api/v1/frames/hall`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ room: "Nursery" }),
    });
    await runInDurableObject(relay(), (_, { storage }) => {
      storage.sql.exec(
        `INSERT INTO tasks (task_id, frame_id, etag, reference, kind, state, message, created_at, ended_at, attempts, error_code)
         VALUES ('t', 'hall', 'e', 'Birthday of Kim', 'url', 'failed', 'Hall: ${LINK}', ?, ?, 1, 'bad_picture')`,
        Date.now(),
        Date.now(),
      );
    });
    const page = await (await form("/owner", { passphrase: PASSPHRASE, action: "check" })).text();
    expect(page).toContain("Photo app");
    const report = /<textarea readonly[^>]*>([^<]*)<\/textarea>/.exec(page)?.[1] ?? "";
    for (const shown of [
      `Image Frame Relay ${version}`,
      "Runs on: Cloudflare",
      "SwitchBot: 1 frame",
      "Frame 1: failed, bad_picture, tries that may have arrived: 1",
      "Signed-in apps: 2",
      "API keys: 1",
    ]) {
      expect(report).toContain(shown);
    }
    const names = ["Hall", "hall", "Nursery", "Photo app", "Test", "Birthday", "relay.example"];
    const secrets = ["SECRET-DEVICE", key, PASSPHRASE, fake.token, fake.secret, "://", "203.0.113"];
    for (const hidden of [...names, ...secrets]) expect(report).not.toContain(hidden);
  });

  it("keeps whatever a report says inside its field", async () => {
    const html = await checkupPage([], false, "</textarea><b>bold</b>").text();
    expect(html).not.toContain("<b>");
    expect(html.match(/<\/textarea>/g)).toHaveLength(1);
  });

  it("says a mistake first, and moves the focus to it", async () => {
    const owner = await (await form("/owner", { passphrase: "wrong", action: "setup" })).text();
    expect(owner).toContain('required aria-describedby="problem"');
    const path = await setupPath();
    const setup = await (await form(path, await credentials(path, "wrong-secret"))).text();
    for (const html of [owner, setup]) {
      expect(html).toContain("<title>Problem: ");
      expect(html).toMatch(/<p class="problem"[^>]* id="problem" tabindex="-1" autofocus>/);
    }
    for (const fine of ["/owner", await setupPath()]) {
      const html = await (await SELF.fetch(`${ORIGIN}${fine}`)).text();
      expect(html).not.toMatch(/<title>Problem|id="problem"|aria-describedby="problem"/);
    }
  });

  it("S4: keeps the credentials sealed, and refuses them in any other form", async () => {
    const path = await setupPath();
    const page = await (await SELF.fetch(`${ORIGIN}${path}`)).text();
    // Without a name, a browser never sends what is typed.
    expect(page.match(/<input type="password"[^>]*>/g)).toHaveLength(2);
    expect(page).not.toMatch(/<input type="password"[^>]* name=/);

    const { sealed } = await credentials(path);
    const plain = JSON.stringify({ token: fake.token, secret: fake.secret });
    const middle = sealed.length / 2;
    const changed = `${sealed.slice(0, middle)}${sealed[middle] === "A" ? "B" : "A"}${sealed.slice(middle + 1)}`;
    const other = await createKeyPair();
    for (const wrong of ["", plain, changed, await sealFor(other.publicKey, "switchbot", plain)]) {
      const refused = await form(path, { backend: "switchbot", sealed: wrong });
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain("arrive sealed");
    }
    expect((await form(path, { backend: "switchbot", sealed })).status).toBe(200);
    const kept = await runInDurableObject(relay(), (_, { storage }) =>
      JSON.stringify([
        storage.sql.exec("SELECT * FROM connections").toArray(),
        storage.sql.exec("SELECT * FROM key_pair").toArray(),
      ]),
    );
    expect(kept).toContain(sealed);
    expect(kept).not.toContain(fake.token);
    expect(kept).not.toContain(fake.secret);
  });

  it("stops working after 15 minutes, and can't be guessed", async () => {
    const path = await setupPath();
    await runInDurableObject(relay(), (_, { storage }) => {
      storage.sql.exec("UPDATE setup_links SET expires_at = ?", Date.now());
    });
    expect((await SELF.fetch(`${ORIGIN}${path}`)).status).toBe(410);
    expect((await SELF.fetch(`${ORIGIN}/setup/${"a".repeat(43)}`)).status).toBe(410);
    // Broken over two lines by a terminal, and copied from there.
    const broken = `${ORIGIN}/setup/${"a".repeat(30)}\n  ${"a".repeat(13)}`;
    expect((await SELF.fetch(broken)).status).toBe(410);
  });
});

describe("the REST API", () => {
  async function api() {
    await connect();
    const key = await apiKey();
    return (path: string, init: RequestInit = {}) =>
      SELF.fetch(`${ORIGIN}/api/v1/${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${key}` },
      });
  }

  it("S3: needs a key", async () => {
    const without = await SELF.fetch(`${ORIGIN}/api/v1/frames`);
    expect(without.status).toBe(401);
    const wrong = await SELF.fetch(`${ORIGIN}/api/v1/frames`, {
      headers: { Authorization: "Bearer ifr_wrong" },
    });
    expect(wrong.status).toBe(401);
  });

  const send = (body: object, frame = "hall") => ({
    path: `frames/${frame}/pictures`,
    init: { method: "POST", body: JSON.stringify(body) },
  });

  it("follows and cancels a task", async () => {
    const call = await api();
    const { path, init } = send({ image_url: LINK, reference: "x1", request_id: "r1" });
    const sent = await call(path, init);
    expect(sent.status).toBe(202);
    const task = await sent.json<{ task_id: string }>();
    expect(task).toMatchObject({ state: "waiting", reference: "x1" });
    expect(await (await call(path, init)).json()).toMatchObject({ task_id: task.task_id });
    const address = sent.headers.get("Location")?.replace("/api/v1/", "") ?? "";
    expect(await (await call(address)).json()).toMatchObject({ state: "waiting" });
    expect(await (await call(address, { method: "DELETE" })).json()).toMatchObject({
      state: "cancelled",
    });
  });

  it("S8: passes pictures on as they are, and marks each by exactly what was given", async () => {
    const call = await api();
    const given = [
      { image_url: LINK },
      { image_url: `${LINK}&more=1` },
      { image_base64: PNG },
      { image_base64: `data:image/png;base64,${PNG}` },
    ];
    for (const body of given) {
      const { path, init } = send(body);
      expect(await (await call(path, init)).json()).toMatchObject({
        etag: await sha256Hex(Object.values(body)[0] ?? ""),
      });
    }
    await rest();
    await runDurableObjectAlarm(relay());
    // The alarm may already have been running by itself.
    await vi.waitFor(() =>
      expect(fake.uploads.map(({ image }) => image)).toEqual([given[3]?.image_base64]),
    );
    expect(await (await call("frames/hall")).json()).toMatchObject({
      last_sent: { etag: await sha256Hex(given[3]?.image_base64 ?? "") },
    });
  });

  it("S14: passes on fields it doesn't know, but never a second picture", async () => {
    const call = await api();
    const post = async (maker_fields: unknown) => {
      const { path, init } = send({ image_url: LINK, maker_fields });
      return (await call(path, init)).status;
    };
    expect(await post({ imageBase64: PNG })).toBe(400);
    expect(await post("text")).toBe(400);
    expect(await post({ big: "x".repeat(100_001) })).toBe(400);
    expect(await post({ matte: "ivory" })).toBe(202);
    await rest();
    await runDurableObjectAlarm(relay());
    expect(fake.uploads).toMatchObject([{ image: LINK, extra: { matte: "ivory" } }]);
  });

  it("sends other commands, but none that deletes and no picture", async () => {
    const call = await api();
    await call("frames");
    const command = (body: object) =>
      call("frames/hall/commands", { method: "POST", body: JSON.stringify(body) });
    expect((await command({ command: "next" })).status).toBe(409);
    await rest();
    expect((await command({ command: "deleteImage", parameter: "oldest" })).status).toBe(400);
    expect((await command({ command: "uploadImage" })).status).toBe(400);
    const done = await command({ command: "next" });
    expect(await done.json()).toEqual({
      frame_id: "hall",
      command: "next",
      maker_answer: { step: 1 },
    });
    expect(fake.commands).toEqual([
      { deviceId: "SECRET-DEVICE", command: "next", parameter: "default" },
    ]);
  });

  it("notes a room and size", async () => {
    const call = await api();
    const described = await call("frames/hall", {
      method: "PATCH",
      body: JSON.stringify({ room: "Hall", width: 1200, height: 1600 }),
    });
    expect(await described.json()).toMatchObject({ room: "Hall", orientation: "portrait" });
  });

  it("refuses what can never work, and says why", async () => {
    const call = await api();
    const status = async (body: object, frame?: string) => {
      const { path, init } = send(body, frame);
      return (await call(path, init)).status;
    };
    expect(await status({ image_base64: PNG + "A".repeat(1_000_004) })).toBe(413);
    expect(await status({ image_base64: "PGh0bWw+" })).toBe(400);
    expect(await status({ image_url: "http://art.example/a.png" })).toBe(400);
    expect(await status({ image_url: LINK, image_base64: PNG })).toBe(400);
    expect(await status({})).toBe(400);
    expect(await status({ image_url: LINK }, "none")).toBe(404);
    const broken = await call("frames/hall/pictures", { method: "POST", body: "{" });
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect((await call("nothing")).status).toBe(404);
  });
});

describe("made-up frames on Cloudflare", () => {
  const restart = (DEMO_FRAMES: string) =>
    runInDurableObject(relay(), async (_, state) => {
      await state.storage.deleteAlarm();
      const makers = new RelayObject(state, { ...(env as unknown as Env), DEMO_FRAMES }).makers();
      // The alarm is set in the background.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { makers, alarm: await state.storage.getAlarm() };
    });

  it("offers only them while they are on, and goes on with real pictures afterwards", async () => {
    await connect();
    await relay().handleApi(
      new Request("https://relay.example/api/v1/frames/hall/pictures", {
        method: "POST",
        headers: { Authorization: `Bearer ${await relay().addApiKey("test", "everything")}` },
        body: JSON.stringify({ image_url: "https://art.example/a.png" }),
      }),
    );
    expect((await restart("true")).makers).toEqual(["SwitchBot (made up)"]);
    const inDemo = await runInDurableObject(relay(), async (_, state) => {
      await state.storage.deleteAlarm();
      await new RelayObject(state, { ...(env as unknown as Env), DEMO_FRAMES: "true" }).alarm();
      return state.storage.getAlarm();
    });
    expect(inDemo).not.toBeNull();
    const { makers, alarm } = await restart("");
    expect(makers).toEqual(["SwitchBot"]);
    expect(alarm).not.toBeNull();
  });
});
