import { env, runInDurableObject } from "cloudflare:test";
import { inject } from "vitest";
import type { Env } from "../src/env.ts";
import { Relay } from "../src/relay.ts";
import { setUpTables } from "../src/schema.ts";
import { INSTALL_PAGE } from "../src/version.ts";
import { type Machine, randomCases } from "./random.cases.ts";

/** Cloudflare calls an alarm again when it was cut off. */
const ALARM_AGAIN_MS = 2000;

/**
 * As `src/cloudflare.ts` runs it, with an alarm that outlives the relay. Cloudflare doesn't say when it
 * starts the relay again, so nothing calls `resume`.
 */
function object(sql: DurableObjectStorage["sql"]): Machine {
  setUpTables(sql);
  sql.exec("INSERT INTO connections (backend, sealed, listed_at) VALUES ('pretend', '', 0)");
  let alarmAt: number | null = null;
  return {
    atHome: false,
    sql: () => sql,
    start: ({ backend, alarm, failed }) => {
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
        lookUpVersions: false,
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

randomCases("Cloudflare", inject("random"), (run) => {
  const { RELAY } = env as unknown as Env;
  return runInDurableObject(RELAY.get(RELAY.newUniqueId()), (_, { storage }) =>
    run(object(storage.sql)),
  );
});
