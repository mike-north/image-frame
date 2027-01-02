/**
 * Tries the built npm package the way a person gets it: packed, installed into an empty folder, and
 * started by an AI app. Run it with `pnpm test:npm`. The frames are made up.
 */
import assert from "node:assert/strict";
import {
  type ExecSyncOptionsWithStringEncoding,
  execFileSync,
  execSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { sealFor } from "../seal.ts";

const root = join(import.meta.dirname, "../..");
const frozenTools = JSON.parse(readFileSync(join(root, "test/tools.json"), "utf8"));
const isWindows = process.platform === "win32";
const PICTURE = "https://art.example/a.png";

let home: string;
let start: string;
const apps = new Set<App>();

before(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "image-frame-npm-")));
  writeFileSync(join(home, "package.json"), "{}");
  const options = {
    cwd: home,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  } satisfies ExecSyncOptionsWithStringEncoding;
  const [packed] = JSON.parse(execSync(`npm pack --json "${join(root, "dist/npm")}"`, options));
  assert.deepEqual(packed.files.map(({ path }: { path: string }) => path).sort(), [
    "README.md",
    "package.json",
    "relay.js",
    "start.js",
  ]);
  execSync(`npm install --no-audit --no-fund "${join(home, packed.filename)}"`, options);
  start = join(home, "node_modules/image-frame/start.js");
});

after(async () => {
  await Promise.all([...apps].map((app) => app.close()));
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

interface App {
  client: Client;
  pid: number;
  /** What the program wrote to standard error. */
  log(): string;
  use(name: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** An AI app that starts the package, as they all do. */
async function openApp(folder: string, env: Record<string, string> = {}): Promise<App> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [start],
    env: {
      ...(process.env as Record<string, string>),
      IMAGE_FRAME_FOLDER: join(home, folder),
      DEMO_FRAMES: "true",
      VERSION_CHECK: "off",
      ...env,
    },
    stderr: "pipe",
  });
  let log = "";
  transport.stderr?.on("data", (part: Buffer) => {
    log += part;
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  const app: App = {
    client,
    pid: transport.pid ?? 0,
    log: () => log,
    use: async (name, input = {}) => {
      const answer = await client.callTool({ name, arguments: input });
      if (answer.isError) throw new Error(JSON.stringify(answer.content));
      return answer.structuredContent as Record<string, unknown>;
    },
    close: async () => {
      apps.delete(app);
      await client.close();
    },
  };
  apps.add(app);
  return app;
}

/** What the browser sends after sealing for the key on the page. */
async function connect(app: App): Promise<string> {
  const { url } = (await app.use("create_setup_link")) as { url: string };
  await useLink(url);
  return url;
}

async function useLink(url: string): Promise<void> {
  const page = await (await fetch(url)).text();
  const key = /data-key="([\w-]+)"/.exec(page)?.[1] ?? "";
  const values = JSON.stringify({ token: "fake-token", secret: "fake-secret" });
  const response = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({
      backend: "demo",
      sealed: await sealFor(key, "demo", values),
    }),
  });
  assert.match(await response.text(), /Found 2 frames/);
}

const frameIds = async (app: App) => {
  const { frames } = (await app.use("list_frames")) as { frames: { frame_id: string }[] };
  return frames.map(({ frame_id }) => frame_id);
};

/** Sends a request with a header that `fetch` wouldn't let us set. */
const statusOf = (url: string, method: string, headers: Record<string, string>) =>
  new Promise<number | undefined>((resolve, reject) => {
    request(url, { method, headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on("error", reject)
      .end();
  });

const ended = async (pid: number) => {
  for (let count = 0; count < 100; count++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

test("S13: has the same tools as the relay on Cloudflare", async () => {
  const app = await openApp("tools");
  assert.deepEqual((await app.client.listTools()).tools, frozenTools);
  await assert.rejects(app.use("list_frames"), /setup link/);
  assert.match(app.client.getInstructions() ?? "", /only while an AI app there keeps it running/);
  await app.close();
  assert.equal(await ended(app.pid), true);
});

test("connects frames, takes a picture, and keeps it for the next start", async () => {
  const first = await openApp("one");
  const url = await connect(first);
  await assert.rejects(fetch(url), "the page closes once the link was used");
  assert.deepEqual(await frameIds(first), ["hall", "stairs"]);
  const task = await first.use("send_picture", { frame_id: "hall", image_url: PICTURE });
  assert.equal(task.state, "waiting");
  assert.match(String(task.message), /Keep an AI app that uses/);
  const log = first.log();
  await first.close();
  assert.equal(await ended(first.pid), true);
  for (const secret of [url, PICTURE, "fake-token", "fake-secret"]) {
    assert.equal(log.includes(secret), false, "nothing secret in the log");
  }

  const second = await openApp("one");
  const { frames } = (await second.use("list_frames")) as { frames: { task: unknown }[] };
  assert.partialDeepStrictEqual(frames[0]?.task, { task_id: task.task_id, state: "waiting" });
  await second.close();
});

test("the setup page answers only its own computer's name and its own form", async () => {
  const app = await openApp("page");
  const { url } = (await app.use("create_setup_link")) as { url: string };
  const { port, origin, pathname } = new URL(url);
  assert.equal(origin, `http://127.0.0.1:${port}`);
  assert.equal(await statusOf(url, "GET", {}), 200);
  assert.equal(await statusOf(url, "GET", { Host: `localhost:${port}` }), 200);
  // Broken over two lines by a terminal, and copied from there.
  assert.equal(await statusOf(`${url.slice(0, 60)}\n  ${url.slice(60)}`, "GET", {}), 200);
  assert.equal(await statusOf(url, "GET", { Host: `elsewhere.example:${port}` }), 421);
  assert.equal(await statusOf(url, "GET", { Host: "127.0.0.1:1" }), 421);
  assert.equal(await statusOf(url, "POST", { "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await statusOf(`${origin}/seal.js`, "GET", {}), 200);
  for (const path of ["/", "/mcp", "/owner", "/api/v1/frames", pathname.slice(0, -1)]) {
    assert.equal(await statusOf(origin + path, "GET", {}), 404, path);
  }
  await app.close();
});

test("goes on with a copy of its folder, as after a backup", async () => {
  const first = await openApp("saved");
  await connect(first);
  const task = await first.use("send_picture", { frame_id: "hall", image_url: PICTURE });
  await first.close();
  assert.equal(await ended(first.pid), true);
  cpSync(join(home, "saved"), join(home, "restored"), { recursive: true });

  const second = await openApp("restored");
  assert.deepEqual(await frameIds(second), ["hall", "stairs"]);
  // Asks the maker, so it needs the credentials. On a Mac, the key is in the keychain of the same Mac.
  const { image_url } = await second.use("get_current_picture", { frame_id: "hall" });
  assert.match(String(image_url), /^https:/);
  // S22. The one that isn't a copy still has it.
  const stateIn = async (app: App) =>
    (await app.use("wait_for_task", { task_id: task.task_id, max_seconds: 0 })).state;
  assert.equal(await stateIn(second), "failed");
  const original = await openApp("saved");
  assert.equal(await stateIn(original), "waiting");
  await original.close();
  await second.close();
});

test("several apps share one relay, and another goes on when its app closes", async () => {
  const first = await openApp("shared");
  const others = await Promise.all([1, 2, 3].map(() => openApp("shared")));
  // Whichever runs it, a link from any of them connects all.
  await connect(others[0] as App);
  for (const app of [first, ...others]) assert.deepEqual(await frameIds(app), ["hall", "stairs"]);
  const task = await first.use("send_picture", { frame_id: "hall", image_url: PICTURE });

  // Closed one after the other, one of them in the middle of an answer and one without a goodbye.
  const waiting = others[2]?.use("wait_for_task", { task_id: task.task_id, max_seconds: 8 });
  await first.close();
  assert.deepEqual(await frameIds(others[1] as App), ["hall", "stairs"]);
  process.kill(others[0]?.pid ?? 0, "SIGKILL");
  assert.deepEqual(await frameIds(others[1] as App), ["hall", "stairs"]);
  await others[1]?.close();
  assert.partialDeepStrictEqual(await waiting, { task_id: task.task_id, state: "waiting" });
  await others[2]?.use("cancel_task", { task_id: task.task_id });
  await others[2]?.close();
});

test("takes a large picture, also through another app's relay", async () => {
  const first = await openApp("large");
  await connect(first);
  const second = await openApp("large");
  // As large as the largest file that any maker takes.
  const image_base64 = `iVBORw0KGgo${"A".repeat(26_999_989)}`;
  for (const app of [first, second]) {
    await assert.rejects(
      app.use("send_picture", { frame_id: "hall", image_base64 }),
      /file_too_large/,
    );
    assert.deepEqual(await frameIds(app), ["hall", "stairs"]);
  }

  // Nothing can be read after a message that is too long, so the program ends, and another goes on.
  const tooLong = { frame_id: "hall", image_base64: "A".repeat(40_000_000) };
  first.use("send_picture", tooLong).catch(() => {});
  assert.equal(await ended(first.pid), true);
  assert.deepEqual(await frameIds(second), ["hall", "stairs"]);
  await Promise.all([first.close(), second.close()]);
});

test("has one setup page, for as long as any link is open", async () => {
  const app = await openApp("links");
  const made = await Promise.all([1, 2, 3].map(() => app.use("create_setup_link")));
  const urls = made.map(({ url }) => String(url));
  assert.equal(new Set(urls.map((url) => new URL(url).port)).size, 1);
  for (const [index, url] of urls.entries()) {
    assert.equal(await statusOf(url, "GET", {}), 200);
    await useLink(url);
    if (index < 2) assert.equal(await statusOf(url, "GET", {}), 410);
    else await assert.rejects(fetch(url));
  }
  await app.close();
});

test("keeps its folder to its owner", { skip: isWindows }, () => {
  const folder = join(home, "one/demo");
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(join(folder, "relay.db")).mode & 0o777, 0o600);
});

test("keeps the private key in the Mac's keychain", { skip: process.platform !== "darwin" }, () => {
  const text = readFileSync(join(home, "one/demo/relay.db")).toString("latin1");
  assert.ok(text.includes("in the keychain"));
  // Part of every private key.
  assert.equal(text.includes('"kty"'), false);
});

test("writes only MCP to standard output, and ends with its input", async () => {
  const child = spawn(process.execPath, [start], {
    env: { ...process.env, IMAGE_FRAME_FOLDER: join(home, "raw"), DEMO_FRAMES: "true" },
  });
  let output = "";
  child.stdout.on("data", (part: Buffer) => {
    output += part;
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  const message = (id: number | undefined, method: string, params: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  message(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  message(undefined, "notifications/initialized", {});
  message(2, "tools/call", { name: "list_frames", arguments: {} });
  while (output.split("\n").length < 3) await new Promise((resolve) => setTimeout(resolve, 50));
  child.stdin.end();
  assert.equal(await closed, 0);
  for (const line of output.trim().split("\n")) assert.equal(JSON.parse(line).jsonrpc, "2.0");
});

test("--check says what works, with or without a running relay, and sends nothing", async () => {
  const checkup = (folder: string) =>
    execFileSync(process.execPath, [start, "--check"], {
      encoding: "utf8",
      env: { ...process.env, IMAGE_FRAME_FOLDER: join(home, folder), DEMO_FRAMES: "true" },
    });
  assert.match(checkup("nowhere"), /No relay has run with this folder yet/);
  assert.equal(existsSync(join(home, "nowhere")), false);

  const app = await openApp("check");
  await app.use("create_setup_link");
  assert.match(
    checkup("check"),
    /running now[\s\S]*\[TO DO\] No frames are connected[\s\S]*setup\s+link/,
  );
  await connect(app);
  const task = await app.use("send_picture", { frame_id: "hall", image_url: PICTURE });
  const running = checkup("check");
  assert.match(running, /It is running now[\s\S]*\[NOTE\] A picture is waiting for Hall/);
  assert.match(running, /\[WORKS\] SwitchBot \(made up\) is connected/);
  await app.close();
  assert.equal(await ended(app.pid), true);

  const file = join(home, "check", "demo", "relay.db");
  const change = (sql: string) => {
    const database = new DatabaseSync(file);
    database.exec(sql);
    database.close();
  };
  // The apps may use another version than the one that checks.
  change("UPDATE last_run SET version = '0.0.9'");
  const stopped = checkup("check");
  assert.match(stopped, /isn't running now[\s\S]*\[NOTE\] A picture is waiting for Hall/);
  assert.match(stopped, /Version 0\.0\.9/);
  assert.doesNotMatch(stopped, /Keep an AI app/);
  const next = await openApp("check");
  const { state } = await next.use("wait_for_task", { task_id: task.task_id, max_seconds: 0 });
  assert.equal(state, "waiting");
  await next.close();
});

test("--check says what to do when it can't read the relay's data", () => {
  const checkup = (folder: string) =>
    spawnSync(process.execPath, [start, "--check"], {
      encoding: "utf8",
      env: { ...process.env, IMAGE_FRAME_FOLDER: folder, DEMO_FRAMES: "false" },
    });
  const folder = join(home, "damaged");
  mkdirSync(folder);
  writeFileSync(join(folder, "relay.db"), "This is no database. ".repeat(100));
  const damaged = checkup(folder);
  assert.equal(damaged.status, 1);
  assert.match(
    damaged.stderr,
    /can't be read: .*damaged[\s\S]*give\s+the\s+folder\s+another\s+name/,
  );
  const relative = checkup("somewhere");
  assert.equal(relative.status, 1);
  assert.equal(relative.stderr.trim(), "IMAGE_FRAME_FOLDER must be a full path.");
});

test("says what it is when a person starts it by mistake", () => {
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [start, ...args], { encoding: "utf8" });
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(run("--version").trim(), version);
  assert.match(run("--help"), /An AI app starts this program/);
});

test("doesn't guess when the setting for made-up frames is mistyped", () => {
  const env = { ...process.env, IMAGE_FRAME_FOLDER: join(home, "typo"), DEMO_FRAMES: "yes" };
  const { status, stderr } = spawnSync(process.execPath, [start], { env, encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /DEMO_FRAMES must be "true" or "false"/);
});

test("names its own version in its README", () => {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const readme = readFileSync(join(home, "node_modules/image-frame/README.md"), "utf8");
  assert.ok(readme.includes(`image-frame@${version}`));
  assert.ok(!readme.includes("<version>"));
});

// Last, because on a Mac it deletes the keys of every relay of this user. So it runs there only on GitHub.
const isOnlyForTests = process.platform !== "darwin" || process.env.GITHUB_ACTIONS === "true";
test("the guide's way to remove it leaves nothing", { skip: !isOnlyForTests }, async () => {
  const guide = readFileSync(join(root, "guides/own-computer.md"), "utf8");
  const steps = guide.slice(guide.indexOf("\n## Remove it")).replaceAll("\r\n", "\n");
  const blocks = [...steps.matchAll(/```(\w+)\n([\s\S]*?)```/g)].map(([, kind, text]) => ({
    kind,
    text,
  }));
  assert.deepEqual(
    blocks.map(({ kind }) => kind),
    ["sh", "powershell", "sh"],
    "the commands for Mac, Windows and Linux",
  );
  const order = ["darwin", "win32", "linux"];
  const command = blocks[order.indexOf(process.platform)]?.text ?? "";

  const user = join(home, "user");
  mkdirSync(user);
  // On a Mac the keychain belongs to the real home.
  const env: Record<string, string> = {
    IMAGE_FRAME_FOLDER: "",
    XDG_DATA_HOME: "",
    ...(isWindows && { LOCALAPPDATA: user }),
    ...(process.platform === "linux" && { HOME: user }),
  };
  const folder =
    {
      darwin: join(process.env.HOME ?? "", "Library/Application Support/image-frame"),
      win32: join(user, "image-frame"),
    }[process.platform as "darwin" | "win32"] ?? join(user, ".local/share/image-frame");
  assert.equal(existsSync(folder), false);
  for (const DEMO_FRAMES of ["true", "false"]) {
    const app = await openApp("", { ...env, DEMO_FRAMES });
    if (DEMO_FRAMES === "true") await connect(app);
    else await app.use("create_setup_link");
    await app.close();
    assert.equal(await ended(app.pid), true);
  }
  assert.ok(existsSync(join(folder, "relay.db")) && existsSync(join(folder, "demo", "relay.db")));
  const packaged = join(user, "Packages/Some.App/LocalCache/Local/image-frame");
  mkdirSync(packaged, { recursive: true });
  const keys = () => spawnSync("security", ["find-generic-password", "-s", "image-frame"]).status;
  if (process.platform === "darwin") assert.equal(keys(), 0);

  const [shell, ...options] = isWindows
    ? ["powershell", "-NoProfile", "-Command"]
    : ["/bin/sh", "-c"];
  const { status, stderr } = spawnSync(shell as string, [...options, command], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  assert.equal(status, 0, stderr);
  assert.equal(existsSync(folder), false);
  if (isWindows) assert.equal(existsSync(packaged), false);
  if (process.platform === "darwin") assert.notEqual(keys(), 0);
});
