import { spawnSync } from "node:child_process";
import { cpSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { version } from "../../package.json";
import { FakeSwitchBot } from "../../src/backends/switchbot/fake.ts";
import { findings } from "../../src/checkup.ts";
import { FolderInUseError, markOf, openDatabase } from "../../src/node/database.ts";
import { isCopy, type OpenOptions, openRelay } from "../../src/node/open.ts";
import { readVersionCheck } from "../../src/node/version-check.ts";
import { setUp } from "../../src/setup.ts";
import { LATEST_URL } from "../../src/version.ts";
import { sealFor } from "../seal.ts";
import { tempFolder } from "./temp.ts";

const MINUTE = 60_000;
const upgrade = {
  url: "https://upgrade.example",
  nextStep: (newest: string | null) => `Change to ${newest}.`,
  advice: (newest: string) => `Change to ${newest}.`,
};

function setting() {
  const news: { asked: number; answer: object | null } = { asked: 0, answer: null };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (input === LATEST_URL) {
      news.asked++;
      return news.answer ? Response.json(news.answer) : new Response(null, { status: 503 });
    }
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
    openRelay({ folder, upgrade, runsAs: "npx", fetch: fake.fetch, ...options });
  return { folder, fake, news, open };
}

async function connect({ relay }: ReturnType<typeof openRelay>, fake: FakeSwitchBot, frames = 1) {
  const { url } = await relay.createSetupLink("http://localhost");
  const secret = url.split("/").at(-1) ?? "";
  const [form] = (await relay.setupForms(secret)) ?? [];
  const values = JSON.stringify({ token: fake.token, secret: fake.secret });
  const sealed = await sealFor(form?.publicKey ?? "", "switchbot", values);
  expect(await relay.setUp(secret, "switchbot", sealed)).toEqual({ ok: true, frames });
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

it("says in a check-up that a rested frame is ready, also while the clock moves on", async () => {
  const { fake, news, open } = setting();
  news.answer = { version, oldest_good: version, stopped: [], leaked: [] };
  const { relay, close } = open();
  await connect({ relay, close } as ReturnType<typeof openRelay>, fake);
  await pass(20 * MINUTE);
  const calls = fake.requestCount;
  let time = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time++);
  const checkup = relay.checkup();
  clock.mockRestore();
  expect(JSON.parse(JSON.stringify(checkup))).toEqual(checkup);
  const found = findings(checkup, { connect: "Connect." });
  expect(found.find(({ title }) => title === "Hall")?.text).toMatch(/can take a new picture now/);
  expect(fake.requestCount).toBe(calls);
  await close();
});

it("stops calling a key refused for every frame once it works for one", async () => {
  const { open } = setting();
  const fake = new FakeSwitchBot(
    ["Hall", "Den"].map((name) => ({ deviceId: name, name, imageUrl: "https://i.example/1" })),
  );
  const opened = open({ fetch: fake.fetch });
  await connect(opened, fake, 2);
  await pass(10_000);
  const { secret } = fake;
  const troubles = () =>
    opened.relay.checkup().makers.flatMap((maker) => maker.troubles.map(({ frame }) => frame));
  Object.assign(fake, { secret: "replaced" });
  for (const id of ["hall", "den"]) {
    await expect(opened.relay.queue.currentPicture(id)).rejects.toThrow("refused");
  }
  expect(troubles()).toEqual(["Den", "Hall"]);
  Object.assign(fake, { secret });
  await opened.relay.queue.currentPicture("hall");
  expect(troubles()).toEqual([]);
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

/** The second often gets the file number of the one that was deleted, so only the time tells them apart. */
const putBack = {
  "beside the old one": (copy: string, folder: string) => {
    renameSync(folder, `${folder}-old`);
    cpSync(copy, folder, { recursive: true });
  },
  "after the old one was deleted": (copy: string, folder: string) => {
    rmSync(folder, { recursive: true });
    cpSync(copy, folder, { recursive: true, preserveTimestamps: true });
  },
};

it.each(Object.entries(putBack))(
  "S22: sends no old picture from a copy that is put back %s, and takes a new one",
  async (_, put) => {
    const { folder, fake, open } = setting();
    const first = open();
    await connect(first, fake);
    await pass(10_000);
    const { task_id } = await first.relay.send(picture);
    await first.close();
    cpSync(folder, `${folder}-copy`, { recursive: true });

    const original = open();
    await pass(10 * MINUTE);
    const newer = { ...picture, image_url: "https://art.example/newer.png" };
    await original.relay.send(newer);
    await pass(20 * MINUTE);
    await original.close();
    expect(fake.uploads.map(({ image }) => image)).toEqual([picture.image_url, newer.image_url]);

    put(`${folder}-copy`, folder);
    // File systems count time in steps of some milliseconds, and nobody starts a relay that soon.
    await sleep(30);
    let restored = open();
    const old = restored.relay.queue.task(task_id);
    expect(old).toMatchObject({ state: "failed", error_code: null, sent_at: null });
    expect(old.message).toMatch(/put back from a copy.*not sent/);
    await pass(60 * MINUTE);
    expect(fake.uploads).toHaveLength(2);
    // S12: the newer picture is there now, and the copy can't know whose it is.
    expect(restored.relay.queue.frame("hall")).toMatchObject({
      last_changed_by: null,
      last_sent: null,
    });

    // From here on it is a relay like any other, also after the next start.
    const again = await restored.relay.send(picture);
    await restored.close();
    restored = open();
    await pass(20 * MINUTE);
    expect(restored.relay.queue.task(again.task_id)).toMatchObject({ state: "probably_showing" });
    expect(fake.uploads).toHaveLength(3);
    await restored.close();
  },
);

it("S15: takes a renamed folder, or data of an older version, for no copy", async () => {
  const { folder, fake, open } = setting();
  const first = open();
  await connect(first, fake);
  const { task_id } = await first.relay.send(picture);
  await first.close();
  renameSync(folder, `${folder}-new`);
  const renamed = open({ folder: `${folder}-new` });
  expect(renamed.relay.queue.task(task_id).state).toBe("waiting");
  renamed.sql.exec("DROP TABLE kept_in");
  await renamed.close();
  const upgraded = open({ folder: `${folder}-new` });
  expect(upgraded.relay.queue.task(task_id).state).toBe("waiting");
  await upgraded.close();
});

it.each([
  [0n, false, false],
  [0n, true, false],
  [9n, false, false],
  [9n, true, true],
  [5n, false, true],
])("knows whether the file system says when a file was made (%s, %s)", (time, isNew, isSure) => {
  const mark = markOf({ ino: 7n, birthtimeNs: time, ctimeNs: 9n }, isNew);
  expect(mark).toEqual({ number: "7", made: String(time), isSure });
});

const mark = { number: "7", made: "5", isSure: true };
it.each([
  ["the same file", {}, {}, "linux", false],
  ["another time", {}, { made: "6" }, "linux", true],
  ["another number, as some file systems give at each start", {}, { number: "8" }, "linux", false],
  ["another number where a copy keeps the time", {}, { number: "8" }, "darwin", true],
  ["another number where a copy keeps the time", {}, { number: "8" }, "win32", true],
  ["a time that wasn't known before", { made: "0", isSure: false }, {}, "linux", false],
  ["a time that isn't known any more", {}, { made: "0", isSure: false }, "linux", false],
] as const)("S15: tells a copy from %s", async (_, before, now, platform, expected) => {
  const { folder, open } = setting();
  await open().close();
  const { sql, close } = openDatabase(folder);
  const last = { ...mark, ...before };
  sql.exec(
    "UPDATE kept_in SET number = ?, made = ?, is_sure = ?",
    last.number,
    last.made,
    Number(last.isSure),
  );
  expect(isCopy(sql, { ...mark, ...now }, version, platform)).toBe(expected);
  // Then another version has used this copy, and what waits may be from that time.
  expect(isCopy(sql, { ...mark, made: "6" }, "0.0.9", platform)).toBe(false);
  close();
});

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

  const refusing = open({
    folder: tempFolder(),
    vault: { ...vault, put: () => Promise.reject(new Error("denied")) },
  });
  const { url } = await refusing.relay.createSetupLink("http://localhost");
  const page = await setUp(new Request(url), refusing.relay, url.split("/").at(-1) ?? "");
  expect(page.status).toBe(503);
  expect(await page.text()).toContain("unlock the keychain");
  await refusing.close();

  // Locked later, when the frame is known and rested.
  await pass(10 * MINUTE);
  vault.get = async () => {
    throw new Error("locked");
  };
  const command = { frame_id: "hall", command: "next" };
  await expect(opened.relay.sendCommand(command)).rejects.toThrow("unlock the keychain");
  await opened.close();
});

describe("news about versions", () => {
  it("tells who only looks about the version that ran last", async () => {
    const { fake, news, open } = setting();
    news.answer = { version: "9.9.9", oldest_good: "0.0.2", stopped: ["0.0.1"], leaked: ["0.0.1"] };
    const ran = open();
    await connect(ran, fake);
    await pass(10_000);
    ran.sql.exec("UPDATE last_run SET version = '0.0.1'");
    expect(ran.checkup().version.version).toBe(version);
    await ran.close();
    const looking = open({ still: true });
    expect(looking.checkup()).toMatchObject({
      version: { version: "0.0.1", stopped: expect.stringContaining("may have leaked") },
    });
    await looking.close();
    const next = open();
    await next.close();
    const again = open({ still: true });
    expect(again.checkup().version.version).toBe(version);
    await again.close();
  });

  const good = { version: "99.0.0", oldest_good: version, stopped: [], leaked: [] };
  const list = async (opened: ReturnType<typeof openRelay>) => {
    await opened.relay.mustBeReady();
    return opened.relay.listFrames();
  };

  it("S18: hears of a stop before the first call after a start, and carries on after", async () => {
    const { fake, news, open } = setting();
    const first = open();
    await connect(first, fake);
    await pass(10_000);
    const { task_id } = await first.relay.send(picture);
    await first.close();
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);

    // Only the part for this way of running it counts.
    news.answer = { ...good, npx: { ...good, stopped: [version] } };
    const before = fake.requestCount;
    const second = open();
    await expect(list(second)).rejects.toMatchObject({
      code: "stopped",
      nextStep: "Change to 99.0.0.",
    });
    await pass(10 * MINUTE);
    expect(fake.requestCount).toBe(before);

    news.answer = { ...good, npx: { ...good, stopped: [version, "99.0.0"] } };
    await pass(61 * MINUTE);
    await expect(list(second)).rejects.toMatchObject({
      nextStep: expect.stringContaining("No fixed version"),
    });
    await second.close();

    news.answer = { ...good, stopped: [version], npx: good };
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    const third = open();
    await pass(10 * MINUTE);
    expect(third.relay.queue.task(task_id)).toMatchObject({ state: "probably_showing" });
    await third.close();
  });

  it("S18: hears of a stop before the first call when the network comes back late", async () => {
    const { fake, news, open } = setting();
    let online = true;
    const opened = open({
      fetch: async (input, init) => {
        if (!online) throw new TypeError("fetch failed");
        return fake.fetch(input, init);
      },
    });
    news.answer = good;
    await connect(opened, fake);
    await pass(10_000);
    await opened.relay.send(picture);

    online = false;
    news.answer = null;
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    await pass(31_000);
    online = true;
    news.answer = { ...good, stopped: [version] };
    const before = fake.requestCount;
    await pass(20 * MINUTE);
    expect(fake.requestCount).toBe(before);
    await opened.close();
  });

  it("S17: asks again 5 minutes after a failure, and never makes anyone wait long", async () => {
    const { fake, news, open } = setting();
    const opened = open();
    await connect(opened, fake);
    await pass(4 * MINUTE);
    expect(news.asked).toBe(1);
    await pass(2 * MINUTE);
    expect(news.asked).toBe(2);
    news.answer = good;
    await pass(5 * MINUTE);
    expect(opened.relay.version()).toMatchObject({ upgrade_url: upgrade.url });
    expect(opened.relay.upgradeAdvice()).toBe("Change to 99.0.0.");
    await pass(50 * MINUTE);
    expect(news.asked).toBe(3);

    vi.mocked(globalThis.fetch).mockImplementation(() => new Promise(() => {}));
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    const answered = list(opened).then(() => "answered");
    await pass(20_000);
    expect(await Promise.race([answered, Promise.resolve("waiting")])).toBe("answered");
    const closed = opened.close();
    await pass(10_000);
    await closed;
  });

  it("S17: never asks when the owner turned that off, and keeps a stop it knows of", async () => {
    const { fake, news, open } = setting();
    const quiet = open({ lookUpVersions: false });
    await connect(quiet, fake);
    await pass(3 * 60 * MINUTE);
    await list(quiet);
    expect(news.asked).toBe(0);
    await quiet.close();

    news.answer = { ...good, stopped: [version] };
    const asking = open();
    await expect(list(asking)).rejects.toMatchObject({ code: "stopped" });
    await asking.close();
    news.answer = good;
    const again = open({ lookUpVersions: false });
    await expect(list(again)).rejects.toMatchObject({ code: "stopped" });
    await again.close();
  });

  it("turns off only with the exact word", () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warnings.mockRestore());
    expect(readVersionCheck({ VERSION_CHECK: "off" })).toBe(false);
    expect(readVersionCheck({})).toBe(true);
    expect(warnings).not.toHaveBeenCalled();
    expect(readVersionCheck({ VERSION_CHECK: "of" })).toBe(true);
    expect(warnings).toHaveBeenCalledOnce();
  });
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

it("plans again when the clock was set back", async () => {
  const { fake, open } = setting();
  const { relay, close } = open();
  await connect({ relay } as ReturnType<typeof openRelay>, fake);
  await relay.send(picture);
  vi.setSystemTime(Date.now() - 48 * 60 * MINUTE);
  await pass(8 * MINUTE, () => fake.uploads.length > 0);
  expect(fake.uploads).toHaveLength(1);
  await close();
});

it("only looks when it is asked to, also when a picture is overdue", async () => {
  const { fake, news, open } = setting();
  const first = open();
  await connect(first, fake);
  await pass(10_000);
  const { task_id } = await first.relay.send(picture);
  await first.close();
  const { asked } = news;
  const { requestCount } = fake;
  await pass(20 * MINUTE);
  const looking = open({ still: true });
  expect(looking.relay.checkup().frames[0]?.task).toMatchObject({ state: "waiting" });
  await pass(2 * MINUTE);
  await looking.close();
  expect([news.asked, fake.requestCount]).toEqual([asked, requestCount]);
  const last = open();
  await pass(3 * MINUTE);
  expect(last.relay.queue.task(task_id)).toMatchObject({ state: "probably_showing" });
  expect(fake.uploads).toHaveLength(1);
  await last.close();
});
