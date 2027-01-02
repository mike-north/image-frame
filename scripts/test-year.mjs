// Runs the made-up year of test/year.cases.ts. See "A made-up year" in CONTRIBUTING.md.
import { spawnSync } from "node:child_process";

const { status } = spawnSync(
  "pnpm",
  ["exec", "vitest", "run", "--reporter=verbose", "test/year.test.ts", "test/node/year.test.ts"],
  {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { DAYS: "365", FRAMES: "30", ...process.env },
  },
);
process.exit(status ?? 1);
