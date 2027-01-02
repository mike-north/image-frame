/** What the container runs. It reads the settings, and serves the relay until Docker stops it. */
import { readFileSync } from "node:fs";
import { MIN_PASSPHRASE } from "../front.ts";
import type { Upgrade } from "../version.ts";
import { FolderInUseError } from "./database.ts";
import { type Serving, serve } from "./serve.ts";
import { readVersionCheck } from "./version-check.ts";

const PORT = 8787;
const FOLDER = "/data";

const GUIDE = "https://github.com/mike-north/image-frame/blob/main/guides/upgrading.md#with-docker";
const change = (newest: string) =>
  `Change the version in compose.yaml to v${newest}, then run: docker compose up --detach --build`;
/** Exported for the tests. */
export const UPGRADE: Upgrade = {
  url: GUIDE,
  nextStep: (newest) =>
    newest ? `${change(newest)} (see ${GUIDE} )` : `The owner can upgrade it as ${GUIDE} says.`,
  advice: (newest) =>
    `Version ${newest} is out. ${change(newest)} . The frames, apps and passphrase stay as they are.`,
};

class SettingError extends Error {}

/** Exported for the tests. */
export function readSettings(env: NodeJS.ProcessEnv) {
  const origin = originFrom(env.PUBLIC_URL);
  const behindProxy = yesOrNo(env, "BEHIND_PROXY");
  if (behindProxy && !origin) {
    throw new SettingError("BEHIND_PROXY needs PUBLIC_URL too: the https address of your proxy.");
  }
  return {
    passphrase: passphraseFrom(env),
    origin,
    behindProxy,
    demo: yesOrNo(env, "DEMO_FRAMES"),
    lookUpVersions: readVersionCheck(env),
  };
}

function passphraseFrom({ OWNER_PASSPHRASE, OWNER_PASSPHRASE_FILE }: NodeJS.ProcessEnv): string {
  if (OWNER_PASSPHRASE && OWNER_PASSPHRASE_FILE) {
    throw new SettingError("Set OWNER_PASSPHRASE or OWNER_PASSPHRASE_FILE, not both.");
  }
  let passphrase = OWNER_PASSPHRASE ?? "";
  if (OWNER_PASSPHRASE_FILE) {
    try {
      // Editors end a file with a new line, which nobody means as part of it.
      passphrase = readFileSync(OWNER_PASSPHRASE_FILE, "utf8").replace(/\r?\n$/, "");
    } catch {
      throw new SettingError(
        `The file that OWNER_PASSPHRASE_FILE names can't be read. It must be there, and user ${process.getuid?.()} must be allowed to read it.`,
      );
    }
  }
  if (passphrase.length < MIN_PASSPHRASE) {
    throw new SettingError(
      `Make up a passphrase of at least ${MIN_PASSPHRASE} characters, and set it as OWNER_PASSPHRASE, or put it in a file and name that in OWNER_PASSPHRASE_FILE.`,
    );
  }
  return passphrase;
}

function originFrom(text: string | undefined): string | null {
  if (!text) return null;
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url?.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new SettingError(
      "PUBLIC_URL must be an address like https://relay.example, with https and no more.",
    );
  }
  return url.origin;
}

function yesOrNo(env: NodeJS.ProcessEnv, name: string): boolean {
  const text = env[name] || "false";
  if (text !== "true" && text !== "false") {
    throw new SettingError(`${name} must be "true" or "false".`);
  }
  return text === "true";
}

/** For Docker's health check, which has to ask from inside the container. */
async function isHealthy(): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${PORT}/health`, {
    signal: AbortSignal.timeout(4_000),
  });
  // A version that was stopped has to keep running, to say so. Starting it again wouldn't help.
  const { status } = (await response.json()) as { status: string };
  return status === "ok" || status === "stopped";
}

/** For problems that the owner can solve. */
function explain(error: unknown): string | null {
  if (error instanceof SettingError) return error.message;
  if (error instanceof FolderInUseError) {
    return `Another container is already using this ${FOLDER}. Stop that one first.`;
  }
  const code = (error as { code?: string } | null)?.code ?? "";
  if (["EACCES", "EPERM", "EROFS"].includes(code)) {
    return `The relay can't write to ${FOLDER}. Use a volume, or give the folder on your computer to user ${process.getuid?.()}.`;
  }
  const { errcode } = (error ?? {}) as { errcode?: number };
  // SQLite's codes for a full disk, and for a file that is damaged or not a database.
  if (errcode === 13) return `The disk that holds ${FOLDER} is full.`;
  if (errcode === 11 || errcode === 26) {
    return `The relay's database in ${FOLDER} is damaged. Put back a backup, or start with an empty folder and connect the frames and apps again.`;
  }
  return null;
}

async function start(): Promise<void> {
  const { origin, ...settings } = readSettings(process.env);
  let serving: Serving | undefined;
  let exitCode: number | undefined;
  const stop = (code: number) => {
    exitCode = Math.max(exitCode ?? 0, code);
    // Nothing is lost by ending while it still starts.
    if (!serving) process.exit(exitCode);
    return serving.stop().then(
      () => process.exit(exitCode),
      (error: unknown) => {
        console.error("The relay didn't stop cleanly.", error);
        process.exit(1);
      },
    );
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop(0));
  serving = await serve({
    ...settings,
    origin,
    host: "0.0.0.0",
    port: PORT,
    folder: FOLDER,
    passphraseIsIn: "where you start the container",
    upgrade: UPGRADE,
    runsAs: "docker",
  });
  if (origin && !settings.behindProxy) {
    console.warn(
      "PUBLIC_URL is set, but not BEHIND_PROXY. If visitors come through a tunnel or proxy, wrong passphrases of strangers can lock you out. Set BEHIND_PROXY to true.",
    );
  }
  const frames = settings.demo ? ", with made-up frames" : "";
  console.log(
    `The relay is ready${frames}. Open ${origin ?? `http://localhost:${PORT}`}/owner to set it up.`,
  );
  void serving.broken.then(() => {
    const next =
      exitCode === undefined
        ? " With a restart policy, as in the guide, Docker starts it again."
        : "";
    console.error(
      `The relay stops, because it can't store its data in ${FOLDER} any more. Is the disk full?${next}`,
    );
    return stop(1);
  });
}

if (process.argv[2] === "health") {
  process.exit((await isHealthy().catch(() => false)) ? 0 : 1);
} else if (process.argv[2] === "start") {
  await start().catch((error: unknown) => {
    console.error(explain(error) ?? error);
    process.exit(1);
  });
}
