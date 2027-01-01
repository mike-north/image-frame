import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const workersStub = new URL("./src/node/workers-stub.ts", import.meta.url).pathname;

/** `pnpm check` tries the same few orders of events every time. `pnpm test:random` tries more, or one. */
const { SEED, RUNS } = process.env;
const random = { first: Number(SEED ?? 1), runs: Number(RUNS ?? (SEED ? 1 : 100)) };

// The scripts have their own tests, which don't need vitest.
export default defineConfig({
  test: {
    provide: { random },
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
