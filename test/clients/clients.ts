/**
 * Lets AI apps that others wrote sign in, from nothing, as their users would: the official SDKs and the
 * MCP Inspector. Run it with `pnpm test:clients`. It gets them from npm and PyPI, and needs Python 3.11 or
 * later. The frames are made up.
 */
import assert from "node:assert/strict";
import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  execFile,
  fork,
  spawn,
} from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  Client,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { build } from "esbuild";
import { sealFor } from "../seal.ts";

/** Newer ones may come out at any time, so a change of theirs can't fail a pull request of ours. */
const NPM = ["@modelcontextprotocol/inspector@2.22.0", "@modelcontextprotocol/sdk@1.32.3"];
const NPM_BEFORE = "2027-01-02T12:00:00Z";
const PYTHON = ["1.30.0", "2.4.1"];

const run = promisify(execFile);
const PASSPHRASE = "only for the tests, not a secret";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PICTURE = { frame_id: "hall", image_base64: PNG };
const HOUR = 3_600_000;

const folder = mkdtempSync(join(tmpdir(), "image-frame-clients-"));
let relay: ChildProcess;
let origin = "";

const post = (path: string, values: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(origin + path, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(values),
  });

/** What the owner does in the browser. Returns the address that it leads back to. */
async function approve(address: string): Promise<string> {
  assert.ok(address.startsWith(`${origin}/authorize?`), address);
  const page = await fetch(address);
  const html = await page.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(handle, `no form, but: ${html.slice(html.indexOf("<main>"))}`);
  const approved = await post(
    address.slice(origin.length),
    { handle, passphrase: PASSPHRASE, decision: "approve" },
    { Cookie: page.headers.getSetCookie()[0]?.split(";")[0] ?? "" },
  );
  assert.equal(approved.status, 302, "the owner's approval");
  return approved.headers.get("Location") ?? "";
}

async function setClockForward(ms: number): Promise<void> {
  const done = once(relay, "message");
  relay.send(ms);
  await done;
}

async function signOutEveryApp(): Promise<void> {
  const page = await post("/owner", { passphrase: PASSPHRASE, action: "reset" });
  assert.match(await page.text(), /Signed out/);
}

const framesIn = (answer: string) => (JSON.parse(answer) as { frames: unknown[] }).frames.length;
const stateIn = (answer: string) => (JSON.parse(answer) as { state: string }).state;

/** Gets the apps. Everything they need has a fixed version, or is no newer than theirs. */
async function install(): Promise<void> {
  writeFileSync(join(folder, "package.json"), "{}");
  const quiet = ["--no-audit", "--no-fund", "--ignore-scripts"];
  await Promise.all([
    run("npm", ["install", ...quiet, "--before", NPM_BEFORE, ...NPM], { cwd: folder }),
    ...PYTHON.map(async (version) => {
      await run("python3", ["-m", "venv", join(folder, version)]);
      const requirements = join(import.meta.dirname, `python-${version}.txt`);
      await run(pythonOf(version), [
        "-m",
        "pip",
        "install",
        "--no-deps",
        "--only-binary",
        ":all:",
        "-r",
        requirements,
      ]);
    }),
  ]);
}
const pythonOf = (version: string) => join(folder, version, "bin/python");

before(async () => {
  const installed = install();
  const program = join(folder, "relay.mjs");
  // As scripts/build-docker.mjs does it.
  await build({
    entryPoints: [join(import.meta.dirname, "relay.ts")],
    outfile: program,
    bundle: true,
    platform: "node",
    conditions: ["workerd"],
    format: "esm",
    alias: { "cloudflare:workers": "./src/node/workers-stub.ts" },
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    logLevel: "warning",
  });
  relay = fork(program, [join(folder, "data"), PASSPHRASE], { execArgv: ["--no-warnings"] });
  const [port] = await once(relay, "message");
  origin = `http://localhost:${port}`;

  const made = await post("/owner", { passphrase: PASSPHRASE, action: "setup" });
  const path = new URL(made.headers.get("Location") ?? "").pathname;
  const key = /data-key="([\w-]+)"/.exec(await (await fetch(origin + path)).text())?.[1] ?? "";
  const values = JSON.stringify({ token: "fake-token", secret: "fake-secret" });
  const done = await post(path, { backend: "demo", sealed: await sealFor(key, "demo", values) });
  assert.match(await done.text(), /Found 2 frames/);
  await installed;
});

after(() => {
  relay?.kill();
  rmSync(folder, { recursive: true, force: true });
});

/** As little as an app has to write itself. It keeps the sign-in in memory. */
class App implements OAuthClientProvider {
  redirectUrl = "http://localhost:3030/callback";
  clientMetadata = { client_name: "TypeScript app", redirect_uris: [this.redirectUrl] };
  asked: string[] = [];
  /** How often it got a sign-in, or renewed the one it had. */
  signIns = 0;
  #client: OAuthClientInformationMixed | undefined;
  #tokens: OAuthTokens | undefined;
  #verifier = "";
  #found: OAuthDiscoveryState | undefined;
  clientInformation = () => this.#client;
  saveClientInformation = (client: OAuthClientInformationMixed) => {
    this.#client = client;
  };
  tokens = () => this.#tokens;
  saveTokens = (tokens: OAuthTokens) => {
    this.signIns++;
    this.#tokens = tokens;
  };
  codeVerifier = () => this.#verifier;
  saveCodeVerifier = (verifier: string) => {
    this.#verifier = verifier;
  };
  redirectToAuthorization = (address: URL) => {
    this.asked.push(address.href);
  };
  discoveryState = () => this.#found;
  saveDiscoveryState = (found: OAuthDiscoveryState) => {
    this.#found = found;
  };
  invalidateCredentials = () => {
    this.#tokens = undefined;
  };
}

/** What the two versions of the TypeScript SDK have in common. */
interface Sdk {
  connect(app: App): Promise<{
    call(name: string, input?: Record<string, unknown>): Promise<string>;
    close(): Promise<void>;
  }>;
  finish(app: App, answer: URLSearchParams): Promise<void>;
}

const textOf = (result: unknown) =>
  (result as { content: { text: string }[] }).content[0]?.text ?? "";

const version2 = (mode: "auto" | "legacy"): Sdk => {
  const transport = (app: App) =>
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: app });
  return {
    async connect(app) {
      const client = new Client({ name: "app", version: "1" }, { versionNegotiation: { mode } });
      await client.connect(transport(app));
      return {
        call: async (name, input = {}) => textOf(await client.callTool({ name, arguments: input })),
        close: () => client.close(),
      };
    },
    finish: (app, answer) => transport(app).finishAuth(answer),
  };
};

/** The one that most apps still use. */
async function version1(): Promise<Sdk> {
  const { resolve } = createRequire(join(folder, "package.json"));
  const load = (path: string) =>
    import(pathToFileURL(resolve(`@modelcontextprotocol/sdk/client/${path}`)).href);
  const { Client } = await load("index.js");
  const { StreamableHTTPClientTransport } = await load("streamableHttp.js");
  const transport = (app: App) =>
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: app });
  return {
    async connect(app) {
      const client = new Client({ name: "app", version: "1" });
      await client.connect(transport(app));
      return {
        call: async (name, input = {}) => textOf(await client.callTool({ name, arguments: input })),
        close: () => client.close(),
      };
    },
    finish: (app, answer) => transport(app).finishAuth(answer.get("code")),
  };
}

const kinds: [string, () => Promise<Sdk> | Sdk][] = [
  ["version 1 of the TypeScript SDK", version1],
  ["version 2 of the TypeScript SDK", () => version2("auto")],
  ["version 2 of the TypeScript SDK, with the older protocol", () => version2("legacy")],
];
for (const [name, load] of kinds) {
  describe(name, () => {
    it("signs in, stays signed in, and asks again after the owner signed it out (S16)", async () => {
      const sdk = await load();
      const app = new App();
      const signIn = async () => {
        await assert.rejects(sdk.connect(app), /Unauthorized/);
        const back = new URL(await approve(app.asked.at(-1) ?? ""));
        await sdk.finish(app, back.searchParams);
        return sdk.connect(app);
      };
      const client = await signIn();
      assert.equal(framesIn(await client.call("list_frames")), 2);
      assert.equal(stateIn(await client.call("send_picture", PICTURE)), "waiting");

      assert.equal(app.signIns, 1);
      await setClockForward(2 * HOUR);
      assert.equal(framesIn(await client.call("list_frames")), 2);
      assert.equal(app.signIns, 2, "the first one had expired");
      await setClockForward(365 * 24 * HOUR);
      assert.equal(framesIn(await client.call("list_frames")), 2);
      assert.equal(app.signIns, 3);
      assert.equal(app.asked.length, 1, "the owner was asked again");

      await signOutEveryApp();
      await assert.rejects(client.call("list_frames"), /Unauthorized/);
      await client.close();
      const again = await signIn();
      assert.equal(framesIn(await again.call("list_frames")), 2);
      await again.close();
    });
  });
}

it("keeps two apps signed in next to each other", async () => {
  const sdk = version2("auto");
  const clients = await Promise.all(
    [new App(), new App()].map(async (app) => {
      await assert.rejects(sdk.connect(app), /Unauthorized/);
      await sdk.finish(app, new URL(await approve(app.asked[0] ?? "")).searchParams);
      return sdk.connect(app);
    }),
  );
  await setClockForward(2 * HOUR);
  for (const client of clients) {
    assert.equal(framesIn(await client.call("list_frames")), 2);
    await client.close();
  }
});

for (const version of PYTHON) {
  it(`lets version ${version} of the Python SDK in`, async (t) => {
    const app = spawn(pythonOf(version), [join(import.meta.dirname, "app.py"), `${origin}/mcp`]);
    t.after(() => app.kill());
    const { ask, signIn, end } = talkTo(app);
    await signIn();
    assert.equal(framesIn(await ask("list_frames")), 2);
    assert.equal(stateIn(await ask("send_picture", PICTURE)), "waiting");
    await end();
  });
}

function talkTo(app: ChildProcessWithoutNullStreams) {
  let problems = "";
  app.stderr.on("data", (text) => {
    problems += text;
  });
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  const next = async (kind: string) => {
    const { value } = await lines.next();
    const line = String(value);
    assert.ok(line.startsWith(`${kind} `), `${line}\n${problems}`);
    return line.slice(kind.length + 1);
  };
  const say = (line: string) => app.stdin.write(`${line}\n`);
  return {
    signIn: async () => say(await approve(await next("OPEN"))),
    ask: async (name: string, input = {}) => {
      say(JSON.stringify({ name, arguments: input }));
      return next("RESULT");
    },
    end: async () => {
      const ended = once(app, "exit");
      app.stdin.end();
      assert.deepEqual(await ended, [0, null], problems);
    },
  };
}

it("lets the MCP Inspector in, which stays signed in", async (t) => {
  const home = join(folder, "inspector");
  mkdirSync(home);
  let asked = 0;
  const inspect = async (tool: string, ...input: string[]): Promise<string> => {
    const callback = `http://127.0.0.1:${await freePort()}/oauth/callback`;
    const inspector = spawn(
      process.execPath,
      [
        join(folder, "node_modules/.bin/mcp-inspector"),
        ...["--cli", "--server-url", `${origin}/mcp`, "--transport", "http"],
        ...["--callback-url", callback, "--method", "tools/call", "--tool-name", tool],
        ...(input.length ? ["--tool-arg", ...input] : []),
      ],
      // No way to a browser, so that only this test opens the page.
      { env: { PATH: home, HOME: home, MCP_AUTO_OPEN_ENABLED: "true" } },
    );
    t.after(() => inspector.kill());
    let output = "";
    let problems = "";
    inspector.stdout.on("data", (text) => {
      output += text;
    });
    const ended = once(inspector, "close");
    for await (const line of createInterface({ input: inspector.stderr })) {
      problems += `${line}\n`;
      const address = /^Please navigate to: (\S+)/.exec(line)?.[1];
      if (!address) continue;
      asked++;
      assert.ok((await fetch(await approve(address))).ok);
    }
    assert.deepEqual(await ended, [0, null], problems);
    return textOf(JSON.parse(output));
  };
  assert.equal(framesIn(await inspect("list_frames")), 2);
  const values = Object.entries(PICTURE).map(([name, value]) => `${name}=${value}`);
  assert.equal(stateIn(await inspect("send_picture", ...values)), "waiting");
  assert.equal(asked, 1, "the owner was asked again");
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}
