import type { Sql, SqlRow } from "../src/host.ts";
import { Relay } from "../src/relay.ts";
import { setUpTables } from "../src/schema.ts";
import { INSTALL_PAGE } from "../src/version.ts";
import type { Machine } from "./random.cases.ts";

/** Cloudflare counts the rows that are read and written, and its free plan has a limit on both. */
export interface CountingMachine extends Machine {
  rows(): { read: number; written: number };
}

function counted(
  storage: DurableObjectStorage["sql"],
  done: (cursor: { rowsRead: number; rowsWritten: number }) => void,
): Sql {
  return {
    exec: <Row extends SqlRow>(query: string, ...values: unknown[]) => {
      const cursor = storage.exec<Row>(query, ...values);
      const rows = cursor.toArray();
      done(cursor);
      return {
        rowsWritten: cursor.rowsWritten,
        toArray: () => rows,
        one: () => {
          const [row] = rows;
          if (row === undefined || rows.length > 1)
            throw new Error(`There are ${rows.length} rows.`);
          return row;
        },
      };
    },
  };
}

/** Cloudflare calls an alarm again when it was cut off. */
const ALARM_AGAIN_MS = 2000;

/**
 * As `src/cloudflare.ts` runs it, with an alarm that outlives the relay. Cloudflare doesn't say when it
 * starts the relay again, so nothing calls `resume`.
 */
export function object(storage: DurableObjectStorage["sql"]): CountingMachine {
  let read = 0;
  let written = 0;
  let counts = true;
  const sql = counted(storage, (cursor) => {
    if (!counts) return;
    read += cursor.rowsRead;
    written += cursor.rowsWritten;
  });
  setUpTables(sql);
  sql.exec("INSERT INTO connections (backend, sealed, listed_at) VALUES ('pretend', '', 0)");
  let alarmAt: number | null = null;
  return {
    atHome: false,
    sql: () => sql,
    size: () => storage.databaseSize,
    uncounted: (look) => {
      counts = false;
      try {
        return look();
      } finally {
        counts = true;
      }
    },
    rows: () => ({ read, written }),
    start: ({ backend, alarm, failed, looksUpVersions }) => {
      let ringing = false;
      let stopped = false;
      const arm = () => alarm(alarmAt, ring);
      const ring = () => {
        ringing = true;
        alarmAt = null;
        relay
          .alarm()
          .catch(failed)
          .then(() => {
            if (stopped) return;
            ringing = false;
            arm();
          });
      };
      const relay = new Relay({
        sql,
        wakeAt: (time) => {
          alarmAt = time;
          if (!ringing) arm();
        },
        background: (work) => void work.catch(failed),
        backends: new Map([[backend.id, backend]]),
        fetch: () => Promise.reject(new Error("The tests call nobody.")),
        openLink: null,
        upgrade: INSTALL_PAGE,
        lookUpVersions: looksUpVersions,
      });
      arm();
      return {
        relay,
        stop: async () => {
          stopped = true;
          if (ringing) alarmAt = Date.now() + ALARM_AGAIN_MS;
          alarm(null, ring);
        },
      };
    },
  };
}
