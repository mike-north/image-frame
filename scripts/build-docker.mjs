// Builds the relay for the container into one file, with everything it needs but Node, and the licenses
// of what is in it.
import { appendFileSync } from "node:fs";
import { build } from "esbuild";
import { noticesOf } from "./notices.mjs";

const outfile = "dist/docker/relay.mjs";
const { metafile } = await build({
  entryPoints: ["src/node/docker.ts"],
  outfile,
  bundle: true,
  metafile: true,
  platform: "node",
  // The MCP library brings other parts for Node. With this, they are the same as on Cloudflare.
  conditions: ["workerd"],
  format: "esm",
  target: "node24",
  alias: { "cloudflare:workers": "./src/node/workers-stub.ts" },
  // The library for WebSockets loads Node's own modules with `require`, which a file like this doesn't have.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  legalComments: "none",
  logLevel: "warning",
});
appendFileSync(outfile, `\n${noticesOf(metafile)}`);
