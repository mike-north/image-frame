import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PICTURE_FIELDS, SAMSUNG_REACH, samsung } from "../../src/backends/samsung/index.ts";
import { fenced } from "../../src/fence.ts";
import { type OpenRelay, openRelay } from "../../src/node/open.ts";
import { SamsungHome, type SamsungOptions } from "../../src/node/samsung/home.ts";
import { LATEST_URL } from "../../src/version.ts";
import { backendChecks, type PretendMaker } from "../backend.checks.ts";
import { sealFor } from "../seal.ts";
import { createCertificate } from "./certificate.ts";
import { type FakeTv, startTv } from "./fake-tv.ts";
import { tempFolder } from "./temp.ts";

const JPEG = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(300_000, 7)]);
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(50, 1)]);
const base64 = (file: Buffer) => ({ kind: "base64" as const, value: file.toString("base64") });

const times = {
  connectMs: 2000,
  answerMs: 150,
  allowMs: 500,
  storeMs: 300,
  beforeTransferMs: 1,
};
const isAtHome = (address: string) => address === "127.0.0.1";

/** The adapter, the fence and the home side, as a relay puts them together. */
function connectTo(tv: FakeTv, options: Partial<SamsungOptions> & { address?: string } = {}) {
  const kept = new Map<string, string>();
  const secrets = {
    get: async (name: string) => kept.get(name) ?? null,
    set: async (name: string, value: string) => void kept.set(name, value),
  };
  const start = () => {
    const home = new SamsungHome({ secrets, times, ports: tv.ports, isAtHome, ...options });
    const elsewhere = vi.fn(async () => new Response("elsewhere"));
    const open = async () => ({ address: options.address ?? "127.0.0.1" });
    const isFrame = (id: string) => id === tv.id;
    const connection = samsung().connect(
      open,
      fenced(SAMSUNG_REACH, isFrame, home.over(elsewhere)),
    );
    /** As the relay does during the setup. */
    const pair = async () => {
      await connection.pair?.();
      return connection.listFrames();
    };
    return { ...connection, pair, elsewhere, home };
  };
  return { ...start(), kept, restart: start };
}

describe.each([
  ["2021", "2.03", false],
  ["2022", "4.3.4.0", true],
  ["an updated 2022", "6.0", true],
])("a made-up TV like %s", (_, version, secured) => {
  it("S8: shows the exact file, without a mat", async () => {
    const tv = await startTv({ version, secured });
    const relay = connectTo(tv);
    expect(await relay.pair()).toMatchObject([
      { device_id: tv.id, name: "Made-up Frame", model: "Samsung The Frame QE55LS03" },
    ]);
    const before = await relay.status(tv.id);
    expect(before).toMatchObject({ online: true, battery: null, image_url: null });
    for (const [file, type] of [
      [JPEG, "jpg"],
      [PNG, "png"],
    ] as const) {
      await relay.send(tv.id, base64(file), {});
      expect(tv.pictures.get(tv.selected)?.equals(file)).toBe(true);
      expect(tv.asks("send_image").at(-1)).toMatchObject({
        file_type: type,
        file_size: file.length,
        matte_id: "none",
        portrait_matte_id: "none",
      });
    }
    expect((await relay.status(tv.id)).image_key).not.toBe(before.image_key);
  });
});

describe("letting the relay in", () => {
  it("asks once, and keeps the token for the next start", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    await relay.pair();
    const again = relay.restart();
    await again.listFrames();
    await again.status(tv.id);
    expect(tv.asked).toBe(1);
  });

  it("says what to do when nobody chooses Allow, and keeps nothing", async () => {
    const tv = await startTv({ allows: false });
    const relay = connectTo(tv);
    await expect(relay.pair()).rejects.toThrow("Nobody chose Allow");
    expect(relay.kept.size).toBe(0);
  });

  it("asks again when the TV has forgotten the token", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    tv.tokens.clear();
    await expect(relay.status(tv.id)).rejects.toThrow("new setup link");
    expect(tv.asked).toBe(1);
    await relay.pair();
    expect(tv.asked).toBe(2);
    expect(await relay.status(tv.id)).toMatchObject({ online: true });
  });

  it("asks only during the setup, and never takes another device for the TV later", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await expect(relay.listFrames()).rejects.toThrow("new setup link");
    expect(tv.asked).toBe(0);
    await relay.pair();
    const kept = [...relay.kept];
    await tv.stop();
    // It says that it is the same TV, and would let anyone in.
    tv.certificate = createCertificate();
    await tv.start();
    await relay.listFrames();
    await expect(relay.status(tv.id)).rejects.toThrow("new setup link");
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toThrow("new setup link");
    expect(tv.asked).toBe(1);
    expect([...relay.kept]).toEqual(kept);
    expect(tv.pictures.size).toBe(0);
  });

  it("S4: never gives the token to a device with another certificate", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    await tv.stop();
    tv.certificate = createCertificate();
    tv.tokensSeen.length = 0;
    await tv.start();
    await expect(relay.status(tv.id)).rejects.toThrow("new setup link");
    expect(tv.tokensSeen).toEqual([]);
  });

  it("refuses what isn't a Frame TV, a TV from before 2021, and addresses outside the home", async () => {
    const other = await startTv({ isFrame: false });
    await expect(connectTo(other).pair()).rejects.toThrow("isn't a Samsung Frame TV");
    const old = await startTv({ version: "0.97" });
    await expect(connectTo(old).pair()).rejects.toThrow("too old");
    const tv = await startTv();
    for (const address of ["8.8.8.8", "127.0.0.1", "tv.example", "192.168.1.5/x", "", "::1", "é"]) {
      const { home } = connectTo(tv);
      const strict = new SamsungHome({ secrets: { get: async () => null, set: async () => {} } });
      expect(home).not.toBe(strict);
      const adapter = samsung().connect(async () => ({ address }), strict.over(fetch));
      await expect(adapter.listFrames(), address).rejects.toThrow("home network");
    }
  });
});

describe("keeping a TV to art", () => {
  it("S1: asks a TV only about art, and sends nothing on the channel for remote controls", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    await relay.status(tv.id);
    await relay.send(tv.id, base64(JPEG), { request: "delete_image_list", brightness: 3 });
    expect(new Set(tv.requests.map(({ request }) => request))).toEqual(
      new Set([
        "api_version",
        "get_artmode_status",
        "get_current_artwork",
        "send_image",
        "select_image",
      ]),
    );
    expect(tv.remoteMessages).toEqual([]);
    expect(tv.asks("send_image")[0]).toMatchObject({ brightness: 3 });
  });

  it("S1: passes on no command, and stops every other call", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    for (const command of ["next", "KEY_POWER", "set_artmode_status", "delete_image_list"]) {
      expect(samsung().refusal(command)).toMatch(/nothing but pictures/);
      await expect(relay.command(tv.id, command, "default")).rejects.toThrow("but pictures");
    }
    const send = vi.fn(async () => new Response("{}"));
    const call = fenced(SAMSUNG_REACH, (id) => id === tv.id, send);
    const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });
    const picture = `https://samsung-tv.invalid/tvs/${encodeURIComponent(tv.id)}/picture`;
    for (const [address, init] of [
      [picture, post({ extra: {} })],
      [picture, post({ image_base64: "a", image_url: "b", extra: {} })],
      [picture, post({ image_base64: "a", extra: {}, more: 1 })],
      [picture, post({ image_base64: "a" })],
      ["https://samsung-tv.invalid/tvs/other/picture", post({ image_base64: "a", extra: {} })],
      ["https://samsung-tv.invalid/tvs/other/status", { method: "GET" }],
      ["http://192.168.1.20:8001/api/v2/", { method: "GET" }],
    ] as const) {
      await expect(call(address, init), address).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("S5: gives out nothing that tells which TV it is, or where", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    const [listed] = await relay.pair();
    const { extra } = await relay.status(tv.id);
    expect(listed?.extra).toMatchObject({ resolution: "3840x2160" });
    expect(extra).toMatchObject({ art_mode: "on" });
    const shown = JSON.stringify([listed?.extra, extra]);
    for (const secret of [tv.id, "127.0.0.1", "00:00:5e", ...tv.tokens]) {
      expect(shown).not.toContain(secret);
    }
  });

  it("leaves every other address to the usual way", async () => {
    const tv = await startTv();
    const { home, elsewhere } = connectTo(tv);
    const answer = await home.over(elsewhere)("https://api.switch-bot.com/v1.1/devices");
    expect(await answer.text()).toBe("elsewhere");
  });
});

describe("not disturbing anyone", () => {
  it.each([
    ["someone is watching", { artMode: "off" as const }, "isn't in Art Mode"],
    ["it is off", { standby: true }, "is off"],
  ])("sends nothing while %s", async (_, state, message) => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    Object.assign(tv, state);
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toMatchObject({
      failure: "retry",
      message: expect.stringContaining(message),
    });
    expect(tv.pictures.size).toBe(0);
  });

  it("knows that a TV from 2025 says it is on standby while it shows art", async () => {
    const tv = await startTv({ model: "25_MADEUP_FTV", standby: true });
    const relay = connectTo(tv);
    await relay.pair();
    expect(await relay.status(tv.id)).toMatchObject({ online: true });
    await relay.send(tv.id, base64(JPEG), {});
    expect(tv.pictures.size).toBe(1);
    tv.artMode = "off";
    expect(await relay.status(tv.id)).toMatchObject({ online: false });
  });

  it("doesn't take the screen when someone begins to watch, and stores the file only once", async () => {
    const tv = await startTv({ nextStores: ["watching"] });
    const relay = connectTo(tv);
    await relay.pair();
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toThrow("isn't in Art Mode");
    expect(tv.asks("select_image")).toEqual([]);
    tv.artMode = "on";
    await relay.send(tv.id, base64(JPEG), {});
    expect(tv.pictures.size).toBe(1);
    expect(tv.pictures.has(tv.selected)).toBe(true);
  });
});

describe("when something goes wrong", () => {
  it("doesn't read an endless answer", async () => {
    const tv = await startTv();
    tv.model = "x".repeat(200_000);
    await expect(connectTo(tv).pair()).rejects.toThrow("can't be reached");
  });

  it("S11: says that it doesn't know when the TV doesn't confirm", async () => {
    const tv = await startTv({ nextStores: ["silent"] });
    const relay = connectTo(tv);
    await relay.pair();
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toMatchObject({ failure: "unknown" });
  });

  it.each(["full", "full-after"] as const)("says so when the TV is %s", async (store) => {
    const tv = await startTv({ nextStores: [store] });
    const relay = connectTo(tv);
    await relay.pair();
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toMatchObject({
      failure: "permanent",
      message: expect.stringContaining("no room"),
    });
  });

  it("stores a picture again that was deleted on the TV", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    await relay.send(tv.id, base64(JPEG), {});
    tv.pictures.clear();
    await relay.send(tv.id, base64(JPEG), {});
    expect(tv.pictures.size).toBe(1);
  });

  it("says that the art channel is silent", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    tv.artAnswers = false;
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toMatchObject({
      failure: "retry",
      message: expect.stringContaining("doesn't answer"),
    });
  });

  it("says nothing about the picture of a TV that is off, so that no second try is made", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    await relay.send(tv.id, base64(JPEG), {});
    await tv.stop();
    expect(await relay.status(tv.id)).toMatchObject({ online: false, image_key: null });
    // Left out of the list, its waiting picture would count as failed.
    await expect(relay.listFrames()).rejects.toMatchObject({ failure: "retry" });
  });

  it("S12: takes no answer about the picture for an answer", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    tv.reported = { content_id: undefined };
    await expect(relay.status(tv.id)).rejects.toMatchObject({ reason: "no_answer" });
  });

  it("works again after a TV went silent in the middle of connecting", async () => {
    const tv = await startTv();
    const relay = connectTo(tv, { times: { ...times, connectMs: 200 } });
    await relay.pair();
    const { channel } = tv.ports;
    tv.silent = true;
    await relay.status(tv.id).catch(() => {});
    tv.silent = false;
    expect(tv.ports.channel).toBe(channel);
    expect(await relay.status(tv.id)).toMatchObject({ online: true });
  });

  it("asks nothing and keeps nothing once the setup was given up", async () => {
    const tv = await startTv();
    const { home, kept } = connectTo(tv);
    const address = "https://samsung-tv.invalid/tvs";
    const init = {
      method: "POST",
      headers: { "tv-addresses": "127.0.0.1" },
      signal: AbortSignal.abort(),
    };
    await home
      .over(fetch)(address, init)
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([tv.asked, kept.size]).toEqual([0, 0]);
  });

  it("sends nothing to another TV that has taken over the address", async () => {
    const tv = await startTv();
    const relay = connectTo(tv);
    await relay.pair();
    await tv.stop();
    const other = await startTv({ ports: tv.ports });
    await expect(relay.send(tv.id, base64(JPEG), {})).rejects.toThrow("can't be reached");
    expect([other.tokensSeen, other.requests]).toEqual([[], []]);
  });
});

/** A server on this computer that stands for one on the internet. */
async function servePicture(body: Buffer) {
  const certificate = createCertificate();
  const server = createServer(certificate, (_, response) => response.end(body));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  return { port, ca: certificate.cert, mayConnect: () => true };
}

describe("what every adapter must do", () => {
  const make = async (): Promise<PretendMaker> => {
    const tv = await startTv({ selected: "SAM-F0001" });
    const { home, pair } = connectTo(tv);
    await pair();
    return {
      backend: samsung(),
      credentials: { address: "127.0.0.1" },
      wrongCredentials: null,
      fetch: home.over(fetch),
      frames: [tv.id],
      others: [],
      advance: () => {},
      setOnline: (_, online) => {
        tv.standby = !online;
      },
      setBattery: null,
      cutList: null,
      report: (_, fields) => {
        tv.reported = { ...fields };
      },
      arrived: () =>
        tv.asks("send_image").map((request, index) => {
          const { matte_id, portrait_matte_id, image_date, ...rest } = request;
          const known: readonly string[] = PICTURE_FIELDS;
          const extra = Object.fromEntries(
            Object.entries(rest).filter(([name]) => !known.includes(name)),
          );
          const image = [...tv.pictures.values()][index]?.toString("base64") ?? "";
          return { deviceId: tv.id, image, extra };
        }),
      showsAtOnce: true,
      commands: {
        picture: "send_image",
        allowed: null,
        refused: ["KEY_POWER", "set_artmode_status", "select_image"],
        arrived: () => tv.remoteMessages.length,
      },
    };
  };
  for (const { name, run } of backendChecks(make)) it(name, run);
});

// ---- The whole relay

async function setUp({ relay }: OpenRelay, address: string) {
  const { url } = await relay.createSetupLink("http://localhost");
  const secret = url.split("/").at(-1) ?? "";
  const form = (await relay.setupForms(secret))?.find(({ id }) => id === "samsung");
  const sealed = await sealFor(form?.publicKey ?? "", "samsung", JSON.stringify({ address }));
  return relay.setUp(secret, "samsung", sealed);
}

it("works through the whole relay over REST, and S4: keeps the TV's token sealed", async () => {
  const realFetch = globalThis.fetch;
  const wait = setTimeout;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
    input === LATEST_URL ? new Response(null, { status: 503 }) : realFetch(input, init),
  );
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const tv = await startTv();
  const links = await servePicture(PNG);
  let inVault = "";
  const opened = openRelay({
    links,
    folder: tempFolder(),
    upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
    runsAs: "npx",
    // As on a computer with a place for secrets.
    vault: {
      put: async (_, privateKey) => {
        inVault = privateKey;
        return "in the vault";
      },
      get: async () => inVault,
    },
    samsungTvs: { ports: tv.ports, isAtHome, times: { beforeTransferMs: 0 } },
  });
  onTestFinished(() => opened.close());
  const settling = setUp(opened, "127.0.0.1");
  expect(await settling).toEqual({ ok: true, frames: 1 });

  const [token = ""] = tv.tokens;
  const rows = opened.sql.exec("SELECT * FROM secrets").toArray();
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(token);

  const key = await opened.relay.addApiKey("test", "everything");
  const call = async (path: string, body?: object) => {
    const response = await opened.relay.handleApi(
      new Request(`http://localhost/api/v1${path}`, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${key}` },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return response?.json() as Promise<Record<string, unknown>>;
  };
  const until = async (done: () => Promise<boolean>) => {
    for (let steps = 0; !(await done()); steps++) {
      if (steps > 400) throw new Error("It never happened.");
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((resolve) => wait(resolve, 5));
    }
  };
  const first = async () =>
    ((await call("/frames")) as { frames: Record<string, unknown>[] }).frames[0];
  await until(async () => (await first())?.online === true);
  expect(await first()).toMatchObject({ frame_id: "made-up-frame", battery: null });

  const show = async (picture: object) => {
    const sent = await call("/frames/made-up-frame/pictures", picture);
    await until(async () => (await call(`/tasks/${sent.task_id}`)).finished === true);
    return call(`/tasks/${sent.task_id}`);
  };
  const image_base64 = JPEG.toString("base64");
  // The same picture twice is two pictures, and S8: a link is opened only for the TV, when it is sent.
  for (const [picture, file] of [
    [{ image_base64 }, JPEG],
    [{ image_base64 }, JPEG],
    [{ image_url: "https://localhost/a.png" }, PNG],
  ] as const) {
    expect(await show({ ...picture, reference: "a picture" })).toMatchObject({
      state: "probably_showing",
      reference: "a picture",
    });
    expect(tv.pictures.get(tv.selected)?.equals(file)).toBe(true);
  }
  expect(tv.pictures.size).toBe(3);
  expect(tv.asked).toBe(1);
});
