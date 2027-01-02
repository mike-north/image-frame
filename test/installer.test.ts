import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guide from "../guides/cloudflare.md?raw";
import installer, { type Env } from "../installer/src/index.ts";
import settings from "../installer/wrangler.jsonc?raw";
import { tooManyTries } from "../src/guesses.ts";
import { sha256Hex } from "../src/picture.ts";
import { isOlder } from "../src/queue.ts";
import { readLatest } from "../src/version.ts";

const ORIGIN = "https://onboarding.example";
const RELAY = "https://image-frame-relay.someone.workers.dev";
const CODE = "export default {}";
const SETTINGS = "GET /accounts/acc/workers/scripts/image-frame-relay/settings";

const SUBDOMAIN = "/accounts/acc/workers/scripts/image-frame-relay/subdomain";
const RELAY_BINDINGS = [
  { type: "durable_object_namespace", name: "RELAY", class_name: "Relay" },
  { type: "kv_namespace", name: "OAUTH_KV" },
  { type: "secret_text", name: "OWNER_PASSPHRASE" },
];
const PASSPHRASE = /<code>((?:[a-z2-9]{4}-){4}[a-z2-9]{4})<\/code>/;

let env: Env;
let calls: string[];
let uploaded: { metadata: Record<string, unknown>; code: string } | null;
/** What the stand-in for Cloudflare's API answers. Undefined means 404. */
let answers: Record<string, unknown>;
let released: string;
let revokes: boolean;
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
  revokes = true;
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
    const { hostname, pathname, searchParams } = new URL(request.url);
    if (hostname === "github.com") return new Response(released);
    if (hostname === "dash.cloudflare.com") {
      calls.push(pathname);
      if (pathname === "/oauth2/revoke") return new Response(null, { status: revokes ? 200 : 500 });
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
    // Cloudflare documents 5 as the smallest page of accounts.
    if (name === "GET /accounts") expect(Number(searchParams.get("per_page"))).toBeGreaterThan(4);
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

async function signIn(
  change: (query: URLSearchParams) => void = () => {},
  from = "/start",
): Promise<Response> {
  const started = await get(from);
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
    const passphrase = PASSPHRASE.exec(html)?.[1];
    expect(passphrase).toBeDefined();
    // The relay knows this kind by its form, and limits the tries for others more.
    const limits: string[] = [];
    await tooManyTries((name) => limits.push(name) > 0, "198.51.100.9", passphrase ?? "");
    expect(limits).toEqual(["passphrase:198.51.100.9"]);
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

  it("says so when the access could not be given back", async () => {
    expect(await (await signIn()).text()).not.toContain("couldn't give its access");
    revokes = false;
    const installed = await (await signIn()).text();
    expect(installed).toContain("Your relay is ready");
    expect(installed).toContain("couldn't give its access");
    answers[SETTINGS] = { bindings: [] };
    const failed = await (await signIn()).text();
    expect(failed).toContain("That didn't work");
    expect(failed).toContain("couldn't give its access");
  });

  it("gives the access back before it waits for the relay", async () => {
    const checksAtRevoke = vi.fn();
    const answer = vi.mocked(globalThis.fetch).getMockImplementation();
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith("/oauth2/revoke")) checksAtRevoke(checks);
      return answer?.(input, init) ?? Response.error();
    });
    await (await signIn()).text();
    expect(checksAtRevoke.mock.calls).toEqual([[0]]);
    expect(checks).toBe(3);
  });

  it("shows the passphrase before it uploads, and the same one at the end", async () => {
    const html = await (await signIn()).text();
    const [before, after] = html.split("Installed. Waiting");
    expect(PASSPHRASE.exec(before ?? "")?.[1]).toBe(PASSPHRASE.exec(after ?? "")?.[1]);
    expect(PASSPHRASE.exec(before ?? "")).not.toBeNull();
  });

  it("finishes an install that stopped halfway, with a new passphrase", async () => {
    delete answers[`POST ${SUBDOMAIN}`];
    const halfway = await (await signIn()).text();
    expect(halfway).toContain("One step is left");
    expect(halfway).toContain('href="/start?passphrase=new"');

    answers[SETTINGS] = { bindings: RELAY_BINDINGS };
    answers[`GET ${SUBDOMAIN}`] = { enabled: false };
    const upgraded = await (await signIn()).text();
    expect(upgraded).toContain("turned off in your Cloudflare account");
    expect(upgraded).toContain('href="/start?passphrase=new"');
    expect(checks).toBe(0);

    answers[`POST ${SUBDOMAIN}`] = {};
    const html = await (await signIn(undefined, "/start?passphrase=new")).text();
    expect(html).toContain("Your relay is ready");
    expect(calls).toContain(`POST ${SUBDOMAIN}`);
    expect(uploaded?.metadata).not.toHaveProperty("migrations");
    expect(uploaded?.metadata).toMatchObject({
      bindings: [
        { type: "inherit", name: "RELAY" },
        { type: "inherit", name: "OAUTH_KV" },
        { type: "secret_text", name: "OWNER_PASSPHRASE", text: PASSPHRASE.exec(html)?.[1] },
      ],
    });
  });

  it("never gives a new relay the sign-ins of an old one", async () => {
    answers["GET /accounts/acc/storage/kv/namespaces"] = [
      { id: "old", title: "image-frame-relay-OAUTH_KV" },
    ];
    await (await signIn()).text();
    expect(JSON.stringify(uploaded?.metadata)).toContain('"namespace_id":"kv1"');
  });

  it("makes nothing in the account that the guide doesn't say how to delete", async () => {
    delete answers["GET /accounts/acc/workers/subdomain"];
    await (await signIn()).text();
    // The relay's own address is a setting of the Worker, and goes with it.
    expect(calls.filter((call) => /^(POST|PUT|PATCH) /.test(call))).toEqual([
      "PUT /accounts/acc/workers/subdomain",
      "POST /accounts/acc/storage/kv/namespaces",
      "PUT /accounts/acc/workers/scripts/image-frame-relay",
      `POST ${SUBDOMAIN}`,
    ]);
    const bindings = uploaded?.metadata.bindings as { type: string }[];
    expect(bindings.map(({ type }) => type)).toEqual([
      "durable_object_namespace",
      "kv_namespace",
      "secret_text",
    ]);
    const wayOut = guide.slice(guide.indexOf("\n## Remove it"));
    expect(wayOut).toContain("**Delete the relay.**");
    expect(wayOut).toContain("image-frame-relay-OAUTH_KV");
    expect(wayOut).toContain(".workers.dev");
  });

  it("starts only from its own buttons, not from a link on another site", async () => {
    const start = (site: string) =>
      installer.fetch(
        new Request(`${ORIGIN}/start`, { headers: { "Sec-Fetch-Site": site } }),
        env,
        {} as ExecutionContext,
      );
    expect((await start("cross-site")).headers.get("Location")).toBe(`${ORIGIN}/`);
    expect((await start("same-origin")).headers.get("Location")).toContain("dash.cloudflare.com");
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

  it("has the progress and how it went read out, but not the rest", async () => {
    const log = async () => {
      const html = await (await signIn()).text();
      expect(html.match(/<div role="log">/g)).toHaveLength(1);
      expect(html.match(/<div\b/g)).toHaveLength(html.match(/<\/div>/g)?.length ?? 0);
      if (PASSPHRASE.test(html)) expect(html).toContain('<div class="early" aria-live="off">');
      return /<div role="log">.*<h1 class="result">([^<]+)<\/h1><\/div>/s.exec(html)?.[1];
    };
    expect(await log()).toBe("Your relay is ready");
    answers[SETTINGS] = { bindings: RELAY_BINDINGS };
    expect(await log()).toBe("Your relay is up to date");
    answers[SETTINGS] = { bindings: [] };
    expect(await log()).toBe("That didn't work");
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
    answers[SETTINGS] = { bindings: [...RELAY_BINDINGS, { type: "plain_text", name: "EXTRA" }] };
    const html = await (await signIn()).text();
    expect(html).toContain("up to date");
    expect(uploaded?.metadata).not.toHaveProperty("migrations");
    expect(uploaded?.metadata).toMatchObject({ code_update_strategy: { mode: "immediate" } });
    expect(uploaded?.metadata).toMatchObject({
      bindings: ["RELAY", "OAUTH_KV", "OWNER_PASSPHRASE", "EXTRA"].map((name) => ({
        type: "inherit",
        name,
      })),
    });
    expect(JSON.stringify(uploaded?.metadata)).not.toContain("secret_text");
    expect(calls).not.toContain(`POST ${SUBDOMAIN}`);
    expect(html).not.toContain("turned off");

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
    ["no account was given", () => (answers["GET /accounts"] = [])],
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

  it("doesn't frighten someone who reloads the finished page", async () => {
    const finished = await signIn();
    await finished.text();
    expect(finished.headers.get("Set-Cookie")).toContain("Max-Age=0");
    calls = [];
    // So the browser asks for the same address again, without the cookie.
    const again = await get("/callback?code=c&state=s");
    expect(await again.text()).toContain("your relay is fine");
    expect(calls).toEqual([]);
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
    // Relays before 0.4.0 send their owner here also while there is no fixed version.
    expect(await (await get("/")).text()).toContain("A fixed version isn't out yet");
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
