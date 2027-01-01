import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import adapters from "../ADAPTERS.md?raw";
import { type Backend, BackendError, type Connection } from "../src/backends/backend.ts";
import { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import { switchbot } from "../src/backends/switchbot/index.ts";
import { backendChecks, type PretendMaker } from "./backend.checks.ts";
import { FakeTvs, pretendTv } from "./pretend-tv.ts";

function pretendSwitchBot({ firstGeneration = false } = {}): PretendMaker {
  let time = 1_800_000_000_000;
  const now = () => time;
  const frames = ["0A1B2C3D4E5F", "0A1B2C6A7B8C"] as const;
  const lock = { deviceId: "0A1B2C9D0E1F", deviceName: "Front door", deviceType: "Smart Lock" };
  const fake = new FakeSwitchBot(
    frames.map((deviceId, index) => ({
      deviceId,
      // The owner gave the second one no name.
      name: index === 0 ? "Hall" : "",
      imageUrl: `https://images.example/before-${index}.jpg?sig=0`,
      firstGeneration,
    })),
    now,
  );
  return {
    backend: switchbot({ now }),
    credentials: { token: fake.token, secret: fake.secret },
    wrongCredentials: { token: fake.token, secret: "wrong" },
    // The fake account holds only frames, so the lock is put into the list here.
    fetch: async (input, init) => {
      const response = await fake.fetch(input, init);
      if (!String(input).endsWith("/devices")) return response;
      const answer = (await response.json()) as { body?: { deviceList?: unknown[] } };
      answer.body?.deviceList?.push(lock);
      return Response.json(answer, { status: response.status });
    },
    frames,
    others: [lock.deviceId],
    advance: (ms) => {
      time += ms;
    },
    setOnline: (id, online) => fake.setOnline(id, online),
    silentAboutOnline: firstGeneration,
    setBattery: (id, battery) => {
      fake.learn(id, { reported: { battery } });
      return battery;
    },
    cutList: null,
    report: (id, fields) => fake.learn(id, { listed: { ...fields }, reported: { ...fields } }),
    arrived: () => fake.uploads.map(({ deviceId, image, extra }) => ({ deviceId, image, extra })),
    commands: {
      picture: "uploadImage",
      allowed: "next",
      refused: [],
      arrived: () => fake.commands.length,
    },
  };
}

function pretendTvs(backend: Backend = pretendTv): PretendMaker {
  const tvs = new FakeTvs();
  return {
    backend,
    credentials: tvs.credentials,
    wrongCredentials: { pin: "pin-00000" },
    fetch: tvs.fetch,
    frames: tvs.frames,
    others: tvs.others,
    advance: (ms) => {
      tvs.time += ms;
    },
    setOnline: (id, on) => tvs.change(id, { on }),
    setBattery: (id, percent) => {
      tvs.change(id, { charge: percent / 100 });
      return percent;
    },
    cutList: () => {
      tvs.next = "/tvs/more";
    },
    report: (id, more) => tvs.change(id, { more }),
    arrived: () => tvs.arrived,
    commands: {
      picture: "art",
      allowed: "nextPicture",
      refused: ["volumeUp", "powerOff"],
      arrived: () => tvs.commands.length,
    },
  };
}

describe("the SwitchBot adapter", () => {
  for (const { name, run } of backendChecks(() => pretendSwitchBot())) it(name, run);
});

describe("the SwitchBot adapter with first-generation frames, as SwitchBot documents them", () => {
  const maker = () => pretendSwitchBot({ firstGeneration: true });
  for (const { name, run } of backendChecks(maker)) it(name, run);
});

it("S5: takes the ids of other devices out of SwitchBot's answers", async () => {
  const { backend, credentials, fetch, frames, report } = pretendSwitchBot();
  const connection = backend.connect(async () => credentials, fetch);
  report(frames[0], {
    hub: "0A1B2C9D0E1F",
    note: "via 0a:1b:2c:9d:0e:1f",
    share: `50%${frames[0]}`,
    link: "/x%2F0A1B2C9D0E1F/status",
    sha: "0a1b2c9d0e1f0a1b2c9d0e1f",
    album: "550e8400-e29b-41d4-a716-44665544000a",
    updated: "202701011230",
  });
  const { extra } = await connection.status(frames[0]);
  expect(Object.keys(extra)).toEqual(expect.arrayContaining(["sha", "album", "updated"]));
  for (const name of ["hub", "note", "share", "link"]) expect(extra).not.toHaveProperty(name);
});

describe("an adapter that works differently", () => {
  for (const { name, run } of backendChecks(() => pretendTvs())) it(name, run);
});

/** The pretend adapter with something wrong in it. */
const broken = (
  change: (connection: Connection, fetch: typeof globalThis.fetch) => Partial<Connection>,
): Backend => ({
  ...pretendTv,
  connect: (open, fetch) => {
    const connection = pretendTv.connect(open, fetch);
    return { ...connection, ...change(connection, fetch) };
  },
});
/** The same, with something wrong in how it asks the maker. */
const asking = (
  how: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch,
  more: Partial<Backend> = {},
): Backend => ({
  ...pretendTv,
  ...more,
  connect: (open, fetch) => pretendTv.connect(open, how(fetch)),
});
const rethrow =
  (change: (error: BackendError) => unknown) =>
  (error: BackendError): never => {
    throw change(error);
  };

const faults: [line: string, fault: string, Backend][] = [
  [
    "A1",
    "opens the credentials when it connects",
    {
      ...pretendTv,
      connect: (open, fetch) => {
        const early = open();
        return pretendTv.connect(() => early, fetch);
      },
    },
  ],
  [
    "A2",
    "asks for something that isn't in its reach",
    broken(({ status }, fetch) => ({
      status: async (id) => {
        await fetch("https://pretend-tv.invalid/radio", { method: "GET" }).catch(() => {});
        return status(id);
      },
    })),
  ],
  [
    "A2",
    "reaches devices without saying so",
    {
      ...pretendTv,
      reach: {
        ...pretendTv.reach,
        calls: [
          { method: "GET", path: /\/tvs.*/ },
          { method: "POST", path: /\/tvs.*/, body: () => true },
        ],
      },
    },
  ],
  [
    "A3",
    "tries again by itself",
    asking((fetch) => async (input, init) => {
      const answer = await fetch(input, init);
      return answer.status === 503 ? fetch(input, init) : answer;
    }),
  ],
  [
    "A4",
    "lets a call hang",
    asking((fetch) => (input, init) => {
      const { signal: _, ...rest } = init ?? {};
      return fetch(input, rest);
    }),
  ],
  [
    "A4",
    "waits too long",
    asking(
      (fetch) => (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(300_000) }),
    ),
  ],
  [
    "A5",
    "leaves a frame without a name",
    broken(({ listFrames }) => ({
      listFrames: async () => (await listFrames()).map((device) => ({ ...device, name: "" })),
    })),
  ],
  [
    "A5",
    "takes a part of the list for all of it",
    asking((fetch) => async (input, init) => {
      const answer = await fetch(input, init);
      return new Response((await answer.text()).replace('"/tvs/more"', "null"), answer);
    }),
  ],
  [
    "A5",
    "takes a list that it can't read for an empty one",
    broken(({ listFrames }) => ({ listFrames: () => listFrames().catch(() => []) })),
  ],
  [
    "A6",
    "says that every frame is online",
    broken(({ status }) => ({ status: async (id) => ({ ...(await status(id)), online: true }) })),
  ],
  [
    "A6",
    "gives the battery as a share of 1",
    broken(({ status }) => ({
      status: async (id) => {
        const answer = await status(id);
        return { ...answer, battery: answer.battery === null ? null : answer.battery / 100 };
      },
    })),
  ],
  [
    "A7",
    "keeps the maker's answer as the cause, which is logged",
    asking((fetch) => async (input, init) => {
      const answer = await fetch(input, init);
      if (!answer.ok) return answer;
      try {
        return Response.json(await answer.json());
      } catch (cause) {
        throw new TypeError("It can't be read.", { cause });
      }
    }),
  ],
  [
    "A7",
    "names a device in an error",
    broken(({ status }) => ({
      status: (id) =>
        status(id).catch(
          rethrow(
            ({ failure, reason }) =>
              new BackendError(failure, `${id} failed.`, reason ? { reason } : {}),
          ),
        ),
    })),
  ],
  [
    "A7",
    "names a device as it is written in a link",
    broken(({ status }) => ({
      status: (id) =>
        status(id).catch(
          rethrow(
            ({ failure, reason }) =>
              new BackendError(
                failure,
                `There is no ${encodeURIComponent(id)}.`,
                reason ? { reason } : {},
              ),
          ),
        ),
    })),
  ],
  [
    "A7",
    "repeats an answer that it can't read",
    {
      ...pretendTv,
      connect: (open, fetch) => {
        let said = "";
        const connection = pretendTv.connect(open, async (input, init) => {
          said = "";
          const answer = await fetch(input, init);
          said = answer.ok ? await answer.clone().text() : "";
          return answer;
        });
        return {
          ...connection,
          listFrames: () =>
            connection
              .listFrames()
              .catch(
                rethrow(
                  () => new BackendError("unknown", `It said: ${said}.`, { reason: "no_answer" }),
                ),
              ),
        };
      },
    },
  ],
  [
    "A8",
    "keeps new fields to itself",
    broken(({ status }) => ({ status: async (id) => ({ ...(await status(id)), extra: {} }) })),
  ],
  [
    "A9",
    "makes up a new key for every look",
    broken(({ status }) => ({
      status: async (id) => ({ ...(await status(id)), image_key: crypto.randomUUID() }),
    })),
  ],
  [
    "A9",
    "names a picture that isn't showing yet",
    asking((fetch) => async (input, init) => {
      const text = await (await fetch(input, init)).text();
      return new Response(text.replace('"shown":false', '"shown":true'));
    }),
  ],
  [
    "A9",
    "links to a picture that isn't showing yet",
    broken(({ status }) => ({
      status: async (id) => ({
        ...(await status(id)),
        image_url: "https://pretend-tv.invalid/new",
      }),
    })),
  ],
  [
    "A10",
    "takes its key from what was sent",
    broken(({ status, send }) => {
      let sent: string | null = null;
      return {
        send: async (id, image, extra) => {
          await send(id, image, extra);
          sent = image.value;
        },
        status: async (id) => {
          const answer = await status(id);
          return { ...answer, image_key: sent ?? answer.image_key };
        },
      };
    }),
  ],
  [
    "A11",
    "gives a key of its own for a frame that is off",
    broken(({ status }) => ({
      status: async (id) => {
        const answer = await status(id);
        return answer.online ? answer : { ...answer, image_key: "off" };
      },
    })),
  ],
  [
    "A12",
    "drops the sender's own fields",
    broken(({ send }) => ({ send: (id, image) => send(id, image, {}) })),
  ],
  [
    "A12",
    "sends a link as if it were a file",
    broken(({ send }) => ({
      send: (id, { value }, extra) => send(id, { kind: "base64", value }, extra),
    })),
  ],
  ["A12", "names the wrong field for the picture", { ...pretendTv, pictureFields: ["image"] }],
  ["A12", "doesn't say what it takes", { ...pretendTv, takes: [] }],
  ["A13", "refuses nothing", { ...pretendTv, refusal: () => null }],
  [
    "A13",
    "can make any call to a frame",
    {
      ...pretendTv,
      reach: {
        ...pretendTv.reach,
        calls: pretendTv.reach.calls.map((call) => ({ ...call, body: call.body && (() => true) })),
      } as Backend["reach"],
    },
  ],
  [
    "A14",
    "lets other errors through",
    broken(({ send }) => ({
      send: (...given) => send(...given).catch(rethrow(({ message }) => new Error(message))),
    })),
  ],
  [
    "A14",
    "doesn't say that the credentials were refused",
    broken(({ listFrames }) => ({
      listFrames: () =>
        listFrames().catch(
          rethrow(({ message }) => new BackendError("permanent", message, { reason: "refused" })),
        ),
    })),
  ],
  [
    "A14",
    "takes the relay's own error for the maker's",
    {
      ...pretendTv,
      connect: (open, fetch) =>
        pretendTv.connect(
          () =>
            open().catch(() => {
              throw new BackendError("unknown", "The TV didn't answer.", { reason: "no_answer" });
            }),
          fetch,
        ),
    },
  ],
  [
    "A15",
    "takes an error 500 in JSON for a refusal",
    asking((fetch) => async (input, init) => {
      const answer = await fetch(input, init);
      const text = await answer.text();
      const isRefusal = answer.status === 500 && text.startsWith("{");
      return new Response(text, { status: isRefusal ? 400 : answer.status });
    }),
  ],
  [
    "A15",
    "wants to try again when the answer was lost",
    broken(({ send }) => ({
      send: (...given) =>
        send(...given).catch(
          rethrow(({ message }) => new BackendError("retry", message, { reason: "offline" })),
        ),
    })),
  ],
  [
    "A16",
    "says what is wrong in code",
    broken(({ status }) => ({
      status: (id) =>
        status(id).catch(
          rethrow(
            ({ failure, reason }) => new BackendError(failure, "ERR_17", reason ? { reason } : {}),
          ),
        ),
    })),
  ],
  [
    "A17",
    "decides before the frame can have drawn",
    { ...pretendTv, traits: { ...pretendTv.traits, confirmMs: 1_000 } },
  ],
];

describe("an adapter that", () => {
  // Cloudflare's runtime allows 10,000 timers at once, and all these checks together start more.
  beforeEach(() => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each(faults)("breaks %s, because it %s, fails that check", async (line, _, backend) => {
    const failed: string[] = [];
    for (const { name, run } of backendChecks(() => pretendTvs(backend))) {
      await run().catch(() => failed.push(name.split(":")[0] ?? ""));
    }
    expect(failed).toContain(line);
  });
});

it("every line of ADAPTERS.md has a check and a fault that it catches", () => {
  const lines = [...adapters.matchAll(/\*\*(A\d+)\.\*\*/g)].map(([, line]) => line);
  const checked = backendChecks(() => pretendTvs()).map(({ name }) => name.split(":")[0]);
  expect(lines.length).toBeGreaterThan(0);
  expect([...new Set(checked)]).toEqual(lines);
  expect([...new Set(faults.map(([line]) => line))]).toEqual(lines);
});
