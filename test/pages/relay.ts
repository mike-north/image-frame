/** The server that the Docker image runs, with made-up frames. It is built into one file to run in Node. */
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { serve } from "../../src/node/serve.ts";

// Node closes a connection that is idle for some seconds. A simulated iPhone on a busy computer can be so slow
// that it sends a form in that very moment, and then Safari says that the connection was lost.
const { createServer } = http;
http.createServer = ((...given: Parameters<typeof createServer>) =>
  Object.assign(createServer(...given), { keepAliveTimeout: 120_000 })) as typeof createServer;
syncBuiltinESMExports();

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
