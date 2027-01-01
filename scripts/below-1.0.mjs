// Hard stop: nothing in this repo may be released as 1.0.0 or later, or as a prerelease of it.
// Runs in `pnpm check`, so in CI and before a release, and again right before npm publishes.
import { readFileSync } from "node:fs";
import { isBelow1 } from "./versions.mjs";

for (const path of ["package.json", "npm/package.json"]) {
  const { version } = JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
  if (isBelow1(version)) {
    console.log(`${path}: ${version} is below 1.0`);
  } else {
    console.error(`${path}: ${version} is not below 1.0. Only the maintainer decides on a 1.0.`);
    process.exitCode = 1;
  }
}
