import { request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import { version } from "../../package.json" with { type: "json" };
import { readSettings, UPGRADE } from "../../src/node/docker.ts";
import { createHttpServer } from "../../src/node/http.ts";
import { type ServeOptions, serve } from "../../src/node/serve.ts";
import { LATEST_URL } from "../../src/version.ts";
import { tempFolder } from "./temp.ts";

const PASSPHRASE = "only for the tests, not a secret";

async function start(options: Partial<ServeOptions> = {}) {
  const serving = await serve({
    folder: tempFolder(),
    host: "127.0.0.1",
    port: 0,
    passphrase: PASSPHRASE,
    passphraseIsIn: "where the tests say",
    origin: null,
    behindProxy: false,
    demo: true,
    upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
    runsAs: "docker",
    ...options,
  });
  onTestFinished(() => serving.stop());
  return serving;
}

/** With Node's own client, because `fetch` doesn't let a caller choose the Host header. */
const ask = (
  port: number,
  path: string,
  headers: Record<string, string> = {},
  form?: Record<string, string>,
) =>
  new Promise<{ status: number; location: string; text: string }>((resolve, reject) => {
    const body = form && new URLSearchParams(form).toString();
    const type = { "Content-Type": "application/x-www-form-urlencoded" };
    request({ port, host: "127.0.0.1", path, method: body ? "POST" : "GET" }, async (response) => {
      let text = "";
      for await (const part of response) text += part;
      resolve({
        status: response.statusCode ?? 0,
        location: response.headers.location ?? "",
        text,
      });
    })
      .on("error", reject)
      .setHeaders(new Map(Object.entries({ ...headers, ...(body && type) })))
      .end(body);
  });

const setupLink = async (port: number, headers: Record<string, string>) =>
  (await ask(port, "/owner", headers, { passphrase: PASSPHRASE, action: "setup" })).location;
const wrongTry = (port: number, headers: Record<string, string>) =>
  ask(port, "/owner", headers, { passphrase: "wrong", action: "key" });

it("takes its address from the request when none is set", async () => {
  const { port } = await start();
  const origin = `http://localhost:${port}`;
  const headers = { Host: `localhost:${port}`, "X-Forwarded-Proto": "https" };
  expect(await setupLink(port, headers)).toMatch(new RegExp(`^${origin}/setup/`));
  const about = await ask(port, "/.well-known/oauth-protected-resource/mcp", headers);
  expect(JSON.parse(about.text)).toMatchObject({ resource: `${origin}/mcp` });
});

it.each([null, "https://relay.example"])(
  "never asks for the passphrase without https, except on the same computer (S3), at %s",
  async (origin) => {
    const { port } = await start({ origin, behindProxy: origin !== null });
    const page = await ask(port, "/owner", {
      Host: "nas.example:8787",
      "X-Forwarded-Proto": "https",
    });
    expect(page.status).toBe(403);
    expect(page.text).toContain("needs https");
    expect((await ask(port, "/health", { Host: "nas.example:8787" })).status).toBe(200);
    // Programs at home can still use REST with their key.
    expect((await ask(port, "/api/v1/frames", { Host: "nas.example:8787" })).status).toBe(401);
  },
);

it("refuses its pages when the proxy says that a visitor came without https (S3)", async () => {
  const { port } = await start({ origin: "https://relay.example", behindProxy: true });
  const from = (scheme: string) => ({ Host: "relay.example", "X-Forwarded-Proto": scheme });
  expect((await ask(port, "/owner", from("https"))).status).toBe(200);
  expect((await ask(port, "/owner", from("http"))).status).toBe(403);
});

it("uses the address that the owner set, whatever the request says", async () => {
  const { port } = await start({ origin: "https://relay.example" });
  for (const Host of ["relay.example", `localhost:${port}`]) {
    expect(await setupLink(port, { Host })).toMatch(/^https:\/\/relay\.example\/setup\//);
  }
});

it("counts tries behind a proxy by the address that the proxy adds (S3)", async () => {
  const { port } = await start({ origin: "https://relay.example", behindProxy: true });
  const from = (address: string, claimed: number) => ({
    "X-Forwarded-For": `203.0.113.${claimed}, ${address}`,
  });
  for (let i = 0; i < 10; i++) await wrongTry(port, from(`198.51.100.1:${5000 + i}`, i));
  expect((await wrongTry(port, from("198.51.100.1", 99))).text).toContain("Too many tries");
  expect((await wrongTry(port, from("198.51.100.2", 1))).text).not.toContain("Too many tries");
  // IPv6 comes with and without a port too. What isn't an address counts as the proxy itself.
  for (let i = 0; i < 10; i++) await wrongTry(port, from(`[2001:db8::1]:${5000 + i}`, i));
  expect((await wrongTry(port, from("2001:db8::1", 1))).text).toContain("Too many tries");
  for (let i = 0; i < 10; i++) await wrongTry(port, from(`nonsense ${i}`, i));
  expect((await wrongTry(port, from("unknown", 1))).text).toContain("Too many tries");
});

it("refuses a request that is too large or has no address, and carries on", async () => {
  const { port } = await start();
  const huge = { "Content-Length": String(1024 ** 3) };
  const answered = await new Promise((resolve) => {
    const asking = request({
      port,
      host: "127.0.0.1",
      path: "/owner",
      method: "POST",
      headers: huge,
    });
    asking.on("response", ({ statusCode }) => {
      resolve(statusCode);
      asking.destroy();
    });
    asking.on("error", () => {});
    asking.flushHeaders();
  });
  expect(answered).toBe(413);

  const raw = await new Promise<string>((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write("GET http://evil.example/ HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n");
    });
    let text = "";
    socket.on("data", (part) => {
      text += part;
    });
    socket.on("close", () => resolve(text));
  });
  expect(raw).toMatch(/^HTTP\/1\.1 400 /);
  expect((await ask(port, "/health")).status).toBe(200);
});

it("answers an upload that is too large only when it has arrived, so that the caller hears why", async () => {
  const { port } = await start();
  const headers = { Authorization: "Bearer wrong" };
  const body = new Uint8Array(9 * 1024 * 1024);
  const answers = Array.from({ length: 4 }, () =>
    fetch(`http://127.0.0.1:${port}/api/v1/frames/hall/pictures`, {
      method: "POST",
      body,
      headers,
    }),
  );
  expect((await Promise.all(answers)).map(({ status }) => status)).toEqual([413, 413, 413, 413]);
});

it("takes a large upload only with a key or token", async () => {
  const { port } = await start();
  const send = (path: string, headers = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      body: new Uint8Array(1024 * 1024),
      headers,
    });
  expect((await send("/api/v1/frames/hall/pictures")).status).toBe(413);
  expect((await send("/owner", { Authorization: "Bearer wrong" })).status).toBe(413);
  const withKey = await send("/api/v1/frames/hall/pictures", { Authorization: "Bearer wrong" });
  expect(withKey.status).toBe(401);
});

it("still takes small requests while large uploads hold all the memory there is for them", async () => {
  const held = { bytes: 0 };
  const address = { origin: null, behindProxy: false };
  const server = createHttpServer(address, async () => new Response("taken"), held);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;

  const headers = { Authorization: "Bearer any" };
  const body = Buffer.alloc(8 * 1024 * 1024 - 1);
  const stalled = Array.from({ length: 8 }, () => {
    const asking = request({
      ...{ port, host: "127.0.0.1", path: "/mcp", method: "POST" },
      headers: { ...headers, "Content-Length": body.length + 1 },
    });
    asking.on("error", () => {});
    asking.write(body);
    return asking;
  });
  const settle = { timeout: 20_000 };
  // Nothing else may arrive before they all have, because it could take the place of one of them.
  await vi.waitFor(() => expect(held.bytes).toBe(8 * body.length), settle);

  const upload = async (size: number) => {
    const sent = { method: "POST", body: new Uint8Array(size), headers };
    return (await fetch(`http://127.0.0.1:${port}/mcp/`, sent)).status;
  };
  expect(await upload(1024 * 1024)).toBe(503);
  expect(await upload(1000)).toBe(200);
  for (const asking of stalled) asking.destroy();
  await vi.waitFor(() => expect(held.bytes).toBe(0), settle);
  expect(await upload(1024 * 1024)).toBe(200);
}, 60_000);

it("takes its forms only from its own pages (S3)", async () => {
  const { port } = await start();
  const from = (site: string) => ({ "Sec-Fetch-Site": site });
  for (const path of ["/owner", "/authorize", `/setup/${"a".repeat(43)}`]) {
    const answered = await ask(port, path, from("cross-site"), { passphrase: "x", action: "save" });
    expect(answered.text).toContain("Another site sent this");
  }
  for (let i = 0; i < 12; i++) await wrongTry(port, from("cross-site"));
  expect((await wrongTry(port, from("same-origin"))).text).toContain("isn&#39;t the passphrase");
});

it("takes only forms on its pages", async () => {
  const { port } = await start();
  const answered = await fetch(`http://127.0.0.1:${port}/owner`, { method: "POST", body: "{}" });
  expect(answered.status).toBe(400);
});

it("S18: a stopped version still serves the owner page, and says so", async () => {
  const latest = { version: "0.99.0", oldest_good: "0.1.0", stopped: [version], leaked: [] };
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    String(input) === LATEST_URL ? Promise.resolve(Response.json(latest)) : real(input, init),
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { port } = await start({ upgrade: UPGRADE });
  await ask(port, "/health");
  await vi.waitFor(async () => {
    const health = await ask(port, "/health");
    expect(health.status).toBe(503);
    expect(JSON.parse(health.text)).toMatchObject({
      status: "stopped",
      upgrade_url: UPGRADE.url,
    });
  });
  const page = await ask(port, "/owner");
  expect(page.status).toBe(200);
  expect(page.text).toContain("has a serious problem");
  expect(page.text).toContain("Change the version in compose.yaml to v0.99.0");
  expect(page.text).not.toContain(">Upgrade</a>");
});

it("can be stopped while an app waits for an answer, and started again", async () => {
  const folder = tempFolder();
  const first = await start({ folder });
  const idle = connect(first.port, "127.0.0.1");
  idle.on("error", () => {});
  await first.stop();
  const second = await start({ folder });
  expect((await ask(second.port, "/health")).status).toBe(200);
});

it("offers TVs at home, but not in a demo, which has no made-up ones", async () => {
  for (const demo of [true, false]) {
    const { port } = await start({ demo });
    const { text } = await ask(
      port,
      await setupLink(port, {}).then((url) => new URL(url).pathname),
    );
    expect(text).toContain("SwitchBot");
    expect(text.includes("Samsung The Frame")).toBe(!demo);
  }
});

it("reads the settings, and says what is wrong with them", () => {
  const good = { OWNER_PASSPHRASE: PASSPHRASE, PUBLIC_URL: "https://relay.example/" };
  expect(readSettings(good)).toEqual({
    passphrase: PASSPHRASE,
    origin: "https://relay.example",
    behindProxy: false,
    demo: false,
    lookUpVersions: true,
  });
  expect(readSettings({ ...good, VERSION_CHECK: "off" }).lookUpVersions).toBe(false);
  expect(() => readSettings({})).toThrow("at least 16 characters");
  expect(() => readSettings({ ...good, OWNER_PASSPHRASE_FILE: "/x" })).toThrow("not both");
  expect(() => readSettings({ OWNER_PASSPHRASE_FILE: "/nowhere" })).toThrow("can't be read");
  expect(() => readSettings({ ...good, BEHIND_PROXY: "yes" })).toThrow('"true" or "false"');
  const { OWNER_PASSPHRASE } = good;
  expect(() => readSettings({ OWNER_PASSPHRASE, BEHIND_PROXY: "true" })).toThrow("PUBLIC_URL");
  for (const PUBLIC_URL of ["relay.example", "https://relay.example/mcp", "http://relay.example"]) {
    expect(() => readSettings({ ...good, PUBLIC_URL })).toThrow("PUBLIC_URL");
  }
});

it("refuses a form of a type that it doesn't know, without a failure of its own", async () => {
  const { port } = await start();
  const answer = await fetch(`http://127.0.0.1:${port}/owner`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencodedx" },
    body: "action=keys",
  });
  expect(answer.status).toBe(400);
});
