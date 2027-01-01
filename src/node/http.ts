import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Far above the largest picture that a maker takes as base64. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface Address {
  /** The relay's public address, such as `https://relay.example`. Null takes it from each request. */
  origin: string | null;
  /** Whether everything arrives through a proxy, whose forwarding headers can then be believed. */
  behindProxy: boolean;
}

export type Answer = (request: Request, caller: string) => Promise<Response>;

/** Serves standard requests and responses with Node's own server. */
export function createHttpServer(address: Address, answer: Answer): Server {
  return createServer((incoming, outgoing) => {
    respond(address, answer, incoming, outgoing).catch((error: unknown) => {
      // Never with the address, because a setup link's secret is in it.
      if (!outgoing.destroyed) console.error("A request failed.", error);
      if (outgoing.headersSent) outgoing.destroy();
      else plain(outgoing, 500, "Something went wrong.");
    });
  });
}

async function respond(
  address: Address,
  answer: Answer,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  const url = addressOf(address, incoming);
  if (!url) return plain(outgoing, 400, "This request has no valid address.");
  if (Number(incoming.headers["content-length"] ?? 0) > MAX_BODY_BYTES) return tooLarge(outgoing);

  const gone = new AbortController();
  outgoing.on("close", () => gone.abort());
  const method = incoming.method ?? "GET";
  let body: Buffer<ArrayBuffer> | null = null;
  if (method !== "GET" && method !== "HEAD") {
    body = await readBody(incoming);
    if (!body) return tooLarge(outgoing);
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

  const response = await answer(request, callerOf(address, incoming));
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

function addressOf({ origin, behindProxy }: Address, { url = "/", headers }: IncomingMessage) {
  // "//elsewhere/path" would otherwise be read as the address of another server.
  if (!url.startsWith("/")) return null;
  const scheme = behindProxy && last(headers["x-forwarded-proto"]) === "https" ? "https" : "http";
  const base = origin ?? `${scheme}://${headers.host ?? ""}`;
  try {
    const { origin: clean, username } = new URL(base);
    return username ? null : new URL(clean + url);
  } catch {
    return null;
  }
}

/**
 * The proxy adds the address it was called from at the end of X-Forwarded-For. What is before that came
 * from the caller, who can write anything there.
 */
function callerOf({ behindProxy }: Address, { headers, socket }: IncomingMessage): string {
  const forwarded = behindProxy ? last(headers["x-forwarded-for"]) : undefined;
  return forwarded || socket.remoteAddress || "unknown";
}

const last = (header: IncomingHttpHeaders[string]): string | undefined =>
  header?.toString().split(",").at(-1)?.trim();

function headersOf(given: NodeJS.Dict<string[]>): Headers {
  const headers = new Headers();
  for (const [name, values = []] of Object.entries(given)) {
    for (const value of values) headers.append(name, value);
  }
  return headers;
}

/** Null if it is too large. */
async function readBody(incoming: IncomingMessage): Promise<Buffer<ArrayBuffer> | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of incoming as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BODY_BYTES) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function tooLarge(outgoing: ServerResponse): void {
  // The rest of the body is still on its way, so this connection can't be used again.
  outgoing.setHeader("Connection", "close");
  plain(outgoing, 413, "This request is too large.");
}

function plain(outgoing: ServerResponse, status: number, text: string): void {
  outgoing.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(`${text}\n`);
}
