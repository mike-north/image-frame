import { expect, it, onTestFinished, vi } from "vitest";
import { createBackends } from "../../src/backends/index.ts";
import { FakeSwitchBot } from "../../src/backends/switchbot/fake.ts";
import { type OpenOptions, openRelay } from "../../src/node/open.ts";
import type { FrameView, Task } from "../../src/queue.ts";
import type { FrameList, Relay } from "../../src/relay.ts";
import { setUp } from "../../src/setup.ts";
import { frameList } from "../../src/shapes.ts";
import { LATEST_URL } from "../../src/version.ts";
import { sealFor } from "../seal.ts";
import { startTv } from "./fake-tv.ts";
import { tempFolder } from "./temp.ts";

const MINUTE = 60_000;
const realTimeout = setTimeout;
const image_base64 = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(500, 7)]).toString(
  "base64",
);

/** One relay at home with a made-up SwitchBot account and a made-up TV. */
async function home(name = "Hall") {
  const realFetch = globalThis.fetch;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
    input === LATEST_URL ? new Response(null, { status: 503 }) : realFetch(input, init),
  );
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const tv = await startTv();
  const fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name, imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  const ways = { fetch: fake.fetch };
  const folder = tempFolder();
  const open = (options: Partial<OpenOptions> = {}) => {
    const opened = openRelay({
      folder,
      upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
      runsAs: "npx",
      fetch: (...call) => ways.fetch(...call),
      samsungTvs: {
        ports: tv.ports,
        isAtHome: (address) => address.startsWith("127.0.0."),
        times: { beforeTransferMs: 0 },
      },
      ...options,
    });
    onTestFinished(() => opened.close());
    return opened;
  };
  return { tv, fake, ways, open };
}

/** Fills in one maker's form, as the browser does, and gives the page that comes back. */
async function connect(relay: Relay, backend: string, values: Record<string, string>) {
  const { url } = await relay.createSetupLink("http://localhost");
  const secret = url.split("/").at(-1) ?? "";
  const before = await (await setUp(new Request(url), relay, secret)).text();
  const key = /data-key="([\w-]+)"/.exec(before)?.[1] ?? "";
  const body = new URLSearchParams({
    backend,
    sealed: await sealFor(key, backend, JSON.stringify(values)),
  });
  const answer = await setUp(new Request(url, { method: "POST", body }), relay, secret);
  return { before, status: answer.status, after: await answer.text() };
}

const SWITCHBOT = ["switchbot", { token: "fake-token", secret: "fake-secret" }] as const;
const DEMO = ["demo", SWITCHBOT[1]] as const;
const SAMSUNG = ["samsung", { address: "127.0.0.1" }] as const;

/** Lets the clock run, and leaves real time for the connections to the TV, until something is true. */
async function until(done: () => boolean | Promise<boolean>, step = 1000, real = 2) {
  for (let steps = 0; !(await done()); steps++) {
    if (steps > 1500) throw new Error("It never happened.");
    await vi.advanceTimersByTimeAsync(step);
    await new Promise((resolve) => realTimeout(resolve, real));
  }
}

const of = (frames: FrameView[], maker: string) =>
  frames.find((frame) => frame.maker === maker) as FrameView;

it("says on the setup page which maker is connected, and how to add another", async () => {
  const { relay } = (await home()).open();
  const wrong = await connect(relay, "switchbot", { token: "fake-token", secret: "wrong" });
  expect(wrong.status).toBe(422);
  expect(wrong.after).toContain("SwitchBot: ");
  expect(wrong.before).not.toContain("Connected now");
  // An address isn't secret, so a mistake can be seen. Without a name, a browser never sends it unsealed.
  const inputs = wrong.before.match(/<input [^>]*data-field=[^>]*>/g) ?? [];
  const shown = inputs.map((input) => [
    /data-field="(\w+)"/.exec(input)?.[1],
    /type="(\w+)"/.exec(input)?.[1],
  ]);
  expect(Object.fromEntries(shown)).toEqual({
    token: "password",
    secret: "password",
    address: "text",
  });
  expect(inputs.join()).not.toContain(" name=");

  const first = await connect(relay, ...SWITCHBOT);
  expect(first.after).toContain("SwitchBot: Found 1 frame.");
  expect(first.after).toContain(
    "To add frames from Samsung The Frame too, make another setup link.",
  );

  const second = await connect(relay, ...SAMSUNG);
  expect(second.before.match(/Connected now, with 1 frame\./g)).toHaveLength(1);
  expect(second.before).toContain("replaces what the relay has for SwitchBot.");
  expect(second.after).toContain("Samsung The Frame: Found 1 frame.");
  expect(second.after).not.toContain("another setup link");

  const { frames, limits } = await relay.listFrames();
  expect(frames.map(({ maker }) => maker).sort()).toEqual(["samsung", "switchbot"]);
  expect(limits.map(({ backend }) => backend).sort()).toEqual(["samsung", "switchbot"]);
});

it("gives each frame its own pictures, rest and limit, also when the names are the same", async () => {
  const { open, tv, fake } = await home("Made-up Frame");
  const { relay } = open();
  await connect(relay, ...SWITCHBOT);
  await connect(relay, ...SAMSUNG);
  await until(async () => (await relay.listFrames()).frames.every(({ online }) => online));
  const { frames } = await relay.listFrames();
  const [art, screen] = [of(frames, "switchbot"), of(frames, "samsung")];
  expect([art.frame_id, screen.frame_id]).toEqual(["made-up-frame", "made-up-frame-2"]);
  expect([art.model, screen.model]).toEqual(["AI Art Frame 2", "Samsung The Frame QE55LS03"]);

  const both: Task[] = [];
  for (const { frame_id } of [art, screen]) both.push(await relay.send({ frame_id, image_base64 }));
  await until(() => both.every(({ task_id }) => relay.queue.task(task_id).finished));
  for (const { task_id } of both) {
    expect(relay.queue.task(task_id).state).toBe("probably_showing");
  }
  expect(fake.uploads).toHaveLength(1);
  expect(tv.pictures.size).toBe(1);

  const { limits, frames: after } = await relay.listFrames();
  expect(limits.find(({ backend }) => backend === "switchbot")).toMatchObject({
    calls_per_day: 1000,
    rest_minutes: 6,
  });
  expect(limits.find(({ backend }) => backend === "samsung")).toMatchObject({
    calls_per_day: 2000,
    rest_minutes: 1,
  });
  expect(Date.parse(of(after, "samsung").next_send_at)).toBeLessThan(
    Date.parse(of(after, "switchbot").next_send_at),
  );
});

it("S13: leaves the maker out of what the frozen tools answer", async () => {
  const { relay } = (await home()).open();
  await connect(relay, ...SWITCHBOT);
  const list: FrameList = await relay.listFrames();
  expect(list.frames[0]).toHaveProperty("maker", "switchbot");
  expect(frameList.parse(list).frames[0]).not.toHaveProperty("maker");
});

it("goes on with one maker when the other is used up, and says which one", async () => {
  const { open, tv } = await home();
  const { relay, sql } = open();
  await connect(relay, ...SWITCHBOT);
  await connect(relay, ...SAMSUNG);
  await until(async () => (await relay.listFrames()).frames.every(({ online }) => online));
  for (let count = 0; count < 1000; count++) {
    sql.exec("INSERT INTO calls (backend, at) VALUES ('switchbot', ?)", Date.now());
  }
  const { frames } = await relay.listFrames();
  const stuck = await relay.send({ frame_id: of(frames, "switchbot").frame_id, image_base64 });
  expect(stuck.message).toContain("1000 calls to SwitchBot");
  const { task_id } = await relay.send({ frame_id: of(frames, "samsung").frame_id, image_base64 });
  await until(() => relay.queue.task(task_id).finished);
  expect(tv.pictures.size).toBe(1);
  expect(relay.queue.task(stuck.task_id).state).toBe("waiting");
  await expect(relay.queue.currentPicture(of(frames, "switchbot").frame_id)).rejects.toThrow(
    "calls to SwitchBot is reached",
  );
});

it("lists the frames of one maker while the other doesn't answer", async () => {
  const { open, ways } = await home();
  const { relay } = open();
  await connect(relay, ...SWITCHBOT);
  await connect(relay, ...SAMSUNG);
  await until(async () => (await relay.listFrames()).frames.every(({ online }) => online));
  let hangUp = () => {};
  const gone = new Promise<never>((_, reject) => {
    hangUp = () => reject(new TypeError("connection reset"));
  });
  ways.fetch = () => gone;
  await vi.advanceTimersByTimeAsync(61 * MINUTE);
  const from = Date.now();
  let list: FrameList | undefined;
  void relay.listFrames().then((answer) => {
    list = answer;
  });
  await until(() => list !== undefined, 250);
  expect(Date.now() - from).toBeLessThan(12_000);
  expect(list?.frames).toHaveLength(2);
  hangUp();
});

it("sends to one maker's frame while the other doesn't answer", async () => {
  const { open, tv, ways } = await home();
  const { relay } = open();
  await connect(relay, ...SWITCHBOT);
  await connect(relay, ...SAMSUNG);
  const { frames } = await relay.listFrames();
  await vi.advanceTimersByTimeAsync(20 * MINUTE);
  let hanging = 0;
  let hangUp = () => {};
  const gone = new Promise<never>((_, reject) => {
    hangUp = () => reject(new TypeError("connection reset"));
  });
  onTestFinished(() => hangUp());
  ways.fetch = () => {
    hanging++;
    return gone;
  };
  await relay.send({ frame_id: of(frames, "switchbot").frame_id, image_base64 });
  await until(() => hanging > 0);
  const { task_id } = await relay.send({
    frame_id: of(frames, "samsung").frame_id,
    image_base64,
  });
  // The TV's connections are real, so they need some real time.
  await until(() => tv.pictures.size > 0, 1000, 25);
  // The other call still hangs, and nothing waited for it to end.
  await until(() => relay.queue.task(task_id).finished);
  expect(relay.queue.task(task_id).state).toBe("probably_showing");
  expect(hanging).toBe(1);
});

it("doesn't let an old list undo a new setup", async () => {
  const { open, ways, fake } = await home();
  const { relay } = open();
  await connect(relay, ...SWITCHBOT);
  await vi.advanceTimersByTimeAsync(61 * MINUTE);
  let answer = () => {};
  const slow = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let arrived = 0;
  ways.fetch = async (...call) => {
    await slow;
    const response = await fake.fetch(...call);
    arrived++;
    return response;
  };
  let isListed = false;
  void relay.listFrames().then(() => {
    isListed = true;
  });
  await until(() => isListed, 250);

  // Another account, while the list of the first one is still on its way.
  const other = new FakeSwitchBot([
    { deviceId: "OTHER-DEVICE", name: "New", imageUrl: "https://images.example/new.jpg?sig=1" },
  ]);
  ways.fetch = other.fetch;
  await connect(relay, ...SWITCHBOT);
  const { task_id } = await relay.send({ frame_id: "new", image_base64 });
  answer();
  await until(() => arrived > 0, 10);
  await new Promise((resolve) => realTimeout(resolve, 50));
  expect(relay.queue.frames().map(({ frame_id }) => frame_id)).toEqual(["new"]);
  expect(relay.queue.task(task_id).finished).toBe(false);
});

it("lets a picture run out of time while its maker isn't offered", async () => {
  const { open } = await home();
  const first = open();
  await connect(first.relay, ...SWITCHBOT);
  await connect(first.relay, ...SAMSUNG);
  const { frame_id } = of((await first.relay.listFrames()).frames, "samsung");
  const send_before = Date.now() + 20_000;
  const { task_id } = await first.relay.send({ frame_id, image_base64, send_before });
  await first.close();
  const { relay } = open({ backends: [...createBackends().values()] });
  await until(() => relay.queue.task(task_id).finished);
  expect(relay.queue.task(task_id).state).toBe("failed");
});

it("leaves out frames of a maker that it doesn't offer, and has them again later", async () => {
  const { open } = await home();
  const first = open();
  await connect(first.relay, ...SWITCHBOT);
  await connect(first.relay, ...SAMSUNG);
  const { frame_id } = of((await first.relay.listFrames()).frames, "samsung");
  const { task_id } = await first.relay.send({ frame_id, image_base64 });
  await first.close();

  const fewer = open({ backends: [...createBackends().values()] });
  const { frames, limits } = await fewer.relay.listFrames();
  expect([frames.map(({ maker }) => maker), limits.length]).toEqual([["switchbot"], 1]);
  await expect(fewer.relay.send({ frame_id, image_base64 })).rejects.toThrow("no frame called");
  expect(fewer.relay.queue.task(task_id)).toMatchObject({
    state: "waiting",
    message: expect.stringContaining("doesn't offer"),
  });
  await fewer.close();

  const again = open();
  expect((await again.relay.listFrames()).frames).toHaveLength(2);
  await until(() => again.relay.queue.task(task_id).finished);
});

it("keeps a TV's token only with the connection, and doesn't ask again on the next try", async () => {
  const { open, tv } = await home();
  const { relay, sql } = open();
  const { url } = await relay.createSetupLink("http://localhost");
  const secret = url.split("/").at(-1) ?? "";
  const key = (await relay.setupForms(secret))?.[0]?.publicKey ?? "";
  const attempt = async (address: string) =>
    relay.setUp(secret, "samsung", await sealFor(key, "samsung", JSON.stringify({ address })));
  const secrets = () => sql.exec("SELECT * FROM secrets").toArray().length;
  // Nobody answers at the second address.
  const failed = await attempt("127.0.0.1, 127.0.0.2");
  expect(failed.ok).toBe(false);
  expect([tv.asked, secrets()]).toEqual([1, 0]);
  expect(await attempt("127.0.0.1")).toEqual({ ok: true, frames: 1 });
  expect([tv.asked, secrets()]).toEqual([1, 1]);
});

it("doesn't store a TV's token when its link then connects another maker", async () => {
  const { open } = await home();
  const { relay, sql } = open();
  const { url } = await relay.createSetupLink("http://localhost");
  const secret = url.split("/").at(-1) ?? "";
  const key = (await relay.setupForms(secret))?.[0]?.publicKey ?? "";
  const attempt = async (backend: string, values: object) =>
    relay.setUp(secret, backend, await sealFor(key, backend, JSON.stringify(values)));
  expect((await attempt("samsung", { address: "127.0.0.1, 127.0.0.2" })).ok).toBe(false);
  expect((await attempt(...SWITCHBOT)).ok).toBe(true);
  expect(sql.exec("SELECT * FROM secrets").toArray()).toEqual([]);
});

it("goes on with made-up frames after a restart, and keeps them apart from real ones", async () => {
  const { open, fake } = await home();
  const tryOut = () => open({ demo: true });
  const first = tryOut();
  const page = await connect(first.relay, ...DEMO);
  expect(page.before).toContain("made up");
  expect(page.before).not.toContain("Samsung");
  const { frame_id } = of((await first.relay.listFrames()).frames, "demo");
  const { task_id } = await first.relay.send({ frame_id, image_base64 });
  await until(() => first.relay.queue.task(task_id).state === "sent");
  await first.close();

  const second = tryOut();
  await until(() => second.relay.queue.task(task_id).finished);
  expect(second.relay.queue.task(task_id)).toMatchObject({
    state: "probably_showing",
    attempts: 1,
  });
  await second.close();

  const real = open();
  await expect(real.relay.listFrames()).rejects.toThrow("isn't connected");
  for (const table of ["tasks", "frames", "connections", "demo"]) {
    expect(real.sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
  }
  await connect(real.relay, ...SWITCHBOT);
  const { frames } = await real.relay.listFrames();
  expect(frames.map((frame) => [frame.frame_id, frame.maker])).toEqual([["hall", "switchbot"]]);
  expect(fake.uploads).toHaveLength(0);
});
