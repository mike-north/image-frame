import { expect, it, vi } from "vitest";
import {
  type Backend,
  BackendError,
  type Connection,
  type DeviceStatus,
  type FrameTraits,
} from "../src/backends/backend.ts";
import { SAMSUNG_TRAITS } from "../src/backends/samsung/index.ts";
import { SWITCHBOT_TRAITS } from "../src/backends/switchbot/index.ts";
import { RelayError } from "../src/errors.ts";
import type { Sql } from "../src/host.ts";
import { isFinished, type Task } from "../src/queue.ts";
import type { Relay } from "../src/relay.ts";

/*
 * Makes up orders of events, runs the relay through them, and checks after each step that it keeps its
 * promises. Everything random comes from the seed, and nothing waits for real time, so a seed always gives
 * the same run. The whole run takes place without giving anything else a turn.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** An adapter ends every call by then (A4 in ADAPTERS.md). */
const SLOWEST_MS = MINUTE;
/** A picture that could be sent must be on its way by then. A relay at home looks at its clock twice a minute. */
const PROMPT_MS = 35 * SECOND;
/** Enough turns for everything that doesn't wait for a timer or for the maker. */
const TURNS = 80;

// ---- What a host gives

/** A relay that is running on one kind of host. */
export interface Running {
  relay: Relay;
  /** Ends it, whatever it is doing. It gets no more answers from the maker. */
  stop(): Promise<void>;
}

export interface Wiring {
  backend: Backend;
  /** Runs something at a time by the relay's clock, even while the relay is stopped. */
  alarm(time: number | null, run: () => void): void;
  failed(error: unknown): void;
}

/** One kind of host, with storage that outlives each start of the relay. */
export interface Machine {
  /** A computer at home can sleep, and its clock can be wrong by days. Cloudflare's is never far off. */
  atHome: boolean;
  sql(): Sql;
  start(wiring: Wiring): Running;
}

// ---- Chance

type Random = () => number;

function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

function pick<Name extends string>(random: Random, weights: Record<Name, number>): Name {
  const entries = Object.entries(weights) as [Name, number][];
  let left = random() * entries.reduce((sum, [, weight]) => sum + weight, 0);
  for (const [name, weight] of entries) {
    left -= weight;
    if (left < 0) return name;
  }
  return (entries[0] as [Name, number])[0];
}

const between = (random: Random, from: number, to: number) =>
  Math.round(from + random() * (to - from));

/** Often seconds, sometimes an hour: faults hide both in what is close together and in what isn't. */
const someTime = (random: Random): number => {
  const [from, to] = {
    now: [0, 3 * SECOND],
    seconds: [3 * SECOND, MINUTE],
    minutes: [MINUTE, 8 * MINUTE],
    long: [8 * MINUTE, 70 * MINUTE],
  }[pick(random, { now: 2, seconds: 3, minutes: 4, long: 1 })] as [number, number];
  return between(random, from, to);
};

// ---- What can happen

const ACTIONS = {
  send: 30,
  repeat: 4,
  cancel: 7,
  open_app: 6,
  current_picture: 4,
  command: 5,
  change_elsewhere: 5,
  offline: 6,
  online: 8,
  rate_limit: 5,
  silent: 2,
  says_again: 3,
  leave: 3,
  return: 3,
  restart: 9,
  clock: 6,
  sleep: 3,
};
type What = keyof typeof ACTIONS;
interface Action {
  after: number;
  what: What;
  /** For what is left to chance in it, so that leaving out another action doesn't change this one. */
  seed: number;
}

interface Plan {
  seed: number;
  actions: Action[];
}

function planFrom(seed: number): Plan {
  const random = randomFrom(seed);
  const actions = Array.from({ length: between(random, 5, 45) }, () => ({
    after: someTime(random),
    what: pick(random, ACTIONS),
    seed: between(random, 0, 2 ** 31),
  }));
  return { seed, actions };
}

// ---- The made-up maker

interface Attempt {
  at: number;
  wall: number;
  /** What the maker last said that it showed. Null if it never did. */
  before: string | null;
  /** The relay heard the maker say no. Otherwise it may have arrived, as far as the relay can know. */
  refused: boolean;
}

interface Given {
  id: string;
  frame: string;
  order: number;
  sendBefore: number | null;
  input: Parameters<Relay["queue"]["add"]>[0];
  attempts: Attempt[];
  ended: boolean;
}

interface Look {
  asked: number;
  key: string | null;
}

interface Frame {
  id: string;
  device: string;
  present: boolean;
  online: boolean;
  silent: boolean;
  /** What it shows, by the maker's name for it. */
  key: string;
  changes: { at: number; wall: number; key: string }[];
  /** Looks whose answer the relay got. */
  looks: Look[];
  /** Calls about it that have no answer yet. */
  open: number;
  sending: boolean;
  /** Since when its waiting picture could have been sent, and nothing was done about it. */
  dueSince: number | null;
  /** Commands that may have been done. */
  commands: { at: number; wall: number; refused: boolean }[];
}

interface Timer {
  at: number;
  order: number;
  run: () => void;
  /** Whether it belongs to the running relay, and ends or stands still with it. */
  relays: boolean;
}

class BrokenPromise extends Error {}

/** Time, the frames, their maker and the people, with a relay in the middle. */
class World {
  readonly log: string[] = [];
  readonly #machine: Machine;
  readonly #random: Random;
  readonly #traits: FrameTraits;
  /** How often things go wrong, from 0 to 1. */
  #trouble: number;
  #now = 0;
  /** The relay's clock, compared with the time that really passes. */
  #clock = 1_800_000_000_000;
  #timers = new Map<number, Timer>();
  #order = 0;
  #alarm: number | null = null;
  #alarmAt: { time: number; run: () => void } | null = null;
  #running: Running | null = null;
  /** Raised by each start, so that no answer reaches a relay that was stopped. */
  #life = 0;
  #setBackTo = Number.POSITIVE_INFINITY;
  #limitedUntil = 0;
  #asleepUntil = 0;
  /** Whether the maker has answered since the clock was last set back. */
  #learned = false;
  #forgivenUntil = -1;
  /** By how much the clock was ever set back. */
  #setBack = 0;
  /** After a start, the relay may take a minute to go on with what was cut off. */
  #patientUntil = 0;
  readonly #frames: Frame[];
  readonly #given: Given[] = [];
  readonly #calls: { at: number; wall: number }[] = [];
  #problem: Error | null = null;
  #over = false;

  constructor(machine: Machine, seed: number) {
    this.#machine = machine;
    this.#random = randomFrom(seed ^ 0x5bd1e995);
    this.#trouble = this.#random() ** 2;
    const traits = this.#random() < 0.7 ? SWITCHBOT_TRAITS : SAMSUNG_TRAITS;
    const callsPerDay = Number(pick(this.#random, { 1000: 4, 80: 1, 30: 2 }));
    this.#traits = { ...traits, callsPerDay };
    this.#frames = ["one", "two"].map((id) => ({
      id,
      device: `device-${id}`,
      present: true,
      online: true,
      // Some makers never say what a frame shows.
      silent: this.#random() < 0.1,
      key: `first on ${id}`,
      changes: [],
      looks: [],
      open: 0,
      sending: false,
      dueSince: null,
      commands: [],
    }));
  }

  // ---- Time

  readonly wall = (): number => Math.floor(this.#clock + this.#now);

  readonly setTimeout = (run: () => void, ms = 0): number => this.#at(this.#now + ms, run, true);

  readonly clearTimeout = (id: number): void => {
    this.#timers.delete(id);
  };

  #at(at: number, run: () => void, relays = false): number {
    const order = ++this.#order;
    this.#timers.set(order, { at, order, run, relays });
    return order;
  }

  async #pass(ms: number): Promise<void> {
    const end = this.#now + ms;
    for (let sameTime = 0; ; ) {
      let next: Timer | undefined;
      for (const timer of this.#timers.values()) {
        if (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order)) {
          next = timer;
        }
      }
      if (!next || next.at > end) break;
      sameTime = next.at > this.#now ? 0 : sameTime + 1;
      if (sameTime > 200) this.#broken("It keeps itself busy without getting anywhere");
      this.#now = Math.max(this.#now, next.at);
      this.#timers.delete(next.order);
      next.run();
      await this.#settle();
    }
    this.#now = end;
  }

  async #settle(): Promise<void> {
    for (let turn = 0; turn < TURNS; turn++) await null;
    if (this.#over) return;
    if (this.#problem) throw this.#problem;
    this.#checkTasks();
  }

  #note(text: string): void {
    const at = new Date(this.#now).toISOString().slice(8, 19).replace("T", " ");
    this.log.push(`${at}  ${text}`);
  }

  #broken(text: string): never {
    this.#note(`BROKEN: ${text}`);
    this.#problem ??= new BrokenPromise(text);
    throw this.#problem;
  }

  /** Something the relay should never do by accident. What it says to people on purpose is fine. */
  readonly #unexpected = (error: unknown): void => {
    if (error instanceof RelayError || error === this.#problem) return;
    const text = `It failed in a way nobody foresaw: ${error instanceof Error ? error.stack : error}`;
    this.#note(`BROKEN: ${text}`);
    this.#problem ??= new BrokenPromise(text);
  };

  /** The relay warns when a maker fails. Any other failure is its own. */
  readonly warned = (...words: unknown[]): void => {
    if (!words.join(" ").includes("gave an answer that could not be used")) return;
    this.#unexpected(new Error(`It warned: ${words.join(" ")}`));
  };

  readonly complained = (...words: unknown[]): void => {
    this.#unexpected(new Error(`It complained: ${words.join(" ")}`));
  };

  // ---- The relay

  #start(): void {
    this.#life++;
    this.#patientUntil = this.#now + MINUTE;
    this.#running = this.#machine.start({
      backend: this.#backend(),
      failed: this.#unexpected,
      alarm: (time, run) => {
        this.#alarmAt = time === null ? null : { time, run };
        this.#setAlarm();
      },
    });
  }

  #setAlarm(): void {
    if (this.#alarm !== null) this.#timers.delete(this.#alarm);
    this.#alarm = null;
    if (!this.#alarmAt || this.#alarmAt.time === Number.POSITIVE_INFINITY) return;
    const { time, run } = this.#alarmAt;
    this.#alarm = this.#at(Math.max(this.#now, time - this.#clock), () => {
      this.#alarm = null;
      this.#alarmAt = null;
      run();
    });
  }

  async #stopFor(ms: number): Promise<void> {
    const relay = this.#running;
    this.#running = null;
    this.#life++;
    for (const frame of this.#frames)
      Object.assign(frame, { open: 0, sending: false, dueSince: null });
    let stopped = false;
    void relay?.stop().then(() => {
      stopped = true;
    }, this.#unexpected);
    await this.#settle();
    if (!stopped) await this.#pass(10 * SECOND);
    if (!stopped) this.#broken("It didn't stop");
    for (const [id, { relays }] of this.#timers) if (relays) this.#timers.delete(id);
    await this.#pass(ms);
    this.#start();
    await this.#settle();
  }

  // ---- The maker

  #backend(): Backend {
    const life = this.#life;
    const call = <Answer>(
      device: string,
      what: (frame: Frame) => Answer,
      refused: () => void = () => {},
    ) => this.#call(life, device, what, refused);
    const connection: Connection = {
      listFrames: () =>
        call("device-one", () =>
          this.#frames
            .filter(({ present }) => present)
            .map(({ id, device }) => ({ device_id: device, name: id, model: "M", extra: {} })),
        ),
      status: async (device) => {
        const asked = this.#now;
        const status = await call(
          device,
          (frame): DeviceStatus => ({
            online: frame.online,
            battery: 50,
            firmware: "1",
            image_key: frame.silent ? null : frame.key,
            image_url: null,
            extra: {},
          }),
        );
        this.#frame(device).looks.push({ asked, key: status.image_key });
        return status;
      },
      send: async (device, { value }) => {
        const frame = this.#frame(device);
        const attempt = this.#checkSend(frame, value);
        frame.sending = true;
        await call(
          device,
          (frame) => {
            this.#mustTake(frame);
            this.#draw(frame, `${value}, copy ${this.#order}`);
          },
          () => {
            attempt.refused = true;
          },
        ).finally(() => {
          frame.sending = false;
        });
      },
      command: async (device, name) => {
        const frame = this.#frame(device);
        this.#note(`the relay sends the command ${name} to ${frame.id}`);
        this.#checkRest(frame);
        if (frame.sending) this.#broken("It sends a command while a picture is on its way");
        const command = { at: this.#now, wall: this.wall(), refused: false };
        frame.commands.push(command);
        let done = {};
        return call(
          device,
          () => {
            this.#mustTake(frame);
            this.#change(frame, `command ${this.#order}`);
            done = { at: this.#now, wall: this.wall() };
            return {};
          },
          () => {
            command.refused = true;
          },
          // After a restart no answer arrives, and the relay knows only when it sent the command.
        ).finally(() => Object.assign(command, done));
      },
    };
    return {
      id: "pretend",
      title: "Pretend",
      fields: [],
      help: [],
      traits: this.#traits,
      takes: ["url", "base64"],
      pictureFields: [],
      refusal: () => null,
      reach: { origin: "https://pretend.invalid", calls: [] },
      connect: () => connection,
    };
  }

  #frame(device: string): Frame {
    const frame = this.#frames.find((each) => each.device === device);
    if (!frame) this.#broken(`It asked about ${device}, which doesn't exist`);
    return frame;
  }

  /** Arrives halfway. What the maker does then, and whether the relay hears of it, is left to chance. */
  #call<Answer>(
    life: number,
    device: string,
    what: (frame: Frame) => Answer,
    refused: () => void,
  ): Promise<Answer> {
    this.#checkLimit();
    const random = this.#random;
    const slow = random() < 0.1 + this.#trouble * 0.2;
    const ms = between(random, 100, slow ? SLOWEST_MS : 2 * SECOND);
    const asked = this.#frame(device);
    asked.open++;
    const fate = pick(random, {
      fine: 1,
      limited: this.#trouble * 0.3,
      refused: this.#trouble * 0.05,
      never_arrives: this.#trouble * 0.1,
      answer_lost: this.#trouble * 0.1,
    });
    return new Promise((resolve, reject) => {
      const answer = (give: () => void, at = this.#now + ms / 2): number =>
        this.#at(at, () => {
          if (this.#now < this.#asleepUntil) answer(give, this.#asleepUntil);
          else if (life === this.#life) {
            asked.open--;
            this.#learned = true;
            give();
          }
        });
      const fail = (failure: "retry" | "permanent" | "unknown", text: string) => {
        this.#note(`the maker: ${text}`);
        answer(() => {
          if (failure !== "unknown") refused();
          reject(new BackendError(failure, text));
        });
      };
      this.#at(this.#now + ms / 2, () => {
        if (fate === "never_arrives") return fail("unknown", "No answer (it never arrived).");
        if (fate === "limited" || this.#now < this.#limitedUntil) {
          return fail("retry", "Too many requests.");
        }
        if (fate === "refused") return fail("permanent", "Refused.");
        try {
          const given = what(this.#frame(device));
          if (fate === "answer_lost") return fail("unknown", "No answer (but it arrived).");
          answer(() => resolve(given));
        } catch (error) {
          if (!(error instanceof BackendError)) return this.#unexpected(error);
          fail(error.failure, error.message);
        }
      });
    });
  }

  #mustTake(frame: Frame): void {
    if (!frame.online) throw new BackendError("retry", "The frame is offline.");
  }

  #draw(frame: Frame, key: string): void {
    const random = this.#random;
    const how = pick(random, {
      normal: 1,
      ignored: this.#trouble * 0.5,
      slow: this.#trouble * 0.2,
      stuck: this.#trouble * 0.1,
    });
    this.#note(`${frame.id} takes it (${how})`);
    if (how === "ignored") return;
    const times = { normal: between(random, 90, 140) / 100, slow: 5, stuck: 0.1 }[how];
    this.#at(this.#now + this.#traits.drawMs * times, () => this.#change(frame, key));
  }

  #change(frame: Frame, key: string): void {
    this.#note(`${frame.id} shows: ${key}`);
    frame.key = key;
    frame.changes.push({ at: this.#now, wall: this.wall(), key });
  }

  // ---- The promises

  /** Too soon both by the time that passed and by the relay's clock, which is all that it can know. */
  #tooSoon(since: { at: number; wall: number }, ms: number): boolean {
    const wall = this.wall();
    // A time that lies ahead is read as when the clock was last set back. If that was only for a
    // moment and by even more, this is too early, and the relay can't tell.
    const from = since.wall > wall ? Math.min(since.wall, this.#setBackTo) : since.wall;
    return this.#now - since.at < ms && wall - from < ms;
  }

  #checkLimit(): void {
    const day = this.#calls.filter((call) => this.#tooSoon(call, DAY));
    this.#calls.splice(0, this.#calls.length, ...day, { at: this.#now, wall: this.wall() });
    if (this.#calls.length > this.#traits.callsPerDay) {
      this.#broken(`S7: call ${this.#calls.length} in a day, of ${this.#traits.callsPerDay}`);
    }
  }

  #checkRest(frame: Frame, except?: Given): void {
    const { restMs } = this.#traits;
    if (this.#now - this.#forgivenUntil < restMs) return;
    for (const { attempts, input } of this.#given.filter(({ frame: id }) => id === frame.id)) {
      for (const attempt of attempts) {
        if (input === except?.input || attempt.refused || !this.#tooSoon(attempt, restMs)) continue;
        this.#broken(`S6: no rest since ${input.picture.image.value} was sent`);
      }
    }
    if (frame.commands.some((command) => !command.refused && this.#tooSoon(command, restMs))) {
      this.#broken("S6: no rest since a command");
    }
    // A change can be known only once a look has shown it.
    const look = frame.looks.at(-1);
    if (!look || look.key === null) return;
    const seen = frame.changes.filter(({ at }) => at <= look.asked).at(-1);
    if (seen && this.#tooSoon(seen, restMs)) {
      this.#broken("S6: no rest since the last change, which the relay had seen");
    }
  }

  #checkSend(frame: Frame, value: string): Attempt {
    const given = this.#given.find(({ input }) => input.picture.image.value === value);
    if (!given) this.#broken(`It sends ${value}, which nobody gave it`);
    this.#note(`the relay sends ${value} to ${frame.id}`);
    if (given.frame !== frame.id) this.#broken("It sends the picture to another frame");
    if (!this.#knows(frame))
      this.#broken(`It sends ${value}, but ${frame.id} has left the account`);
    if (frame.sending) this.#broken(`It sends ${value} while another call to send is under way`);
    if (given.ended) this.#broken(`It sends ${value}, whose task had ended`);
    if (given.sendBefore !== null && this.wall() >= given.sendBefore) {
      this.#broken(`It sends ${value} after its send_before`);
    }
    const newer = this.#given.find(
      (other) =>
        other.frame === frame.id &&
        other.order > given.order &&
        (this.#task(other).state === "waiting" || other.attempts.some(({ refused }) => !refused)),
    );
    if (newer) {
      this.#broken(`It sends ${value}, but ${newer.input.picture.image.value} is newer`);
    }
    const tries = given.attempts.filter(({ refused }) => !refused);
    const first = tries[0];
    if (tries.length > 1) this.#broken(`S11: it sends ${value} a third time`);
    this.#checkRest(frame, given);
    if (first) {
      if (this.#tooSoon(first, this.#traits.confirmMs)) {
        this.#broken(`S11: it sends ${value} again without waiting for the first`);
      }
      const look = frame.looks.findLast(({ key }) => key !== null);
      if (!look || look.asked < first.at || look.key !== first.before) {
        this.#broken(`S11: it sends ${value} again without having seen that nothing changed`);
      }
    }
    const before = frame.looks.findLast(({ key }) => key !== null)?.key ?? null;
    const attempt = { at: this.#now, wall: this.wall(), before, refused: false };
    given.attempts.push(attempt);
    return attempt;
  }

  /** Whether it is in the last list of frames that the relay got. */
  #knows({ id }: Frame): boolean {
    return (this.#running as Running).relay.queue.frames().some(({ frame_id }) => frame_id === id);
  }

  #task({ id }: Given): Task {
    return (this.#running as Running).relay.queue.task(id);
  }

  /** Nothing may hold up a picture, such as a call about another frame that gets no answer. */
  #checkPrompt(): void {
    for (const frame of this.#frames) {
      const waiting = this.#given.findLast(({ frame: id, ended }) => id === frame.id && !ended);
      const task = waiting && this.#running && this.#task(waiting);
      const due =
        task?.state === "waiting" &&
        frame.open === 0 &&
        this.#now >= this.#patientUntil &&
        Date.parse(task.sends_at ?? "") <= this.wall();
      frame.dueSince = due ? (frame.dueSince ?? this.#now) : null;
      if (frame.dueSince !== null && this.#now - frame.dueSince > PROMPT_MS) {
        this.#broken(
          `${waiting?.input.picture.image.value} could have been sent, but nothing happens`,
        );
      }
    }
  }

  #sawChange(id: string, first: Attempt | undefined): boolean {
    const looks = this.#frames.find((frame) => frame.id === id)?.looks ?? [];
    return looks.some(
      ({ asked, key }) => first && asked >= first.at && key !== null && key !== first.before,
    );
  }

  #checkTasks(): void {
    if (!this.#running) return;
    this.#checkPrompt();
    for (const given of this.#given) {
      if (given.ended) continue;
      const { state, message, attempts } = this.#task(given);
      if (!isFinished(state)) continue;
      given.ended = true;
      const { value } = given.input.picture.image;
      this.#note(`${value} is ${state}: ${message}`);
      const tried = given.attempts.filter(({ refused }) => !refused);
      const tries = tried.length;
      if (state === "probably_showing" && !this.#sawChange(given.frame, tried[0])) {
        this.#broken(`S12: ${value} is ${state}, but the maker never said that anything changed`);
      }
      if (attempts !== tries) this.#broken(`${value} says ${attempts} attempts, not ${tries}`);
      const sent = tries > 0;
      if (sent && (state === "failed" || state === "cancelled" || state === "replaced")) {
        this.#broken(`${value} is ${state}, but it may have arrived`);
      }
      if (!sent && (state === "probably_showing" || state === "unconfirmed")) {
        this.#broken(`${value} is ${state}, but it was never sent`);
      }
      const kept = this.#machine
        .sql()
        .exec("SELECT image FROM tasks WHERE task_id = ?", given.id)
        .one().image;
      if (kept !== null) this.#broken(`S9: it keeps ${value}`);
    }
  }

  // ---- What happens

  /** What a person or an app asks for. The answer is for them, so it only has to come without a fault. */
  #ask(what: (relay: Relay) => unknown): void {
    const { relay } = this.#running as Running;
    const life = this.#life;
    void (async () => what(relay))().catch((error: unknown) => {
      // Nobody waits for the answer of a relay that was stopped.
      if (life === this.#life) this.#unexpected(error);
    });
  }

  #give(frame: Frame, random: Random): Given | undefined {
    if (!this.#knows(frame)) return undefined;
    const order = this.#given.length + 1;
    const value = `picture ${order}`;
    const sendBefore =
      random() < 0.4 ? this.wall() + between(random, 2 * SECOND, 10 * MINUTE) : null;
    const input = {
      frame_id: frame.id,
      request_id: `request ${order}`,
      picture: { image: { kind: "url" as const, value }, etag: value, extra: null },
      ...(sendBefore !== null && { send_before: sendBefore }),
    };
    this.#note(
      `${value} for ${frame.id}${sendBefore === null ? "" : `, for ${(sendBefore - this.wall()) / SECOND} s`}`,
    );
    const { task_id: id } = (this.#running as Running).relay.queue.add(input);
    const given = { id, frame: frame.id, order, sendBefore, input, attempts: [], ended: false };
    this.#given.push(given);
    return given;
  }

  #setClock(change: number): void {
    this.#note(`the clock changes by ${change / SECOND} s`);
    this.#clock += change;
    // What the relay learned by a clock that was behind looks old now, and it can't know better.
    if (change < 0) {
      this.#learned = false;
      this.#setBackTo = this.wall();
    }
    if (change > 0 && this.#learned) this.#forgivenUntil = this.#now;
    this.#setBack += Math.max(0, -change);
    for (const frame of this.#frames) frame.dueSince = null;
    this.#setAlarm();
  }

  async #do({ what, seed }: Action): Promise<void> {
    const random = randomFrom(seed);
    const frame = this.#frames[random() < 0.75 ? 0 : 1] as Frame;
    const given = this.#given.at(-1 - Math.floor(random() ** 2 * this.#given.length));
    if (what !== "send") this.#note(`${what} (${frame.id})`);
    switch (what) {
      case "send":
        this.#give(frame, random);
        break;
      case "repeat": {
        if (!given) break;
        const { queue } = (this.#running as Running).relay;
        if (!this.#frames.some((each) => each.id === given.frame && this.#knows(each))) break;
        if (queue.add(given.input).task_id !== given.id) this.#broken("S10: a second task");
        break;
      }
      case "cancel":
        if (!given) break;
        this.#note(`cancel ${given.input.picture.image.value}`);
        this.#ask((relay) => relay.queue.cancel(given.id));
        break;
      case "open_app":
        this.#ask((relay) => relay.listFrames());
        break;
      case "current_picture":
        this.#ask((relay) => relay.queue.currentPicture(frame.id));
        break;
      case "command":
        this.#ask((relay) => relay.sendCommand({ frame_id: frame.id, command: "next" }));
        break;
      case "change_elsewhere":
        this.#change(frame, `elsewhere ${this.#order}`);
        break;
      case "offline":
      case "online":
        frame.online = what === "online";
        break;
      case "rate_limit":
        this.#limitedUntil = this.#now + someTime(random);
        break;
      case "silent":
      case "says_again":
        frame.silent = what === "silent";
        break;
      case "leave":
      case "return":
        frame.present = what === "return";
        break;
      case "restart":
        await this.#stopFor(someTime(random) * (random() < 0.1 ? 6 : 1));
        break;
      case "clock": {
        const size = { seconds: 40 * SECOND, minutes: 20 * MINUTE, hours: 5 * HOUR, days: 3 * DAY };
        const wrong = pick(random, { seconds: 3, minutes: 3, hours: 2, days: 1 });
        const most = size[this.#machine.atHome ? wrong : "seconds"];
        const change = between(random, -most, most);
        this.#setClock(change);
        // Often it is put right soon after.
        if (random() < 0.5) {
          await this.#pass(between(random, 0, 2 * MINUTE));
          this.#setClock(-change);
        }
        break;
      }
      case "sleep": {
        if (!this.#machine.atHome) break;
        const ms = someTime(random) * (random() < 0.2 ? 6 : 1);
        // The relay's timers stand still, and so do the answers on their way to it.
        for (const timer of this.#timers.values()) if (timer.relays) timer.at += ms;
        this.#asleepUntil = this.#now + ms;
        this.#patientUntil = this.#asleepUntil;
        for (const each of this.#frames) each.dueSince = null;
        await this.#pass(ms);
      }
    }
  }

  /** Stops the relay, so that its host can let go of everything. */
  async end(): Promise<void> {
    this.#over = true;
    void this.#running?.stop();
    this.#running = null;
    this.#life++;
    await this.#pass(10 * SECOND);
  }

  async run({ actions }: Plan): Promise<void> {
    this.#start();
    this.#ask((relay) => relay.listFrames());
    await this.#settle();
    for (const action of actions) {
      await this.#pass(action.after);
      await this.#do(action);
      await this.#settle();
    }

    this.#note("everything works from here on");
    this.#trouble = 0;
    this.#limitedUntil = 0;
    for (const frame of this.#frames)
      Object.assign(frame, { present: true, online: true, silent: false });
    // Long enough for every try to end, and for a new day if the day's calls may be used up.
    await this.#pass(this.#traits.callsPerDay < 1000 ? 26 * HOUR + this.#setBack : 3 * HOUR);
    // A list can be an hour old before it is read again, or two after the clock was set back.
    for (let times = 0; times < 3; times++) {
      this.#ask((relay) => relay.listFrames());
      await this.#pass(61 * MINUTE);
    }
    for (const given of this.#given) {
      if (given.ended) continue;
      const { state, message } = this.#task(given);
      this.#broken(`${given.input.picture.image.value} is still ${state} hours later: ${message}`);
    }
    const last = this.#frames.map((frame) => ({ frame, given: this.#give(frame, () => 1) }));
    await this.#pass(20 * MINUTE);
    for (const { frame, given } of last) {
      const state = given && this.#task(given).state;
      if (
        !given ||
        state !== "probably_showing" ||
        !frame.key.startsWith(`${given.input.picture.image.value},`)
      ) {
        this.#broken(`${frame.id} shows "${frame.key}", and the last picture is ${state}`);
      }
    }
  }
}

// ---- Running it

/** Gives a run a fresh machine. */
export type WithMachine = (run: (machine: Machine) => Promise<void>) => Promise<void>;

interface Outcome {
  /** What was broken. Null if every promise was kept. */
  broken: string | null;
  log: string[];
}

async function tryOut(withMachine: WithMachine, plan: Plan): Promise<Outcome> {
  let outcome: Outcome = { broken: null, log: [] };
  await withMachine(async (machine) => {
    const world = new World(machine, plan.seed);
    vi.spyOn(Date, "now").mockImplementation(world.wall);
    vi.stubGlobal("setTimeout", world.setTimeout);
    vi.stubGlobal("clearTimeout", world.clearTimeout);
    vi.spyOn(console, "warn").mockImplementation(world.warned);
    vi.spyOn(console, "error").mockImplementation(world.complained);
    try {
      await world.run(plan);
      outcome = { broken: null, log: world.log };
    } catch (error) {
      const { message, stack } = error as Error;
      outcome = { broken: error instanceof BrokenPromise ? message : `${stack}`, log: world.log };
    } finally {
      await world.end();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
  return outcome;
}

/** Leaves out events for as long as the same promise is still broken. */
async function shortest(withMachine: WithMachine, plan: Plan, broken: string): Promise<Plan> {
  const kind = (text: string) => text.replace(/\d+/g, "");
  let best = plan;
  for (let size = Math.ceil(plan.actions.length / 2); size > 0; size = Math.floor(size / 2)) {
    for (let from = 0; from < best.actions.length; ) {
      const actions = best.actions.filter((_, index) => index < from || index >= from + size);
      const found = await tryOut(withMachine, { ...best, actions });
      if (found.broken && kind(found.broken) === kind(broken)) best = { ...best, actions };
      else from += size;
    }
  }
  return best;
}

export interface Seeds {
  first: number;
  runs: number;
}

declare module "vitest" {
  interface ProvidedContext {
    random: Seeds;
  }
}

export function randomCases(name: string, seeds: Seeds, withMachine: WithMachine): void {
  it(`keeps its promises on ${name}, whatever happens in whatever order`, async () => {
    for (let seed = seeds.first; seed < seeds.first + seeds.runs; seed++) {
      const plan = planFrom(seed);
      const { broken } = await tryOut(withMachine, plan);
      // Gives up the turn, so that what is left of the run can be cleared away.
      await new Promise((resolve) => setTimeout(resolve));
      if (!broken) continue;
      const short = await shortest(withMachine, plan, broken);
      const { log } = await tryOut(withMachine, short);
      const lines = [
        broken,
        `Run it again with: SEED=${seed} pnpm test:random`,
        `The same happens with ${short.actions.length} of its ${plan.actions.length} events:`,
        ...log,
      ];
      expect.fail(lines.join("\n"));
    }
  }, 3_600_000);

  it(`repeats a run exactly from its seed on ${name}`, async () => {
    const [once, again] = [
      await tryOut(withMachine, planFrom(seeds.first)),
      await tryOut(withMachine, planFrom(seeds.first)),
    ];
    expect(once.log.length).toBeGreaterThan(5);
    expect(again).toEqual(once);
  });
}
