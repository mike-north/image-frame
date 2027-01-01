import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FakeSwitchBot } from "../../src/backends/switchbot/fake.ts";
import { FolderInUseError, openDatabase } from "../../src/node/database.ts";
import { type OpenOptions, openRelay } from "../../src/node/open.ts";
import { LATEST_URL } from "../../src/version.ts";
import { sealFor } from "../seal.ts";
import { tempFolder } from "./temp.ts";

const MINUTE = 60_000;
const upgrade = { url: "https://upgrade.example", nextStep: "Upgrade it.", advice: "Upgrade it." };

function setting() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (input === LATEST_URL) return new Response(null, { status: 503 });
    throw new Error(`The relay must not open ${input}`);
  });
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const folder = tempFolder();
  const fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name: "Hall", imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  const open = (options: Partial<OpenOptions> = {}) =>
    openRelay({ folder, upgrade, fetch: fake.fetch, ...options });
  return { folder, fake, open };
}

async function connect({ relay }: ReturnType<typeof openRelay>, fake: FakeSwitchBot) {
  const { url } = await relay.createSetupLink("http://localhost");
  const secret = url.split("/").at(-1) ?? "";
  const [form] = (await relay.setupForms(secret)) ?? [];
  const values = JSON.stringify({ token: fake.token, secret: fake.secret });
  const sealed = await sealFor(form?.publicKey ?? "", "switchbot", values);
  expect(await relay.setUp(secret, "switchbot", sealed)).toEqual({ ok: true, frames: 1 });
}

/** Lets the clock run. Each step leaves real time for the cryptography, which no clock controls. */
async function pass(ms: number, until = () => false) {
  for (let left = ms; left > 0 && !until(); left -= 5000) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 5000));
    for (let count = 0; count < 5; count++) {
      await crypto.subtle.digest("SHA-256", new Uint8Array(1));
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

/** Opens the folder in a process of its own, runs the script, and ends without closing anything. */
function crash(folder: string, script: string) {
  const path = JSON.stringify(new URL("../../src/node/database.ts", import.meta.url).href);
  const code = `import { openDatabase } from ${path};
    const { sql } = openDatabase(process.argv[1]); ${script}; process.kill(process.pid, "SIGKILL");`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code, folder], {
    encoding: "utf8",
  });
}

const picture = { frame_id: "hall", image_url: "https://art.example/a.png" };

it("sends a picture once the frame has rested, without being asked again", async () => {
  const { fake, open } = setting();
  const mayConnect = vi.fn(() => false);
  const opened = open({ whileWaiting: "Keep the app open.", links: { mayConnect } });
  await connect(opened, fake);
  await pass(10_000);
  const task = await opened.relay.send(picture);
  expect(task).toMatchObject({ state: "waiting" });
  expect(task.message).toMatch(/Keep the app open\.$/);
  await pass(9 * MINUTE);
  expect(opened.relay.queue.task(task.task_id)).toMatchObject({ state: "probably_showing" });
  expect(fake.uploads.map(({ image }) => image)).toEqual([picture.image_url]);
  // S8: this maker opens links itself.
  expect(mayConnect).not.toHaveBeenCalled();
  await opened.close();
});

it("S15: keeps the connection and a waiting picture while it doesn't run", async () => {
  const { fake, open } = setting();
  const first = open();
  await connect(first, fake);
  await pass(10_000);
  const { task_id } = await first.relay.send(picture);
  await first.close();
  await pass(60 * MINUTE);
  expect(fake.uploads).toEqual([]);

  const second = open();
  await pass(5 * MINUTE);
  expect(second.relay.queue.task(task_id)).toMatchObject({ state: "probably_showing" });
  await second.close();
});

it.each([
  ["changed", "a stop", "normal", /has changed since, probably to this picture/],
  ["didn't change", "a stop", "ignored", /hasn't changed since/],
  ["changed", "sleep", "normal", /has changed since, probably to this picture/],
  ["didn't change", "sleep", "ignored", /hasn't changed since/],
] as const)(
  "S12: claims nothing, and sends nothing again, when the frame %s during %s",
  async (_, pause, behavior, message) => {
    const { fake, open } = setting();
    fake.nextUploads.push(behavior);
    let opened = open();
    await connect(opened, fake);
    await pass(10_000);
    const { task_id } = await opened.relay.send(picture);
    await pass(10 * MINUTE, () => opened.relay.queue.task(task_id).state === "sent");
    if (pause === "a stop") await opened.close();
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    if (pause === "a stop") opened = open();
    await pass(30 * MINUTE);
    const task = opened.relay.queue.task(task_id);
    expect(task).toMatchObject({ state: "unconfirmed", message: expect.stringMatching(message) });
    expect(opened.relay.queue.frame("hall").last_changed_by).toBeNull();
    expect(fake.uploads).toHaveLength(1);
    await opened.close();
  },
);

it("tries a picture for a whole hour again after a stop", async () => {
  const { fake, open } = setting();
  let online = true;
  const flaky: typeof fetch = async (input, init) => {
    if (!online) throw new TypeError("fetch failed");
    return fake.fetch(input, init);
  };
  const first = open({ fetch: flaky });
  await connect(first, fake);
  await pass(10_000);
  const { task_id } = await first.relay.send(picture);
  online = false;
  await pass(10 * MINUTE);
  expect(first.relay.queue.task(task_id).message).toContain("could not be reached");
  await first.close();
  vi.setSystemTime(Date.now() + 10 * 60 * MINUTE);

  const second = open({ fetch: flaky });
  await pass(5 * MINUTE);
  expect(second.relay.queue.task(task_id)).toMatchObject({ state: "waiting" });
  online = true;
  await pass(10 * MINUTE);
  expect(second.relay.queue.task(task_id)).toMatchObject({ state: "probably_showing" });
  await second.close();
});

it("S11: sends nothing once its data can't be stored, and doesn't spin", async () => {
  const { fake, open } = setting();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const opened = open();
  await connect(opened, fake);
  await pass(10_000);
  await opened.relay.send(picture);
  await pass(5000);
  // From here on, every write fails, as on a full disk.
  expect(() => opened.sql.exec("PRAGMA query_only = 1")).toThrow();
  const before = fake.requestCount;
  await pass(60 * MINUTE);
  expect(fake.uploads).toEqual([]);
  expect(fake.requestCount).toBe(before);
  expect(errors.mock.calls.length + warnings.mock.calls.length).toBeLessThan(100);
  await opened.close();
});

it("accepts no picture that it can't store, and survives waking up after that", async () => {
  const { folder, fake, open } = setting();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const opened = open();
  await connect(opened, fake);
  await pass(10_000);
  // Only the end of the transaction fails, as on a full disk.
  opened.sql.exec("CREATE TABLE parents (id INTEGER PRIMARY KEY)");
  opened.sql.exec(
    "CREATE TABLE children (id INTEGER REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED)",
  );
  opened.sql.exec(
    "CREATE TRIGGER full AFTER INSERT ON tasks BEGIN INSERT INTO children VALUES (1); END",
  );
  await expect(opened.relay.send(picture)).rejects.toThrow();
  vi.setSystemTime(Date.now() + 60 * MINUTE);
  await pass(5 * MINUTE);
  expect(fake.uploads).toEqual([]);
  expect(errors).toHaveBeenCalled();
  await opened.close();
  const { sql, close } = openDatabase(folder);
  expect(sql.exec("SELECT * FROM tasks").toArray()).toEqual([]);
  close();
});

it("S10: stores what belongs together at once, so a crash leaves no half of it", async () => {
  const folder = tempFolder();
  const write = (name: string) =>
    `sql.exec("CREATE TABLE IF NOT EXISTS notes (name TEXT)"); sql.exec("INSERT INTO notes VALUES ('${name}')");`;
  crash(folder, `${write("stored")} await null; ${write("half")}`);
  const { sql, close } = openDatabase(folder);
  expect(sql.exec("SELECT name FROM notes").toArray()).toMatchObject([{ name: "stored" }]);
  close();
});

it("S4: leaves the private key to a vault when there is one", async () => {
  const { fake, open } = setting();
  const kept = new Map<string, string>();
  const vault = {
    put: async (publicKey: string, privateKey: string) => {
      kept.set(publicKey, privateKey);
      return "elsewhere";
    },
    get: async (publicKey: string) => kept.get(publicKey) ?? "",
  };
  const opened = open({ vault });
  await connect(opened, fake);
  expect(opened.sql.exec("SELECT private_key FROM key_pair").one()).toEqual({
    private_key: "elsewhere",
  });
  expect(kept.size).toBe(1);
  await opened.close();
});

it("says how to upgrade in the host's own words", async () => {
  const { open } = setting();
  const opened = open();
  opened.sql.exec(
    "INSERT INTO latest (id, asked_at, answer) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET answer = excluded.answer",
    Date.now(),
    JSON.stringify({ version: "99.0.0", oldest_good: "99.0.0", stopped: [], leaked: [] }),
  );
  expect(opened.relay.version()).toMatchObject({ upgrade_url: upgrade.url });
  await opened.close();
});

it("S7: lets only one process use a folder, until that process ends", async () => {
  const folder = tempFolder();
  const first = openDatabase(folder);
  expect(() => openDatabase(folder)).toThrow(FolderInUseError);
  // The refused try must not have freed it for another process.
  expect(crash(folder, "").stderr).toContain("FolderInUseError");
  first.close();
  expect(crash(folder, "").signal).toBe("SIGKILL");
  openDatabase(folder).close();
});

it.skipIf(process.platform === "win32")("keeps its folder to its owner", () => {
  const folder = tempFolder();
  openDatabase(folder).close();
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(join(folder, "relay.db")).mode & 0o777).toBe(0o600);
});
