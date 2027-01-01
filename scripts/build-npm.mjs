// Builds the npm package into dist/npm, with everything it needs but Node, and the licenses of what is in
// it. It has no dependencies, so nothing else is installed with it.
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { build } from "esbuild";
import { noticesOf } from "./notices.mjs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const [relay, npm] = [read("package.json").version, read("npm/package.json").version];
if (relay !== npm) {
  throw new Error(
    `npm/package.json has version ${npm}, but the relay has ${relay}. Make them equal.`,
  );
}

const folder = "dist/npm";
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
for (const file of ["package.json", "start.js"]) copyFileSync(`npm/${file}`, `${folder}/${file}`);
// People copy its commands, so they name the version that they came with.
const readme = readFileSync("npm/README.md", "utf8").replaceAll("<version>", npm);
writeFileSync(`${folder}/README.md`, readme);
chmodSync(`${folder}/start.js`, 0o755);
const outfile = `${folder}/relay.js`;
const { metafile } = await build({
  entryPoints: ["src/node/npx.ts"],
  outfile,
  bundle: true,
  metafile: true,
  platform: "node",
  // The MCP library brings other parts for Node. With this, they are the same as on Cloudflare.
  conditions: ["workerd"],
  format: "esm",
  target: "node22",
  // The library for WebSockets loads Node's own modules with `require`, which a file like this doesn't have.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  legalComments: "none",
  logLevel: "warning",
});
appendFileSync(outfile, `\n${noticesOf(metafile)}`);
