import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const workersStub = new URL("./src/node/workers-stub.ts", import.meta.url).pathname;

// The scripts have their own tests, which don't need vitest.
export default defineConfig({
  test: {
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
