import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const workersStub = new URL("./src/node/workers-stub.ts", import.meta.url).pathname;

/** `pnpm check` tries the same few orders of events every time. `pnpm test:random` tries more, or one. */
const { SEED, RUNS } = process.env;
const random = { first: Number(SEED || 1), runs: Number(RUNS || (SEED ? 1 : 100)) };
if (!Number.isInteger(random.first) || !(Number.isInteger(random.runs) && random.runs > 0)) {
  throw new Error("SEED and RUNS must be whole numbers, and RUNS at least 1.");
}

/** `pnpm check` runs a relay for a few made-up weeks. `pnpm test:year` does it for longer, and says how it went. */
const { DAYS, FRAMES } = process.env;
const year = { days: Number(DAYS || 40), frames: Number(FRAMES || 3), report: Boolean(DAYS) };
if (!(Number.isInteger(year.days) && year.days > 31)) throw new Error("DAYS must be at least 32.");
if (!(Number.isInteger(year.frames) && year.frames > 1))
  throw new Error("FRAMES must be at least 2.");

// The scripts have their own tests, which don't need vitest.
export default defineConfig({
  test: {
    provide: { random, year },
    projects: [
      {
        test: { name: "cloudflare", include: ["test/*.test.ts"] },
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { bindings: { OWNER_PASSPHRASE: "only for the tests, not a secret" } },
          }),
        ],
      },
      {
        // As scripts/build-docker.mjs does it, in the OAuth library too.
        resolve: { alias: { "cloudflare:workers": workersStub } },
        test: {
          name: "node",
          include: ["test/node/*.test.ts"],
          server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
        },
      },
    ],
  },
});
