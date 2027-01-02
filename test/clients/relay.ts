/** The server that the Docker image runs, with made-up frames and a clock that the test can set forward. */
import { serve } from "../../src/node/serve.ts";

const RealDate = Date;
let ahead = 0;
globalThis.Date = class extends RealDate {
  constructor(...given: [] | [number | string]) {
    super(...((given.length ? given : [RealDate.now() + ahead]) as [number]));
  }
  static override now() {
    return RealDate.now() + ahead;
  }
} as DateConstructor;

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
process.on("message", (ms: number) => {
  ahead += ms;
  process.send?.("done");
});
process.send?.(port);
