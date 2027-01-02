import { expect, it, vi } from "vitest";
import { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import { SWITCHBOT_TRAITS, switchbot } from "../src/backends/switchbot/index.ts";
import type { Sql } from "../src/host.ts";
import { Relay } from "../src/relay.ts";
import { between, pick, type Random, randomFrom, type Seeds } from "./random.cases.ts";
import { sealFor } from "./seal.ts";

/*
 * Throws broken pictures and odd requests at a relay with one made-up frame. Whatever comes, the relay
 * says what is wrong with it, passes on nothing but what it accepted, and goes on working. Everything odd
 * comes from the seed.
 */

const ORIGIN = "https://relay.example";
const INPUTS = 25;
const MAX_BYTES = SWITCHBOT_TRAITS.maxFileBytes;
/** An answer may repeat what it was asked, but must not grow far beyond that. */
const LONGEST_ANSWER = 50_000;

// ---- What is odd

/** One of these, each as likely as the others. */
export const oneOf = <T>(random: Random, things: readonly T[]): T =>
  things[Math.floor(random() * things.length)] as T;

const ODD_TEXTS = [
  "",
  " ",
  "\0",
  "a\0b",
  "\ud800",
  "\u202e\u0000\uffff",
  "🖼️".repeat(40),
  "é".repeat(201),
  "x".repeat(100_001),
  "__proto__",
  "constructor",
  "toString",
  "'; DROP TABLE tasks; --",
  "%",
  "%00",
  "%2e%2e%2f",
  "../../owner",
  "hall ",
  "HALL",
  "null",
  "9999-12-31T23:59:59-23:59",
  "2999-02-30T00:00:00Z",
];
/** As they stand in JSON, because JavaScript can't write some of them. */
const ODD_NUMBERS = [
  "0",
  "-0",
  "-1",
  "1.5",
  "1e308",
  "1e999",
  "-1e999",
  "9007199254740993",
  "1e-400",
];

const nested = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;

/** A value as JSON. */
function oddValue(random: Random): string {
  switch (pick(random, { text: 6, number: 4, plain: 3, list: 1, nested: 2, object: 2 })) {
    case "text":
      return JSON.stringify(oneOf(random, ODD_TEXTS));
    case "number":
      return oneOf(random, ODD_NUMBERS);
    case "plain":
      return oneOf(random, ["null", "true", "false", "[]", "{}"]);
    case "list":
      return `[${Array.from({ length: between(random, 1, 2000) }, () => "1").join()}]`;
    case "nested": {
      const value = nested(oneOf(random, [10, 900, 1100, 5000, 100_000]));
      return random() < 0.5 ? value : `{"a":${value}}`;
    }
    case "object":
      return `{${JSON.stringify(oneOf(random, ODD_TEXTS))}:${oddValue(random)}}`;
  }
}

/** The fields of an object in JSON, where the same name can stand twice. */
type Fields = [name: string, json: string][];
const toJson = (fields: Fields) =>
  `{${fields.map(([name, json]) => `${JSON.stringify(name)}:${json}`).join()}}`;

/** Makes something wrong with fields that were fine. */
function spoiled(random: Random, fields: Fields): Fields {
  const at = Math.floor(random() * fields.length);
  const [name = "x"] = fields[at] ?? [];
  const odd: Fields[number] = [name, oddValue(random)];
  switch (pick(random, { change: 5, repeat: 2, drop: 1, add: 1 })) {
    case "change":
      return fields.with(at, odd);
    case "repeat":
      return random() < 0.5 ? [...fields, odd] : [odd, ...fields];
    case "drop":
      return fields.toSpliced(at, 1);
    case "add":
      return [...fields, [oneOf(random, ODD_TEXTS), oddValue(random)]];
  }
}

/** Cuts a text off, or puts something else in the middle of it. */
export function damaged(random: Random, text: string): string {
  const at = Math.floor(random() * text.length);
  if (random() < 0.5) return text.slice(0, at);
  return (
    text.slice(0, at) + oneOf(random, ["\0", '"', "}", ",", "\\", "\uffff"]) + text.slice(at + 1)
  );
}

// ---- Pictures

const STARTS = { jpeg: "/9j/", png: "iVBORw0KGgo" } as const;

const someBase64 = (random: Random, length: number) =>
  Array.from({ length }, () => oneOf(random, [..."ABCDwxyz0189+/"])).join("");

interface GivenPicture {
  what: string;
  base64: string;
  status: 202 | 400 | 413;
}

/** What is said of a picture here is what the relay promises: it looks at the start and the size, and no further. */
export function somePicture(random: Random): GivenPicture {
  const type = oneOf(random, ["jpeg", "png"] as const);
  const start = STARTS[type];
  const whole = start + someBase64(random, between(random, 1, 400));
  const what = pick(random, { whole: 2, cut: 3, mislabelled: 3, other: 3, large: 1 });
  switch (what) {
    case "whole":
      return { what, base64: whole, status: 202 };
    case "cut": {
      const base64 = whole.slice(0, between(random, 0, start.length + 20));
      return { what, base64, status: base64.length < start.length ? 400 : 202 };
    }
    case "mislabelled": {
      const label = oneOf(random, [
        "data:image/png;base64,",
        "data:image/jpeg;base64,",
        "data:image/gif;base64,",
        "data:text/html;base64,",
        "DATA:image/png;base64,",
        "data:image/png,",
        "data:image/png;base64,data:image/png;base64,",
      ]);
      // Either of the two labels is fine for either kind, because the relay passes the file on as it is.
      const fine = /^data:image\/(png|jpeg);base64,$/.test(label);
      return { what, base64: label + whole, status: fine ? 202 : 400 };
    }
    case "other": {
      const file = oneOf(random, ["GIF89a", "RIFF0000WEBP", "<html>", "%PDF-1.7", "\0\0\0\0"]);
      return { what, base64: btoa(file) + someBase64(random, 40), status: 400 };
    }
    case "large": {
      // A few characters over the limit are let through, because the exact size isn't known yet.
      const over = random() < 0.5;
      const size = Math.ceil((MAX_BYTES * 4) / 3) + (over ? between(random, 8, 4_000_000) : -8);
      return { what, base64: start + "A".repeat(size - start.length), status: over ? 413 : 202 };
    }
  }
}

// ---- A relay to throw them at

interface Asked {
  method: string;
  path: string;
  body?: string;
}

const short = (text: string) =>
  text.length > 300 ? `${text.slice(0, 300)}… (${text.length} characters)` : text;

class Target {
  readonly fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name: "Hall", imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  readonly #sql: Sql;
  readonly #relay: Relay;
  #key = "";

  constructor(sql: Sql) {
    this.#sql = sql;
    const backend = switchbot();
    this.#relay = new Relay({
      sql,
      // Nothing is sent before the test says so.
      wakeAt: () => {},
      background: (work) => void work.catch((error) => console.error("In the background", error)),
      backends: new Map([[backend.id, backend]]),
      fetch: this.fake.fetch,
      openLink: null,
      upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
      lookUpVersions: false,
    });
  }

  async connect(): Promise<void> {
    const secret = (await this.#relay.createSetupLink(ORIGIN)).url.split("/").at(-1) ?? "";
    const [form] = (await this.#relay.setupForms(secret)) ?? [];
    const values = JSON.stringify({ token: this.fake.token, secret: this.fake.secret });
    const sealed = await sealFor(form?.publicKey ?? "", "switchbot", values);
    expect(await this.#relay.setUp(secret, "switchbot", sealed)).toEqual({ ok: true, frames: 1 });
    this.#key = await this.#relay.addApiKey("test", "everything");
    await this.rest({ method: "GET", path: "frames" });
  }

  /** As if the frame had rested, and as if what was sent to it were long over. */
  beReady(): void {
    this.#sql.exec("UPDATE frames SET rested_from = 1");
    this.#sql.exec("UPDATE tasks SET state = 'unconfirmed', ended_at = 1 WHERE state = 'sent'");
  }

  /** Sends what waits. */
  send = () => this.#relay.alarm();

  async rest({ method, path, body }: Asked) {
    const headers = { Authorization: `Bearer ${this.#key}` };
    const url = `${ORIGIN}/api/v1/${path}`;
    const request = new Request(url, { method, headers, ...(body !== undefined && { body }) });
    const answer = await this.#relay.handleApi(request);
    if (!answer) throw new Error("The key was refused.");
    return { status: answer.status, text: await answer.text() };
  }

  async mcp(body: string) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    const request = new Request(`${ORIGIN}/mcp`, { method: "POST", headers, body });
    const answer = await this.#relay.handleMcp(request);
    return { status: answer.status, text: await answer.text() };
  }
}

type Check = (target: Target) => Promise<void>;
interface Input {
  /** For people, when it fails. */
  what: string;
  check: Check;
}

const PICTURES = { method: "POST", path: "frames/hall/pictures" };

/** An error says what is wrong in the relay's own words. Only the maker's refusal is above 499. */
function checkAnswer({ status, text }: { status: number; text: string }, asked: string): void {
  expect(text.length).toBeLessThan(LONGEST_ANSWER + 2 * asked.length);
  const answer = JSON.parse(text);
  if (status < 400) return;
  expect(answer).toEqual({
    error: {
      code: expect.any(String),
      message: expect.any(String),
      next_step: expect.any(String),
    },
  });
  if (status >= 500) expect([status, answer.error.code]).toEqual([502, "backend_failed"]);
}

function pictureInput(random: Random): Input {
  const { what, base64, status } = somePicture(random);
  const extra: Record<string, unknown> =
    random() < 0.3 ? { toString: 1, constructor: [null, 1e300, "é\0\ud800"] } : {};
  const reference = `picture ${between(random, 1, 1000)}`;
  const body = JSON.stringify({ image_base64: base64, maker_fields: extra, reference });
  return {
    what: `a picture (${what}): ${short(base64)}`,
    check: async (target) => {
      target.beReady();
      const before = target.fake.uploads.length;
      const answer = await target.rest({ ...PICTURES, body });
      checkAnswer(answer, body);
      expect(answer.status).toBe(status);
      await target.send();
      const sent = target.fake.uploads.slice(before);
      if (status !== 202) return expect(sent).toEqual([]);
      // Compared by itself first, because a difference in a large one takes long to print.
      expect(sent[0]?.image === base64).toBe(true);
      expect(sent.map(({ extra }) => extra)).toEqual([extra]);
    },
  };
}

const text = (value: string) => JSON.stringify(value);
const fine = {
  picture: (): Fields => [
    ["image_url", text("https://art.example/a.png")],
    ["reference", text("x")],
    ["request_id", text("r")],
    ["send_before", text("2999-01-01T00:00:00Z")],
    ["maker_fields", '{"a":1}'],
  ],
  details: (): Fields => [
    ["room", text("Dining room")],
    ["width", "1200"],
    ["height", "1600"],
  ],
  command: (): Fields => [
    ["command", text("next")],
    ["parameter", '"default"'],
  ],
};

function someBody(random: Random, fields: Fields): string {
  const body = toJson(spoiled(random, fields));
  return random() < 0.15 ? damaged(random, body) : random() < 0.1 ? oddValue(random) : body;
}

function restInput(random: Random): Input {
  const id = random() < 0.8 ? "hall" : encodeURIComponent(oneOf(random, ODD_TEXTS).toWellFormed());
  const asked = ((): Asked => {
    switch (pick(random, { picture: 5, details: 3, command: 3, task: 2, address: 2 })) {
      case "picture":
        return { ...PICTURES, body: someBody(random, fine.picture()) };
      case "details":
        return { method: "PATCH", path: `frames/${id}`, body: someBody(random, fine.details()) };
      case "command": {
        const body = someBody(random, fine.command());
        return { method: "POST", path: `frames/${id}/commands`, body };
      }
      case "task": {
        const wait = encodeURIComponent(oneOf(random, [...ODD_NUMBERS, "abc", "", "0x10"]));
        const method = oneOf(random, ["GET", "DELETE"]);
        return { method, path: `tasks/${id}?wait=${wait}&wait=-1` };
      }
      case "address": {
        const odd = oneOf(random, [
          "",
          "/",
          "%ff",
          "%",
          "frames//pictures",
          "tasks/%2f",
          "?a=%",
          "\\",
        ]);
        return { method: oneOf(random, ["GET", "POST", "PUT", "OPTIONS"]), path: odd };
      }
    }
  })();
  return {
    what: `${asked.method} ${short(asked.path)} ${short(asked.body ?? "")}`,
    check: async (target) => {
      target.beReady();
      const given = asked.path + (asked.body ?? "");
      checkAnswer(await target.rest(asked), given);
      await target.send();
    },
  };
}

function mcpInput(random: Random): Input {
  const [name, fields] = oneOf<[string, Fields]>(random, [
    ["send_picture", [["frame_id", text("hall")], ...fine.picture()]],
    ["send_command", [["frame_id", text("hall")], ...fine.command()]],
    ["describe_frame", [["frame_id", text("hall")], ...fine.details()]],
    ["wait_for_task", [["task_id", text("none")]]],
    ["get_current_picture", [["frame_id", text("hall")]]],
  ]);
  const call: Fields = [
    ["jsonrpc", '"2.0"'],
    ["id", "1"],
    ["method", '"tools/call"'],
    [
      "params",
      toJson([
        ["name", text(name)],
        ["arguments", someBody(random, fields)],
      ]),
    ],
  ];
  const body = random() < 0.2 ? someBody(random, call) : toJson(call);
  return {
    what: `MCP ${short(body)}`,
    check: async (target) => {
      target.beReady();
      const { status, text } = await target.mcp(body);
      expect(status).toBeLessThan(500);
      expect(text).not.toContain("(internal)");
      expect(text.length).toBeLessThan(LONGEST_ANSWER + 4 * body.length);
      await target.send();
    },
  };
}

const someInput = (random: Random): Input =>
  ({ picture: pictureInput, rest: restInput, mcp: mcpInput })[
    pick(random, { picture: 3, rest: 5, mcp: 3 })
  ](random);

/** After everything odd, a good picture still gets through. */
const good: Input = {
  what: "a good picture, after all that",
  check: async (target) => {
    target.beReady();
    const body = JSON.stringify({ image_base64: `${STARTS.png}GOOD`, request_id: "good" });
    expect((await target.rest({ ...PICTURES, body })).status).toBe(202);
    await target.send();
    expect(target.fake.uploads.at(-1)?.image).toBe(`${STARTS.png}GOOD`);
    expect((await target.rest({ method: "GET", path: "frames/hall" })).status).toBe(200);
  },
};

/** Gives a run a fresh database. */
export type WithSql = (run: (sql: Sql) => Promise<void>) => Promise<void>;

export const again = (seed: number) => `Run it again with: SEED=${seed} pnpm test:broken`;

export function brokenCases(name: string, { first, runs }: Seeds, withSql: WithSql): void {
  it(`answers broken pictures and odd requests on ${name}, and goes on`, async () => {
    for (let seed = first; seed < first + runs; seed++) {
      const random = randomFrom(seed);
      const inputs = [...Array.from({ length: INPUTS }, () => someInput(random)), good];
      await withSql(async (sql) => {
        // What the relay didn't foresee, it logs.
        const complaints = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const target = new Target(sql);
        await target.connect();
        for (const { what, check } of inputs) {
          try {
            await check(target);
            expect(complaints.mock.calls.map((each) => each.map(String).join(" "))).toEqual([]);
          } catch (error) {
            expect.fail(`${(error as Error).message}\nIt was ${what}\n${again(seed)}`);
          }
        }
        vi.restoreAllMocks();
      });
    }
  }, 3_600_000);
}
