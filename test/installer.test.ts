import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import installer, { type Env } from "../installer/src/index.ts";
import settings from "../installer/wrangler.jsonc?raw";
import { sha256Hex } from "../src/picture.ts";
import { isOlder } from "../src/queue.ts";
import { readLatest } from "../src/version.ts";

const ORIGIN = "https://onboarding.example";
const RELAY = "https://image-frame-relay.someone.workers.dev";
const CODE = "export default {}";
const SETTINGS = "GET /accounts/acc/workers/scripts/image-frame-relay/settings";

let env: Env;
let calls: string[];
let uploaded: { metadata: Record<string, unknown>; code: string } | null;
/** What the stand-in for Cloudflare's API answers. Undefined means 404. */
let answers: Record<string, unknown>;
let released: string;
/** How often the new relay was checked, and how many checks fail first. */
let checks: number;
let unhealthy: number;
let stale: number;

beforeEach(async () => {
  skipWaits();
  env = {
    CLIENT_ID: "client",
    RELEASE_TAG: "v1.2.3",
    RELEASE_SHA256: await sha256Hex(CODE),
    OLDEST_GOOD: "1.0.0",
    STOPPED: "",
    LEAKED: "",
    MAKERS: "Some Frames",
  };
  calls = [];
  uploaded = null;
  released = CODE;
  checks = 0;
  unhealthy = 0;
  stale = 0;
  answers = {
    "GET /accounts": [{ id: "acc", name: "Someone" }],
    "GET /accounts/acc/workers/subdomain": { subdomain: "someone" },
    "GET /accounts/acc/storage/kv/namespaces": [],
    "POST /accounts/acc/storage/kv/namespaces": { id: "kv1" },
    "PUT /accounts/acc/workers/subdomain": {},
    "PUT /accounts/acc/workers/scripts/image-frame-relay": {},
    "POST /accounts/acc/workers/scripts/image-frame-relay/subdomain": {},
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init as RequestInit);
    const { hostname, pathname } = new URL(request.url);
    if (hostname === "github.com") return new Response(released);
    if (hostname === "dash.cloudflare.com") {
      calls.push(pathname);
      return Response.json({ access_token: "TOKEN" });
    }
    if (request.url === `${RELAY}/health`) {
      checks++;
      // Right after an upgrade the old version may still answer.
      if (checks <= stale) return Response.json({ status: "ok" });
      return Response.json({ version: "1.2.3" }, { status: checks > unhealthy ? 200 : 503 });
    }
    expect(hostname).toBe("api.cloudflare.com");
    expect(request.headers.get("Authorization")).toBe("Bearer TOKEN");
    const name = `${request.method} ${pathname.replace("/client/v4", "")}`;
    calls.push(name);
    if (name === "PUT /accounts/acc/workers/scripts/image-frame-relay") {
      const form = await request.formData();
      const text = async (part: unknown) =>
        typeof part === "string" ? part : await (part as File).text();
      uploaded = {
        metadata: JSON.parse(await text(form.get("metadata"))),
        code: await text(form.get("index.js")),
      };
    }
    const result = answers[name];
    return result === undefined
      ? Response.json({ success: false, errors: [{ message: "Not found" }] }, { status: 404 })
      : Response.json({ success: true, result });
  });
});

afterEach(() => vi.restoreAllMocks());

const get = (path: string, cookie = "") =>
  installer.fetch(new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }), env, {
    waitUntil: (work: Promise<unknown>) => void work,
  } as unknown as ExecutionContext);

function skipWaits() {
  vi.spyOn(globalThis, "setTimeout").mockImplementation((run) => {
    (run as () => void)();
    return 0 as never;
  });
}

async function signIn(change: (query: URLSearchParams) => void = () => {}): Promise<Response> {
  const started = await get("/start");
  const url = new URL(started.headers.get("Location") ?? "");
  expect(url.origin).toBe("https://dash.cloudflare.com");
  expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
  const query = new URLSearchParams({ code: "c", state: url.searchParams.get("state") ?? "" });
  change(query);
  return get(`/callback?${query}`, (started.headers.get("Set-Cookie") ?? "").split(";")[0]);
}

describe("the install page", () => {
  it("installs a relay, hands over to it, and gives the access back", async () => {
    const response = await signIn();
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`${RELAY}/mcp`);
    expect(html).toContain(`<form method="post" action="${RELAY}/owner"`);
    expect(response.headers.get("Content-Security-Policy")).toContain("https://*.workers.dev;");
    expect(html).not.toContain("TOKEN");
    const passphrase = /<code>((?:[a-z2-9]{4}-){4}[a-z2-9]{4})<\/code>/.exec(html)?.[1];
    expect(passphrase).toBeDefined();
    expect(uploaded?.code).toBe(CODE);
    expect(uploaded?.metadata).toMatchObject({
      bindings: [
        { name: "RELAY", class_name: "Relay" },
        { name: "OAUTH_KV", namespace_id: "kv1" },
        { name: "OWNER_PASSPHRASE", type: "secret_text", text: passphrase },
      ],
      migrations: { new_tag: "v1", new_sqlite_classes: ["Relay"] },
    });
    expect(calls.at(-1)).toBe("/oauth2/revoke");
  });

  it("shows that it is installing before it is done", async () => {
    const reader = (await signIn()).body?.getReader();
    let first = "";
    while (!first.includes("Installing")) {
      const { done, value } = (await reader?.read()) ?? { done: true };
      if (done) break;
      first += new TextDecoder().decode(value);
    }
    expect(first).toContain("Installing");
    expect(first).not.toContain("ready");
    await reader?.cancel();
    await vi.waitFor(() => expect(calls.at(-1)).toBe("/oauth2/revoke"));
  });

  it("waits until the relay is healthy, and says so if it takes too long", async () => {
    unhealthy = 4;
    expect(await (await signIn()).text()).not.toContain("still starting");
    expect(checks).toBe(7);
    unhealthy = Number.POSITIVE_INFINITY;
    expect(await (await signIn()).text()).toContain("still starting");
  });

  it("gives a new account an address for its Workers", async () => {
    delete answers["GET /accounts/acc/workers/subdomain"];
    const html = await (await signIn()).text();
    expect(calls).toContain("PUT /accounts/acc/workers/subdomain");
    expect(html).toMatch(/image-frame-relay\.frames-[a-z2-9]{8}\.workers\.dev\/owner/);
  });

  it("S15: only replaces the code of a relay that is already there", async () => {
    answers[SETTINGS] = {
      bindings: [{ type: "durable_object_namespace", name: "RELAY", class_name: "Relay" }],
    };
    const html = await (await signIn()).text();
    expect(html).toContain("up to date");
    expect(uploaded?.metadata).not.toHaveProperty("migrations");
    expect(uploaded?.metadata).toMatchObject({ code_update_strategy: { mode: "immediate" } });
    expect(uploaded?.metadata).toMatchObject({
      bindings: ["RELAY", "OAUTH_KV", "OWNER_PASSPHRASE"].map((name) => ({
        type: "inherit",
        name,
      })),
    });
    expect(JSON.stringify(uploaded?.metadata)).not.toContain("secret_text");

    checks = 0;
    stale = 5;
    expect(await (await signIn()).text()).toContain("now has the newest version");
    expect(checks).toBe(8);
    stale = Number.POSITIVE_INFINITY;
    expect(await (await signIn()).text()).toContain("can take a few minutes");
  });

  it.each([
    ["something else has the relay's name", () => (answers[SETTINGS] = { bindings: [] })],
    ["the release isn't the published one", () => (released = "export default {evil: 1}")],
    [
      "several accounts were chosen",
      () => (answers["GET /accounts"] = [{ id: "acc" }, { id: "b" }]),
    ],
  ])("changes nothing when %s", async (_, arrange) => {
    arrange();
    const response = await signIn();
    expect(await response.text()).toContain("That didn't work");
    expect(calls.filter((call) => /^(PUT|POST) /.test(call))).toEqual([]);
    if (calls.includes("/oauth2/token")) expect(calls.at(-1)).toBe("/oauth2/revoke");
  });

  it("refuses a sign-in that it didn't start, or that was denied", async () => {
    expect((await signIn((query) => query.set("state", "other"))).status).toBe(400);
    expect((await signIn((query) => query.delete("code"))).status).toBe(400);
    expect((await get("/callback?code=c&state=")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("says which version it installs, to people and to relays", async () => {
    const html = await (await get("/")).text();
    expect(html).toContain("Version 1.2.3");
    expect(html).toContain("Some Frames");
    const answer = await (await get("/latest.json")).json();
    expect(answer).toEqual({
      version: "1.2.3",
      oldest_good: "1.0.0",
      stopped: [],
      leaked: [],
    });
    expect(readLatest(answer)).toEqual(answer);
  });

  it("S18: names stopped versions, and doesn't install one", async () => {
    env.STOPPED = "1.1.0 1.2.3";
    env.LEAKED = "1.1.0";
    expect(await (await get("/latest.json")).json()).toMatchObject({
      stopped: ["1.1.0", "1.2.3"],
      leaked: ["1.1.0"],
    });
    expect((await get("/start")).status).toBe(404);
  });

  it("S18: tells relays at home something else, once there is a version for them", async () => {
    const cloudflare = { version: "1.2.3", oldest_good: "1.0.0", stopped: [], leaked: [] };
    const nothing = { version: "", oldest_good: "", stopped: [], leaked: [] };
    env.NPX = nothing;
    env.DOCKER = nothing;
    expect(await (await get("/latest.json")).json()).toEqual(cloudflare);

    env.NPX = { version: "1.2.4", oldest_good: "1.2.0", stopped: ["1.2.3"], leaked: ["1.2.2"] };
    const answer = await (await get("/latest.json")).json();
    expect(answer).toEqual({ ...cloudflare, npx: env.NPX });
    // A fault at home stops neither the relays on Cloudflare nor the install page.
    expect(readLatest(answer)).toEqual(cloudflare);
    expect((await get("/start")).status).toBe(302);
  });

  it("S18: has settings that relays understand", () => {
    const { vars } = JSON.parse(settings.replace(/^\s*\/\/.*$/gm, "")) as { vars: Required<Env> };
    const words = (text: string) => text.split(/\s+/).filter(Boolean);
    const cloudflare = {
      version: vars.RELEASE_TAG.replace(/^v/, ""),
      oldest_good: vars.OLDEST_GOOD,
      stopped: words(vars.STOPPED),
      leaked: words(vars.LEAKED),
    };
    const nothing = { version: "", oldest_good: "", stopped: [], leaked: [] };
    for (const part of [cloudflare, vars.NPX, vars.DOCKER]) {
      if (part !== cloudflare && part.version === "") {
        // Whatever else it says would reach nobody.
        expect(part, "Fill in version and oldest_good, or nobody is told the rest").toEqual(
          nothing,
        );
        continue;
      }
      // Relays leave out a version that is written wrong, so it would not be stopped.
      expect(readLatest(part)).toEqual(part);
      expect(isOlder(part.version, part.oldest_good)).toBe(false);
      // Only the message about a stopped or a bad version tells the owner about a leak.
      const told = (leaked: string) =>
        part.stopped.includes(leaked) || isOlder(leaked, part.oldest_good);
      expect(part.leaked.filter((leaked) => !told(leaked))).toEqual([]);
    }
  });

  it("stays closed until it has a client and a release", async () => {
    env.CLIENT_ID = "";
    expect(await (await get("/")).text()).toContain("Not open yet");
    expect((await get("/start")).status).toBe(404);
  });
});
