import { inject } from "vitest";
import { yearCases } from "../year.cases.ts";
import { memoryInUse } from "./garbage.ts";
import { home } from "./home.ts";
import { tempFolder } from "./temp.ts";

yearCases(
  "a computer at home",
  inject("year"),
  (run) => run(home(tempFolder())),
  () => ({ memory: memoryInUse() }),
);
