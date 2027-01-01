import { version } from "../package.json";
import { isOlder } from "./queue.ts";

/** Where the owner installs and upgrades the relay. */
export const UPGRADE_URL = "https://onboarding.image-frame.com";
/** Served by that same page, so it always names the version that the page would install. */
export const LATEST_URL = `${UPGRADE_URL}/latest.json`;

/** How the owner gets a newer version, which depends on where the relay runs. */
export interface Upgrade {
  url: string;
  /** What to do when this version was stopped. `newest` is null while it isn't known. */
  nextStep(newest: string | null): string;
  /** What to do when a newer version is out. */
  advice(newest: string): string;
}

/** For a relay on Cloudflare. */
export const INSTALL_PAGE: Upgrade = {
  url: UPGRADE_URL,
  nextStep: () => `The owner can upgrade it at ${UPGRADE_URL} .`,
  advice: () => `It takes a minute at ${UPGRADE_URL} , and the apps stay connected.`,
};

/** What `LATEST_URL` answers. Relays of every version read it, so fields are only ever added. */
export interface Latest {
  version: string;
  /** Anything older has a problem that its owner should know about. */
  oldest_good: string;
  /** Versions with a problem so bad that they must not reach a maker any more. */
  stopped: string[];
  /** Versions that may have let the maker's credentials leak. */
  leaked: string[];
}

export interface VersionInfo {
  version: string;
  /** Null until it could be looked up. */
  latest_version: string | null;
  /** Only there when a newer version is out, and wasn't stopped itself. */
  upgrade_url?: string;
  /** Only there when this version was stopped: why. */
  stopped?: string;
}

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

const isVersion = (value: unknown): value is string =>
  typeof value === "string" && VERSION.test(value);
const versionsIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(isVersion) : [];

/**
 * Takes only plain version numbers, because what is read here is shown to people and AI apps. The
 * answer may have a part for one way of running the relay, and then only that part counts.
 */
export function readLatest(value: unknown, part?: "npx" | "docker"): Latest | null {
  const all = (value ?? {}) as Partial<Latest> & { npx?: unknown; docker?: unknown };
  const own = ((part && all[part]) ?? all) as Partial<Latest>;
  const { version: latest, oldest_good, stopped, leaked } = own;
  if (!isVersion(latest) || !isVersion(oldest_good)) return null;
  return {
    version: latest,
    oldest_good,
    stopped: versionsIn(stopped),
    leaked: versionsIn(leaked),
  };
}

/** Why this version must not reach a maker any more, for people. Null if it may. */
export function whyStopped(latest: Latest | null, own = version): string | null {
  if (!latest?.stopped.includes(own)) return null;
  return `Version ${own} of this relay has a serious problem, so it was stopped. It sends nothing to the frames until it is upgraded. ${newKeys(latest, own)}`.trim();
}

/** What to do about the credentials, if this version may have let them leak. Empty if it didn't. */
export const newKeys = (latest: Latest | null, own = version): string =>
  latest?.leaked.includes(own)
    ? "The credentials from the frames' maker may have leaked, so get new ones from the maker too."
    : "";

export function compare(
  latest: Latest | null,
  upgrade: Upgrade = INSTALL_PAGE,
  own = version,
): VersionInfo {
  const stopped = whyStopped(latest, own);
  return {
    version: own,
    latest_version: latest?.version ?? null,
    ...(latest && canUpgrade(latest, own) && { upgrade_url: upgrade.url }),
    ...(stopped && { stopped }),
  };
}

export const NO_FIX = "No fixed version is out yet, so try again later.";
/** Whether a newer version is out that wasn't stopped itself. */
const canUpgrade = (latest: Latest, own: string) =>
  !latest.stopped.includes(latest.version) && isOlder(own, latest.version);

/** What to do about a version that was stopped. */
export const nextStep = (latest: Latest | null, upgrade: Upgrade, own = version): string =>
  latest && !canUpgrade(latest, own) ? NO_FIX : upgrade.nextStep(latest?.version ?? null);

/** What to do about a newer version, or about a problem in this one. Null if there is nothing to do. */
export function advice(latest: Latest | null, upgrade: Upgrade, own = version): string | null {
  if (!latest) return null;
  if (canUpgrade(latest, own)) return upgrade.advice(latest.version);
  const hasProblem = latest.stopped.includes(own) || isOlder(own, latest.oldest_good);
  return hasProblem ? NO_FIX : null;
}

/** What AI apps tell the owner. Null unless this version has a problem. */
export function notice(latest: Latest | null, upgrade: Upgrade, own = version): string | null {
  if (!latest || !isOlder(own, latest.oldest_good)) return null;
  return `Tell the owner that this relay needs an upgrade, because its version ${own} has a known problem. ${advice(latest, upgrade, own) ?? NO_FIX} ${newKeys(latest, own)}`.trim();
}
