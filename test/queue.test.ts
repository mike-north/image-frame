import { env, runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/env.ts";
import { queueCases } from "./queue.cases.ts";

queueCases(async (run) => {
  const { RELAY } = env as unknown as Env;
  await runInDurableObject(RELAY.get(RELAY.newUniqueId()), (_, { storage }) => run(storage.sql));
});
