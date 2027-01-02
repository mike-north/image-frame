/** The server that the Docker image runs, with made-up frames. It is built into one file to run in Node. */
import { serve } from "../../src/node/serve.ts";

const [folder = "", passphrase = ""] = process.argv.slice(2);
const { port } = await serve({
  folder,
  passphrase,
  host: "127.0.0.1",
  port: 0,
  passphraseIsIn: "where the tests say",
  origin: null,
  behindProxy: false,
  demo: true,
  lookUpVersions: false,
  upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
  runsAs: "docker",
});
console.log(`port ${port}`);
