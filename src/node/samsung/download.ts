import { type LookupAddress, lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP, isIPv4, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import { TvError } from "./errors.ts";

const MAX_REDIRECTS = 3;
const MAX_MS = 30_000;

/** Everything that isn't the public internet, from IANA's list of special IPv4 addresses. */
const notPublic = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  notPublic.addSubnet(network, bits);
}

/**
 * Whether a link may lead there. IPv6 is left out, because at home every device can have a public IPv6
 * address, so the address doesn't tell whether it is in the home.
 */
export function isPublic(address: string): boolean {
  if (!isIPv4(address) || notPublic.check(address)) return false;
  // Some networks at home or at work use public addresses.
  const own = new BlockList();
  for (const { family, cidr } of Object.values(networkInterfaces()).flatMap((each) => each ?? [])) {
    const [network, bits] = cidr?.split("/") ?? [];
    if (family === "IPv4" && network) own.addSubnet(network, Number(bits));
  }
  return !own.check(address);
}

export interface DownloadOptions {
  maxBytes: number;
  maxMs?: number;
  /** Only for tests, whose server is on this computer. */
  mayConnect?: (address: string) => boolean;
  ca?: string;
}

/**
 * Gets the picture behind a link, for a TV, which can't open links itself. The link may come from
 * anyone who may send pictures, so it must not become a way into the home: only https, only public
 * addresses, and nothing of what was found there is ever told. Nothing that identifies the relay's
 * owner is sent along.
 */
export async function download(link: string, options: DownloadOptions): Promise<Buffer> {
  const signal = AbortSignal.timeout(options.maxMs ?? MAX_MS);
  let url = checked(link);
  for (let redirects = 0; ; redirects++) {
    const response = await get(url, options, signal);
    const { statusCode = 0, headers } = response;
    if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location !== undefined) {
      response.destroy();
      if (redirects === MAX_REDIRECTS) throw refused("The link was forwarded too many times.");
      url = checked(headers.location, url);
      continue;
    }
    if (statusCode !== 200) {
      response.destroy();
      const mayPass = statusCode >= 500 || statusCode === 429;
      throw new TvError(
        mayPass ? "retry" : "permanent",
        `The picture's link answered HTTP ${statusCode}. It must still work when the picture is sent.`,
      );
    }
    return read(response, options.maxBytes);
  }
}

const refused = (message: string) => new TvError("permanent", message);

function checked(link: string, base?: URL): URL {
  const url = URL.parse(link, base?.href);
  if (url?.protocol !== "https:") throw refused("The picture's link must start with https.");
  // Node would send these along as a password.
  if (url.username !== "" || url.password !== "") {
    throw refused("The picture's link must not hold a name or password.");
  }
  return url;
}

const leadsHome = () =>
  refused("The picture's link must lead to a public IPv4 address on the internet.");

/** Looks a name up, and stops before anything is tried if it leads anywhere but the internet. */
const guardedLookup =
  (mayConnect: (address: string) => boolean): LookupFunction =>
  (name, options, done) => {
    lookup(name, { family: 4, all: true }, (error, found: LookupAddress[]) => {
      const [first] = found ?? [];
      if (error || !first) return done(error ?? new Error("The name has no address."), "", 4);
      if (!found.every(({ address }) => mayConnect(address))) return done(leadsHome(), "", 4);
      if (options.all) done(null, found);
      else done(null, first.address, first.family);
    });
  };

async function get(
  url: URL,
  { mayConnect = isPublic, ca }: DownloadOptions,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  // An address in the link itself is never looked up.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0 && !mayConnect(host)) throw leadsHome();
  return new Promise((resolve, reject) => {
    const asked = request(url, {
      // A connection of its own, so that the check below always runs.
      agent: false,
      lookup: guardedLookup(mayConnect),
      signal,
      headers: { Accept: "image/jpeg, image/png", "Accept-Encoding": "identity" },
      ...(ca !== undefined && { ca }),
    });
    asked.on("socket", (socket) => {
      // The address that it really reached, before anything is sent.
      socket.once("connect", () => {
        if (!mayConnect(socket.remoteAddress ?? "")) {
          asked.destroy(
            refused("The picture's link must lead to a public address on the internet."),
          );
        }
      });
    });
    asked.on("response", resolve);
    asked.on("error", (error) => reject(asProblem(error)));
    asked.end();
  });
}

async function read(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const tooLarge = refused(`The picture behind the link is larger than ${maxBytes} bytes.`);
  const parts: Buffer[] = [];
  let size = 0;
  try {
    if (Number(response.headers["content-length"] ?? 0) > maxBytes) throw tooLarge;
    for await (const part of response as AsyncIterable<Buffer>) {
      size += part.length;
      if (size > maxBytes) throw tooLarge;
      parts.push(part);
    }
  } catch (error) {
    throw asProblem(error);
  } finally {
    response.destroy();
  }
  return Buffer.concat(parts);
}

const asProblem = (cause: unknown) =>
  cause instanceof TvError
    ? cause
    : new TvError("retry", "The picture's link couldn't be opened.", { cause });
