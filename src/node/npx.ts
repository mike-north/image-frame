/**
 * What `npx image-frame` runs: the relay for the AI apps on this computer, with MCP over standard input
 * and output. An AI app starts it, and ends it by closing its input. Standard output is for MCP only, and
 * nothing secret goes to standard error, because AI apps keep that in their logs.
 */
import { join } from "node:path";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { version } from "../../package.json";
import { callTools, createServer } from "../mcp.ts";
import type { Upgrade } from "../version.ts";
import { check } from "./check.ts";
import { dataFolder } from "./folder.ts";
import { keychain, noKeychain } from "./keychain.ts";
import { type OwnRelay, takePart } from "./member.ts";
import { type OpenOptions, openRelay } from "./open.ts";
import { createSetupPage } from "./setup-page.ts";
import { MAX_MESSAGE } from "./share.ts";
import { readVersionCheck } from "./version-check.ts";

const GUIDE =
  "https://github.com/mike-north/image-frame/blob/main/guides/upgrading.md#on-your-own-computer";
const STEPS = "https://github.com/mike-north/image-frame/blob/main/guides/own-computer.md";
/** AI apps end a program that takes longer. */
const MAX_CLOSE_MS = 6_000;

const changeTo = (newest: string) =>
  `In the settings of every AI app on this computer that uses it, change the version to image-frame@${newest}, and then restart those apps.`;
const UPGRADE: Upgrade = {
  url: GUIDE,
  nextStep: (newest) =>
    newest ? changeTo(newest) : `The owner can change to a newer version: ${GUIDE} .`,
  advice: changeTo,
};
const ABOUT = `- This relay runs on the owner's own computer, and only while an AI app there keeps it running. A picture that still waits when the last one closes is sent the next time one starts it.
- A setup link opens only in a browser on that same computer.`;
const DEMO =
  "- The frames are made up, to try the relay, so there is no wall to look at, and links aren't opened. Tell the owner so. On the setup page, the token is fake-token and the secret key is fake-secret.";
const WHILE_WAITING =
  "Keep an AI app that uses Image Frame open until then. If none is, the picture is sent the next time one starts it.";

const PLACE = {
  connect: "Ask your AI app for a setup link, and open it in a browser on this computer.",
};

const HELP = `image-frame ${version}
Gets finished pictures onto digital picture frames, gently.

An AI app starts this program and talks to it with MCP over standard input and
output, so there is nothing to start here by hand. How to add it to an app:
${STEPS}

  --check    Say what works, what doesn't, and what to do about it
  --help     Show this
  --version  Show the version

Settings, as environment variables:
  IMAGE_FRAME_FOLDER  Where the relay keeps its data
  DEMO_FRAMES=true    Use made-up frames, to try it out
  VERSION_CHECK=off   Don't look up new versions. Then a version with a serious
                      problem can't be stopped here
`;

/** Anything else may be meant as a yes, and real frames would be a bad surprise then. */
function readDemo(text = ""): boolean {
  if (text !== "" && text !== "true" && text !== "false") {
    throw new Error('DEMO_FRAMES must be "true" or "false".');
  }
  return text === "true";
}

function settings(): { options: OpenOptions; isMac: boolean } {
  const demo = readDemo(process.env.DEMO_FRAMES);
  const base = dataFolder(process.env);
  // Apart, so that trying it out never touches the real frames' data.
  const folder = demo ? join(base, "demo") : base;
  const isMac = process.platform === "darwin";
  return {
    isMac,
    options: {
      folder,
      upgrade: UPGRADE,
      runsAs: "npx",
      lookUpVersions: readVersionCheck(process.env),
      demo,
      vault: isMac ? keychain : noKeychain,
      whileWaiting: WHILE_WAITING,
    },
  };
}

function run(): void {
  const { options, isMac } = settings();
  const { folder } = options;

  const start = (): OwnRelay => {
    const open = openRelay(options);
    const page = createSetupPage(open.relay, {
      again: "Ask your AI app for a new one.",
      kept: isMac
        ? "They stay on this computer, sealed. The key that opens them is in your Mac's keychain."
        : `They stay on this computer, sealed. The key that opens them is beside them, in a folder that belongs to your user account: ${folder} . So don't share or sync that folder.`,
    });
    return {
      call: callTools(open.relay, page.createLink),
      checkup: () => open.relay.checkup(),
      broken: open.broken,
      close: () => {
        page.close();
        return open.close();
      },
    };
  };

  const member = takePart(folder, start);
  /** It also closes by itself, such as after a message that is too long. Then nobody hears us any more. */
  class Connection extends StdioServerTransport {
    override async close() {
      await super.close();
      stop();
    }
  }
  const serving = serveStdio(
    () => createServer(member.call, options.demo ? `${ABOUT}\n${DEMO}` : ABOUT),
    {
      transport: new Connection(process.stdin, process.stdout, { maxBufferSize: MAX_MESSAGE }),
      onerror: (error) => console.error("A message could not be read.", error.message),
    },
  );
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), MAX_CLOSE_MS).unref();
    Promise.allSettled([serving.close(), member.close()]).then(() => process.exit(0));
  };
  process.stdin.on("end", stop).on("close", stop);
  process.stdout.on("error", stop);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);
}

const [option] = process.argv.slice(2);
if (option === "--version") process.stdout.write(`${version}\n`);
else if (option === "--help") process.stdout.write(HELP);
else if (option === "--check") {
  try {
    const { options } = settings();
    // No app is open now that could keep the relay running.
    const look = () => openRelay({ ...options, whileWaiting: "", still: true });
    process.stdout.write(await check(options.folder, look, PLACE));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (option !== undefined) {
  process.stderr.write(`There is no option ${option}.\n\n${HELP}`);
  process.exitCode = 2;
} else if (process.stdin.isTTY) process.stderr.write(HELP);
else {
  // Libraries may write to it, and only MCP belongs on standard output.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  try {
    run();
  } catch (error) {
    console.error(String(error));
    process.exit(1);
  }
}
