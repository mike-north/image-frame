import { statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Checkup, type Finding, findings, type Place } from "../checkup.ts";
import { HELP_URL, report } from "../report.ts";
import { FolderInUseError } from "./database.ts";
import type { OpenRelay } from "./open.ts";
import { joinRelay } from "./share.ts";

/** How long to look for the relay that has the folder. One that starts or stops needs a moment. */
const LOOK_MS = 8_000;
const WIDTH = 78;
const LINE = "-".repeat(WIDTH);
const MARKS: Record<Finding["kind"], string> = {
  todo: "[TO DO]",
  note: "[NOTE]",
  works: "[WORKS]",
};

/**
 * What the owner should know, as text for a terminal. It asks the relay that is running, or else looks
 * at what the last one left. Nothing is sent, and nobody on the internet is asked.
 */
export async function check(folder: string, look: () => OpenRelay, place: Place): Promise<string> {
  const head = `The relay's data: ${folder}\nIf your AI app's settings name another IMAGE_FRAME_FOLDER, give it here too.`;
  const facts = await ask(folder, look).catch((error: unknown) => {
    if (error instanceof NoAnswerError) throw error;
    throw new Error(unreadable(folder, error), { cause: error });
  });
  if (!facts) {
    const none =
      "No relay has run with this folder yet. Add Image Frame to an AI app on this computer, and ask it to list your frames.";
    return `${head}\n\n${wrap(none, "")}\n`;
  }
  const { checkup, runs } = facts;
  const state = runs
    ? "It is running now."
    : "It isn't running now. This is what it knew when it last ran. Waiting pictures are sent once an AI app starts it.";
  const found = findings(checkup, { ...place, sleeps: !runs }).map(({ kind, title, text, link }) =>
    [`${MARKS[kind]} ${clean(title)}`, wrap(clean(text)), ...(link ? [`  ${link.url}`] : [])].join(
      "\n",
    ),
  );
  const help = `To ask for help, go to ${HELP_URL}\nCopy only what is between the two lines below. It holds no names, keys, ids or addresses, and the rest may.`;
  const copy = `${LINE}\n${report(checkup, { sleeps: !runs })}\n${LINE}`;
  return `${[head, wrap(state, ""), ...found, help, copy].join("\n\n")}\n`;
}

class NoAnswerError extends Error {}

/** Null if no relay ever ran with this folder. */
async function ask(
  folder: string,
  look: () => OpenRelay,
): Promise<{ checkup: Checkup; runs: boolean } | null> {
  // Not being allowed to look is something else, and throws.
  if (!statSync(join(folder, "relay.db"), { throwIfNoEntry: false })) return null;
  for (const end = performance.now() + LOOK_MS; ; ) {
    try {
      const open = look();
      try {
        return { checkup: open.checkup(), runs: false };
      } finally {
        await open.close();
      }
    } catch (error) {
      if (!(error instanceof FolderInUseError)) throw error;
    }
    const shared = await joinRelay(folder).catch(() => null);
    if (shared) {
      try {
        return { checkup: await shared.checkup(), runs: true };
      } catch {
        // It just stopped, or it is another version that doesn't know the question.
      } finally {
        shared.close();
      }
    }
    if (performance.now() > end) {
      throw new NoAnswerError(
        "A relay is running, but it doesn't answer. Restart the AI apps that use Image Frame, and try again.",
      );
    }
    await sleep(200);
  }
}

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function unreadable(folder: string, error: unknown): string {
  const { errcode } = error as { errcode?: number };
  const isDamaged = errcode === SQLITE_CORRUPT || errcode === SQLITE_NOTADB;
  const advice = isDamaged
    ? "Its file relay.db is damaged. Close the AI apps that use Image Frame, give the folder another name, and connect your frames again."
    : "Check that the folder and the files in it belong to your user account, and that the disk isn't full.";
  const why = error instanceof Error ? error.message : String(error);
  return `The relay's data can't be read: ${folder}\n\n${wrap(advice, "")}\n\nThe computer said: ${clean(why)}`;
}

/** Names come from the frames' maker, and a terminal obeys some characters. Others turn the text around. */
const clean = (text: string): string => text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ");

function wrap(text: string, indent = "  "): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && indent.length + line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line].map((each) => indent + each).join("\n");
}
