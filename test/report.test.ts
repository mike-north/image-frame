import { describe, expect, it } from "vitest";
import type { Checkup } from "../src/checkup.ts";
import { report } from "../src/report.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2027-01-01T12:00:00Z");
const before = (ms: number) => new Date(NOW - ms).toISOString();

/** Everything that a person, an app or a maker can put into words says PRIVATE here. */
const FULL = {
  now: NOW,
  version: {
    version: "0.5.0",
    latest_version: "0.6.0",
    upgrade_url: "https://PRIVATE.example",
    stopped: "PRIVATE reason",
  },
  advice: "PRIVATE advice",
  has_problem: true,
  new_keys: "PRIVATE keys",
  makers: [
    {
      id: "PRIVATE-id",
      title: "Maker",
      frames: 2,
      when_refused: "PRIVATE help",
      troubles: [
        {
          reason: "not_authorized",
          since: NOW - 3 * HOUR,
          last_at: NOW - HOUR,
          frame: "PRIVATE",
          place: 1,
        },
        { reason: "no_answer", since: NOW - 3 * HOUR, last_at: NOW - HOUR, frame: null },
      ],
      calls_per_day: 1000,
      calls_free_at: NOW + HOUR,
    },
  ],
  frames: ["PRIVATE bedroom", "PRIVATE hall"].map((name) => ({
    name,
    maker: "PRIVATE-id",
    model: "AI Art Frame 7.3",
    firmware: "V1.2-3",
    online: false,
    offline_since: before(2 * HOUR),
    offline_is_normal: false,
    checks_failing_since: before(HOUR),
    checked_at: before(3 * HOUR),
    battery: 42,
    needs_update: true,
    next_send_at: before(-10 * MINUTE),
    last_changed_at: before(5 * HOUR),
    task: {
      state: "waiting",
      message: "PRIVATE message",
      error_code: null,
      sends_at: before(-10 * MINUTE),
      sent_at: null,
      finished_at: null,
    },
  })),
  mcp_used_at: NOW - 2 * HOUR,
  keys: [{ name: "PRIVATE key", used_at: NOW - 4 * HOUR }],
  runs_on: "npx, linux x64, Node 22.20.0",
  errors: [
    { frame: 1, state: "failed", code: "bad_picture", attempts: 1, at: NOW - 6 * HOUR },
    { frame: null, state: "unconfirmed", code: null, attempts: 2, at: NOW - 7 * HOUR },
    { frame: 0, state: "waiting", code: null, attempts: 0, at: NOW - HOUR },
  ],
} satisfies Checkup;

const withFrame = (change: Partial<Checkup["frames"][number]>): Checkup => ({
  ...FULL,
  frames: [{ ...FULL.frames[0], ...change } as Checkup["frames"][number]],
});

describe("the report to copy", () => {
  it("says everything needed to look into a problem", () => {
    expect(report(FULL, { signedIn: 1 })).toBe(`Image Frame Relay 0.5.0
Newest version: 0.6.0
This version was stopped.
This version has a known problem.
Runs on: npx, linux x64, Node 22.20.0
Its clock: 2027-01-01T12:00Z

Maker: 2 frames
- The day's calls are used up.
- not_authorized (Frame 2): since 3 hours ago, last an hour ago
- no_answer (list of frames): since 3 hours ago, last an hour ago
Frame 1: AI Art Frame 7.3, firmware V1.2-3
- offline, battery 42%, maker last answered 3 hours ago
- offline since 2 hours ago
- checks fail since an hour ago
- picture last changed 5 hours ago, next one possible in 10 minutes
- newest picture: waiting, to be sent in 10 minutes
Frame 2: AI Art Frame 7.3, firmware V1.2-3
- offline, battery 42%, maker last answered 3 hours ago
- offline since 2 hours ago
- checks fail since an hour ago
- picture last changed 5 hours ago, next one possible in 10 minutes
- newest picture: waiting, to be sent in 10 minutes

Last pictures that failed, or were refused so far:
- Frame 2: failed, bad_picture, tries that may have arrived: 1, 6 hours ago
- a frame that is gone: unconfirmed, no code, tries that may have arrived: 2, 7 hours ago
- Frame 1: waiting, no code, tries that may have arrived: 0, since an hour ago

Signed-in apps: 1
Last request of an AI app: 2 hours ago
API keys: 1, last used 4 hours ago`);
  });

  it("holds nothing that a person, an app or a maker wrote", () => {
    expect(report(FULL, { signedIn: 1 })).not.toContain("PRIVATE");
  });

  it.each([
    "0123456789AB",
    "01:23:45:67:89:ab",
    "Frame 01-23-45-67-89-AB",
    "192.168.1.20",
    "someone@mail.example",
    "https://art.example/a",
    "two\nlines",
    "Kims bedroom",
    "AI Art Frame (Kim)",
    "Samsung The Frame Kim",
    "relay.example",
    "0A1B3CNW123456X",
    "192-168-1-20",
    "1234-5678-9012",
    "A".repeat(61),
  ])("leaves out a model or firmware like %j", (text) => {
    for (const change of [{ model: text }, { firmware: text }]) {
      const made = report(withFrame(change), {});
      expect(made).toContain("left out");
      expect(made).not.toContain(text);
    }
  });

  it.each([
    "AI Art Frame",
    "AI Art Frame 13.3",
    "Samsung The Frame QE55LS03BAUXXU",
    "Samsung The Frame QE55LS03",
  ])("says the model %s", (model) => {
    expect(report(withFrame({ model }), {})).toContain(`Frame 1: ${model}, firmware V1.2-3`);
  });

  it("says that the relay isn't running, where signing in isn't a thing", () => {
    const made = report(FULL, { sleeps: true });
    expect(made).toContain("Not running now.");
    expect(made).not.toContain("Signed-in");
  });

  it("works with what a relay of an older version knows", () => {
    const { runs_on, errors, ...old } = FULL;
    const frames = old.frames.map(({ model, firmware, ...frame }) => frame);
    const made = report({ ...old, frames }, {});
    expect(made).toContain("Runs on: not known");
    expect(made).toContain("Frame 1: not known, firmware not known");
    expect(made).toContain("Last pictures that failed, or were refused so far:\n- not known");
    expect(made).not.toMatch(/undefined|NaN|null/);
  });

  it("says little when nothing is set up yet", () => {
    const empty = { ...FULL, makers: [], frames: [], keys: [], errors: [], mcp_used_at: null };
    const made = report(empty, { signedIn: 0 });
    expect(made).toContain("No maker is connected.");
    expect(made).toContain("No picture failed lately.");
    expect(made).toContain("Signed-in apps: 0\nLast request of an AI app: not known\nAPI keys: 0");
  });
});
