// Hard stop: nothing in this repo may be released as 1.0.0 or later, or as a prerelease of it.
// Runs in `pnpm check`, so in CI and before a release, and again right before npm publishes.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A list of what is allowed, so that anything unexpected stops too.
const BELOW_1 = /^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export const isBelow1 = (version) => typeof version === "string" && BELOW_1.test(version);

const MANIFESTS = ["package.json", "npm/package.json"];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const path of MANIFESTS) {
    const { version } = JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
    if (isBelow1(version)) {
      console.log(`${path}: ${version} is below 1.0`);
    } else {
      console.error(`${path}: ${version} is not below 1.0. Only the maintainer decides on a 1.0.`);
      process.exitCode = 1;
    }
  }
}
