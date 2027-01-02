import { env, runInDurableObject } from "cloudflare:test";
import { inject } from "vitest";
import type { Env } from "../src/env.ts";
import { object } from "./object.ts";
import { randomCases } from "./random.cases.ts";

randomCases("Cloudflare", inject("random"), (run) => {
  const { RELAY } = env as unknown as Env;
  return runInDurableObject(RELAY.get(RELAY.newUniqueId()), (_, { storage }) =>
    run(object(storage.sql)),
  );
});
