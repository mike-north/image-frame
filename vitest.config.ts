import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The scripts have their own tests, which need Node itself.
  test: { include: ["test/**/*.test.ts"] },
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { OWNER_PASSPHRASE: "only for the tests, not a secret" } },
    }),
  ],
});
