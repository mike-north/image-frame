import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Sql, SqlRow, SqlRows } from "../host.ts";

/** Another process is already running a relay with this folder. */
export class FolderInUseError extends Error {
  override readonly name = "FolderInUseError";
}

export interface Database {
  sql: Sql;
  close(): void;
}

/**
 * Opens the relay's database in a folder that only its owner can read. It stays locked until it is
 * closed or the process ends in any way, because two relays at once would break the frames' limits.
 */
export function openDatabase(folder: string): Database {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, "relay.db");
  // Made here, because SQLite would let others read it. Its journal gets the same permissions.
  closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const database = new DatabaseSync(path);
  try {
    // In this mode, SQLite keeps the lock that the first write takes.
    database.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new FolderInUseError(`Another relay is already using ${folder} .`);
  }
  return { sql: toSql(database), close: () => database.close() };
}

const SQLITE_BUSY = 5;

/** Makes Node's database look like the one on Cloudflare. */
function toSql(database: DatabaseSync): Sql {
  return {
    exec<Row extends SqlRow>(query: string, ...values: unknown[]): SqlRows<Row> {
      // Node runs only the first of several statements when it prepares them.
      if (values.length === 0 && /;\s*\S/.test(query)) {
        database.exec(query);
        return toRows<Row>([], 0);
      }
      const statement = database.prepare(query);
      const given = values as SQLInputValue[];
      if (statement.columns().length > 0) return toRows(statement.all(...given) as Row[], 0);
      return toRows<Row>([], Number(statement.run(...given).changes));
    },
  };
}

function toRows<Row>(rows: Row[], rowsWritten: number): SqlRows<Row> {
  return {
    rowsWritten,
    toArray: () => rows,
    one: () => {
      const [row] = rows;
      if (row === undefined || rows.length > 1) {
        throw new Error(`Expected exactly one row, but there are ${rows.length}.`);
      }
      return row;
    },
  };
}
