import { describe, expect, it } from "vitest";
import { type Checkup, findings, type Place } from "../src/checkup.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2027-01-01T12:00:00Z");
const before = (ms: number) => new Date(NOW - ms).toISOString();

const MAKER: Checkup["makers"][number] = {
  id: "m",
  title: "Maker",
  frames: 1,
  trouble: null,
  calls_per_day: 1000,
  calls_free_at: null,
};
const HALL: Checkup["frames"][number] = {
  name: "Hall",
  maker: "m",
  online: true,
  offline_since: null,
  offline_is_normal: false,
  checks_failing_since: null,
  checked_at: before(3 * HOUR),
  battery: 80,
  needs_update: false,
  next_send_at: before(0),
  last_changed_at: null,
  task: null,
};
const FINE: Checkup = {
  now: NOW,
  version: { version: "1.0.0", latest_version: "1.0.0" },
  advice: null,
  has_problem: false,
  makers: [MAKER],
  frames: [HALL],
  mcp_used_at: NOW - 2 * HOUR,
  keys: [],
};
const WEB: Place = { connect: "CONNECT.", addApp: "ADD AN APP.", apps: ["Claude"] };

const check = (change: Partial<Checkup>, place = WEB) => findings({ ...FINE, ...change }, place);
const frame = (change: Partial<typeof HALL>, rest: Partial<Checkup> = {}) =>
  check({ frames: [{ ...HALL, ...change }], ...rest });
const maker = (change: Partial<typeof MAKER>) => check({ makers: [{ ...MAKER, ...change }] });
/** The first thing that isn't simply fine, as "kind: title. text". */
const first = ([top]: ReturnType<typeof findings>) => `${top?.kind}: ${top?.title}. ${top?.text}`;

describe("the check-up", () => {
  it("finds nothing to do when all is well", () => {
    const found = check({});
    expect(found.map(({ kind }) => kind)).toEqual(["works", "works", "works", "works"]);
    const text = found.map((each) => `${each.title}: ${each.text}`).join("\n");
    expect(text).toContain("Hall: It was online 3 hours ago, with its battery at 80%.");
    expect(text).toContain("It can take a new picture now.");
    expect(text).toContain("An AI app last used the relay 2 hours ago.");
  });

  it.each([
    ["no maker", check({ makers: [], frames: [] }), /^todo: No frames are connected.*CONNECT\.$/],
    [
      "a refused key",
      maker({ trouble: { reason: "not_authorized", since: NOW - 3 * DAY } }),
      /^todo: Maker refuses the relay.*3 days ago.*CONNECT\.$/,
    ],
    [
      "a silent maker",
      maker({ trouble: { reason: "no_answer", since: NOW - MINUTE } }),
      /^note: Maker didn't answer.*a minute ago/,
    ],
    [
      "a maker that is asked too often",
      maker({ trouble: { reason: "rate_limited", since: NOW } }),
      /^note: Maker asked the relay to slow down/,
    ],
    [
      "no calls left",
      maker({ calls_free_at: NOW + 90 * MINUTE }),
      /^note: Today's calls to Maker.*1000 calls.*about 2 hours/,
    ],
    ["an account without frames", maker({ frames: 0 }), /^todo: Maker is connected, but shows no/],
    [
      "an offline frame",
      frame({ online: false, offline_since: before(2 * DAY) }),
      /^todo: Hall is offline.*first saw that 2 days ago, and last asked 3 hours ago/,
    ],
    [
      "a frame that can't be checked",
      frame({ checks_failing_since: before(HOUR) }),
      /^note: The relay can't check Hall/,
    ],
    ["a low battery", frame({ battery: 9 }), /^todo: Hall needs charging.*at 9% 3 hours ago/],
    ["old software", frame({ needs_update: true }), /^note: Hall has older software/],
    [
      "a waiting picture",
      frame({ task: { state: "waiting", message: "WHY.", finished_at: null } }),
      /^note: A picture is waiting for Hall\. WHY\.$/,
    ],
    [
      "a picture that failed",
      frame({ task: { state: "failed", message: "WHY.", finished_at: before(HOUR) } }),
      /^todo: The last picture for Hall wasn't shown.*WHY\./,
    ],
    [
      "a picture that isn't sure",
      frame({ task: { state: "unconfirmed", message: "WHY.", finished_at: before(HOUR) } }),
      /^todo: Look at Hall.*WHY\./,
    ],
    ["no app", check({}, { ...WEB, apps: [] }), /^todo: No app is connected\. ADD AN APP\.$/],
    [
      "a newer version",
      check({
        version: { version: "1.0.0", latest_version: "1.1.0", upgrade_url: "https://up.example" },
        advice: "Do it at https://up.example , and be done.",
      }),
      /^note: Version 1\.1\.0 is out.*Do it, and be done\.$/,
    ],
    [
      "a version with a known problem",
      check({ has_problem: true, advice: "HOW." }),
      /^todo: This version has a known problem.*HOW\.$/,
    ],
    [
      "a stopped version",
      check({ version: { ...FINE.version, stopped: "STOPPED." }, advice: "HOW." }),
      /^todo: This version was stopped\. STOPPED\. HOW\.$/,
    ],
  ])("says what to do about %s", (_, found, expected) => {
    expect(first(found)).toMatch(expected);
  });

  it("says when a resting frame can take a picture", () => {
    const text = first(frame({ next_send_at: before(-4 * MINUTE) }).slice(2));
    expect(text).toMatch(/^works: Hall.*It is resting, and can take a new picture in about 4 min/);
  });

  it("doesn't worry about a TV that is off, old news, or what has been solved since", () => {
    const failed = { state: "failed", message: "WHY.", finished_at: before(8 * DAY) } as const;
    for (const found of [
      frame({ online: false, offline_since: before(DAY), offline_is_normal: true }),
      frame({ task: failed }),
      frame({
        task: { ...failed, finished_at: before(2 * HOUR) },
        last_changed_at: before(HOUR),
      }),
    ]) {
      expect(found.every(({ kind }) => kind === "works")).toBe(true);
    }
  });

  it("names the maker's trouble once, and not again for each frame", () => {
    const found = frame(
      { checks_failing_since: before(HOUR) },
      { makers: [{ ...MAKER, trouble: { reason: "no_answer", since: NOW - HOUR } }] },
    );
    expect(found.filter(({ kind }) => kind !== "works")).toHaveLength(1);
  });

  it("doesn't promise that a stopped relay sends what waits", () => {
    const found = frame(
      { task: { state: "waiting", message: "It is next to be sent.", finished_at: null } },
      { version: { ...FINE.version, stopped: "STOPPED." } },
    );
    expect(JSON.stringify(found)).not.toMatch(/next to be sent|can take a new picture/);
  });

  it("leaves out sign-ins where there are none", () => {
    const found = check({ mcp_used_at: null }, { connect: "CONNECT." });
    expect(JSON.stringify(found)).not.toMatch(/app is|apps are|AI app last/);
  });
});
