import { openDatabase } from "../../src/node/database.ts";
import { queueCases } from "../queue.cases.ts";
import { tempFolder } from "./temp.ts";

queueCases(async (run) => {
  const { sql, close } = openDatabase(tempFolder());
  try {
    await run(sql);
  } finally {
    close();
  }
});
