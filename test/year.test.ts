import { env, runInDurableObject } from "cloudflare:test";
import { inject } from "vitest";
import type { Env } from "../src/env.ts";
import { type CountingMachine, object } from "./object.ts";
import { yearCases } from "./year.cases.ts";

let before = { read: 0, written: 0 };
yearCases(
  "Cloudflare",
  inject("year"),
  (run) => {
    const { RELAY } = env as unknown as Env;
    return runInDurableObject(RELAY.get(RELAY.newUniqueId()), (_, { storage }) =>
      run(object(storage.sql)),
    );
  },
  (machine) => {
    const rows = (machine as CountingMachine).rows();
    const since = { read: rows.read - before.read, written: rows.written - before.written };
    before = rows;
    return since;
  },
);
