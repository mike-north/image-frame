import { openDatabase } from "../../src/node/database.ts";
import { type OpenRelay, openRelay } from "../../src/node/open.ts";
import { setUpTables } from "../../src/schema.ts";
import type { Machine } from "../random.cases.ts";

/** As Docker and npx run it: `openRelay` with its own timers and a real file. */
export function home(folder: string): Machine {
  const { sql, close } = openDatabase(folder);
  setUpTables(sql);
  sql.exec("INSERT INTO connections (backend, sealed, listed_at) VALUES ('pretend', '', 0)");
  close();
  let open: OpenRelay;
  return {
    atHome: true,
    sql: () => open.sql,
    size: () => {
      const pages = open.sql.exec("PRAGMA page_count").one().page_count;
      return Number(pages) * Number(open.sql.exec("PRAGMA page_size").one().page_size);
    },
    start: ({ backend, looksUpVersions }) => {
      open = openRelay({
        folder,
        backends: [backend],
        fetch: () => Promise.reject(new Error("The tests call nobody.")),
        upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
        runsAs: "docker",
        lookUpVersions: looksUpVersions,
      });
      return { relay: open.relay, stop: open.close };
    },
  };
}
