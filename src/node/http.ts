import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isPrivateAddress } from "../private-address.ts";

/** Far above the largest picture that a maker takes as base64. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** For everything but pictures: forms, and apps that register. */
const MAX_SMALL_BODY_BYTES = 64 * 1024;
/** What all large requests together may hold in memory while they arrive. Small ones always fit. */
const MAX_HELD_BYTES = 8 * MAX_BODY_BYTES;
const MAX_CONNECTIONS = 200;
/** How long a request may take to arrive. */
const MAX_ARRIVAL_MS = 60_000;
/** This much is still read and thrown away, because most callers listen only once they have sent it all. */
const MAX_IGNORED_BYTES = 8 * MAX_BODY_BYTES;

export interface Address {
  /** The relay's public address, such as `https://relay.example`. Null takes it from each request. */
  origin: string | null;
  /** Whether everything arrives through a proxy, whose forwarding headers can then be believed. */
  behindProxy: boolean;
}

/** What only the connection tells. */
export interface Arrival {
  caller: string;
  /** Whether it came encrypted, or from the same computer. */
  isPrivate: boolean;
}

export type Answer = (request: Request, arrival: Arrival) => Promise<Response>;

/** Serves standard requests and responses with Node's own server. */
export function createHttpServer(
  address: Address,
  answer: Answer,
  held: Held = { bytes: 0 },
): Server {
  const server = createServer((incoming, outgoing) => {
    respond(address, answer, held, incoming, outgoing).catch((error: unknown) => {
      // Never with the address, because a setup link's secret is in it.
      if (!outgoing.destroyed) console.error("A request failed.", error);
      if (outgoing.headersSent) outgoing.destroy();
      else plain(outgoing, 500, "Something went wrong.");
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.requestTimeout = MAX_ARRIVAL_MS;
  return server;
}

/** What large requests that are still arriving hold in memory. */
export interface Held {
  bytes: number;
}

async function respond(
  address: Address,
  answer: Answer,
  held: Held,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  const url = addressOf(address.origin, incoming);
  if (!url) return plain(outgoing, 400, "This request has no valid address.");
  if (Number(incoming.headers["content-length"] ?? 0) > MAX_IGNORED_BYTES)
    return tooLarge(outgoing);

  const gone = new AbortController();
  outgoing.on("close", () => gone.abort());
  const method = incoming.method ?? "GET";
  let body: Buffer<ArrayBuffer> | null = null;
  if (method !== "GET" && method !== "HEAD") {
    const read = await readBody(incoming, mayBeLarge(url, incoming), held);
    if (read === "too large") return tooLarge(outgoing);
    if (read === "busy") return plain(outgoing, 503, "Too much is arriving at once. Try again.");
    body = read;
  }
  let request: Request;
  try {
    request = new Request(url, {
      method,
      headers: headersOf(incoming.headersDistinct),
      body,
      signal: gone.signal,
    });
  } catch {
    return plain(outgoing, 400, "This request can't be read.");
  }

  const response = await answer(request, {
    caller: callerOf(address, incoming),
    isPrivate: isPrivate(address, incoming),
  });
  outgoing.statusCode = response.status;
  for (const [name, value] of response.headers) {
    if (name !== "set-cookie") outgoing.setHeader(name, value);
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) outgoing.setHeader("Set-Cookie", cookies);
  if (!response.body || method === "HEAD") {
    await response.body?.cancel();
    outgoing.end();
    return;
  }
  outgoing.flushHeaders();
  await pipeline(Readable.fromWeb(response.body as never), outgoing).catch((error: unknown) => {
    // The caller left before the end, as apps do with a stream that they no longer need.
    if (!gone.signal.aborted) throw error;
  });
}

function addressOf(origin: string | null, { url = "/", headers }: IncomingMessage) {
  // "//elsewhere/path" would otherwise be read as the address of another server.
  if (!url.startsWith("/")) return null;
  const base = origin ?? `http://${headers.host ?? ""}`;
  try {
    const { origin: clean, username } = new URL(base);
    return username ? null : new URL(clean + url);
  } catch {
    return null;
  }
}

/**
 * With a public address set, the relay may still be open to the home network too, without https. Then the
 * Host header tells which way a request took.
 */
function isPrivate({ origin, behindProxy }: Address, incoming: IncomingMessage): boolean {
  // Believed only when it speaks against the request, because a web page could send it too.
  if (behindProxy && last(incoming.headers["x-forwarded-proto"]) === "http") return false;
  const asked = addressOf(null, incoming);
  if (!asked) return false;
  return isPrivateAddress(asked) || (!!origin && asked.hostname === new URL(origin).hostname);
}

/**
 * The proxy adds the address it was called from at the end of X-Forwarded-For. What is before that came
 * from the caller, who can write anything there.
 */
function callerOf({ behindProxy }: Address, { headers, socket }: IncomingMessage): string {
  const forwarded = behindProxy ? withoutPort(last(headers["x-forwarded-for"]) ?? "") : "";
  return isIP(forwarded) ? forwarded : (socket.remoteAddress ?? "unknown");
}

/** Some proxies add the port, which is another one for every connection. */
const withoutPort = (address: string): string =>
  address.replace(/^\[(.+)\](:\d+)?$/, "$1").replace(/^([\d.]+):\d+$/, "$1");

const last = (header: IncomingHttpHeaders[string]): string | undefined =>
  header?.toString().split(",").at(-1)?.trim();

function headersOf(given: NodeJS.Dict<string[]>): Headers {
  const headers = new Headers();
  for (const [name, values = []] of Object.entries(given)) {
    for (const value of values) headers.append(name, value);
  }
  return headers;
}

/** Only a picture is large, and only someone with a key or a token may send one. */
const mayBeLarge = ({ pathname }: URL, { headers }: IncomingMessage): boolean =>
  /^Bearer \S/i.test(headers.authorization ?? "") &&
  (pathname === "/mcp" || pathname.startsWith("/mcp/") || pathname.startsWith("/api/v1/"));

async function readBody(
  incoming: IncomingMessage,
  large: boolean,
  held: Held,
): Promise<Buffer<ArrayBuffer> | "too large" | "busy"> {
  const max = large ? MAX_BODY_BYTES : MAX_SMALL_BODY_BYTES;
  const parts: Buffer[] = [];
  let size = 0;
  let mine = 0;
  let refused: "too large" | "busy" | null = null;
  const letGo = () => {
    held.bytes -= mine;
    mine = 0;
    parts.length = 0;
  };
  try {
    for await (const part of incoming as AsyncIterable<Buffer>) {
      size += part.length;
      if (size > MAX_IGNORED_BYTES) return "too large";
      if (size > max) refused = "too large";
      const more = size > MAX_SMALL_BODY_BYTES ? size - mine : 0;
      if (!refused && held.bytes + more > MAX_HELD_BYTES) refused = "busy";
      if (refused) {
        letGo();
        continue;
      }
      parts.push(part);
      mine += more;
      held.bytes += more;
    }
    return refused ?? Buffer.concat(parts);
  } finally {
    letGo();
  }
}

function tooLarge(outgoing: ServerResponse): void {
  // The rest of the body is still on its way, so this connection can't be used again.
  outgoing.setHeader("Connection", "close");
  plain(outgoing, 413, "This request is too large.");
}

function plain(outgoing: ServerResponse, status: number, text: string): void {
  outgoing.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(`${text}\n`);
}
