import { type BigIntStats, chmodSync, closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Sql, SqlRow, SqlRows } from "../host.ts";

/** Another process is already running a relay with this folder. */
export class FolderInUseError extends Error {
  override readonly name = "FolderInUseError";
}

/** Tells a file from a copy of it. */
export interface FileMark {
  /**
   * Its number in the file system. A new file can get the number of one that was deleted, and some file
   * systems give out new numbers each time.
   */
  number: string;
  /** When it was made. On a Mac and Windows, a copy may keep it. */
  made: string;
  /** False where the file system doesn't say when. Node then gives nothing, or the time of the last change. */
  isSure: boolean;
}

/** Exported for the tests. */
export const markOf = (
  { ino, birthtimeNs, ctimeNs }: Pick<BigIntStats, "ino" | "birthtimeNs" | "ctimeNs">,
  isNew = false,
): FileMark => ({
  number: String(ino),
  made: String(birthtimeNs),
  // Both times of a file that was just made may be the same.
  isSure: birthtimeNs > 0n && (isNew || birthtimeNs !== ctimeNs),
});

export interface Database {
  sql: Sql;
  file: FileMark;
  /** Makes sure that everything written so far is stored. Throws if it can't be. */
  store(): void;
  /** Resolves when something could not be stored. From then on it refuses everything but closing. */
  broken: Promise<void>;
  close(): void;
}

/**
 * Opens the relay's database in a folder that only its owner can read. It stays locked until it is
 * closed or the process ends in any way, because two relays at once would break the frames' limits.
 *
 * Nothing else in this process may open the file, not even to read it: on macOS and Linux, closing it
 * again would give up the lock.
 */
export function openDatabase(folder: string): Database {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && (statSync(folder).mode & 0o022) !== 0) {
    console.warn("Others on this computer can change the folder with the relay's data.");
  }
  const path = join(folder, "relay.db");
  // Made here, because SQLite would let others read it. Its journal gets the same permissions.
  let isNew = false;
  try {
    closeSync(openSync(path, "wx", 0o600));
    isNew = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  chmodSync(path, 0o600);
  const database = new DatabaseSync(path);
  try {
    // In this mode, SQLite keeps the lock that the first write takes.
    database.exec(
      "PRAGMA secure_delete = ON; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;",
    );
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new FolderInUseError(`Another relay is already using ${folder} .`);
  }
  const writes = new Writes(database);
  return {
    file: markOf(statSync(path, { bigint: true }), isNew),
    sql: toSql(database, writes),
    store: () => writes.store(),
    broken: writes.broken,
    close: () => {
      try {
        writes.store();
      } catch (error) {
        console.error("The last of the relay's data could not be stored.", error);
      }
      database.close();
    },
  };
}

const SQLITE_BUSY = 5;

/**
 * Stores everything that is written without waiting in between together, or none of it, as Cloudflare
 * does. The relay counts on that: a crash can't leave half of a change behind.
 */
class Writes {
  readonly #database: DatabaseSync;
  #open = false;
  #failure: unknown;
  #break: () => void = () => {};
  readonly broken = new Promise<void>((resolve) => {
    this.#break = resolve;
  });

  constructor(database: DatabaseSync) {
    this.#database = database;
  }

  run<Result>(write: () => Result): Result {
    this.#begin();
    try {
      return write();
    } catch (error) {
      // A full disk also undoes what was written just before.
      if (!this.#database.isTransaction) this.#fail(error);
      throw error;
    }
  }

  #begin(): void {
    this.mustWork();
    if (this.#open) return;
    this.#database.exec("BEGIN IMMEDIATE");
    this.#open = true;
    queueMicrotask(() => {
      try {
        this.store();
      } catch (error) {
        console.error("The relay's data could not be stored. Start the relay again.", error);
      }
    });
  }

  store(): void {
    this.mustWork();
    if (!this.#open) return;
    this.#open = false;
    try {
      this.#database.exec("COMMIT");
    } catch (error) {
      // The relay already went on as if it were stored, so from here on it must not do anything.
      this.#fail(error);
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #fail(error: unknown): void {
    this.#failure = error;
    this.#break();
  }

  mustWork(): void {
    if (this.#failure)
      throw new Error("The relay's data could not be stored.", { cause: this.#failure });
  }
}

/** Makes Node's database look like the one on Cloudflare. */
function toSql(database: DatabaseSync, writes: Writes): Sql {
  return {
    exec<Row extends SqlRow>(query: string, ...values: unknown[]): SqlRows<Row> {
      // Node runs only the first of several statements when it prepares them.
      if (values.length === 0 && /;\s*\S/.test(query)) {
        writes.run(() => database.exec(query));
        return toRows<Row>([], 0);
      }
      writes.mustWork();
      const statement = database.prepare(query);
      const given = values as SQLInputValue[];
      if (statement.columns().length > 0) return toRows(statement.all(...given) as Row[], 0);
      return toRows<Row>([], Number(writes.run(() => statement.run(...given).changes)));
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
