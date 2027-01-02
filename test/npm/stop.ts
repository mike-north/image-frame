/**
 * Stops the npm package as CONTRIBUTING.md says, and changes to a fixed version. The package is the built
 * one, the frames are made up, and what the install page says is pretended. Run it with `pnpm test:npm`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { laterInDemo, latestJson, pretendRelease } from "../pretend.ts";
import { sealFor } from "../seal.ts";

const BAD = "0.998.0";
const FIXED = "0.999.0";

const home = mkdtempSync(join(tmpdir(), "image-frame-stop-"));
const database = join(home, "data", "demo", "relay.db");
const answer = join(home, "latest.json");
const asked = join(home, "asked");
const internet = join(home, "internet.mjs");
const open = new Set<Client>();

after(async () => {
  await Promise.all([...open].map((client) => client.close()));
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Without the file, the install page can't be reached. Nothing else may be looked up. */
writeFileSync(
  internet,
  `import { readFileSync, appendFileSync } from "node:fs";
  globalThis.fetch = async (input) => {
    appendFileSync(${JSON.stringify(asked)}, input + "\\n");
    // Long enough for a relay that doesn't wait for the answer to send first.
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      return new Response(readFileSync(${JSON.stringify(answer)}));
    } catch {
      throw new TypeError("fetch failed");
    }
  };`,
);

interface App {
  use(name: string, input?: object): Promise<{ isError: boolean; text: string; data: unknown }>;
  close(): Promise<void>;
}

/** An AI app that starts this version, as they all do. */
async function openApp(version: string): Promise<App> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(releases[version] ?? "", "dist/npm/start.js")],
    env: {
      ...(process.env as Record<string, string>),
      NODE_OPTIONS: `--import=${pathToFileURL(internet).href}`,
      IMAGE_FRAME_FOLDER: join(home, "data"),
      DEMO_FRAMES: "true",
      VERSION_CHECK: "",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  open.add(client);
  const pid = transport.pid ?? 0;
  return {
    use: async (name, input = {}) => {
      const { isError, content, structuredContent } = await client.callTool({
        name,
        arguments: input as Record<string, unknown>,
      });
      return { isError: isError === true, text: JSON.stringify(content), data: structuredContent };
    },
    close: async () => {
      open.delete(client);
      await client.close();
      for (let count = 0; count < 100 && isRunning(pid); count++) await sleep(100);
      assert.equal(isRunning(pid), false);
    },
  };
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

const releases: Record<string, string> = {};

const inDatabase = <T>(use: (sql: DatabaseSync) => T): T => {
  const sql = new DatabaseSync(database);
  try {
    return use(sql);
  } finally {
    sql.close();
  }
};
/** How often the made-up maker was asked anything, and how many pictures it got. */
const atMaker = () =>
  inDatabase((sql) => {
    const { state } = sql.prepare("SELECT state FROM demo").get() as { state: string };
    const calls = sql.prepare("SELECT count(*) AS count, max(at) AS last FROM calls").get();
    return { calls: { ...calls }, pictures: JSON.parse(state).uploadCount as number };
  });
const lookUps = () => readFileSync(asked, "utf8").trim().split("\n");
const wait = (minutes: number) => inDatabase((sql) => sql.exec(laterInDemo(minutes)));

async function send(app: App, frame_id: string): Promise<string> {
  const image_url = `https://art.example/${frame_id}.png`;
  const { data, text } = await app.use("send_picture", { frame_id, image_url });
  const { task_id } = (data ?? {}) as { task_id?: string };
  assert.ok(task_id, text);
  return task_id;
}

async function becomes(app: App, task_id: string, wanted: string): Promise<void> {
  let state: unknown;
  for (let tries = 0; tries < 60; tries++) {
    const { data } = await app.use("wait_for_task", { task_id, max_seconds: 0 });
    state = (data as { state?: string } | undefined)?.state;
    if (state === wanted) return;
    await sleep(250);
  }
  assert.fail(`The picture is ${state}, not ${wanted}.`);
}

test("S18: a stopped version sends nothing and says why, and a fixed one goes on", async () => {
  for (const version of [BAD, FIXED]) releases[version] = pretendRelease("npm", version);
  const fault = { version: BAD, oldest_good: BAD, stopped: [BAD], leaked: [BAD] };

  // Neither a page that can't be reached nor a broken answer stops anything.
  let app = await openApp(BAD);
  const made = (await app.use("create_setup_link")).data as { url: string };
  const key = /data-key="([\w-]+)"/.exec(await (await fetch(made.url)).text())?.[1] ?? "";
  const values = JSON.stringify({ token: "fake-token", secret: "fake-secret" });
  const body = new URLSearchParams({
    backend: "demo",
    sealed: await sealFor(key, "demo", values),
  });
  assert.match(await (await fetch(made.url, { method: "POST", body })).text(), /Found 2 frames/);
  assert.equal(lookUps().length, 1);
  for (const broken of [
    "<h1>Sorry</h1>",
    `{"version": "${BAD}", "stopped": ["${BAD}"]`,
    JSON.stringify({ ...fault, version: "latest" }),
  ]) {
    await app.close();
    writeFileSync(answer, broken);
    wait(61);
    const before = lookUps().length;
    app = await openApp(BAD);
    const { isError, text } = await app.use("list_frames");
    assert.equal(isError, false, text);
    assert.equal(lookUps().length, before + 1, "It didn't look.");
  }

  // One picture is at the frame, and the other one waits.
  await app.close();
  wait(10);
  inDatabase((sql) =>
    sql.prepare("UPDATE frames SET rested_from = ? WHERE frame_id = 'stairs'").run(Date.now()),
  );
  app = await openApp(BAD);
  const first = await send(app, "hall");
  const second = await send(app, "stairs");
  await becomes(app, first, "sent");
  await becomes(app, second, "waiting");
  await app.close();
  const before = atMaker();
  assert.equal(before.pictures, 1);

  // Its own part counts, and the one for Docker doesn't.
  writeFileSync(answer, await latestJson({ NPX: fault, DOCKER: { ...fault, stopped: [] } }));
  wait(61);
  app = await openApp(BAD);
  for (const [name, input] of [
    ["list_frames", {}],
    ["send_picture", { frame_id: "hall", image_url: "https://art.example/c.png" }],
    ["create_setup_link", {}],
  ] as const) {
    const { isError, text } = await app.use(name, input);
    assert.equal(isError, true);
    assert.match(text, /was stopped.*may have leaked.*No fixed version is out yet/);
  }
  const checkup = execFileSync(
    process.execPath,
    [join(releases[BAD] ?? "", "dist/npm/start.js"), "--check"],
    {
      encoding: "utf8",
      env: { ...process.env, IMAGE_FRAME_FOLDER: join(home, "data"), DEMO_FRAMES: "true" },
    },
  );
  assert.match(checkup, /This version was stopped/);
  // Both pictures are due by now, so this is when it would send or ask.
  await sleep(3_000);
  await app.close();
  assert.deepEqual(atMaker(), before);

  const fix = { ...fault, version: FIXED, oldest_good: FIXED };
  writeFileSync(answer, await latestJson({ NPX: fix }));
  wait(61);
  app = await openApp(BAD);
  assert.match((await app.use("list_frames")).text, /image-frame@0\.999\.0/);
  await app.close();
  assert.deepEqual(atMaker(), before);

  app = await openApp(FIXED);
  await app.use("list_frames");
  // Its relay was off for hours, so it can't be sure any more. It must not send that picture again.
  await becomes(app, first, "unconfirmed");
  await becomes(app, second, "sent");
  await app.close();
  wait(10);
  app = await openApp(FIXED);
  await app.use("list_frames");
  await becomes(app, second, "probably_showing");
  await app.close();
  assert.equal(atMaker().pictures, 2);

  assert.deepEqual([...new Set(lookUps())], ["https://onboarding.image-frame.com/latest.json"]);

  // Whoever starts the old one again is told at once.
  app = await openApp(BAD);
  assert.match((await app.use("list_frames")).text, /was stopped/);
  await app.close();
});
