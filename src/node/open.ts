import type { Backend } from "../backends/backend.ts";
import { createBackends, createFetch } from "../backends/index.ts";
import { samsung } from "../backends/samsung/index.ts";
import type { Sql, Vault } from "../host.ts";
import { Relay } from "../relay.ts";
import type { Upgrade } from "../version.ts";
import { openDatabase } from "./database.ts";
import { SamsungHome, type SamsungOptions } from "./samsung/home.ts";

/** The clock is read at least this often, because a timer stands still while a computer sleeps. */
const MAX_SLEEP_MS = 30_000;
/** After an alarm that failed for a reason nobody foresaw. */
const RETRY_MS = 60_000;
/** How long closing waits for what is under way. What was sent is stored, so none of it is lost. */
const CLOSE_WAIT_MS = 5_000;

export interface OpenOptions {
  /** Holds everything the relay keeps. It is made if it isn't there, for its owner only. */
  folder: string;
  upgrade: Upgrade;
  /** The makers it offers. Left out: every maker, also those that can be reached only from home. */
  backends?: Backend[];
  /** The way to the makers. Left out: the internet. */
  fetch?: typeof fetch;
  vault?: Vault;
  whileWaiting?: string;
  /** Only for tests, whose made-up TVs are on this computer. */
  samsungTvs?: Omit<SamsungOptions, "secrets">;
}

export interface OpenRelay {
  relay: Relay;
  /** For what the host itself keeps, in tables of its own. */
  sql: Sql;
  /** Lets what is under way finish, for some seconds at most, and frees the folder. */
  close(): Promise<void>;
}

/**
 * Runs the relay in Node. What was due while it didn't run is done soon after. Throws a
 * `FolderInUseError` while another process has the folder.
 */
export function openRelay({
  folder,
  upgrade,
  backends,
  fetch = createFetch(false),
  vault,
  whileWaiting,
  samsungTvs,
}: OpenOptions): OpenRelay {
  const { sql, close } = openDatabase(folder);
  const working = new Set<Promise<unknown>>();
  let timer: NodeJS.Timeout | undefined;
  let wakeAt = Number.POSITIVE_INFINITY;
  let ringing = false;
  let closing: Promise<void> | undefined;

  const background = (work: Promise<unknown>): void => {
    const done = work
      .catch((error: unknown) => console.error("Unexpected failure", error))
      .finally(() => working.delete(done));
    working.add(done);
  };
  const ring = async () => {
    ringing = true;
    wakeAt = Number.POSITIVE_INFINITY;
    try {
      await relay.alarm();
    } catch (error) {
      console.error("Unexpected failure", error);
      wakeAt = Math.min(wakeAt, Date.now() + RETRY_MS);
    } finally {
      ringing = false;
      arm();
    }
  };
  const arm = () => {
    clearTimeout(timer);
    if (closing || ringing || wakeAt === Number.POSITIVE_INFINITY) return;
    const wait = Math.max(0, Math.min(wakeAt - Date.now(), MAX_SLEEP_MS));
    timer = setTimeout(() => (wakeAt <= Date.now() ? background(ring()) : arm()), wait);
  };

  const offered = backends ?? [...createBackends().values(), samsung()];
  const makers = new Map(offered.map((each) => [each.id, each]));
  const home = new SamsungHome({
    ...samsungTvs,
    secrets: {
      get: (name) => relay.secrets.get(name),
      set: (name, value) => relay.secrets.set(name, value),
    },
  });
  const open = (): Relay =>
    new Relay({
      sql,
      wakeAt: (time) => {
        wakeAt = time;
        arm();
      },
      background,
      backends: makers,
      fetch: home.over(fetch),
      upgrade,
      ...(vault && { vault }),
      ...(whileWaiting && { whileWaiting }),
    });
  let relay: Relay;
  try {
    relay = open();
    relay.resume();
  } catch (error) {
    clearTimeout(timer);
    close();
    throw error;
  }

  return {
    relay,
    sql,
    close: () => {
      closing ??= (async () => {
        clearTimeout(timer);
        let late: NodeJS.Timeout | undefined;
        const enough = new Promise((resolve) => {
          late = setTimeout(resolve, CLOSE_WAIT_MS);
        });
        await Promise.race([Promise.all(working), enough]);
        clearTimeout(late);
        close();
      })();
      return closing;
    },
  };
}
