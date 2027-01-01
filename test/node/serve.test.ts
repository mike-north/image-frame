import { request } from "node:http";
import { connect } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import { readSettings } from "../../src/node/docker.ts";
import { type ServeOptions, serve } from "../../src/node/serve.ts";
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
    upgrade: { url: "https://upgrade.example", nextStep: "", advice: "" },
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

it("never asks for the passphrase without https, except on the same computer (S3)", async () => {
  const { port } = await start();
  const page = await ask(port, "/owner", { Host: "nas.example:8787" });
  expect(page.status).toBe(403);
  expect(page.text).toContain("needs https");
  expect((await ask(port, "/health", { Host: "nas.example:8787" })).status).toBe(200);
  // Programs at home can still use REST with their key.
  expect((await ask(port, "/api/v1/frames", { Host: "nas.example:8787" })).status).toBe(401);
});

it("believes a proxy about https only when there is one", async () => {
  const { port } = await start({ behindProxy: true });
  const headers = { Host: "relay.example", "X-Forwarded-Proto": "https" };
  expect(await setupLink(port, headers)).toMatch(/^https:\/\/relay\.example\/setup\//);
});

it("uses the address that the owner set, whatever the request says", async () => {
  const { port } = await start({ origin: "https://relay.example" });
  expect(await setupLink(port, { Host: "evil.example" })).toMatch(/^https:\/\/relay\.example\//);
});

it("counts tries behind a proxy by the address that the proxy adds (S3)", async () => {
  const { port } = await start({ behindProxy: true });
  const from = (address: string, claimed: number) => ({
    "X-Forwarded-For": `203.0.113.${claimed}, ${address}`,
  });
  for (let i = 0; i < 10; i++) await wrongTry(port, from("198.51.100.1", i));
  expect((await wrongTry(port, from("198.51.100.1", 99))).text).toContain("Too many tries");
  expect((await wrongTry(port, from("198.51.100.2", 1))).text).not.toContain("Too many tries");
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

it("can be stopped while an app waits for an answer, and started again", async () => {
  const folder = tempFolder();
  const first = await start({ folder });
  const idle = connect(first.port, "127.0.0.1");
  idle.on("error", () => {});
  await first.stop();
  const second = await start({ folder });
  expect((await ask(second.port, "/health")).status).toBe(200);
});

it("reads the settings, and says what is wrong with them", () => {
  const good = { OWNER_PASSPHRASE: PASSPHRASE, PUBLIC_URL: "https://relay.example/" };
  expect(readSettings(good)).toEqual({
    passphrase: PASSPHRASE,
    origin: "https://relay.example",
    behindProxy: false,
    demo: false,
  });
  expect(() => readSettings({})).toThrow("at least 16 characters");
  expect(() => readSettings({ ...good, OWNER_PASSPHRASE_FILE: "/x" })).toThrow("not both");
  expect(() => readSettings({ OWNER_PASSPHRASE_FILE: "/nowhere" })).toThrow("can't be read");
  expect(() => readSettings({ ...good, BEHIND_PROXY: "yes" })).toThrow('"true" or "false"');
  for (const PUBLIC_URL of ["relay.example", "https://relay.example/mcp", "http://relay.example"]) {
    expect(() => readSettings({ ...good, PUBLIC_URL })).toThrow("PUBLIC_URL");
  }
});
