import { inject } from "vitest";
import { openDatabase } from "../../src/node/database.ts";
import { type OpenRelay, openRelay } from "../../src/node/open.ts";
import { setUpTables } from "../../src/schema.ts";
import { type Machine, randomCases } from "../random.cases.ts";
import { tempFolder } from "./temp.ts";

/** As Docker and npx run it: `openRelay` with its own timers and a real file. */
function home(folder: string): Machine {
  const { sql, close } = openDatabase(folder);
  setUpTables(sql);
  sql.exec("INSERT INTO connections (backend, sealed, listed_at) VALUES ('pretend', '', 0)");
  close();
  let open: OpenRelay;
  return {
    atHome: true,
    sql: () => open.sql,
    start: ({ backend }) => {
      open = openRelay({
        folder,
        backends: [backend],
        fetch: () => Promise.reject(new Error("The tests call nobody.")),
        upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
        runsAs: "docker",
        lookUpVersions: false,
      });
      return { relay: open.relay, stop: open.close };
    },
  };
}

const { first, runs } = inject("random");
// Fewer, because a run takes ten times as long here: the relay looks at its clock twice a minute.
const seeds = { first, runs: Math.ceil(runs / 4) };
randomCases("a computer at home", seeds, (run) => run(home(tempFolder())));
