// Hard stop: nothing in this repo may be released as 1.0.0 or later, or as a prerelease of it.
// Runs in `pnpm check`, so in CI and before a release, and again right before npm publishes.
import { readFileSync } from "node:fs";
import { isBelow1 } from "./versions.mjs";

// More files can be named, such as that of the package about to be published.
for (const path of ["package.json", "npm/package.json", ...process.argv.slice(2)]) {
  const { version } = JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
  if (isBelow1(version)) {
    console.log(`${path}: ${version} is below 1.0`);
  } else {
    console.error(`${path}: ${version} is not below 1.0. Only the maintainer decides on a 1.0.`);
    process.exitCode = 1;
  }
}
