import { expect, it } from "vitest";
import { openDatabase } from "../../src/node/database.ts";
import { createKv } from "../../src/node/kv.ts";
import { tempFolder } from "./temp.ts";

function setUp() {
  const { sql, close } = openDatabase(tempFolder());
  const clock = { now: 1_800_000_000_000 };
  return { kv: createKv(sql, () => clock.now), sql, clock, close };
}

it("gives back what it was given, until that is deleted", async () => {
  const { kv, close } = setUp();
  await kv.put("a", '{"n":1}');
  await kv.put("a", '{"n":2}');
  expect(await kv.get("a")).toBe('{"n":2}');
  expect(await kv.get("a", { type: "json" })).toEqual({ n: 2 });
  await kv.delete("a");
  expect(await kv.get("a")).toBeNull();
  close();
});

it("forgets what has expired, and keeps the rest forever (S16)", async () => {
  const { kv, sql, clock, close } = setUp();
  await kv.put("short", "1", { expirationTtl: 60 });
  await kv.put("fixed", "1", { expiration: clock.now / 1000 + 120 });
  await kv.put("forever", "1");
  clock.now += 60_000;
  expect(await kv.get("short")).toBeNull();
  expect(await kv.get("fixed")).toBe("1");
  clock.now += 10 * 365 * 24 * 60 * 60_000;
  expect(await kv.list({})).toEqual({ keys: [{ name: "forever" }], list_complete: true });
  await kv.put("new", "1");
  expect(sql.exec("SELECT key FROM oauth_kv ORDER BY key").toArray()).toHaveLength(2);
  close();
});

it("lists one page after another, only what starts with the prefix", async () => {
  const { kv, close } = setUp();
  for (const key of ["grant:%:1", "grant:a:1", "grant:a:2", "grant:a:3", "token:a:1"]) {
    await kv.put(key, "1", { metadata: { key } });
  }
  const first = (await kv.list({ prefix: "grant:a:", limit: 2 })) as { cursor: string };
  expect(first).toMatchObject({
    keys: [{ name: "grant:a:1", metadata: { key: "grant:a:1" } }, { name: "grant:a:2" }],
    list_complete: false,
  });
  expect(await kv.list({ prefix: "grant:a:", limit: 2, cursor: first.cursor })).toMatchObject({
    keys: [{ name: "grant:a:3" }],
    list_complete: true,
  });
  close();
});
