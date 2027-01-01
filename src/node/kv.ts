import type { Store, StoreOptions } from "../front.ts";
import type { Sql } from "../host.ts";

type Row = { key: string; metadata: string | null; expires_at: number | null };

/**
 * Keeps what the OAuth library remembers in a table, because Cloudflare's KV isn't there. It has only
 * what that library calls, and behaves as KV is documented to, except that a change shows at once.
 */
export function createKv(sql: Sql, now: () => number = Date.now): Store {
  sql.exec(`CREATE TABLE IF NOT EXISTS oauth_kv (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT, expires_at INTEGER
  ) STRICT`);

  return {
    async get(key, options) {
      const row = sql
        .exec<{ value: string }>(
          "SELECT value FROM oauth_kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)",
          key,
          now(),
        )
        .toArray()[0];
      if (!row) return null;
      return options?.type === "json" ? JSON.parse(row.value) : row.value;
    },

    async put(key, value, options: StoreOptions = {}) {
      const { expirationTtl, expiration, metadata } = options;
      let expiresAt: number | null = null;
      if (expiration !== undefined) expiresAt = expiration * 1000;
      if (expirationTtl !== undefined) expiresAt = now() + expirationTtl * 1000;
      sql.exec("DELETE FROM oauth_kv WHERE expires_at <= ?", now());
      sql.exec(
        "INSERT OR REPLACE INTO oauth_kv (key, value, metadata, expires_at) VALUES (?, ?, ?, ?)",
        key,
        value,
        metadata === undefined ? null : JSON.stringify(metadata),
        expiresAt,
      );
    },

    async delete(key) {
      sql.exec("DELETE FROM oauth_kv WHERE key = ?", key);
    },

    async list({ prefix = "", limit = 1000, cursor = "" }) {
      const rows = sql
        .exec<Row>(
          `SELECT key, metadata, expires_at FROM oauth_kv
           WHERE key > ? AND substr(key, 1, length(?)) = ? AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY key LIMIT ?`,
          cursor,
          prefix,
          prefix,
          now(),
          limit + 1,
        )
        .toArray();
      const keys = rows.slice(0, limit).map(({ key, metadata, expires_at }) => ({
        name: key,
        ...(metadata !== null && { metadata: JSON.parse(metadata) }),
        ...(expires_at !== null && { expiration: Math.floor(expires_at / 1000) }),
      }));
      return rows.length > limit
        ? { keys, list_complete: false, cursor: keys.at(-1)?.name }
        : { keys, list_complete: true };
    },
  };
}
