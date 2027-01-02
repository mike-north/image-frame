import { type AddressInfo, connect, type Socket } from "node:net";
import { createServer } from "node:tls";
import { expect, inject, it, onTestFinished, vi } from "vitest";
import { download } from "../../src/download.ts";
import { openDatabase } from "../../src/node/database.ts";
import { openLinks } from "../../src/node/links.ts";
import { serve } from "../../src/node/serve.ts";
import { again, brokenCases, damaged, oneOf } from "../broken.cases.ts";
import { between, pick, type Random, randomFrom, type Seeds } from "../random.cases.ts";
import { createCertificate } from "./certificate.ts";
import { tempFolder } from "./temp.ts";

const { first, runs } = inject("random");
const seeds = { first, runs: Math.ceil(runs / 10) };
const eachSeed = async (
  { first, runs }: Seeds,
  run: (random: Random, seed: number) => Promise<void>,
) => {
  for (let seed = first; seed < first + runs; seed++) await run(randomFrom(seed), seed);
};

brokenCases("a computer at home", seeds, async (run) => {
  const { sql, close } = openDatabase(tempFolder());
  try {
    await run(sql);
  } finally {
    close();
  }
});

// ---- Downloads

const MAX_BYTES = 1000;
/** Long enough for three redirects on a busy computer, because some answers wait for it. */
const MAX_MS = 1000;
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

/** What a server does with one request, and how the download must end if it does that. */
interface Act {
  what: string;
  /** The whole answer as it goes over the wire. */
  bytes: Buffer;
  after: "end" | "repeat" | "wait" | "trickle";
  /** The file, or the reason of the error. Null goes on to the next act. */
  outcome: Buffer | string | null;
}

const head = (status: number, ...headers: string[]) =>
  Buffer.from([`HTTP/1.1 ${status} Made up`, ...headers, "", ""].join("\r\n"), "latin1");
const chunk = (data: Buffer) =>
  Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from("\r\n")]);

function redirect(random: Random, next: string): Act {
  const [location, outcome] = oneOf<[string, string | null]>(random, [
    [next, null],
    [`//localhost${next}`, null],
    [`https://localhost${next}`, null],
    [`https:\\\\localhost${next}#\t`, null],
    [`http://localhost${next}`, "bad_picture"],
    [`https://localhost:444${next}`, "bad_picture"],
    [`https://me@localhost${next}`, "bad_picture"],
    ["https://[", "bad_picture"],
    ["javascript:alert(1)", "bad_picture"],
    ["https://nobody.invalid/", "link_unreachable"],
  ]);
  const status = oneOf(random, [301, 302, 303, 307, 308]);
  const bytes = head(status, `Location: ${location}`, "Content-Length: 0");
  return { what: `redirect to ${location}`, bytes, after: "end", outcome };
}

function act(random: Random, next: string): Act {
  const file = Buffer.concat([PNG, Buffer.alloc(between(random, 0, MAX_BYTES - PNG.length), 7)]);
  const large = Buffer.concat([PNG, Buffer.alloc(between(random, MAX_BYTES, 100_000), 7)]);
  const what = pick(random, {
    redirect: 8,
    file: 2,
    chunks: 2,
    large: 1,
    endless: 1,
    headers: 1,
    cut: 2,
    silent: 1,
    trickle: 1,
    length: 1,
    status: 2,
    noise: 1,
    other: 1,
  });
  switch (what) {
    case "redirect":
      return redirect(random, next);
    case "file": {
      const said = random() < 0.5 ? [`Content-Length: ${file.length}`] : [];
      const bytes = Buffer.concat([head(200, ...said), file]);
      return { what, bytes, after: "end", outcome: file };
    }
    case "chunks": {
      const parts: Buffer[] = [];
      for (let at = 0; at < file.length; ) {
        const size = between(random, 1, 200);
        parts.push(chunk(file.subarray(at, at + size)));
        at += size;
      }
      const start = head(200, "Transfer-Encoding: chunked");
      const bytes = Buffer.concat([start, ...parts, Buffer.from("0\r\n\r\n")]);
      return { what, bytes, after: "end", outcome: file };
    }
    case "large": {
      const said = random() < 0.5 ? [`Content-Length: ${large.length}`] : [];
      const bytes = Buffer.concat([head(200, ...said), large]);
      return { what, bytes, after: "end", outcome: "file_too_large" };
    }
    case "endless":
      return { what, bytes: head(200), after: "repeat", outcome: "file_too_large" };
    case "headers": {
      const bytes = Buffer.from("HTTP/1.1 200 OK\r\nX: ");
      return { what, bytes, after: "repeat", outcome: "link_unreachable" };
    }
    case "cut": {
      const whole = Buffer.concat([head(200, `Content-Length: ${file.length + 1}`), file]);
      const bytes = whole.subarray(0, between(random, 0, whole.length));
      return { what, bytes, after: "end", outcome: "link_unreachable" };
    }
    case "silent": {
      const bytes = Buffer.concat([head(200), file]).subarray(0, between(random, 0, 60));
      return { what, bytes, after: "wait", outcome: "link_unreachable" };
    }
    case "trickle":
      return { what, bytes: head(200), after: "trickle", outcome: "link_unreachable" };
    case "length": {
      const said = oneOf(random, ["-1", "1e3", "abc", "99999999999999999999999"]);
      const bytes = Buffer.concat([head(200, `Content-Length: ${said}`), file]);
      return { what: `${what} ${said}`, bytes, after: "end", outcome: "link_unreachable" };
    }
    case "status": {
      const status = oneOf(random, [204, 206, 304, 400, 401, 404, 410, 429, 500, 503, 599, 999]);
      const bytes = head(status, "Content-Length: 0");
      const passes = status === 429 || status >= 500;
      return {
        what: `${what} ${status}`,
        bytes,
        after: "end",
        outcome: passes ? "link_unreachable" : "bad_picture",
      };
    }
    case "noise": {
      const bytes = Buffer.from(Array.from({ length: 300 }, () => between(random, 0, 255)));
      return { what, bytes, after: "end", outcome: "link_unreachable" };
    }
    case "other": {
      const bytes = Buffer.concat([head(200), Buffer.from("<html>SECRET")]);
      return { what, bytes, after: "end", outcome: "bad_picture" };
    }
  }
}

it("S8: ends every download in time and within its size, whatever the server does", async () => {
  const certificate = createCertificate();
  let acts: Act[] = [];
  let asked = 0;
  const sockets = new Set<Socket>();
  const server = createServer(certificate, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", (request) => {
      asked++;
      const index = Number(/^GET \/(\d+)/.exec(request.toString("latin1"))?.[1]);
      const { bytes, after } = acts[index] as Act;
      if (after === "end") return socket.end(bytes);
      socket.write(bytes);
      if (after === "wait") return;
      if (after === "trickle") {
        const timer = setInterval(() => socket.write("a"), 20);
        return socket.on("close", () => clearInterval(timer));
      }
      const more = () => {
        while (!socket.destroyed && socket.write(Buffer.alloc(16_384, "a")));
      };
      socket.on("drain", more);
      more();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const open = openLinks({ port, ca: certificate.cert, mayConnect: () => true });

  // Fewer, because some wait for a second.
  await eachSeed({ first, runs: Math.ceil(runs / 4) }, async (random, seed) => {
    acts = Array.from({ length: 5 }, (_, index) => {
      // Sometimes back to where it has been, so that it goes in circles.
      const next = index === 4 || random() < 0.3 ? between(random, 0, index) : index + 1;
      return act(random, `/${next}`);
    });
    asked = 0;
    const started = performance.now();
    const ended = await download("https://localhost/0", open, {
      maxBytes: MAX_BYTES,
      maxMs: MAX_MS,
    }).then(
      ({ value }) => Buffer.from(value, "base64"),
      (error: unknown) => error,
    );
    const took = performance.now() - started;
    const last = lastOf(acts);
    try {
      expect(asked).toBeLessThanOrEqual(4);
      // Far more than it should take, for a busy computer.
      expect(took).toBeLessThan(MAX_MS + 2000);
      if (last === "circle") expect(String(ended)).toContain("too many times");
      else if (Buffer.isBuffer(last.outcome)) expect(ended).toEqual(last.outcome);
      else expect(ended).toMatchObject({ name: "BackendError", reason: last.outcome });
      expect(String(ended)).not.toContain("SECRET");
      await vi.waitFor(() => expect(sockets.size).toBe(0), 2000);
    } catch (error) {
      const story = acts.map(({ what }, index) => `/${index}: ${what}`).join("\n");
      expect.fail(`${(error as Error).message}\nThe server had\n${story}\n${again(seed)}`);
    }
  });
}, 3_600_000);

/** Follows the redirects as the relay must: three, and no more. */
function lastOf(acts: Act[]): Act | "circle" {
  let index = 0;
  for (let redirects = 0; ; redirects++) {
    const at = acts[index] as Act;
    if (at.outcome !== null) return at;
    if (redirects === 3) return "circle";
    index = Number(/(\d)(#\t)?$/.exec(at.what)?.[1]);
  }
}

// ---- Requests that aren't even good HTTP

it("answers damaged HTTP without a failure of its own, and goes on", async () => {
  const complaints = vi.spyOn(console, "error").mockImplementation(() => {});
  // The OAuth library says there what it refuses.
  vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  const { port, relay, stop } = await serve({
    folder: tempFolder(),
    host: "127.0.0.1",
    port: 0,
    passphrase: "only for the tests, not a secret",
    passphraseIsIn: "where the tests say",
    origin: null,
    behindProxy: false,
    demo: true,
    upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
    runsAs: "docker",
    lookUpVersions: false,
  });
  onTestFinished(stop);
  const key = await relay.addApiKey("test", "everything");

  const ask = (bytes: string) =>
    new Promise<string>((resolve) => {
      let text = "";
      const socket = connect(port, "127.0.0.1", () => socket.end(Buffer.from(bytes, "latin1")));
      socket.on("data", (data) => {
        text += data.toString("latin1");
      });
      socket.on("error", () => {});
      socket.on("close", () => resolve(text));
    });

  await eachSeed({ first, runs }, async (random, seed) => {
    const body = oneOf(random, ['{"room":"Hall"}', "passphrase=x&action=keys", "", "\xff\0%"]);
    const [method, path] = oneOf(random, [
      ["GET", "/api/v1/frames"],
      ["PATCH", "/api/v1/frames/hall"],
      ["POST", "/mcp"],
      ["GET", "/health"],
      ["POST", "/owner"],
      ["POST", `/setup/${"a".repeat(43)}`],
    ] as const);
    const headers = [
      "Host: localhost",
      `Authorization: Bearer ${key}`,
      `Content-Length: ${body.length}`,
      "Content-Type: application/x-www-form-urlencoded",
      "Connection: close",
    ];
    const odd = oneOf(random, [
      "Host: a@b",
      "Host: [",
      "Host:",
      "Authorization: Bearer",
      "Content-Length: 1e3",
      "Content-Length: 99999999999",
      "Content-Type: application/x-www-form-urlencodedx",
      "Content-Type: \xff",
      "Transfer-Encoding: chunked",
      "Sec-Fetch-Site: \xe9",
      `X: ${"x".repeat(20_000)}`,
      "Expect: 100-continue",
      "Upgrade: h2c",
      "Cookie: =;=;%00",
    ]);
    // Instead of the same header, or beside it, or somewhere else.
    const at = between(random, 0, headers.length - 1);
    const name = odd.split(":")[0] as string;
    const same = headers.findIndex((header) => header.startsWith(`${name}:`));
    if (same >= 0 && random() < 0.7) headers[same] = odd;
    else headers.splice(at, 0, odd);
    const request = [`${method} ${path} HTTP/1.1`, ...headers, "", body].join("\r\n");
    const bytes = random() < 0.5 ? damaged(random, request) : request;
    const answer = await ask(bytes);
    try {
      // Nothing at all is fine too: such a connection is just closed.
      expect(answer).toMatch(/^(HTTP\/1\.1 [1-4]\d\d |$)/);
      expect(complaints.mock.calls.map((each) => each.map(String).join(" "))).toEqual([]);
    } catch (error) {
      const shown = JSON.stringify(bytes.replaceAll(key, "<key>").slice(0, 600));
      expect.fail(`${(error as Error).message}\nIt was ${shown}\n${again(seed)}`);
    }
  });
  const health = await ask("GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  expect(health).toMatch(/^HTTP\/1\.1 200 /);
}, 3_600_000);
