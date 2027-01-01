import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { RelayError } from "../errors.ts";
import type { CallTool } from "../mcp.ts";
import { FolderInUseError } from "./database.ts";
import { GoneError, joinRelay, type Shared, share } from "./share.ts";

/** How long to look for a relay before giving up. One that is stopping needs some seconds. */
const LOOK_MS = 15_000;

/** A relay that runs in this process, for everyone who uses the folder. */
export interface OwnRelay {
  call: CallTool;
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

  const findPart = async () => {
    for (const end = Date.now() + LOOK_MS; ; ) {
      if (closing) throw new GoneError();
      try {
        return await lead();
      } catch (error) {
        if (!(error instanceof FolderInUseError)) throw error;
      }
      const shared = await joinRelay(folder).catch(() => null);
      if (shared) return follow(shared);
      if (Date.now() > end) {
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
    const own = start();
    const sharing = await share(folder, own.call).catch((error: unknown) => {
      console.warn("Other AI apps can't use the relay while this one runs.", String(error));
      return null;
    });
    return {
      call: own.call,
      close: () => {
        sharing?.close();
        return own.close();
      },
    };
  };
  const follow = (shared: Shared) => {
    void shared.gone.then(() => {
      if (!closing) look();
    });
    return shared;
  };
  const look = () => {
    part = findPart();
    // Whoever calls a tool hears of it, and looks again.
    part.catch((error: unknown) => {
      if (!closing) console.error("The relay could not be started.", String(error));
    });
  };
  look();

  return {
    call: async (name, given) => {
      // With an id of its own, a picture that has to be handed over twice is still sent once.
      const input =
        name === "send_picture" ? { request_id: randomUUID(), ...(given as object) } : given;
      for (let tries = 1; ; tries++) {
        let found: Awaited<typeof part>;
        const current = part;
        try {
          found = await current;
        } catch (error) {
          // For the next call. Only the first one to notice starts it.
          if (part === current) look();
          throw error;
        }
        try {
          return await found.call(name, input);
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
      const found = await part.catch(() => null);
      await found?.close();
    },
  };
}
