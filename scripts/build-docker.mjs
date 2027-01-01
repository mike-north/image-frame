// Builds the relay for the container into one file, with everything it needs but Node.
import { build } from "esbuild";

await build({
  entryPoints: ["src/node/docker.ts"],
  outfile: "dist/docker/relay.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  alias: { "cloudflare:workers": "./src/node/workers-stub.ts" },
  legalComments: "linked",
  logLevel: "warning",
});
