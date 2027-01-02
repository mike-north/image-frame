import { describe, expect, it } from "vitest";
import { BackendError } from "../src/backends/backend.ts";
import { FakeSwitchBot, type FakeUploadBehavior } from "../src/backends/switchbot/fake.ts";
import { SWITCHBOT_TRAITS, switchbot } from "../src/backends/switchbot/index.ts";
import { CallLimit, LimitedConnection } from "../src/calls.ts";
import { fenced } from "../src/fence.ts";
import type { Sql } from "../src/host.ts";
import { FrameQueue, isOlder } from "../src/queue.ts";
import { setUpTables } from "../src/schema.ts";
import { hanging } from "./hanging.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const picture = (name: string) => ({
  image: { kind: "url" as const, value: name },
  etag: `etag of ${name}`,
  extra: null,
});

type Context = Awaited<ReturnType<typeof create>>;

async function create(
  sql: Sql,
  options: {
    rested?: boolean;
    callsPerDay?: number;
    firstGeneration?: boolean;
    offlineIsNormal?: boolean;
  },
) {
  setUpTables(sql);
  const clock = { time: 1_800_000_000_000, now: () => clock.time };
  const fake = new FakeSwitchBot(
    ["one", "two"].map((name) => ({
      deviceId: `device-${name}`,
      name,
      imageUrl: `https://images.example/original-${name}.jpg?sig=1`,
      firstGeneration: options.firstGeneration ?? false,
    })),
    clock.now,
  );
  const backend = switchbot({ now: clock.now });
  let slowness = 0;
  let maker: ReturnType<typeof hanging>;
  const makeQueue = () => {
    const calls: CallLimit = new CallLimit({
      sql,
      clock,
      maker: "SwitchBot",
      backend: "switchbot",
      limit: options.callsPerDay ?? 1000,
      frames: () => 2,
    });
    maker = hanging(
      backend.connect(
        async () => {
          if (context.locked) throw new Error("The credentials could not be opened.");
          return { token: fake.token, secret: fake.secret };
        },
        fenced(
          backend.reach,
          (id) => id.startsWith("device-"),
          async (input, init) => {
            clock.time += slowness;
            if (context.unreachable) throw new TypeError("connection reset");
            return fake.fetch(input, init);
          },
        ),
      ),
    );
    const connection = new LimitedConnection(maker.connection, backend.traits, calls);
    return new FrameQueue({
      sql,
      clock,
      connection: () => connection,
      offers: () => true,
      traits: () => ({ ...backend.traits, offlineIsNormal: options.offlineIsNormal ?? false }),
      wake: () => {
        wakes++;
      },
    });
  };
  let wakes = 0;
  const context = {
    sql,
    clock,
    fake,
    queue: makeQueue(),
    /** True while no call gets through to the maker. */
    unreachable: false,
    /** True while the relay can't open the credentials for the maker. */
    locked: false,
    /** Jumps from one alarm to the next, as the relay does. */
    async pass(ms: number) {
      const end = clock.time + ms;
      for (let runs = 0; ; runs++) {
        if (runs > 2000) throw new Error("The queue keeps asking to be woken without progress.");
        const at = context.queue.nextAt();
        if (at === null || at > end) break;
        clock.time = Math.max(clock.time, at);
        // A call that hangs ends no round. Once the other calls have ended, the clock goes on.
        await Promise.race([context.queue.tick(), maker.settled()]);
      }
      clock.time = end;
    },
    /** The maker's calls, which can hang. After a restart it is another one. */
    maker: () => maker,
    restart: () => {
      context.queue = makeQueue();
    },
    send: (name: string, input: Partial<Parameters<FrameQueue["add"]>[0]> = {}) =>
      context.queue.add({ frame_id: "one", picture: picture(name), ...input }).task_id,
    wakes: () => wakes,
    sent: () => fake.uploads.map(({ image }) => image),
    /** Every answer of the maker takes this long from now on. */
    behaveSlowly: (ms: number) => {
      slowness = ms;
    },
    behave: (...behaviors: FakeUploadBehavior[]) => fake.nextUploads.push(...behaviors),
    storedPictures: () =>
      sql.exec("SELECT count(*) AS count FROM tasks WHERE image IS NOT NULL").one().count,
    state: (taskId: string) => context.queue.task(taskId).state,
  };
  context.queue.sync("switchbot", [
    { device_id: "device-one", name: "One", model: "AI Art Frame 2", extra: {} },
    { device_id: "device-two", name: "Two", model: "AI Art Frame 2", extra: {} },
  ]);
  await context.pass(options.rested === false ? 0 : 7 * MINUTE);
  return context;
}

/** Gives a test an empty database of the kind that the relay has where it runs. */
export type WithSql = (run: (sql: Sql) => Promise<void>) => Promise<void>;

/** What the queue does, whatever it runs on. */
export function queueCases(withSql: WithSql): void {
  const test = (
    name: string,
    run: (t: Context) => Promise<void>,
    options: Parameters<typeof create>[1] = {},
  ) => it(name, () => withSql(async (sql) => run(await create(sql, options))));

  describe("a picture with send_before", () => {
    const soon = (t: Context, ms: number) => ({ send_before: t.clock.time + ms });
    const expired = { state: "failed", error_code: "expired", sent_at: null, attempts: 0 };

    test("isn't sent from then on, whatever kept it waiting", async (t) => {
      t.send("A");
      await t.pass(2 * MINUTE);
      // The frame rests for longer than this.
      const resting = t.send("B", soon(t, 3 * MINUTE));
      await t.pass(3 * MINUTE - 1);
      expect(t.state(resting)).toBe("waiting");
      await t.pass(1);
      expect(t.queue.task(resting)).toMatchObject(expired);

      await t.pass(7 * MINUTE);
      t.fake.setOnline("device-one", false);
      const offline = t.send("C", soon(t, 10 * MINUTE));
      await t.pass(11 * MINUTE);
      expect(t.queue.task(offline)).toMatchObject(expired);
      expect(t.storedPictures()).toBe(0);
      expect(t.sent()).toEqual(["A"]);
    });

    test("isn't sent when the relay wakes up too late", async (t) => {
      const id = t.send("A", soon(t, MINUTE));
      t.clock.time += MINUTE;
      await t.queue.tick();
      expect(t.queue.task(id)).toMatchObject(expired);
      expect(t.sent()).toEqual([]);
    });

    test("isn't sent a second time from then on", async (t) => {
      t.behave("ignored", "ignored");
      const id = t.send("A", soon(t, 2 * MINUTE));
      await t.pass(10 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({
        state: "unconfirmed",
        error_code: null,
        attempts: 1,
        message: expect.stringContaining("send_before"),
      });
      expect(t.sent()).toEqual(["A"]);
    });

    test("isn't sent a second time when the maker takes long to answer", async (t) => {
      t.behave("ignored", "ignored");
      const id = t.send("A", soon(t, 3 * MINUTE + 10 * SECOND));
      await t.pass(2 * MINUTE);
      t.behaveSlowly(20 * SECOND);
      await t.pass(5 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "unconfirmed", attempts: 1 });
      expect(t.sent()).toEqual(["A"]);
    });

    test("isn't called failed when it ends after a refused second try", async (t) => {
      t.behave("ignored", "rate_limited", "ignored");
      const id = t.send("A", soon(t, 4 * MINUTE));
      await t.pass(20 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({
        state: "unconfirmed",
        error_code: null,
        attempts: 1,
        message: expect.stringContaining("send_before"),
      });
      expect(t.sent()).toEqual(["A", "A"]);
    });

    test("ends on time while another picture is on its way", async (t) => {
      t.behave("ignored", "ignored");
      t.send("A");
      await t.pass(MINUTE);
      const id = t.send("B", soon(t, MINUTE));
      expect(t.queue.task(id).message).toContain("probably not be sent");
      await t.pass(MINUTE);
      expect(t.queue.task(id)).toMatchObject(expired);
    });

    test("is followed to the end once it was sent", async (t) => {
      const id = t.send("A", soon(t, 30 * SECOND));
      await t.pass(2 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "probably_showing", attempts: 1 });
    });

    test("can't come from the past, but a repeated call still gets its task", async (t) => {
      const waiting = t.send("A", { request_id: "r1", ...soon(t, MINUTE) });
      expect(() => t.send("B", soon(t, 0))).toThrow("already over");
      expect(t.state(waiting)).toBe("waiting");
      await t.pass(2 * MINUTE);
      expect(t.send("A", { request_id: "r1", ...soon(t, -MINUTE) })).toBe(waiting);
    });
  });

  describe("a failed task", () => {
    const failed = (code: string) => ({ state: "failed", error_code: code });

    test("says why in a code", async (t) => {
      for (const [behavior, code] of [
        ["dead_link", "bad_picture"],
        ["too_large", "file_too_large"],
        ["upload_limit", "frame_full"],
      ] as const) {
        t.behave(behavior);
        const id = t.send(code);
        await t.pass(MINUTE);
        expect(t.queue.task(id)).toMatchObject({ ...failed(code), attempts: 0 });
      }
      t.behave(...Array<"rate_limited">(20).fill("rate_limited"));
      const refused = t.send("A");
      await t.pass(HOUR + MINUTE);
      expect(t.queue.task(refused)).toMatchObject({ ...failed("rate_limited"), attempts: 0 });
      t.fake.nextUploads.length = 0;
      t.fake.setOnline("device-one", false);
      const offline = t.send("A");
      await t.pass(MINUTE);
      expect(t.queue.task(offline)).toMatchObject({ state: "waiting", error_code: null });
      await t.pass(HOUR + MINUTE);
      expect(t.queue.task(offline)).toMatchObject({ ...failed("offline"), attempts: 0 });
      const left = t.send("B");
      t.queue.sync("switchbot", []);
      expect(t.queue.task(left)).toMatchObject(failed("frame_unknown"));
    });

    test("names a refusal that came while the frame was looked at", async (t) => {
      const id = t.send("A");
      t.sql.exec("UPDATE frames SET device_id = 'device-gone' WHERE frame_id = 'one'");
      await t.pass(HOUR + 20 * MINUTE);
      expect(t.queue.task(id)).toMatchObject(failed("frame_unknown"));
    });
  });

  describe("a picture's key", () => {
    const key = (t: Context, frame = "one") => t.queue.frame(frame).picture_key;

    test("stays while the picture does, and is the same wherever it is given", async (t) => {
      const first = key(t);
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(await t.queue.currentPicture("one")).toMatchObject({ picture_key: first });
      await t.pass(HOUR);
      t.restart();
      expect(key(t)).toBe(first);
      t.send("A");
      await t.pass(3 * MINUTE);
      expect(key(t)).not.toBe(first);
      expect(await t.queue.currentPicture("one")).toMatchObject({ picture_key: key(t) });
    });

    test("differs between frames that show the same", async (t) => {
      for (const one of ["one", "two"]) {
        t.fake.changeElsewhere(`device-${one}`, "https://images.example/same.jpg");
        await t.queue.currentPicture(one);
      }
      expect(key(t)).not.toBe(key(t, "two"));
    });

    it("can't be worked out without the relay's own secret", async () => {
      const keys = new Set<string | null>();
      for (let relays = 0; relays < 2; relays++) {
        await withSql(async (sql) => {
          keys.add(key(await create(sql, {})));
        });
      }
      expect(keys.size).toBe(2);
    });

    test("is null while the maker doesn't say", async (t) => {
      t.fake.learn("device-one", { reported: { imageUrl: "" } });
      expect(await t.queue.currentPicture("one")).toMatchObject({ picture_key: null });
      expect(key(t)).toBeNull();
    });
  });

  describe("sending", () => {
    test("sends the exact file and reports it once the status changes", async (t) => {
      const id = t.send("A", { reference: "my picture 7" });
      await t.pass(5 * SECOND);
      expect(t.state(id)).toBe("sent");
      await t.pass(80 * SECOND);
      expect(t.queue.task(id)).toMatchObject({ state: "probably_showing", finished: true });
      expect(t.sent()).toEqual(["A"]);
      expect(t.queue.frame("one")).toMatchObject({
        last_changed_by: "relay",
        last_sent: { task_id: id, reference: "my picture 7", etag: picture("A").etag },
      });
      expect(t.queue.frame("two")).toMatchObject({ last_changed_at: null, last_sent: null });
    });

    test("remembers what was last sent, however long ago and whatever failed since", async (t) => {
      const shown = t.send("A");
      await t.pass(10 * MINUTE);
      t.behave("dead_link");
      const refused = t.send("B");
      await t.pass(2 * HOUR);
      expect(t.state(refused)).toBe("failed");
      await t.pass(31 * 24 * HOUR);
      t.send("C");
      expect(t.queue.task(shown).state).toBe("probably_showing");
      expect(t.queue.frame("one").last_sent).toMatchObject({ task_id: shown });
    });

    test("S6: rests 6 minutes between pictures and says when it will send", async (t) => {
      t.send("A");
      await t.pass(80 * SECOND);
      const task = t.queue.task(t.send("B"));
      expect(task.message).toMatch(/rest/);
      const wait = Date.parse(task.sends_at ?? "") - t.clock.now();
      expect(wait).toBeGreaterThan(5 * MINUTE);
      expect(Date.parse(t.queue.frame("one").next_send_at) - t.clock.now()).toBe(wait);
      await t.pass(wait - SECOND);
      expect(t.sent()).toEqual(["A"]);
      await t.pass(2 * SECOND);
      expect(t.sent()).toEqual(["A", "B"]);
    });

    test(
      "rests after its first look at a frame, because it can't know when that picture was drawn",
      async (t) => {
        t.send("A");
        await t.pass(5 * MINUTE);
        expect(t.sent()).toEqual([]);
        await t.pass(2 * MINUTE);
        expect(t.sent()).toEqual(["A"]);
      },
      { rested: false },
    );

    test(
      "keeps only the newest waiting picture",
      async (t) => {
        const [first, second] = [t.send("A"), t.send("B")];
        await t.pass(9 * MINUTE);
        expect(t.state(first)).toBe("replaced");
        expect(t.state(second)).toBe("probably_showing");
        expect(t.sent()).toEqual(["B"]);
      },
      { rested: false },
    );

    test("S10: sends once for a repeated request_id, and refuses it for another picture", async (t) => {
      const id = t.send("A", { request_id: "r1" });
      await t.pass(2 * MINUTE);
      expect(t.send("A", { request_id: "r1" })).toBe(id);
      expect(() => t.send("B", { request_id: "r1" })).toThrow(/already used/);
      await t.pass(20 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
    });

    test("cancels only what hasn't been sent", async (t) => {
      t.send("A");
      await t.pass(5 * SECOND);
      const next = t.send("B");
      expect(t.queue.cancel(next).state).toBe("cancelled");
      await t.pass(20 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
      expect(() => t.queue.cancel(t.queue.frame("one").last_sent?.task_id ?? "")).toThrow(
        /can't be/,
      );
    });

    test("S9: keeps no picture once its task is finished", async (t) => {
      const id = t.send("A");
      expect(t.storedPictures()).toBe(1);
      await t.pass(2 * MINUTE);
      expect(t.queue.task(id).finished).toBe(true);
      expect(t.storedPictures()).toBe(0);
    });

    test("keeps frames apart", async (t) => {
      t.send("A");
      t.send("B", { frame_id: "two" });
      await t.pass(2 * MINUTE);
      expect(t.fake.uploads.map(({ deviceId }) => deviceId).sort()).toEqual([
        "device-one",
        "device-two",
      ]);
    });
  });

  test("sends the same picture again when asked, because it can't know what a match means", async (t) => {
    t.send("A");
    await t.pass(10 * MINUTE);
    t.send("A");
    await t.pass(10 * MINUTE);
    expect(t.sent()).toEqual(["A", "A"]);
  });

  describe("how a frame is doing", () => {
    const health = (t: Context) => {
      const { online, battery, checked_at, offline_since, checks_failing_since } =
        t.queue.frame("one");
      return { online, battery, checked_at, offline_since, checks_failing_since };
    };
    /** Looks an hour later, and says when that was. */
    const look = async (t: Context) => {
      t.clock.time += HOUR;
      await t.queue.refresh(["one"]);
      return new Date(t.clock.time).toISOString();
    };
    const fine = { online: true, offline_since: null, checks_failing_since: null };

    test("says since when it is offline, until it is back", async (t) => {
      expect(health(t)).toMatchObject(fine);
      expect(t.queue.frame("one").offline_is_normal).toBe(false);
      t.fake.setOnline("device-one", false);
      const since = await look(t);
      expect(health(t)).toMatchObject({ online: false, offline_since: since });
      const later = await look(t);
      expect(health(t)).toMatchObject({ checked_at: later, offline_since: since });
      t.restart();
      expect(health(t)).toMatchObject({ offline_since: since });
      t.fake.setOnline("device-one", true);
      await look(t);
      expect(health(t)).toMatchObject(fine);
      t.fake.setOnline("device-one", false);
      const again = await look(t);
      expect(health(t)).toMatchObject({ offline_since: again });
    });

    test("says since when the maker doesn't answer, and keeps what it said last", async (t) => {
      t.fake.setOnline("device-one", false);
      const since = await look(t);
      const before = health(t);
      t.unreachable = true;
      const failing = await look(t);
      await look(t);
      expect(health(t)).toEqual({ ...before, checks_failing_since: failing });
      expect(t.queue.frame("two").checks_failing_since).toBeNull();
      t.unreachable = false;
      await look(t);
      expect(health(t)).toMatchObject({ offline_since: since, checks_failing_since: null });
    });

    test("notices it when the relay can't open its credentials", async (t) => {
      t.locked = true;
      const failing = await look(t);
      expect(health(t)).toMatchObject({ online: true, checks_failing_since: failing });
    });

    test("doesn't let an older look that fails late undo a newer one", async (t) => {
      let fail = () => {};
      const { fetch } = t.fake;
      const hanging = () =>
        new Promise((_, reject) => {
          fail = () => reject(new TypeError("connection reset"));
        });
      Object.assign(t.fake, { fetch: hanging });
      t.clock.time += HOUR;
      const older = t.queue.refresh(["one"]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      Object.assign(t.fake, { fetch });
      t.restart();
      await look(t);
      fail();
      await older;
      expect(health(t)).toMatchObject(fine);
    });

    test("starts anew when a frame comes back to the account", async (t) => {
      const two = { device_id: "device-two", name: "Two", model: "AI Art Frame 2", extra: {} };
      const one = { ...two, device_id: "device-one", name: "One" };
      t.fake.setOnline("device-one", false);
      const since = await look(t);
      t.queue.sync("switchbot", [one, two]);
      expect(health(t)).toMatchObject({ offline_since: since });
      t.queue.sync("switchbot", [two]);
      t.queue.sync("switchbot", [one, two]);
      expect(health(t)).toMatchObject({ offline_since: null, checks_failing_since: null });
    });

    test("never names a time to come when the clock was set back", async (t) => {
      t.fake.setOnline("device-one", false);
      await look(t);
      t.clock.time -= 5 * HOUR;
      await t.queue.currentPicture("one").catch(() => {});
      const now = new Date(t.clock.time).toISOString();
      expect(health(t)).toMatchObject({ offline_since: now });
      t.clock.time -= 5 * HOUR;
      t.unreachable = true;
      await t.queue.currentPicture("one").catch(() => {});
      expect(health(t).checks_failing_since).toBe(new Date(t.clock.time).toISOString());
    });

    test("knows a frame that was offline before the relay kept the time", async (t) => {
      t.fake.setOnline("device-one", false);
      const since = await look(t);
      t.sql.exec("ALTER TABLE frames DROP COLUMN offline_since");
      t.sql.exec("ALTER TABLE frames DROP COLUMN failing_since");
      setUpTables(t.sql);
      await look(t);
      expect(health(t)).toMatchObject({ offline_since: since });
      expect(t.queue.frame("two").offline_since).toBeNull();
    });

    test("notices it while it follows a picture too", async (t) => {
      t.send("A");
      await t.pass(5 * SECOND);
      t.unreachable = true;
      await t.pass(2 * MINUTE);
      expect(health(t).checks_failing_since).not.toBeNull();
      t.unreachable = false;
      await t.pass(10 * MINUTE);
      expect(health(t)).toMatchObject(fine);
    });

    test(
      "doesn't blame the maker when the day's calls are used up",
      async (t) => {
        for (let count = 0; count < 20; count++) {
          await t.queue.currentPicture("two").catch(() => {});
        }
        const before = health(t);
        await look(t);
        expect(health(t)).toEqual(before);
      },
      { callsPerDay: 20 },
    );

    test(
      "says nothing about a frame that doesn't say",
      async (t) => {
        t.fake.setOnline("device-one", false);
        await look(t);
        expect(health(t)).toMatchObject({ online: null, offline_since: null });
      },
      { firstGeneration: true },
    );
  });

  describe("when something goes wrong", () => {
    test("sends once more when success changed nothing", async (t) => {
      t.behave("ignored");
      const id = t.send("A");
      await t.pass(6 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "probably_showing" });
      expect(t.sent()).toEqual(["A", "A"]);
    });

    test("S11: stops after two tries, and notices if it shows after all", async (t) => {
      t.behave("ignored", "slow");
      const id = t.send("A");
      await t.pass(6.5 * MINUTE);
      expect(t.state(id)).toBe("unconfirmed");
      await t.pass(10 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
      expect(t.sent()).toHaveLength(2);
    });

    test("S12: doesn't take a much later change for a picture that never showed", async (t) => {
      t.behave("ignored", "ignored");
      const id = t.send("A");
      await t.pass(24 * HOUR);
      t.fake.changeElsewhere("device-one", "https://images.example/other.jpg");
      await t.queue.refresh();
      expect(t.state(id)).toBe("unconfirmed");
      expect(t.queue.frame("one")).toMatchObject({ last_changed_by: "elsewhere" });
    });

    test("warns when the status changes too fast", async (t) => {
      t.behave("stuck");
      const id = t.send("A");
      await t.pass(2 * MINUTE);
      expect(t.queue.task(id).message).toMatch(/unusually fast/);
    });

    test("fails at once when trying again won't help", async (t) => {
      t.behave("upload_limit");
      const id = t.send("A");
      await t.pass(5 * SECOND);
      expect(t.queue.task(id)).toMatchObject({ state: "failed" });
      expect(t.queue.task(id).message).toMatch(/upload limit/);
    });

    /** Those that may have reached the frame. */
    const taken = (t: Context) =>
      t.fake.uploads.filter(({ behavior }) => /ignored|normal|network_error/.test(behavior));

    test("S11: counts a try from before a refused one, and sends at most twice", async (t) => {
      t.behave("ignored", "rate_limited", "ignored", "ignored");
      const id = t.send("A");
      await t.pass(4 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "sent" });
      expect(t.queue.task(id).message).toMatch(/second was refused.*tried again/);
      await t.pass(2 * HOUR);
      expect(t.state(id)).toBe("unconfirmed");
      expect(t.fake.uploads).toHaveLength(3);
      expect(taken(t)).toHaveLength(2);
    });

    test("S11: sends the second try once the maker takes it again", async (t) => {
      t.behave("ignored", "rate_limited", "offline");
      const id = t.send("A");
      await t.pass(25 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
      expect(taken(t)).toHaveLength(2);
    });

    test("never says that nothing was changed once a try was accepted", async (t) => {
      for (const last of ["upload_limit", "rate_limited"] as const) {
        t.behave("ignored", ...Array<typeof last>(20).fill(last));
        const start = t.clock.time;
        const id = t.send("A");
        await t.pass(50 * MINUTE);
        expect(t.queue.task(id)).toMatchObject({ state: "unconfirmed", attempts: 1 });
        expect(Date.parse(t.queue.task(id).sent_at ?? "")).toBe(start);
        expect(t.queue.task(id).message).toMatch(/second was refused/);
        expect(t.queue.task(id).message).not.toMatch(/not changed|not sent/);
        t.fake.nextUploads.length = 0;
      }
    });

    test("doesn't send an older picture again while a newer one waits", async (t) => {
      t.behave("ignored");
      const old = t.send("A");
      await t.pass(MINUTE);
      const id = t.send("B");
      await t.pass(15 * MINUTE);
      expect(t.queue.task(old)).toMatchObject({ state: "unconfirmed", attempts: 1 });
      expect(t.queue.task(old).message).toMatch(/newer picture/);
      expect(t.state(id)).toBe("probably_showing");
      expect(t.sent()).toEqual(["A", "B"]);
    });

    test("doesn't send a picture again to a frame that has left", async (t) => {
      t.behave("ignored");
      const id = t.send("A");
      await t.pass(MINUTE);
      t.queue.sync("switchbot", []);
      await t.pass(10 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "unconfirmed", attempts: 1 });
      expect(t.sent()).toEqual(["A"]);
    });

    test("S11: sends only once if the maker never says what is showing", async (t) => {
      t.sql.exec("UPDATE frames SET image_key = NULL");
      t.fake.learn("device-one", { reported: { imageUrl: "" } });
      t.behave("ignored", "ignored");
      const id = t.send("A");
      await t.pass(HOUR);
      expect(t.queue.task(id)).toMatchObject({ state: "unconfirmed", attempts: 1 });
      expect(t.sent()).toEqual(["A"]);
    });

    test("S6: takes no command while a refused second try may still go out", async (t) => {
      t.behave("ignored", ...Array<"rate_limited">(20).fill("rate_limited"));
      const id = t.send("A");
      await t.pass(13 * MINUTE);
      expect(t.state(id)).toBe("sent");
      await expect(t.queue.command("one", "next", {})).rejects.toThrow("resting");
      const next = t.send("B");
      const promised = Date.parse(t.queue.task(next).sends_at ?? "");
      expect(promised).toBeGreaterThanOrEqual(t.clock.time + 6 * MINUTE);
    });

    test("lets a newer picture go first even if the maker stops answering", async (t) => {
      t.behave("ignored", "rate_limited");
      const old = t.send("A");
      await t.pass(4 * MINUTE);
      t.sql.exec("UPDATE frames SET device_id = 'device-gone' WHERE frame_id = 'one'");
      t.send("B");
      await t.pass(2 * MINUTE);
      expect(t.queue.task(old)).toMatchObject({ state: "unconfirmed", attempts: 1 });
    });

    test("lets a newer picture go first when the second try is refused", async (t) => {
      t.behave("ignored", "rate_limited");
      const old = t.send("A");
      await t.pass(4 * MINUTE);
      const id = t.send("B");
      await t.pass(2 * MINUTE);
      expect(t.state(old)).toBe("unconfirmed");
      await t.pass(9 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
      expect(t.sent()).toEqual(["A", "A", "B"]);
    });

    test("tries again after a rate limit", async (t) => {
      t.behave("rate_limited");
      const id = t.send("A");
      await t.pass(3 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
    });

    test("waits for a frame that is offline, and gives up after an hour", async (t) => {
      t.fake.setOnline("device-one", false);
      const id = t.send("A");
      await t.pass(50 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "waiting" });
      expect(t.queue.task(id).message).toMatch(/offline/);
      await t.pass(15 * MINUTE);
      expect(t.state(id)).toBe("failed");
      expect(t.sent()).toEqual([]);
    });

    describe("to a frame that was offline at the last look", () => {
      const at = (time: number) => new Date(time).toISOString();
      const goOffline = async (t: Context) => {
        t.clock.time += HOUR;
        t.fake.setOnline("device-one", false);
        await t.queue.refresh(["one"]);
        return t.clock.time;
      };

      test("says so at once, and still sends the picture when it is back", async (t) => {
        const since = await goOffline(t);
        t.clock.time += 3 * HOUR;
        const id = t.send("A");
        const { state, message, sends_at } = t.queue.task(id);
        expect({ state, sends_at }).toEqual({ state: "waiting", sends_at: at(t.clock.time) });
        expect(message).toBe(
          `The frame was offline when the relay last looked, and has been since ${at(since)} or earlier. The relay tries now, and if the frame is still offline, again and again until about ${at(t.clock.time + HOUR)}. If it isn't back by then, the picture isn't sent. Charge the frame, or check its Wi-Fi.`,
        );
        t.fake.setOnline("device-one", true);
        await t.pass(2 * MINUTE);
        expect(t.state(id)).toBe("probably_showing");
      });

      test("keeps to the hour that it named", async (t) => {
        await goOffline(t);
        const until = t.clock.time + HOUR;
        const id = t.send("A");
        await t.pass(20 * MINUTE);
        expect(t.queue.task(id).message).toMatch(/^The frame was offline when .* tries in about /);
        expect(t.queue.task(id).message).toContain(`until about ${at(until)}.`);
        await t.pass(until - t.clock.time - 1);
        expect(t.state(id)).toBe("waiting");
        await t.pass(1);
        expect(t.queue.task(id)).toMatchObject({ state: "failed", error_code: "offline" });
      });

      test("counts the hour from the first try when the frame rests", async (t) => {
        t.send("A");
        await t.pass(2 * MINUTE);
        await goOffline(t);
        t.fake.setOnline("device-one", true);
        t.fake.changeElsewhere("device-one", "https://images.example/other.jpg");
        t.clock.time += HOUR;
        await t.queue.refresh(["one"]);
        t.fake.setOnline("device-one", false);
        await t.queue.currentPicture("one").catch(() => {});
        const { message, sends_at } = t.queue.task(t.send("B"));
        expect(message).toMatch(/The relay tries in about \d+ minutes/);
        expect(message).toContain(`until about ${at(Date.parse(sends_at ?? "") + HOUR)}.`);
      });

      test("names an earlier send_before", async (t) => {
        await goOffline(t);
        const send_before = t.clock.time + 10 * MINUTE;
        const { message } = t.queue.task(t.send("A", { send_before }));
        expect(message).toContain(`until about ${at(send_before)}.`);
      });

      test(
        "says when the day's calls are used up too",
        async (t) => {
          await goOffline(t);
          for (let count = 0; count < 20; count++) {
            t.send("earlier");
            await t.pass(MINUTE);
          }
          const { message } = t.queue.task(t.send("A"));
          expect(message).toMatch(/^The frame was offline .* daily limit of 20 calls to SwitchBot/);
          expect(message).not.toMatch(/tries now/);
        },
        { callsPerDay: 20 },
      );

      test(
        "names no time that is over when the next try comes after the hour",
        async (t) => {
          await goOffline(t);
          for (let count = 0; count < 5; count++) {
            t.send("earlier");
            await t.pass(MINUTE);
          }
          const id = t.send("A");
          await t.pass(59 * MINUTE);
          const { state, message } = t.queue.task(id);
          expect(state).toBe("waiting");
          expect(message).toMatch(
            /there are calls again, for the last time\. If the frame is still/,
          );
          expect(message).not.toMatch(/until/);
        },
        { callsPerDay: 20 },
      );

      test("says it when a look finds the frame back before the next try", async (t) => {
        await goOffline(t);
        const id = t.send("A");
        await t.pass(41 * MINUTE);
        t.fake.setOnline("device-one", true);
        await t.queue.currentPicture("one");
        expect(t.queue.task(id).message).toMatch(
          /^The frame was offline at the last try, but its maker reports it as online now\. The relay tries in about \d+ minutes\.$/,
        );
      });

      test("names no time to come when the clock was set back", async (t) => {
        await goOffline(t);
        t.clock.time -= 5 * HOUR;
        expect(t.queue.task(t.send("A")).message).toMatch(
          /^The frame was offline when .* looked\. /,
        );
      });

      test(
        "doesn't ask the owner of a TV to charge it",
        async (t) => {
          await goOffline(t);
          const { message } = t.queue.task(t.send("A"));
          expect(message).toMatch(/This is normal for a frame that is switched off or in use/);
          expect(message).not.toMatch(/Charge/);
        },
        { offlineIsNormal: true },
      );

      test("says nothing of it once the frame is back", async (t) => {
        await goOffline(t);
        t.fake.setOnline("device-one", true);
        t.clock.time += HOUR;
        await t.queue.refresh(["one"]);
        expect(t.queue.task(t.send("A")).message).not.toMatch(/offline/);
      });
    });

    test(
      "sends to a frame that doesn't say whether it is online",
      async (t) => {
        expect(t.queue.frame("one")).toMatchObject({ online: null, battery: 100 });
        const id = t.send("A");
        await t.pass(2 * MINUTE);
        expect(t.state(id)).toBe("probably_showing");
        expect(t.sent()).toEqual(["A"]);
        await t.pass(7 * MINUTE);
        await t.queue.command("one", "next", "default");
        expect(t.fake.commands).toHaveLength(1);
      },
      { firstGeneration: true },
    );

    test(
      "waits when such a frame turns out to be offline",
      async (t) => {
        t.fake.setOnline("device-one", false);
        await expect(t.queue.command("one", "next", "default")).rejects.toThrow(/offline/);
        const id = t.send("A");
        await t.pass(10 * MINUTE);
        expect(t.queue.task(id)).toMatchObject({ state: "waiting" });
        expect(t.queue.task(id).message).toMatch(/offline/);
        t.fake.setOnline("device-one", true);
        await t.pass(20 * MINUTE);
        expect(t.state(id)).toBe("probably_showing");
        expect(t.sent()).toEqual(["A"]);
      },
      { firstGeneration: true },
    );

    test(
      "gives up after an hour when such a frame stays offline",
      async (t) => {
        t.fake.setOnline("device-one", false);
        const id = t.send("A");
        await t.pass(65 * MINUTE);
        expect(t.queue.task(id)).toMatchObject({
          state: "failed",
          error_code: "offline",
          attempts: 0,
        });
        expect(t.sent()).toEqual([]);
      },
      { firstGeneration: true },
    );

    test("gives up at once when the maker can't open the link", async (t) => {
      t.behave("dead_link");
      const id = t.send("A");
      await t.pass(30 * SECOND);
      expect(t.state(id)).toBe("failed");
      expect(t.queue.task(id).message).toMatch(/couldn't open the picture \(HTTP 404\)/);
      expect(t.sent()).toEqual(["A"]);
    });

    test("S11: watches rather than resending when the answer was lost", async (t) => {
      t.behave("network_error");
      const id = t.send("A");
      await t.pass(30 * SECOND);
      expect(t.queue.task(id).message).toMatch(/could not be reached.*isn't known yet/);
      expect(t.sent()).toEqual(["A"]);
    });

    test("doesn't send again after stopping in the middle of sending", async (t) => {
      const id = t.send("A");
      await t.pass(5 * SECOND);
      t.restart();
      await t.pass(2 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
      expect(t.sent()).toEqual(["A"]);
    });

    test("settles a picture that was sent long before the relay woke up again", async (t) => {
      const id = t.send("A");
      await t.pass(5 * SECOND);
      t.clock.time += 5 * HOUR;
      t.restart();
      await t.pass(SECOND);
      expect(t.state(id)).toBe("probably_showing");
    });
  });

  describe("a maker that hangs", () => {
    const only = (wanted: string) => (name: string, id: string | null) =>
      name === wanted && id === "device-one";

    test("delays only its own frame, which carries on afterwards", async (t) => {
      for (const call of ["status", "send"]) {
        t.maker().hang(only(call));
        const one = t.send(`${call} 1`);
        await t.pass(SECOND);
        expect(t.maker().held).toHaveLength(1);
        const two = t.send(`${call} 2`, { frame_id: "two" });
        // As long as a call can hang (A4).
        await t.pass(MINUTE);
        expect(t.queue.task(two).sent_at).not.toBeNull();
        expect(t.sent()).toContain(`${call} 2`);
        expect(t.queue.task(one).finished).toBe(false);
        // However often the relay looks what is due, it doesn't ask again.
        expect(t.maker().held).toHaveLength(1);

        t.maker().hang(() => false);
        t.maker().held[0]?.answer();
        await t.maker().settled();
        await t.pass(5 * MINUTE);
        expect(t.state(one)).toBe("probably_showing");
        expect(t.state(two)).toBe("probably_showing");
        await t.pass(10 * MINUTE);
      }
      expect(t.sent()).toEqual(["status 2", "status 1", "send 2", "send 1"]);
    });

    test("gets the newest picture, and never two at once", async (t) => {
      t.maker().hang(only("send"));
      const first = t.send("A");
      await t.pass(SECOND);
      const replaced = t.send("B");
      const newest = t.send("C");
      await t.pass(MINUTE);
      expect(t.maker().held).toHaveLength(1);
      expect(t.state(replaced)).toBe("replaced");

      t.maker().hang(() => false);
      t.maker().held[0]?.loseAnswer(new BackendError("unknown", "The answer was lost."));
      await t.maker().settled();
      await t.pass(5 * MINUTE);
      expect(t.state(first)).toBe("probably_showing");
      // The frame rests before the next.
      expect(t.sent()).toEqual(["A"]);
      await t.pass(10 * MINUTE);
      expect(t.state(newest)).toBe("probably_showing");
      expect(t.sent()).toEqual(["A", "C"]);
    });

    test("isn't asked anything else for that frame, even when the next check is due", async (t) => {
      t.maker().hang((_, id) => id === "device-one");
      t.send("A");
      await t.pass(SECOND);
      t.maker().hang((name) => name === "send");
      t.maker().held[0]?.answer();
      await t.maker().settled();
      t.maker().hang((_, id) => id === "device-one");
      await t.pass(20 * MINUTE);
      expect(t.maker().held.map(({ name }) => name)).toEqual(["send"]);
    });

    test("is followed as usual when a try was refused after the computer slept", async (t) => {
      t.maker().hang(only("send"));
      const id = t.send("A");
      await t.pass(SECOND);
      t.clock.time += HOUR;
      t.queue.resume();
      t.maker().hang(() => false);
      t.maker().held[0]?.fail(new BackendError("retry", "The frame is offline."));
      await t.maker().settled();
      await t.pass(10 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
      expect(t.queue.task(id)).toMatchObject({
        state: "probably_showing",
        message: expect.stringContaining("The frame reports that it is showing"),
      });
    });

    test("S22: goes on from a copy without sending what was under way in it", async (t) => {
      t.behave("ignored");
      const under = t.send("under way");
      await t.pass(0);
      expect(t.state(under)).toBe("sent");
      const waiting = t.send("waiting");
      t.restart();
      t.queue.restored();
      expect(t.queue.task(under)).toMatchObject({
        state: "unconfirmed",
        message: expect.stringContaining("put back from a copy"),
      });
      expect(t.state(waiting)).toBe("failed");
      expect(t.storedPictures()).toBe(0);
      const next = t.send("new");
      const other = t.send("for the other", { frame_id: "two" });
      // The frame may have changed a moment ago, so it rests from the first look.
      await t.pass(5 * MINUTE);
      expect(t.sent()).toEqual(["under way"]);
      await t.pass(5 * MINUTE);
      for (const task of [next, other]) expect(t.state(task)).toBe("probably_showing");
      expect(t.sent()).toEqual(["under way", "new", "for the other"]);
    });

    test("S12: doesn't say after a copy was put back that the relay made the last change", async (t) => {
      t.send("first");
      await t.pass(10 * MINUTE);
      expect(t.queue.frame("one").last_changed_by).toBe("relay");
      const before = t.queue.frame("one").last_changed_at;
      t.fake.changeElsewhere("device-one", "https://images.example/other.jpg");
      t.restart();
      t.queue.restored();
      await t.pass(MINUTE);
      const { last_changed_by, last_changed_at } = t.queue.frame("one");
      expect(last_changed_by).toBeNull();
      expect(last_changed_at).not.toBe(before);
    });

    test("is asked again after a restart, and the picture isn't sent again blindly", async (t) => {
      t.maker().hang(only("send"));
      const id = t.send("A");
      await t.pass(MINUTE);
      expect(t.maker().held).toHaveLength(1);
      const wake = t.queue.nextAt();
      expect(wake).not.toBeNull();
      expect((wake ?? 0) - t.clock.time).toBeLessThanOrEqual(MINUTE);
      t.restart();
      await t.pass(MINUTE);
      expect(t.sent()).toEqual([]);
      await t.pass(10 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
      expect(t.state(id)).toBe("probably_showing");
    });
  });

  describe("a maker that doesn't say which picture is showing", () => {
    /** SwitchBot then leaves the link empty. */
    const silent = (t: Context, yes: boolean) =>
      t.fake.learn("device-one", { reported: yes ? { imageUrl: "" } : {} });

    test("S12: isn't taken for one that shows the picture", async (t) => {
      const id = t.send("A");
      await t.pass(5 * SECOND);
      silent(t, true);
      await t.pass(10 * MINUTE);
      expect(t.queue.task(id)).toMatchObject({ state: "unconfirmed" });
      expect(t.queue.task(id).message).toMatch(/doesn't say which picture/);
      expect(t.queue.frame("one").picture_key).toBeNull();
      silent(t, false);
      await t.pass(20 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
      expect(t.sent()).toEqual(["A"]);
    });

    test("S6: makes the frame rest once, because a change may be under way", async (t) => {
      silent(t, true);
      t.send("A");
      await t.pass(3 * MINUTE);
      // A relay on Cloudflare stops whenever it has nothing to do.
      t.restart();
      await t.pass(2 * MINUTE);
      expect(t.sent()).toEqual([]);
      t.restart();
      await t.pass(2 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
    });

    test("isn't said to be unchanged after a long stop", async (t) => {
      const id = t.send("A");
      await t.pass(5 * SECOND);
      silent(t, true);
      t.clock.time += 40 * MINUTE;
      t.restart();
      t.queue.resume();
      await t.pass(MINUTE);
      expect(t.queue.task(id).state).toBe("unconfirmed");
      expect(t.queue.task(id).message).toMatch(/wasn't running.*doesn't say which picture/);
      expect(t.queue.frame("one").picture_key).toBeNull();
    });

    test("counts as unchanged before, meanwhile and after", async (t) => {
      const before = t.queue.frame("one");
      for (const yes of [true, false]) {
        silent(t, yes);
        await t.pass(6 * MINUTE);
        await t.queue.refresh();
        const { last_changed_at, last_changed_by, checked_at } = t.queue.frame("one");
        expect({ last_changed_at, last_changed_by }).toEqual({
          last_changed_at: null,
          last_changed_by: null,
        });
        expect(checked_at).not.toBe(before.checked_at);
      }
    });

    test("is still compared with the picture from before when one is sent", async (t) => {
      silent(t, true);
      await t.pass(6 * MINUTE);
      t.behave("ignored", "ignored");
      const id = t.send("A");
      await t.pass(7 * MINUTE);
      silent(t, false);
      await t.pass(10 * MINUTE);
      expect(t.state(id)).toBe("unconfirmed");
    });
  });

  describe("a clock that was set back", () => {
    test("doesn't hold a picture up", async (t) => {
      t.send("A");
      await t.pass(2 * MINUTE);
      t.clock.time -= 48 * HOUR;
      const id = t.send("B");
      await t.pass(6 * MINUTE - SECOND);
      expect(t.sent()).toEqual(["A"]);
      await t.pass(2 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
    });

    test("doesn't hold up one that is under way or tried again, also if the relay was off", async (t) => {
      t.send("A");
      t.behave("normal", "rate_limited");
      await t.pass(5 * SECOND);
      const retried = t.send("B", { frame_id: "two" });
      await t.pass(5 * SECOND);
      expect(t.state(retried)).toBe("waiting");
      t.clock.time -= 48 * HOUR;
      t.restart();
      await t.pass(15 * MINUTE);
      expect(t.queue.frame("one").task).toMatchObject({ state: "probably_showing" });
      expect(t.state(retried)).toBe("probably_showing");
    });

    test("doesn't make a picture wait after a refused command", async (t) => {
      await t.pass(10 * MINUTE);
      // The clock goes back while each call is under way.
      t.behaveSlowly(-2 * MINUTE);
      await expect(t.queue.command("one", "nonsense", "default")).rejects.toThrow(/not supported/);
      t.behaveSlowly(0);
      const id = t.send("A");
      await t.pass(5 * SECOND);
      expect(t.state(id)).toBe("sent");
    });

    test("S6, S11: is nothing to go by once it is put right again", async (t) => {
      const jump = async (ms: number) => {
        t.clock.time -= ms;
        t.queue.nextAt();
        await t.pass(5 * SECOND);
        t.clock.time += ms;
      };
      t.send("A");
      await t.pass(10 * SECOND);
      await jump(HOUR);
      await t.pass(30 * SECOND);
      expect(t.sent()).toEqual(["A"]);
      await t.pass(MINUTE);
      const { last_sent, last_changed_by } = t.queue.frame("one");
      expect(last_changed_by).toBe("relay");
      t.send("B");
      await jump(HOUR);
      expect(t.queue.frame("one").last_sent).toEqual(last_sent);
      await t.pass(4 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
      await t.pass(2 * MINUTE);
      expect(t.sent()).toEqual(["A", "B"]);
    });

    test(
      "S7: gives out no more calls once it is put right again",
      async (t) => {
        for (let count = 0; count < 40; count++)
          await t.queue.currentPicture("one").catch(() => {});
        const before = t.fake.requestCount;
        t.clock.time -= 48 * HOUR;
        t.queue.nextAt();
        await t.queue.currentPicture("one").catch(() => {});
        t.clock.time += 48 * HOUR;
        for (let count = 0; count < 5; count++) await t.queue.currentPicture("one").catch(() => {});
        expect(t.fake.requestCount).toBe(before);
      },
      { callsPerDay: 30 },
    );

    test(
      "S7: doesn't keep the day's calls used up, and doesn't give them out again",
      async (t) => {
        for (let count = 0; count < 40; count++)
          await t.queue.currentPicture("one").catch(() => {});
        const before = t.fake.requestCount;
        t.clock.time -= 48 * HOUR;
        const id = t.send("A");
        await t.pass(23 * HOUR);
        expect(t.fake.requestCount - before).toBeLessThanOrEqual(30);
        await t.pass(2 * HOUR);
        expect(t.state(id)).toBe("probably_showing");
      },
      { callsPerDay: 30 },
    );
  });

  describe("changes made elsewhere", () => {
    test("are noticed, and the frame rests from then", async (t) => {
      t.send("A");
      await t.pass(20 * MINUTE);
      t.fake.changeElsewhere("device-one", "https://images.example/other.jpg");
      await t.queue.refresh();
      expect(t.queue.frame("one")).toMatchObject({ last_changed_by: "elsewhere" });
      t.send("B");
      await t.pass(5 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
      await t.pass(2 * MINUTE);
      expect(t.sent()).toEqual(["A", "B"]);
    });
  });

  describe("calls to the maker", () => {
    test("are few for one picture, and hardly any while nothing happens", async (t) => {
      const before = t.fake.requestCount;
      t.send("A");
      await t.pass(HOUR);
      expect(t.fake.requestCount - before).toBeLessThanOrEqual(5);
      const idle = t.fake.requestCount;
      await t.pass(24 * HOUR);
      expect(t.fake.requestCount - idle).toBeLessThanOrEqual(4);
    });

    test("aren't repeated for everyone who asks within minutes", async (t) => {
      await t.queue.refresh();
      const before = t.fake.requestCount;
      for (let index = 0; index < 5; index++) await t.queue.refresh();
      expect(t.fake.requestCount).toBe(before);
    });

    test(
      "S7: stay within the day's limit whatever is asked, and work goes on the next day",
      async (t) => {
        const start = t.clock.time;
        let last = "";
        while (t.clock.time < start + 20 * HOUR) {
          last = t.send(`P${t.clock.time}`);
          await t.queue.refresh();
          await t.pass(7 * MINUTE);
        }
        expect(t.fake.requestCount).toBeLessThanOrEqual(60);
        expect(t.queue.task(last)).toMatchObject({ state: "waiting" });
        expect(t.queue.task(last).message).toMatch(/daily limit/);
        await t.pass(24 * HOUR);
        expect(t.state(last)).toBe("probably_showing");
      },
      { callsPerDay: 60 },
    );
  });

  describe("frames", () => {
    test("keep their id when renamed, and get their own when names are the same", async (t) => {
      const device = (device_id: string, name: string) => ({
        device_id,
        name,
        model: "M",
        extra: {},
      });
      t.queue.sync("switchbot", [device("device-one", "Hall"), device("new", "One")]);
      expect(t.queue.frames().map(({ frame_id, name }) => [frame_id, name])).toEqual([
        ["one", "Hall"],
        ["one-2", "One"],
      ]);
      expect(() => t.queue.frame("two")).toThrow(/no frame called/);
    });

    test("that leave the account get nothing more", async (t) => {
      t.send("A");
      const id = t.send("B", { frame_id: "two" });
      t.queue.sync("switchbot", [{ device_id: "device-one", name: "One", model: "M", extra: {} }]);
      expect(t.state(id)).toBe("failed");
    });

    test("remember the room and size that the owner gives them", async (t) => {
      t.queue.describe("one", { room: "Hall", width: 1600, height: 1200 });
      expect(t.queue.frame("one")).toMatchObject({ room: "Hall", orientation: "landscape" });
      expect(() => t.queue.describe("one", { width: null })).toThrow(/both/);
    });

    test("S14: pass new fields of the maker on, in both directions", async (t) => {
      t.fake.learn("device-one", {
        listed: { roomName: "Hall", tags: [{ groupDeviceId: "hub-7", label: "art" }] },
        reported: { matte: { color: "ivory" }, link: "x/DEVICE-ONE/y", mac: "de:vi:ce:on:e" },
      });
      const extra = { json: '{"matte":"ivory","fit":{"mode":"cover"}}', etag: "e1" };
      const id = t.send("A", { request_id: "r", picture: { ...picture("A"), extra } });
      await t.pass(2 * MINUTE);
      expect(t.fake.uploads[0]).toMatchObject({ image: "A", extra: JSON.parse(extra.json) });
      expect(t.queue.frame("one").maker_fields).toEqual({
        displayMode: 0,
        matte: { color: "ivory" },
      });
      // The same request again, and then one that differs only in those fields.
      expect(t.send("A", { request_id: "r", picture: { ...picture("A"), extra } })).toBe(id);
      expect(() => t.send("A", { request_id: "r" })).toThrow(/already used/);
    });

    test("S6: rest after any command, and take none while they rest", async (t) => {
      t.fake.knownCommands.push("setMatte");
      expect(await t.queue.command("one", "setMatte", { color: "ivory" })).toEqual({ step: 1 });
      expect(t.fake.commands).toEqual([
        { deviceId: "device-one", command: "setMatte", parameter: { color: "ivory" } },
      ]);
      await expect(t.queue.command("one", "next", "default")).rejects.toThrow(/resting/);
      const id = t.send("A");
      await t.pass(5 * MINUTE);
      expect(t.state(id)).toBe("waiting");
      await t.pass(2 * MINUTE);
      expect(t.sent()).toEqual(["A"]);
      await expect(t.queue.command("one", "next", "default")).rejects.toThrow(/resting/);
      // Two at once: only one gets through.
      const both = ["next", "next"].map((name) => t.queue.command("two", name, "default"));
      const results = (await Promise.allSettled(both)).map(({ status }) => status);
      expect(results.sort()).toEqual(["fulfilled", "rejected"]);
    });

    test("get a waiting picture as soon as the maker has refused a command", async (t) => {
      const command = t.queue.command("one", "nonsense", "default");
      const id = t.send("A");
      const wakes = t.wakes();
      await expect(command).rejects.toThrow(/not supported/);
      expect(t.wakes()).toBeGreaterThan(wakes + 1);
      await t.pass(5 * SECOND);
      expect(t.state(id)).toBe("sent");
    });

    test("don't rest after a command that the maker refused", async (t) => {
      await expect(t.queue.command("one", "nonsense", "default")).rejects.toThrow(/not supported/);
      await t.queue.command("one", "next", "default");
      expect(t.fake.commands).toHaveLength(1);
    });

    test("S15: keep what an older version stored", async (t) => {
      const id = t.send("A");
      t.sql.exec("ALTER TABLE frames DROP COLUMN status_extra");
      t.sql.exec("ALTER TABLE tasks DROP COLUMN extra");
      for (const column of ["send_before", "error_code"]) {
        t.sql.exec(`ALTER TABLE tasks DROP COLUMN ${column}`);
      }
      t.sql.exec("ALTER TABLE frames DROP COLUMN salt");
      setUpTables(t.sql);
      setUpTables(t.sql);
      await t.pass(2 * MINUTE);
      expect(t.state(id)).toBe("probably_showing");
      expect(t.queue.frame("one").maker_fields).toEqual({ displayMode: 0 });
      expect(t.queue.frame("one").picture_key).toMatch(/^[0-9a-f]{64}$/);
    });

    test("S5: never show a device id", async (t) => {
      t.send("A");
      await t.pass(2 * MINUTE);
      expect(JSON.stringify(t.queue.frames())).not.toContain("device-");
    });

    it("compares firmware versions by number", () => {
      expect(isOlder("V1.3-2.2", "V1.3-2.4")).toBe(true);
      expect(isOlder("V1.10-0.1", "V1.9-9.9")).toBe(false);
      expect(isOlder("V1.3-2.4", "V1.3-2.4")).toBe(false);
    });

    it("allow far fewer calls than SwitchBot does", () => {
      expect(SWITCHBOT_TRAITS.callsPerDay).toBeLessThanOrEqual(1000);
    });
  });

  describe("waiting for a task", () => {
    test("answers when it is finished, or when the time is up", async (t) => {
      const id = t.send("A");
      expect((await t.queue.wait(id, 10)).state).toBe("waiting");
      const waiting = t.queue.wait(id, 30_000);
      t.queue.cancel(id);
      expect((await waiting).state).toBe("cancelled");
    });
  });
}
