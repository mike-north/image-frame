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
    await new Promise((resolve) => setImmediate(resolve));
    await crypto.subtle.digest("SHA-256", new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const picture = { frame_id: "hall", image_url: "https://art.example/a.png" };

it("sends a picture once the frame has rested, without being asked again", async () => {
  const { fake, open } = setting();
  const opened = open({ whileWaiting: "Keep the app open." });
  await connect(opened, fake);
  await pass(10_000);
  const task = await opened.relay.send(picture);
  expect(task).toMatchObject({ state: "waiting" });
  expect(task.message).toMatch(/Keep the app open\.$/);
  await pass(9 * MINUTE);
  expect(opened.relay.queue.task(task.task_id)).toMatchObject({ state: "probably_showing" });
  expect(fake.uploads.map(({ image }) => image)).toEqual([picture.image_url]);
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
  ["changed", "normal", /has changed since, probably to this picture/],
  ["didn't change", "ignored", /hasn't changed since/],
] as const)(
  "S12: claims nothing, and sends nothing again, when the frame %s long ago",
  async (_, behavior, message) => {
    const { fake, open } = setting();
    fake.nextUploads.push(behavior);
    const first = open();
    await connect(first, fake);
    await pass(10_000);
    const { task_id } = await first.relay.send(picture);
    await pass(10 * MINUTE, () => first.relay.queue.task(task_id).state === "sent");
    await first.close();
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);

    const second = open();
    await pass(30 * MINUTE);
    const task = second.relay.queue.task(task_id);
    expect(task).toMatchObject({ state: "unconfirmed", message: expect.stringMatching(message) });
    expect(second.relay.queue.frame("hall").last_changed_by).toBeNull();
    expect(fake.uploads).toHaveLength(1);
    await second.close();
  },
);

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
  first.close();
  // Ended without closing, as in a crash.
  const script = `import { openDatabase } from ${JSON.stringify(new URL("../../src/node/database.ts", import.meta.url).href)};
    openDatabase(process.argv[1]); process.kill(process.pid, "SIGKILL");`;
  const { signal } = spawnSync(process.execPath, ["--input-type=module", "-e", script, folder]);
  expect(signal).toBe("SIGKILL");
  openDatabase(folder).close();
});

it.skipIf(process.platform === "win32")("keeps its folder to its owner", () => {
  const folder = tempFolder();
  openDatabase(folder).close();
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(join(folder, "relay.db")).mode & 0o777).toBe(0o600);
});
