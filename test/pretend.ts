/** What the tests of whole releases share: releases that were never made, and what the install page says. */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import type { Latest } from "../src/version.ts";

/** The settings of the install page that say which versions are out, and which were stopped. */
interface Settings {
  RELEASE_TAG: string;
  OLDEST_GOOD: string;
  STOPPED: string;
  LEAKED: string;
  NPX: Latest;
  DOCKER: Latest;
}

const root = join(import.meta.dirname, "..");
/** Inside this repository, so that the copies find its packages. */
const folder = join(root, "dist/pretend");

/**
 * Copies what a release is built from, with another version, and builds it with that release's own script.
 * Answers the folder of the copy.
 */
export function pretendRelease(way: "npm" | "docker", version: string): string {
  const copy = join(folder, `${way}-${version}`);
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(copy, { recursive: true });
  for (const name of ["src", "scripts", "npm"]) {
    cpSync(join(root, name), join(copy, name), { recursive: true });
  }
  for (const name of ["package.json", "npm/package.json"]) {
    const about = JSON.parse(readFileSync(join(root, name), "utf8"));
    writeFileSync(join(copy, name), JSON.stringify({ ...about, version }));
  }
  execFileSync(process.execPath, [`scripts/build-${way}.mjs`], { cwd: copy, stdio: "inherit" });
  return copy;
}

/** The settings of the real install page, as they are now. */
export function pageSettings(): Settings {
  const config = readFileSync(join(root, "installer/wrangler.jsonc"), "utf8");
  return JSON.parse(config.replace(/^\s*\/\/.*$/gm, "")).vars;
}

/** What `/latest.json` would say with these changes to the settings. The real page answers it. */
export async function latestJson(changes: Partial<Settings>): Promise<string> {
  const outfile = join(folder, `page-${process.pid}.mjs`);
  await build({
    entryPoints: [join(root, "installer/src/index.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "warning",
  });
  const { default: page } = await import(pathToFileURL(outfile).href);
  rmSync(outfile);
  const request = new Request("https://onboarding.image-frame.com/latest.json");
  const response: Response = await page.fetch(request, { ...pageSettings(), ...changes });
  if (!response.ok) throw new Error(`The install page answered ${response.status}.`);
  return response.text();
}

/** As if this much time had passed while the relay was off. */
export function later(minutes: number): string {
  const ms = minutes * 60_000;
  const back = (column: string) => `${column} = ${column} - ${ms}`;
  const frames = ["rested_from", "polled_at", "changed_at", "seen_at"].map(back);
  const tasks = ["created_at", "sent_at", "ended_at"].map(back);
  return `UPDATE frames SET ${frames};
    UPDATE tasks SET ${tasks}, not_before = max(0, not_before - ${ms});
    UPDATE latest SET ${back("asked_at")};`;
}

/** The same for made-up frames that the relay keeps itself: the picture on its way to one gets further. */
export const laterInDemo = (minutes: number): string =>
  `${later(minutes)}
    UPDATE demo SET state = json_set(state, '$.pending[0].showAt',
      json_extract(state, '$.pending[0].showAt') - ${minutes * 60_000})
      WHERE json_array_length(state, '$.pending') > 0;`;
