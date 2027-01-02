import { expect, it } from "vitest";
import { SWITCHBOT_TRAITS } from "../src/backends/switchbot/index.ts";
import {
  between,
  type Counts,
  type Event,
  inWorld,
  type Machine,
  type Random,
  randomFrom,
  type WithMachine,
  World,
} from "./random.cases.ts";

/*
 * Runs a relay for a made-up year, and keeps all the checks of random.cases.ts going. What a year shows
 * besides: whether anything grows without end, and whether the relay still works as it did at first.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
/** How far the clock of a computer at home is ahead for a while. */
const AHEAD_MS = 10 * DAY;
const AHEAD_FROM = 0.6;
/** How long a computer at home is off. */
const OFF_MS = 3 * DAY;
const OFF_FROM = 0.5;

export interface Span {
  days: number;
  frames: number;
  /** Whether to print each month. */
  report: boolean;
}

declare module "vitest" {
  interface ProvidedContext {
    year: Span;
  }
}

interface Stock extends Counts {
  /** How many days had passed. */
  day: number;
  bytes: number;
  rows: Record<string, number>;
  more: Record<string, number>;
}

interface Timed extends Event {
  at: number;
}

/** What goes wrong once in the whole time, and when, as a part of it. */
const ONCE: [part: number, what: Event["what"], size: number, onlyAtHome?: true][] = [
  [0.15, "outage", DAY],
  // A small computer without a battery for its clock starts with an old time, and learns the right one.
  [0.25, "restart", MINUTE, true],
  [0.25, "clock", -100 * DAY, true],
  [0.2502, "clock", 100 * DAY, true],
  [0.35, "version_stopped", 0],
  [0.4, "version_fine", 0],
  [OFF_FROM, "restart", OFF_MS, true],
  [AHEAD_FROM, "clock", AHEAD_MS, true],
  [0.63, "clock", -AHEAD_MS, true],
  [0.7, "clock", -5 * HOUR, true],
  [0.71, "clock", 5 * HOUR, true],
  [0.8, "restart", 8 * HOUR],
];

/** Everything that happens on one day, in order. */
function dayOf(random: Random, day: number, { days, frames }: Span, atHome: boolean): Timed[] {
  const events: Timed[] = [];
  const add = (what: Event["what"], at: number, more: Partial<Event> = {}) =>
    events.push({ what, at: day * DAY + at, seed: between(random, 0, 2 ** 31), ...more });
  const daytime = () => between(random, 7 * HOUR, 23 * HOUR);
  const anyFrame = () => between(random, 0, frames - 1);

  // An app gives every frame its picture of the day. The others come when someone feels like it.
  for (let frame = 0; frame < frames; frame++) {
    add("send", 7 * HOUR + frame * 200, { frame });
    const more = between(random, 0, 3) + (day % 20 === 19 ? 6 : 0);
    for (let count = 0; count < more; count++) add("send", daytime(), { frame });
  }
  for (const what of ["open_app", "open_app", "cancel", "cancel", "repeat", "repeat"] as const) {
    add(what, daytime());
  }
  for (const what of ["current_picture", "command", "change_elsewhere"] as const) {
    add(what, daytime(), { frame: anyFrame() });
  }
  add("restart", daytime(), { size: between(random, 1, 120) * 1000 });
  if (day % 2 === 0) {
    const [frame, at, ms] = [anyFrame(), daytime(), between(random, 10 * MINUTE, 6 * DAY)];
    add("offline", at, { frame });
    add("online", at + ms, { frame });
  }
  if (day % 7 === 3) {
    add("trouble", 0);
    add("housekeeping", daytime());
    add("clock", daytime(), { size: between(random, -40, 40) * 1000 });
    add("sleep", 30 * MINUTE, { size: 6 * HOUR });
  }
  if (day % 15 === 10) {
    const frame = anyFrame();
    add("leave", daytime(), { frame });
    add("return", daytime() + 3 * DAY, { frame });
    add("silent", daytime(), { frame: anyFrame() });
  }
  if (day % 15 === 14) {
    for (let frame = 0; frame < frames; frame++) add("says_again", 0, { frame });
  }
  for (const [part, what, size, onlyAtHome] of ONCE) {
    const at = part * days * DAY;
    if (Math.floor(at / DAY) === day && (atHome || !onlyAtHome)) add(what, at % DAY, { size });
  }
  return events;
}

function rowsOf(machine: Machine): Record<string, number> {
  const sql = machine.sql();
  const tables = sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .toArray()
    .filter(({ name }) => !/^(sqlite|_cf)_/.test(name));
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      Number(sql.exec(`SELECT count(*) AS count FROM ${name}`).one().count),
    ]),
  );
}

/** Pictures may wait for weeks while a version is stopped. That is no growth without end. */
function waitingBytes(machine: Machine): number {
  const query =
    "SELECT coalesce(sum(length(image) + coalesce(length(extra), 0)), 0) AS bytes FROM tasks WHERE ended_at IS NULL";
  const count = () => Number(machine.sql().exec(query).one().bytes);
  return machine.uncounted?.(count) ?? count();
}

export function yearCases(
  name: string,
  span: Span,
  withMachine: WithMachine,
  /** Called once a month, for what only this host can measure. */
  measure: (machine: Machine) => Record<string, number>,
): void {
  it(
    `keeps its promises for ${span.days} days on ${name}, and its storage stays level (S6, S7, S9)`,
    async () => {
      const months: Stock[] = [];
      /** The bytes of the database at the end of each day, without the pictures that wait. */
      const sizes: number[] = [];
      const traits = SWITCHBOT_TRAITS;
      const { broken, log } = await inWorld(
        withMachine,
        (machine) => new World(machine, 1, { frames: span.frames, traits }),
        async (world, machine) => {
          const random = randomFrom(98);
          const given: number[] = [];
          let coming: Timed[] = [];
          let month = world.takeStock();
          await world.begin();
          for (let day = 0; day < span.days; day++) {
            coming.push(...dayOf(random, day, span, machine.atHome));
            coming.sort((a, b) => a.at - b.at);
            const end = (day + 1) * DAY;
            for (const event of coming.filter(({ at }) => at < end)) {
              if (event.what === "send" && world.hasMissed(event.at)) continue;
              await world.until(event.at);
              await world.happen(event);
              // Gives up the turn, so that the storage can keep up, and what is done with be cleared away.
              await new Promise((resolve) => setImmediate(resolve));
            }
            coming = coming.filter(({ at }) => at >= end);
            await world.until(end);

            const today = world.takeStock();
            month = sumOf(month, today);
            given.push(today.given);
            const rows = machine.uncounted?.(() => rowsOf(machine)) ?? rowsOf(machine);
            sizes.push(machine.size() - waitingBytes(machine));
            checkRows(rows, given, span, machine.atHome);
            if ((day + 1) % 30 === 0 || day === span.days - 1) {
              const more = measure(machine);
              const stock = { ...month, day: day + 1, bytes: machine.size(), rows, more };
              if (span.report) console.log(JSON.stringify(stock));
              months.push(stock);
              month = sumOf();
            }
          }
          await world.finish(27 * HOUR);
        },
      );
      if (broken) expect.fail([broken, ...log.slice(-60)].join("\n"));
      // Finished tasks are kept for a month, so after that it must not grow.
      const full = sizes.slice(MONTH / DAY);
      expect(full.length, "Days after the first month").toBeGreaterThan(1);
      expect(Math.max(...full)).toBeLessThan((full[0] as number) * 1.5);
      const memory = months.map(({ more }) => more.memory ?? 0);
      expect(Math.max(...memory) - (memory[0] as number)).toBeLessThan(20_000_000);
    },
    6 * HOUR,
  );
}

const sumOf = (...all: Counts[]): Counts => {
  const sum: Counts = { calls: 0, lookUps: 0, given: 0, ended: {}, longestWait: 0 };
  for (const { calls, lookUps, given, ended, longestWait } of all) {
    sum.calls += calls;
    sum.lookUps += lookUps;
    sum.given += given;
    for (const [state, count] of Object.entries(ended) as [keyof typeof ended, number][]) {
      sum.ended[state] = (sum.ended[state] ?? 0) + count;
    }
    sum.longestWait = Math.max(sum.longestWait, longestWait);
  }
  return sum;
};

/** No table may hold more than what it is kept for. */
function checkRows(
  rows: Record<string, number>,
  given: number[],
  { days, frames }: Span,
  atHome: boolean,
): void {
  const wasOff = atHome && given.length > OFF_FROM * days;
  // Nothing is deleted while it is off, and what was noted while the clock was ahead stays for longer.
  const wasAhead = atHome && given.length > AHEAD_FROM * days;
  const longer = (wasOff ? OFF_MS : 0) + (wasAhead ? AHEAD_MS : 0);
  const kept = given.slice(-Math.ceil((MONTH + longer) / DAY) - 1);
  const most: Record<string, number> = {
    // The last one of each frame stays, and the last one that was sent.
    tasks: kept.reduce((sum, count) => sum + count, 0) + 2 * frames,
    calls: (wasAhead ? 2 : 1) * SWITCHBOT_TRAITS.callsPerDay,
    frames,
    troubles: frames + 1,
    tries: 40,
  };
  for (const [table, count] of Object.entries(rows)) {
    expect(count, `Rows in ${table} after ${given.length} days`).toBeLessThanOrEqual(
      most[table] ?? 3,
    );
  }
}
