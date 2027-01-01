import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Checkup } from "../checkup.ts";
import { RelayError } from "../errors.ts";
import type { CallTool } from "../mcp.ts";
import { FolderInUseError } from "./database.ts";
import { GoneError, joinRelay, type Shared, share } from "./share.ts";

/** How long to look for a relay before giving up. One that is stopping needs some seconds. */
const LOOK_MS = 15_000;
/** When to look again after that, in case nobody calls a tool. A picture may be waiting. */
const AGAIN_MS = 30_000;
/** How long to leave a relay alone that could not store its data. It doubles while that goes on. */
const PAUSE_MS = 3_000;
const MAX_PAUSE_MS = 30_000;
/** Running this long means that storing worked again. */
const WORKED_MS = 5 * 60_000;

/** A relay that runs in this process, for everyone who uses the folder. */
export interface OwnRelay {
  call: CallTool;
  checkup(): Checkup;
  /** Resolves when it has to be started again. */
  broken: Promise<void>;
  close(): Promise<void>;
}

export interface Member {
  call: CallTool;
  close(): Promise<void>;
}

/**
 * Takes part in the one relay of a folder. The first process runs it, and the others use it from there.
 * When that process ends, one of the others goes on with it, so a waiting picture is still sent.
 *
 * `start` opens the relay in this process, and throws a `FolderInUseError` if another one has it.
 */
export function takePart(folder: string, start: () => OwnRelay): Member {
  let closing = false;
  let part: Promise<{ call: CallTool; close(): void | Promise<void> }>;
  let again: NodeJS.Timeout | undefined;
  let pause = PAUSE_MS;

  const findPart = async () => {
    // A clock that stands still while the computer sleeps, on most of them.
    for (const end = performance.now() + LOOK_MS; ; ) {
      if (closing) throw new GoneError();
      try {
        return await lead();
      } catch (error) {
        if (!(error instanceof FolderInUseError)) throw unusable(error);
      }
      const shared = await joinRelay(folder).catch(() => null);
      if (shared) return follow(shared);
      if (performance.now() > end) {
        throw new RelayError(
          "internal",
          "Another process on this computer has the relay, but doesn't answer.",
          "Close the other AI apps that use Image Frame, and try again.",
        );
      }
      // Not all at the same moment, when several wait for the same thing.
      await sleep(50 + Math.random() * 200);
    }
  };
  const lead = async () => {
    const startedAt = performance.now();
    const own = start();
    const sharing = await share(folder, own.call, own.checkup).catch((error: unknown) => {
      console.warn("Other AI apps can't use the relay while this one runs.", String(error));
      return null;
    });
    const close = () => {
      sharing?.close();
      return own.close();
    };
    void own.broken.then(async () => {
      if (closing) return;
      console.error("The relay starts again, because its data could not be stored.");
      if (performance.now() - startedAt > WORKED_MS) pause = PAUSE_MS;
      const wait = pause;
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
      look(close().then(() => sleep(wait)));
    });
    return { call: own.call, close };
  };
  const follow = (shared: Shared) => {
    void shared.gone.then(() => {
      if (!closing) look();
    });
    return shared;
  };
  const look = (first: Promise<unknown> = Promise.resolve()) => {
    clearTimeout(again);
    const mine = first.then(findPart);
    part = mine;
    mine.catch((error: unknown) => {
      if (closing || part !== mine) return;
      console.error("The relay could not be started.", String(error));
      again = setTimeout(look, AGAIN_MS).unref();
    });
  };
  look();

  return {
    call: async (name, given) => {
      // With an id of its own, a picture that has to be handed over twice is still sent once.
      const input =
        name === "send_picture" ? { request_id: randomUUID(), ...(given as object) } : given;
      const startedAt = performance.now();
      for (let tries = 1; ; tries++) {
        let found: Awaited<typeof part>;
        const current = part;
        try {
          found = await (name === "wait_for_task" ? inTime(current, input, startedAt) : current);
        } catch (error) {
          // The search goes on.
          if (error instanceof LateError) throw error;
          // For the next call. Only the first one to notice starts it.
          if (part === current) look();
          throw error;
        }
        try {
          return await found.call(name, restOf(name, input, startedAt));
        } catch (error) {
          if (!(error instanceof GoneError)) throw error;
          if (name === "send_command" || tries >= 3) {
            throw new RelayError(
              "internal",
              "The AI app that ran the relay was closed before it answered.",
              "It may have been done, so look at the frame before trying again.",
            );
          }
          // The end of a connection is noticed by both, and may not have got to the other one yet.
          if (part === current) look();
        }
      }
    },
    close: async () => {
      closing = true;
      clearTimeout(again);
      const found = await part.catch(() => null);
      await found?.close();
    },
  };
}

/** The time of a wait is over, and no relay is found yet. */
class LateError extends RelayError {
  constructor() {
    super(
      "internal",
      "No relay could be reached on this computer in time.",
      "The task is kept. Ask about it again in a moment.",
    );
  }
}

/**
 * Ends the search for a relay when the time of a wait is over. A short wait still gets a whole search,
 * so that its own message comes first.
 */
async function inTime<T>(part: Promise<T>, input: unknown, startedAt: number): Promise<T> {
  const { max_seconds } = input as { max_seconds: number };
  const end = startedAt + Math.max(max_seconds * 1000, LOOK_MS + 2_000);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LateError()), end - performance.now());
  });
  return Promise.race([part, late]).finally(() => clearTimeout(timer));
}

/** Finding a relay, or the next one, counts as waiting too, because apps give up on a long call. */
function restOf(name: string, input: unknown, startedAt: number): unknown {
  if (name !== "wait_for_task") return input;
  const { max_seconds } = input as { max_seconds: number };
  const waited = (performance.now() - startedAt) / 1000;
  return { ...(input as object), max_seconds: Math.max(0, max_seconds - waited) };
}

/** Says what kind of thing is wrong, without the path, which has the owner's name in it. */
function unusable(error: unknown): RelayError {
  console.error("The relay's folder can't be used.", String(error));
  const { code, errstr } = error as { code?: string; errstr?: string };
  return new RelayError(
    "internal",
    `The relay can't use the folder on this computer that keeps its data${errstr || code ? ` (${errstr ?? code})` : ""}.`,
    "Its owner can see more in this app's log. It tries again by itself.",
    { cause: error },
  );
}
