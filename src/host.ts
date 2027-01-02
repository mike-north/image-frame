import type { Backend } from "./backends/backend.ts";
import type { OpenLink } from "./download.ts";
import type { Upgrade } from "./version.ts";

export type SqlValue = string | number | null | ArrayBuffer;
export type SqlRow = Record<string, SqlValue>;

/**
 * A SQLite database: the part of Cloudflare's `SqlStorage` that the relay uses. Everything written
 * without waiting in between is stored together, or none of it.
 */
export interface Sql {
  exec<Row extends SqlRow = SqlRow>(query: string, ...values: unknown[]): SqlRows<Row>;
}

export interface SqlRows<Row> {
  toArray(): Row[];
  /** Throws unless there is exactly one. */
  one(): Row;
  readonly rowsWritten: number;
}

/** Keeps the private key that opens the credentials, where the database isn't safe enough for it. */
export interface Vault {
  /** Puts it away under its public key, and gives what to store in the database instead. */
  put(publicKey: string, privateKey: string): Promise<string>;
  /** Takes what `put` gave. */
  get(publicKey: string, stored: string): Promise<string>;
}

/** What the relay needs from wherever it runs. It is the only one that uses the database. */
export interface Host {
  sql: Sql;
  /**
   * Throws if something written so far couldn't be stored. The relay calls it before it answers. Left
   * out on Cloudflare, which holds back an answer by itself until everything is stored.
   */
  store?(): void;
  /** Calls the relay's `alarm` at this time, in milliseconds since 1970. A later call replaces it. */
  wakeAt(time: number): void;
  /** Lets work go on after an answer was given. */
  background(work: Promise<unknown>): void;
  /** The makers whose frames it can reach from there. */
  backends: Map<string, Backend>;
  /** The way to the makers, or to made-up frames. */
  fetch: typeof fetch;
  /** Its guarded way to open a picture's link, for makers that take files alone. Null if it has none. */
  openLink: OpenLink | null;
  upgrade: Upgrade;
  /** For a relay at home. It doesn't run all the time, so it also asks for news before its first call. */
  runsAs?: "npx" | "docker";
  /** The kind of computer and the version of Node, where the relay can know it. */
  system?: string;
  /** Whether it may look up which versions are out, and which were stopped. Left out: it may. */
  lookUpVersions?: boolean;
  /** Without one, the private key is in the database. */
  vault?: Vault;
  /** Ends the message of every waiting picture, for a relay that doesn't run all the time. */
  whileWaiting?: string;
}
