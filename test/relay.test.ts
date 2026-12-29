import { env, reset, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { sha256Hex } from "../src/picture.ts";
import { createKeyPair } from "../src/seal.ts";
import { sealFor } from "./seal.ts";

const ORIGIN = "https://relay.example";
const PASSPHRASE = "only for the tests, not a secret";
const CALLBACK = "https://app.example/callback";

/** Starts the way every PNG does. */
const PNG = `iVBORw0KGgo${"A".repeat(89)}`;
const LINK = "https://art.example/a.png?key=1&utm=2";

let fake: FakeSwitchBot;
const relay = () => {
  const { RELAY } = env as unknown as Env;
  return RELAY.get(RELAY.idFromName("relay"));
};

beforeEach(() => {
  fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name: "Hall", imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init as RequestInit);
    const { hostname } = new URL(request.url);
    if (hostname === "api.switch-bot.com") return fake.fetch(request);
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

async function apiKey(): Promise<string> {
  const page = await (await form("/owner", { passphrase: PASSPHRASE, action: "key" })).text();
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
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
        "list_frames",
        "send_picture",
        "wait_for_task",
        "cancel_task",
        "get_current_picture",
        "describe_frame",
        "create_setup_link",
      ]);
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
        image_url: "https://images.example/old.jpg?sig=1",
      });
    },
  );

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

  it("gets nothing without the owner's passphrase", async () => {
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
    expect(await response.json()).toEqual({ status: "ok" });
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
  it("stops after ten tries, even with the right one", async () => {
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

  it("keeps the credentials sealed, and refuses them in any other form", async () => {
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

  it("needs a key", async () => {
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

  it("passes pictures on as they are, and marks each by exactly what was given", async () => {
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
    expect(fake.uploads.map(({ image }) => image)).toEqual([given[3]?.image_base64]);
    expect(await (await call("frames/hall")).json()).toMatchObject({
      last_sent: { etag: await sha256Hex(given[3]?.image_base64 ?? "") },
    });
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
