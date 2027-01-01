import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
      { test: { name: "node", include: ["test/node/*.test.ts"] } },
    ],
  },
});
