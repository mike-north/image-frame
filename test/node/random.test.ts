import { inject } from "vitest";
import { randomCases } from "../random.cases.ts";
import { home } from "./home.ts";
import { tempFolder } from "./temp.ts";

const { first, runs } = inject("random");
// Fewer, because a run takes ten times as long here: the relay looks at its clock twice a minute.
const seeds = { first, runs: Math.ceil(runs / 4) };
randomCases("a computer at home", seeds, (run) => run(home(tempFolder())));
