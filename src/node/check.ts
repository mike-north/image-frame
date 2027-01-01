import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Checkup, type Finding, findings, type Place } from "../checkup.ts";
import { FolderInUseError } from "./database.ts";
import type { OpenRelay } from "./open.ts";
import { joinRelay } from "./share.ts";

/** How long to look for the relay that has the folder. One that starts or stops needs a moment. */
const LOOK_MS = 8_000;
const WIDTH = 78;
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
  if (!existsSync(join(folder, "relay.db"))) {
    return `${head}\n\nNo relay has run with this folder yet. Add Image Frame to an AI app on this computer,\nand ask it to list your frames.\n`;
  }
  const { checkup, runs } = await facts(folder, look);
  const state = runs
    ? "It is running now."
    : "It isn't running now. This is what it knew when it last ran. Waiting pictures are sent once an AI app starts it.";
  const found = findings(checkup, place).map(({ kind, title, text, link }) =>
    [`${MARKS[kind]} ${clean(title)}`, wrap(clean(text)), ...(link ? [`  ${link.url}`] : [])].join(
      "\n",
    ),
  );
  return `${[head, wrap(state, ""), ...found].join("\n\n")}\n`;
}

async function facts(
  folder: string,
  look: () => OpenRelay,
): Promise<{ checkup: Checkup; runs: boolean }> {
  for (const end = performance.now() + LOOK_MS; ; ) {
    try {
      const open = look();
      try {
        return { checkup: open.relay.checkup(), runs: false };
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
      throw new Error(
        "A relay is running, but it doesn't answer. Restart the AI apps that use Image Frame, and try again.",
      );
    }
    await sleep(200);
  }
}

/** Names come from the frames' maker, and a terminal obeys some characters. */
const clean = (text: string): string => text.replace(/\p{Cc}+/gu, " ");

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
