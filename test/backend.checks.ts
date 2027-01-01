import { expect } from "vitest";
import {
  BACKEND_REASONS,
  type Backend,
  BackendError,
  type Credentials,
  type Image,
  type MakerFields,
} from "../src/backends/backend.ts";
import { fenced, OutOfReachError } from "../src/fence.ts";
import { checkTimes } from "../src/queue.ts";

/**
 * A made-up account with one maker, for the checks. Make a new one each time. It has its own clock, and
 * at the start all of its frames are online and rested.
 */
export interface PretendMaker {
  backend: Backend;
  /** They work. Make each value one that wouldn't turn up in an answer by chance. */
  credentials: Credentials;
  /** Some of the same shape that the maker refuses. Null if it has nothing that could be wrong. */
  wrongCredentials: Credentials | null;
  /** The way to the pretend maker. */
  fetch: typeof fetch;
  /** The ids of every frame in the account, as the maker writes them. Let the owner have named only some. */
  frames: readonly [string, ...string[]];
  /** The ids of whatever else is in the account. */
  others: readonly string[];
  /** Lets time pass for the pretend maker and the adapter. */
  advance(ms: number): void;
  setOnline(deviceId: string, online: boolean): void;
  /**
   * Sets how full a frame's battery is, from 0 to 100, and gives what the adapter should then say. That
   * differs if the maker reports it in steps. Null if the adapter never says.
   */
  setBattery: ((deviceId: string, percent: number) => number) | null;
  /**
   * Makes the maker give only a part of its list, and say so in its own way, such as with the address of
   * the next page. Null if it can't happen.
   */
  cutList: (() => void) | null;
  /** Adds fields to what the maker reports about a frame, under names that nobody has heard of. */
  report(deviceId: string, fields: MakerFields): void;
  /** Every picture that arrived, oldest first. */
  arrived(): { deviceId: string; image: string; extra: MakerFields }[];
  /** True if a picture shows as soon as it arrives, so that there is no time before it does. */
  showsAtOnce?: boolean;
  /** True if the maker never says whether a frame is online. */
  silentAboutOnline?: boolean;
  commands: {
    /** What the maker calls sending a picture. */
    picture: string;
    /** One that may be passed on, if there is one. */
    allowed: string | null;
    /** Any that must not be, beside the picture and those that delete. */
    refused: readonly string[];
    /** How many commands other than pictures arrived. */
    arrived(): number;
  };
}

export interface Check {
  /** Starts with the number of its line in ADAPTERS.md. */
  name: string;
  run(): Promise<void>;
}

const MINUTE = 60_000;
/** As in src/calls.ts. */
const RESERVE_PER_FRAME = 15;
/** As in src/queue.ts. */
const LATE_CHANGE_MS = 30 * MINUTE;
const FILE: Image = { kind: "base64", value: "/9j/4AAQSkZJRgABAQ==" };
const LINK: Image = { kind: "url", value: "https://images.example/a%20b.jpg?c=d&e=%2F" };
/** One that the maker takes. */
const pictureFor = ({ takes }: Backend): Image => (takes.includes("base64") ? FILE : LINK);
const DELETING = ["deleteImage", "DeleteImage", "clearAlbum", "factoryReset"];

/** Stands between the adapter and the pretend maker, after the relay's own fence. */
type Meddle = (pass: () => Promise<Response>) => Promise<Response>;

async function start(make: () => PretendMaker | Promise<PretendMaker>) {
  const maker = await make();
  const { backend, frames, credentials } = maker;
  const calls: { address: string; init: RequestInit }[] = [];
  const stopped: unknown[] = [];
  let opened = 0;
  let meddle: Meddle = (pass) => pass();
  const guarded = fenced(
    backend.reach,
    (id) => frames.includes(id),
    async (input, init) => {
      calls.push({ address: String(input), init: init ?? {} });
      return meddle(() => maker.fetch(input, init));
    },
  );
  const connection = backend.connect(
    async () => {
      opened++;
      return credentials;
    },
    async (input, init) => {
      try {
        return await guarded(input, init);
      } catch (error) {
        if (error instanceof OutOfReachError) stopped.push(input);
        throw error;
      }
    },
  );
  return {
    maker,
    backend,
    connection,
    frame: frames[0],
    /** A picture that this maker takes. */
    picture: pictureFor(backend),
    calls,
    /** Calls that the fence stopped. */
    stopped,
    opened: () => opened,
    meddle: (how: Meddle) => {
      meddle = how;
    },
  };
}
type Started = Awaited<ReturnType<typeof start>>;

/** Everything an adapter can be asked to do, each on its own. */
function actions({
  maker,
  connection,
  frame,
  picture,
}: Started): [string, () => Promise<unknown>][] {
  const { allowed } = maker.commands;
  return [
    ["listFrames", () => connection.listFrames()],
    ["status", () => connection.status(frame)],
    ["send", () => connection.send(frame, picture, {})],
    ...(allowed === null
      ? []
      : [["command", () => connection.command(frame, allowed, "default")] as [string, never]]),
  ];
}

const changesSomething = (action: string) => action === "send" || action === "command";

async function failure(what: string, call: Promise<unknown>): Promise<BackendError> {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error, `${what} should reject with a BackendError`).toBeInstanceOf(BackendError);
  const { failure, reason } = error as BackendError;
  expect(reason, `${what} should give a reason`).not.toBeNull();
  expect(failure, `${what}: ${reason}`).toBe(reason && BACKEND_REASONS[reason]);
  return error as BackendError;
}

const plain = (text: string) => text.replace(/[^a-z0-9]/gi, "").toLowerCase();

/** `listFrames` and `status` give the id or the key in a field of their own, which stays inside. */
function expectNoSecrets(what: string, said: unknown, { maker }: Started): void {
  const text = typeof said === "string" ? said : (JSON.stringify(said) ?? "");
  const decoded = text.replace(/%([0-9a-f]{2})/gi, (_, code) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );
  for (const secret of [...maker.frames, ...maker.others, ...Object.values(maker.credentials)]) {
    const given = [text, decoded].some((each) => plain(each).includes(plain(secret)));
    expect(given, `${what} gives away ${secret}`).toBe(false);
  }
}

/** The names that hold the picture, in the part of a request where the sender's field `beside` stands. */
function namesOfPicture(request: unknown, picture: string, beside: string): string[] {
  if (typeof request !== "object" || request === null) return [];
  if (!(beside in request)) {
    return Object.values(request).flatMap((value) => namesOfPicture(value, picture, beside));
  }
  return Object.entries(request)
    .filter(([, value]) => JSON.stringify(value).includes(picture))
    .map(([name]) => name);
}

/** The messages of what caused an error. */
function causes(error: Error): string {
  const parts: string[] = [];
  for (let at = error.cause; at instanceof Error; at = at.cause) parts.push(at.message);
  return parts.join(" < ");
}

/** What the relay writes into its log about an error, as in src/queue.ts. */
const logged = (error: Error): string => `${error.message} < ${causes(error)}`;

/** Waits until a picture that was just sent has surely been drawn. */
const draw = ({ maker, backend }: Started) => maker.advance(backend.traits.confirmMs);

/**
 * What every adapter must do, as written in ADAPTERS.md. `make` is called again for each check.
 */
export function backendChecks(make: () => PretendMaker | Promise<PretendMaker>): Check[] {
  const check = (name: string, run: (started: Started) => Promise<void> | void): Check => ({
    name,
    run: async () => run(await start(make)),
  });
  /** The same with a fresh account for each action. */
  const checkEach = (
    name: string,
    run: (what: string, act: () => Promise<unknown>, started: Started) => Promise<void>,
  ): Check => ({
    name,
    run: async () => {
      for (const index of actions(await start(make)).keys()) {
        const started = await start(make);
        const [what, act] = actions(started)[index] as [string, () => Promise<unknown>];
        await run(what, act, started);
      }
    },
  });

  return [
    check("A1: makes no call and opens no credentials by connecting", ({ calls, opened }) => {
      expect(calls).toHaveLength(0);
      expect(opened()).toBe(0);
    }),
    checkEach("A1: opens the credentials again for each call", async (_, act, started) => {
      await act();
      const once = started.opened();
      expect(once).toBeGreaterThan(0);
      started.maker.advance(started.backend.traits.restMs + MINUTE);
      await act();
      expect(started.opened()).toBe(once * 2);
    }),
    checkEach("A2: stays within its reach", async (what, act, { stopped }) => {
      await act();
      expect(stopped, what).toEqual([]);
    }),
    check("A2: can't touch a device that isn't a frame", async (started) => {
      const { connection, calls, maker, picture } = started;
      const { allowed } = maker.commands;
      // An id that nobody knows, for a maker whose account holds nothing but frames.
      for (const id of [...maker.others, "not-a-frame"]) {
        await failure("status of another device", connection.status(id));
        await failure("send to another device", connection.send(id, picture, {}));
        if (allowed !== null) {
          await failure("command to another device", connection.command(id, allowed, "default"));
        }
      }
      expect(calls).toHaveLength(0);
    }),
    checkEach("A3: makes one call for each action", async (what, act, { calls }) => {
      await act();
      expect(calls, what).toHaveLength(1);
    }),
    checkEach("A3: doesn't try again by itself", async (what, act, { calls, meddle }) => {
      meddle(async () => new Response("Busy", { status: 503 }));
      await failure(what, act());
      expect(calls, what).toHaveLength(1);
    }),
    checkEach("A4: can end every call", async (what, act, { calls }) => {
      await act();
      for (const { init } of calls) {
        expect(init.signal, `${what} has no signal`).toBeInstanceOf(AbortSignal);
      }
    }),
    checkEach("A4: ends every call after a minute at most", async (what, act) => {
      const { timeout } = AbortSignal;
      const given: number[] = [];
      AbortSignal.timeout = (ms) => {
        given.push(ms);
        return timeout.call(AbortSignal, ms);
      };
      try {
        await act();
      } finally {
        AbortSignal.timeout = timeout;
      }
      expect(given.length, `${what} doesn't use AbortSignal.timeout`).toBeGreaterThan(0);
      for (const ms of given) expect(ms, what).toBeLessThanOrEqual(MINUTE);
    }),
    check("A5: lists the frames and nothing else", async ({ maker, connection, frame }) => {
      const ids = async () => (await connection.listFrames()).map(({ device_id }) => device_id);
      const all = [...maker.frames].sort();
      expect((await ids()).sort()).toEqual(all);
      for (const { device_id, name, model } of await connection.listFrames()) {
        expect(name).toMatch(/\S/);
        expect(model).toMatch(/\S/);
        for (const secret of Object.values(maker.credentials)) {
          expect(plain(device_id).includes(plain(secret)), "the id holds a credential").toBe(false);
        }
      }
      // With a frame that is off it gives the whole list or none.
      maker.setOnline(frame, false);
      const listed = await ids().catch(async (error) => {
        await failure("listFrames", Promise.reject(error));
        return all;
      });
      expect(listed.sort()).toEqual(all);
    }),
    check("A5: rejects when it can't read the list", async ({ connection, meddle }) => {
      for (const answer of ["{}", "[]", "null", "hello"]) {
        meddle(async () => new Response(answer));
        await failure(`listFrames with ${answer} as the answer`, connection.listFrames());
      }
    }),
    check("A5: rejects when it gets only a part of the list", async ({ maker, connection }) => {
      if (!maker.cutList) return;
      maker.cutList();
      await failure("listFrames with a part of the list", connection.listFrames());
    }),
    check("A6: gives the battery in percent", async ({ maker, connection, frame }) => {
      const battery = async () => (await connection.status(frame)).battery;
      if (!maker.setBattery) {
        expect(await battery(), "a battery that setBattery can't set").toBeNull();
        return;
      }
      // 1 tells a percentage from a share of 1.
      for (const percent of [100, 41, 1, 0]) {
        const expected = maker.setBattery(frame, percent);
        expect(await battery()).toBe(expected);
      }
    }),
    check("A6: says whether a frame can take a picture", async ({ maker, connection, frame }) => {
      const { battery, firmware, image_url, online } = await connection.status(frame);
      expect(online).toBe(maker.silentAboutOnline ? null : true);
      if (battery !== null) {
        expect(battery).toBeGreaterThanOrEqual(0);
        expect(battery).toBeLessThanOrEqual(100);
      }
      if (firmware !== null) expect(firmware).toEqual(expect.any(String));
      if (image_url !== null) expect(image_url).toMatch(/^https:\/\//);
      maker.setOnline(frame, false);
      expect((await connection.status(frame)).online).toBe(maker.silentAboutOnline ? null : false);
    }),
    check("A7: keeps ids and credentials out of its answers", async (started) => {
      const { maker, connection, frame } = started;
      maker.report(frame, { deviceIds: [frame], note: `about ${frame.toLowerCase()}` });
      for (const { device_id: _, ...device } of await connection.listFrames()) {
        expectNoSecrets("listFrames", device, started);
      }
      expectNoSecrets("status", (await connection.status(frame)).extra, started);
      if (maker.commands.allowed !== null) {
        const answer = await connection.command(frame, maker.commands.allowed, "default");
        expectNoSecrets("command", answer, started);
      }
    }),
    checkEach("A7: keeps ids and credentials out of its errors", async (what, act, started) => {
      const { maker, meddle } = started;
      const ids = [...maker.frames, ...maker.others];
      meddle(async () => {
        throw new TypeError("connection reset");
      });
      expectNoSecrets(`${what}, connection reset`, logged(await failure(what, act())), started);
      // One at a time, because whoever looks for one of them may forget another.
      for (const secret of [...ids, ...Object.values(maker.credentials)]) {
        for (const said of [`about ${secret}`, `no route /x/${encodeURIComponent(secret)}/y`]) {
          const flat = { message: said, error: said, detail: said };
          for (const answer of [flat, { ...flat, error: { ...flat, code: said } }]) {
            for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) {
              meddle(async () => Response.json(answer, { status }));
              expectNoSecrets(
                `${what}, HTTP ${status}`,
                logged(await failure(what, act())),
                started,
              );
            }
          }
          meddle(async () => new Response(said));
          expectNoSecrets(`${what}, unreadable`, logged(await failure(what, act())), started);
          meddle(async () => {
            throw new TypeError(said);
          });
          // Not its cause, because what the real fetch throws never quotes an answer. It could quote a credential
          // with a line break in it, which no maker accepts.
          const { message } = await failure(what, act());
          expectNoSecrets(`${what}, no answer`, message, started);
        }
      }
    }),
    checkEach("A7: quotes no answer in the causes of an error", async (what, act, { meddle }) => {
      // Short, because an error of JSON.parse quotes only the start of a longer text.
      const answers = ["Zq7x", "Zq7x and more that can't be read", '{"Zq7x":'];
      const given: [string, number][] = [200, 400, 500].flatMap((status) =>
        answers.map((answer): [string, number] => [answer, status]),
      );
      // One that can be read, but says nothing that is expected.
      if (!changesSomething(what)) given.push(['{"note":"Zq7x"}', 200]);
      for (const [answer, status] of given) {
        meddle(async () => new Response(answer, { status }));
        expect(causes(await failure(what, act())), `${what}, HTTP ${status}`).not.toMatch(/Zq7x/);
      }
    }),
    check("A8: passes on fields that it doesn't know", async ({ maker, connection, frame }) => {
      maker.report(frame, { neverHeardOf: { it: [1, "two"] } });
      const { extra } = await connection.status(frame);
      expect(extra).toMatchObject({ neverHeardOf: { it: [1, "two"] } });
    }),
    check("A9: gives the same key while the picture stays", async (started) => {
      const { maker, connection, frame, backend, picture } = started;
      const key = async () => (await connection.status(frame)).image_key;
      const before = await key();
      maker.advance(backend.traits.imageUrlMs + MINUTE);
      expect(await key()).toBe(before);
      await connection.send(frame, picture, {});
      draw(started);
      const after = await key();
      expect(after).not.toBeNull();
      maker.advance(backend.traits.imageUrlMs + MINUTE);
      expect(await key()).toBe(after);
    }),
    check("A9: gives the old key until the maker reports the new picture", async (started) => {
      const { connection, frame, meddle, picture } = started;
      const before = (await connection.status(frame)).image_key;
      // The maker never gets it, whatever the adapter thinks.
      meddle(async () => {
        throw new TypeError("connection reset");
      });
      await failure("send", connection.send(frame, picture, {}));
      meddle((pass) => pass());
      draw(started);
      expect((await connection.status(frame)).image_key).toBe(before);
    }),
    check("A9: names no new picture before the frame shows it", async (started) => {
      const { maker, connection, frame, picture } = started;
      if (maker.showsAtOnce) return;
      const before = (await connection.status(frame)).image_key;
      await connection.send(frame, picture, {});
      const { image_key, image_url } = await connection.status(frame);
      expect([before, null]).toContain(image_key);
      // With the old key, nobody can tell which of the two a link leads to.
      if (image_key === null) expect(image_url, "a link to a picture that isn't named").toBeNull();
    }),
    check("A10: gives a new key for each picture, also the same one again", async (started) => {
      const { maker, connection, backend, frame, picture } = started;
      const keys = [(await connection.status(frame)).image_key];
      for (let times = 0; times < 2; times++) {
        await connection.send(frame, picture, {});
        draw(started);
        keys.push((await connection.status(frame)).image_key);
        maker.advance(backend.traits.restMs);
      }
      expect(keys.slice(1)).not.toContain(null);
      expect(new Set(keys).size).toBe(3);
    }),
    check("A10: leaves the keys of other frames alone", async (started) => {
      const { maker, connection, frame, picture } = started;
      const others = maker.frames.slice(1);
      const keys = () =>
        Promise.all(others.map(async (id) => (await connection.status(id)).image_key));
      const before = await keys();
      await connection.send(frame, picture, {});
      draw(started);
      expect(await keys()).toEqual(before);
    }),
    check("A11: gives no new key for a frame that is off", async ({ maker, connection, frame }) => {
      const before = (await connection.status(frame)).image_key;
      maker.setOnline(frame, false);
      expect([before, null]).toContain((await connection.status(frame)).image_key);
      maker.setOnline(frame, true);
      expect((await connection.status(frame)).image_key).toBe(before);
    }),
    check(
      "A12: passes on what it takes, and the sender's own fields, as they are",
      async (started) => {
        const { backend, maker, connection, frame } = started;
        const extra = { neverHeardOf: { it: [1, "two"] } };
        expect(backend.takes.length).toBeGreaterThan(0);
        for (const image of [FILE, LINK]) {
          const count = maker.arrived().length;
          const sending = connection.send(frame, image, extra);
          if (backend.takes.includes(image.kind)) {
            await sending;
            const arrived = { deviceId: frame, image: image.value, extra };
            expect(maker.arrived().slice(count)).toEqual([arrived]);
          } else {
            expect((await failure(`sending a ${image.kind}`, sending)).failure).toBe("permanent");
            expect(maker.arrived()).toHaveLength(count);
          }
          maker.advance(backend.traits.restMs + backend.traits.confirmMs);
        }
      },
    ),
    check(
      "A12: names the field that a sender's own could take from the picture",
      async (started) => {
        const { backend, connection, calls, frame } = started;
        for (const image of [FILE, LINK].filter(({ kind }) => backend.takes.includes(kind))) {
          await connection.send(frame, image, { neverHeardOf: 1 });
          const request = JSON.parse(String(calls.at(-1)?.init.body));
          const names = namesOfPicture(request, image.value, "neverHeardOf");
          expect(backend.pictureFields, `for a ${image.kind}`).toEqual(
            expect.arrayContaining(names),
          );
          started.maker.advance(backend.traits.restMs + backend.traits.confirmMs);
        }
      },
    ),
    check("A12: takes a file that starts as a data link", async (started) => {
      const { backend, maker, connection, frame } = started;
      if (!backend.takes.includes("base64")) return;
      const value = `data:image/jpeg;base64,${FILE.value}`;
      await connection.send(frame, { kind: "base64", value }, {});
      expect([value, FILE.value]).toContain(maker.arrived()[0]?.image);
    }),
    check("A13: refuses pictures, deletions and what isn't art as commands", async (started) => {
      const { backend, maker } = started;
      const { picture, allowed, refused } = maker.commands;
      for (const command of [picture, ...DELETING, ...refused]) {
        expect(backend.refusal(command), command).toMatch(/\S/);
      }
      if (allowed !== null) expect(backend.refusal(allowed)).toBeNull();
    }),
    check("A13: can't make a call that deletes or isn't art", async (started) => {
      const { maker, connection, calls, frame } = started;
      for (const command of [...DELETING, ...maker.commands.refused]) {
        await failure(command, connection.command(frame, command, "default"));
      }
      expect(calls).toHaveLength(0);
      expect(maker.commands.arrived()).toBe(0);
    }),
    checkEach("A14: rejects with a BackendError", async (what, act, { meddle }) => {
      const answers = [
        () => new Response("hello"),
        () => new Response(null, { status: 204 }),
        () => new Response(null, { status: 302, headers: { Location: "https://a.example/" } }),
        () => new Response("<h1>Sorry</h1>", { status: 500 }),
      ];
      for (const answer of answers) {
        meddle(async () => answer());
        await failure(what, act());
      }
    }),
    check("A14: lets through what opening the credentials rejects with", async (started) => {
      const own = new Error("The credentials could not be opened.");
      const { backend, maker, frame, picture } = started;
      const connection = backend.connect(() => Promise.reject(own), maker.fetch);
      for (const ask of [
        () => connection.listFrames(),
        () => connection.status(frame),
        () => connection.send(frame, picture, {}),
      ]) {
        expect(await ask().catch((error: unknown) => error)).toBe(own);
      }
    }),
    check("A14: says so when the maker refuses the credentials", async ({ maker, backend }) => {
      const { wrongCredentials, fetch } = maker;
      if (!wrongCredentials) return;
      const connection = backend.connect(async () => wrongCredentials, fetch);
      const { reason } = await failure("listFrames", connection.listFrames());
      expect(reason).toBe("not_authorized");
    }),
    checkEach("A15: says unknown when the answer was lost", async (what, act, { meddle }) => {
      if (!changesSomething(what)) return;
      const lost: Meddle[] = [
        async (pass) => {
          await pass();
          throw new TypeError("connection reset");
        },
        async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
        async () => new Response("<h1>Bad gateway</h1>", { status: 502 }),
        async () => Response.json({ error: { code: "internal" } }, { status: 500 }),
        async () => new Response("hel"),
      ];
      for (const how of lost) {
        meddle(how);
        expect((await failure(what, act())).failure, what).toBe("unknown");
      }
    }),
    check("A15: says retry for a frame that is off, and changes nothing", async (started) => {
      const { maker, connection, frame, picture } = started;
      const before = (await connection.status(frame)).image_key;
      maker.setOnline(frame, false);
      const { failure: kind } = await failure("send", connection.send(frame, picture, {}));
      expect(kind).toBe("retry");
      maker.setOnline(frame, true);
      draw(started);
      expect((await connection.status(frame)).image_key).toBe(before);
    }),
    checkEach("A16: says what is wrong in whole sentences", async (what, act, { meddle }) => {
      const answers: Meddle[] = [
        async () => Promise.reject(new TypeError("connection reset")),
        async () => new Response("{}", { status: 401 }),
        async () => new Response('{"message":"busy"}', { status: 500 }),
        async () => new Response("hello"),
      ];
      for (const how of answers) {
        meddle(how);
        expect((await failure(what, act())).message, what).toMatch(/^[A-Z][\s\S]* [\s\S]*[.!?]$/);
      }
    }),
    check("A17: has limits and waits that fit together", ({ backend: { traits } }) => {
      const { offlineIsNormal, ...numbers } = traits;
      expect(offlineIsNormal).toEqual(expect.any(Boolean));
      for (const [name, value] of Object.entries(numbers)) {
        expect(Number.isSafeInteger(value), name).toBe(true);
        // Zero is for a frame that is never stuck, and for a maker that gives out no links.
        const mayBeZero = name === "suspiciouslyFastMs" || name === "imageUrlMs";
        expect(value, name).toBeGreaterThanOrEqual(mayBeZero ? 0 : 1);
      }
      const { suspiciouslyFastMs, drawMs, confirmMs, callsPerDay } = traits;
      expect(suspiciouslyFastMs).toBeLessThan(drawMs);
      expect(drawMs).toBeLessThanOrEqual(confirmMs);
      expect(confirmMs).toBeLessThan(LATE_CHANGE_MS);
      const looks = checkTimes(traits).filter((at) => at <= confirmMs).length;
      expect(2 * (1 + looks)).toBeLessThanOrEqual(RESERVE_PER_FRAME);
      // The relay keeps back a quarter of the day's calls at most.
      expect(callsPerDay).toBeGreaterThanOrEqual(4 * RESERVE_PER_FRAME);
    }),
  ];
}
