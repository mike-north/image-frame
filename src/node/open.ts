import { version } from "../../package.json";
import type { Backend } from "../backends/backend.ts";
import { demoFetch, switchDemo } from "../backends/demo.ts";
import { createBackends } from "../backends/index.ts";
import { samsung } from "../backends/samsung/index.ts";
import type { Checkup } from "../checkup.ts";
import type { Sql, Vault } from "../host.ts";
import { Relay } from "../relay.ts";
import type { Upgrade } from "../version.ts";
import { type FileMark, openDatabase } from "./database.ts";
import { type LinkOptions, openLinks } from "./links.ts";
import { SamsungHome, type SamsungOptions } from "./samsung/home.ts";

/** The clock is read at least this often, because a timer stands still while a computer sleeps. */
const MAX_SLEEP_MS = 30_000;
/** A timer this late means that the computer slept. */
const LATE_MS = 60_000;
/** An alarm may be due again at once, but this often in a row means that something is broken. */
const MAX_IN_A_ROW = 10;
const RETRY_MS = 60_000;
/** How long closing waits for what is under way. What was sent is stored, so none of it is lost. */
const CLOSE_WAIT_MS = 5_000;

export interface OpenOptions {
  /** Holds everything the relay keeps. It is made if it isn't there, for its owner only. */
  folder: string;
  upgrade: Upgrade;
  runsAs: "npx" | "docker";
  /** See `readVersionCheck`. Left out: true. */
  lookUpVersions?: boolean;
  /** Made-up frames instead of real ones. */
  demo?: boolean;
  /** The makers it offers. Left out: every maker, also those that can be reached only from home. */
  backends?: Backend[];
  /** The way to the makers. Left out: the internet. */
  fetch?: typeof fetch;
  vault?: Vault;
  whileWaiting?: string;
  /** Only to look at what is kept: nothing is sent or looked up by itself. */
  still?: boolean;
  /** Only for tests, whose made-up TVs and servers are on this computer. */
  samsungTvs?: Omit<SamsungOptions, "secrets">;
  links?: LinkOptions;
}

export interface OpenRelay {
  relay: Relay;
  /** What the owner should know. With `still`, it is about the version that ran last. */
  checkup(): Checkup;
  /** For what the host itself keeps, in tables of its own. */
  sql: Sql;
  /** Resolves when it can't store anything any more, as on a full disk. Close it then, and open another. */
  broken: Promise<void>;
  /**
   * Lets background work finish, for some seconds at most, and frees the folder. Answer the requests
   * that are under way first.
   */
  close(): Promise<void>;
}

/**
 * Runs the relay in Node. What was due while it didn't run is done soon after. Throws a
 * `FolderInUseError` while another process has the folder.
 */
export function openRelay({
  folder,
  upgrade,
  runsAs,
  lookUpVersions = true,
  demo = false,
  backends,
  fetch = (input, init) => globalThis.fetch(input, init),
  vault,
  whileWaiting,
  still = false,
  samsungTvs,
  links,
}: OpenOptions): OpenRelay {
  const { sql, file, store, broken, close } = openDatabase(folder);
  const working = new Set<Promise<unknown>>();
  let timer: NodeJS.Timeout | undefined;
  let wakeAt = Number.POSITIVE_INFINITY;
  let ringing = false;
  /** How many alarms in a row were due again at once. */
  let inARow = 0;
  /** When there should have been a sign of life. */
  let expectedBy = Number.POSITIVE_INFINITY;
  let slept = false;
  let closing: Promise<void> | undefined;

  const background = (work: Promise<unknown>): void => {
    const done = work
      .catch((error: unknown) => console.error("Unexpected failure", error))
      .finally(() => working.delete(done));
    working.add(done);
  };
  const noticeSleep = () => {
    if (Date.now() > expectedBy + LATE_MS) {
      slept = true;
      wakeAt = Date.now();
    }
    // The clock was set back. The relay has to plan again, or it would wait for the old time.
    if (expectedBy < Number.POSITIVE_INFINITY && Date.now() < expectedBy - MAX_SLEEP_MS - LATE_MS) {
      wakeAt = Date.now();
    }
    expectedBy = Number.POSITIVE_INFINITY;
  };
  const ring = async () => {
    ringing = true;
    expectedBy = Date.now() + LATE_MS;
    wakeAt = Number.POSITIVE_INFINITY;
    try {
      if (slept) relay.queue.resume();
      slept = false;
      await relay.alarm();
      inARow = wakeAt <= Date.now() ? inARow + 1 : 0;
    } catch (error) {
      console.error("Unexpected failure", error);
      inARow = MAX_IN_A_ROW;
    } finally {
      ringing = false;
      if (inARow >= MAX_IN_A_ROW) wakeAt = Date.now() + RETRY_MS;
      arm();
    }
  };
  const arm = () => {
    clearTimeout(timer);
    if (still || closing || ringing) return;
    noticeSleep();
    if (wakeAt === Number.POSITIVE_INFINITY) return;
    const wait = Math.max(0, Math.min(wakeAt - Date.now(), MAX_SLEEP_MS));
    expectedBy = Date.now() + wait;
    timer = setTimeout(() => {
      noticeSleep();
      if (wakeAt <= Date.now()) background(ring());
      else arm();
    }, wait);
  };

  // The makers that are reached only from home have no made-up frames.
  const offered =
    backends ??
    (demo ? [...createBackends(true).values()] : [...createBackends().values(), samsung()]);
  const makers = new Map(offered.map((each) => [each.id, each]));
  const home = new SamsungHome({
    ...samsungTvs,
    secrets: {
      get: (name) => relay.secrets.get(name),
      set: (name, value) => relay.secrets.set(name, value),
    },
  });
  const open = (): Relay => {
    // Only looking must not delete anything.
    if (demo || !still) switchDemo(sql, demo);
    const toMakers = home.over(demo ? demoFetch(sql) : fetch);
    return new Relay({
      sql,
      store,
      wakeAt: (time) => {
        wakeAt = time;
        arm();
      },
      background,
      backends: makers,
      fetch: async (input, init) => {
        // Otherwise a crash could forget what is being sent, and send it again.
        store();
        return toMakers(input, init);
      },
      openLink: openLinks(links),
      upgrade,
      runsAs,
      lookUpVersions: lookUpVersions && !still,
      ...(vault && { vault }),
      ...(whileWaiting && { whileWaiting }),
    });
  };
  let relay: Relay;
  let ranLast: string;
  try {
    relay = open();
    ranLast = still ? (lastVersion(sql) ?? version) : version;
    if (!still) {
      if (isCopy(sql, file, lastVersion(sql))) relay.queue.restored();
      noteFile(sql, file);
      noteVersion(sql);
      relay.resume();
    }
  } catch (error) {
    clearTimeout(timer);
    close();
    throw error;
  }

  return {
    relay,
    checkup: () => relay.checkup(ranLast),
    sql,
    broken,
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

/**
 * Whether the database was copied since the last start, as when a backup is put back. When in doubt it says
 * no, because a yes costs a waiting picture. So it misses a copy that was written into the old file, a whole
 * disk that was put back, and one on a file system that doesn't say when a file was made.
 *
 * `ranLast` is the version that ran last. One that noted nothing may have used the copy since.
 */
export function isCopy(
  sql: Sql,
  { number, made, isSure }: FileMark,
  ranLast: string | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  sql.exec(KEPT_IN);
  const [last] = sql
    .exec<{ number: string; made: string; is_sure: number; version: string }>(
      "SELECT number, made, is_sure, version FROM kept_in",
    )
    .toArray();
  if (!last?.is_sure || !isSure || last.version !== ranLast) return false;
  const keepsTime = platform === "darwin" || platform === "win32";
  return last.made !== made || (keepsTime && last.number !== number);
}

function noteFile(sql: Sql, { number, made, isSure }: FileMark): void {
  sql.exec(
    "INSERT OR REPLACE INTO kept_in (id, number, made, is_sure, version) VALUES (1, ?, ?, ?, ?)",
    number,
    made,
    Number(isSure),
    version,
  );
}

const KEPT_IN = `CREATE TABLE IF NOT EXISTS kept_in (
  id INTEGER PRIMARY KEY CHECK (id = 1), number TEXT NOT NULL, made TEXT NOT NULL,
  is_sure INTEGER NOT NULL, version TEXT NOT NULL
)`;
const LAST_RUN =
  "CREATE TABLE IF NOT EXISTS last_run (id INTEGER PRIMARY KEY CHECK (id = 1), version TEXT NOT NULL)";

/** The apps may use another version than the one that only looks. */
function noteVersion(sql: Sql): void {
  sql.exec(LAST_RUN);
  sql.exec("INSERT OR REPLACE INTO last_run (id, version) VALUES (1, ?)", version);
}

function lastVersion(sql: Sql): string | null {
  sql.exec(LAST_RUN);
  const [row] = sql.exec<{ version: string }>("SELECT version FROM last_run").toArray();
  return row?.version ?? null;
}
