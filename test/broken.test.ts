import { env, runInDurableObject } from "cloudflare:test";
import { inject } from "vitest";
import type { Env } from "../src/env.ts";
import { brokenCases } from "./broken.cases.ts";

const { first, runs } = inject("random");
brokenCases("Cloudflare", { first, runs: Math.ceil(runs / 10) }, (run) => {
  const { RELAY } = env as unknown as Env;
  return runInDurableObject(RELAY.get(RELAY.newUniqueId()), (_, { storage }) => run(storage.sql));
});
