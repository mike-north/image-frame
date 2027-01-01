import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Checkup } from "../checkup.ts";
import { asRelayError, RelayError, type RelayErrorCode } from "../errors.ts";
import { type CallTool, isTool } from "../mcp.ts";

/**
 * Lets several processes use the relay of one of them, because each AI app starts its own process. They
 * talk over a socket that is no network port: a file in the relay's folder, or a named pipe on Windows.
 *
 * Both sides first prove that they can read the secret in that folder, so nobody else can take part or
 * pretend to be the relay. Then each line is a message in JSON.
 */
const FILE = "share.json";
/** The longest message from an AI app. The largest picture that a maker takes fits in, as base64. */
export const MAX_MESSAGE = 32 * 1024 * 1024;
/** Above that, so that whatever an app may send gets through to the relay, which then judges it. */
const MAX_LINE = 2 * MAX_MESSAGE;
const MAX_GREETING = 1024;
const GREET_MS = 5_000;
/** The path of a socket may have little more than a hundred bytes. */
const MAX_PATH = 100;

interface Meeting {
  address: string;
  secret: string;
}
interface Answer {
  id: number;
  data?: Record<string, unknown>;
  error?: { code: RelayErrorCode; message: string; nextStep: string };
}

/** Beside the tools, for the owner. */
const CHECKUP = "checkup";

/** The process with the relay went away before it answered. */
export class GoneError extends Error {
  override readonly name = "GoneError";
}

export interface Shared {
  call: CallTool;
  /** What the relay knows about itself. */
  checkup(): Promise<Checkup>;
  /** Resolves when the other process is gone. */
  gone: Promise<void>;
  close(): void;
}

const proof = (secret: string, side: "relay" | "guest", nonces: string): string =>
  createHmac("sha256", secret).update(`${side} ${nonces}`).digest("hex");

const same = (a: unknown, b: string): boolean =>
  typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const newNonce = () => randomBytes(32).toString("hex");

/** Call it only in the process that has the relay. */
export async function share(
  folder: string,
  call: CallTool,
  checkup: () => Checkup,
): Promise<{ close(): void }> {
  const { address, clean } = newAddress(folder);
  const secret = newNonce();
  const guests = new Set<Socket>();
  const server = createServer((socket) => {
    guests.add(socket);
    socket.on("close", () => guests.delete(socket));
    socket.on("error", () => socket.destroy());
    serveGuest(socket, secret, call, checkup).catch(() => socket.destroy());
  });
  const close = () => {
    server.close();
    for (const guest of guests) guest.destroy();
    clean();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(address, resolve);
    });
    if (process.platform !== "win32") chmodSync(address, 0o600);
    // In one step, so that nobody reads half of it.
    const file = join(folder, FILE);
    writeFileSync(`${file}.new`, JSON.stringify({ address, secret } satisfies Meeting), {
      mode: 0o600,
    });
    renameSync(`${file}.new`, file);
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}

/** The folder is ours alone, so a socket that is still there is from a process that crashed. */
function newAddress(folder: string): { address: string; clean(): void } {
  if (process.platform === "win32") {
    return { address: `\\\\.\\pipe\\image-frame-${newNonce()}`, clean: () => {} };
  }
  const near = join(folder, "relay.sock");
  if (Buffer.byteLength(near) <= MAX_PATH) {
    rmSync(near, { force: true });
    return { address: near, clean: () => rmSync(near, { force: true }) };
  }
  const own = mkdtempSync(join(tmpdir(), "image-frame-"));
  return {
    address: join(own, "relay.sock"),
    clean: () => rmSync(own, { recursive: true, force: true }),
  };
}

async function serveGuest(
  socket: Socket,
  secret: string,
  call: CallTool,
  checkup: () => Checkup,
): Promise<void> {
  const lines = readLines(socket);
  const theirs = await lines.next();
  const nonces = `${theirs.nonce} ${newNonce()}`;
  write(socket, { nonces, proof: proof(secret, "relay", nonces) });
  const answer = await lines.next();
  if (!same(answer.proof, proof(secret, "guest", nonces))) throw new Error("Not a guest of ours.");
  write(socket, { welcome: true });
  lines.each(async ({ id, name, input }) => {
    if (name !== CHECKUP && !isTool(name)) return socket.destroy();
    try {
      write(socket, { id, data: name === CHECKUP ? checkup() : await call(name, input) });
    } catch (error) {
      const { code, message, nextStep } = asRelayError(error);
      write(socket, { id, error: { code, message, nextStep } });
    }
  });
}

/** Rejects if there is no relay to join, or if it isn't the one that this folder belongs to. */
export async function joinRelay(folder: string): Promise<Shared> {
  const { address, secret } = JSON.parse(readFileSync(join(folder, FILE), "utf8")) as Meeting;
  const socket = connect(address);
  const gone = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  socket.on("error", () => socket.destroy());
  const waiting = new Map<number, (answer: Answer | null) => void>();
  try {
    const lines = readLines(socket);
    const nonce = newNonce();
    write(socket, { nonce });
    const theirs = await lines.next();
    const nonces = `${theirs.nonces}`;
    if (!nonces.startsWith(`${nonce} `) || !same(theirs.proof, proof(secret, "relay", nonces))) {
      throw new Error("Something else answers in place of the relay.");
    }
    write(socket, { proof: proof(secret, "guest", nonces) });
    await lines.next();
    lines.each((answer) => {
      waiting.get(Number(answer.id))?.(answer as unknown as Answer);
      waiting.delete(Number(answer.id));
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
  void gone.then(() => {
    for (const answer of waiting.values()) answer(null);
    waiting.clear();
  });
  let count = 0;
  const ask = async (name: string, input?: unknown) => {
    if (socket.destroyed) throw new GoneError();
    const id = ++count;
    const answer = await new Promise<Answer | null>((resolve) => {
      waiting.set(id, resolve);
      write(socket, { id, name, input });
    });
    if (!answer) throw new GoneError();
    const { data, error } = answer;
    if (error) throw new RelayError(error.code, error.message, error.nextStep);
    return data ?? {};
  };
  return {
    gone,
    close: () => socket.destroy(),
    call: ask,
    checkup: async () => (await ask(CHECKUP)) as unknown as Checkup,
  };
}

const write = (socket: Socket, message: object): void => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
};

type Line = Record<string, unknown>;

/** Reads messages one by one, and then all the rest. Anything odd ends the connection. */
function readLines(socket: Socket) {
  const early: Line[] = [];
  let take: ((line: Line) => void) | null = null;
  let all: ((line: Line) => void) | null = null;
  let parts: Buffer[] = [];
  let size = 0;
  const receive = (text: string) => {
    let line: Line;
    try {
      line = JSON.parse(text) as Line;
    } catch {
      socket.destroy();
      return;
    }
    if (all) all(line);
    else if (take) take(line);
    else early.push(line);
  };
  socket.on("data", (data: Buffer) => {
    let rest = data;
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      receive(Buffer.concat([...parts, rest.subarray(0, end)]).toString());
      parts = [];
      size = 0;
      rest = rest.subarray(end + 1);
    }
    parts.push(rest);
    size += rest.length;
    if (size > (all ? MAX_LINE : MAX_GREETING)) socket.destroy();
  });
  return {
    next: () =>
      new Promise<Line>((resolve, reject) => {
        const fail = () => done(() => reject(new Error("There was no answer.")));
        const late = setTimeout(fail, GREET_MS);
        const done = (finish: () => void) => {
          clearTimeout(late);
          socket.off("close", fail);
          take = null;
          finish();
        };
        socket.on("close", fail);
        take = (line) => done(() => resolve(line));
        const line = early.shift();
        if (line) take(line);
        else if (socket.destroyed) fail();
      }),
    each: (run: (line: Line) => void) => {
      all = run;
      for (const line of early.splice(0)) run(line);
    },
  };
}
