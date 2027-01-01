import { type LookupAddress, lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP, isIPv4, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import type { OpenLink } from "../download.ts";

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

export interface LinkOptions {
  /** Only for tests, whose server is on this computer. */
  mayConnect?: (address: string) => boolean;
  port?: number;
  ca?: string;
}

/**
 * Opens links from Node, which can check the address that it reaches. Only public ones are let through, so
 * that a link never leads into the home.
 */
export function openLinks({ mayConnect = isPublic, port = 443, ca }: LinkOptions = {}): OpenLink {
  return async (url, signal) => {
    // An address in the link itself is never looked up.
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) !== 0 && !mayConnect(host)) throw new NotPublicError();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const asked = request(url, {
        port,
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
          if (!mayConnect(socket.remoteAddress ?? "")) asked.destroy(new NotPublicError());
        });
      });
      asked.on("response", resolve);
      asked.on("error", reject);
      // Without these, some answers, such as HTTP 101, would end neither way.
      asked.on("upgrade", (_, socket) => {
        socket.destroy();
        reject(new Error("The server wants to speak something other than HTTP."));
      });
      asked.on("close", () => reject(new Error("The connection ended without an answer.")));
      asked.end();
    });
    const { statusCode = 0, headers } = response;
    const length = headers["content-length"];
    return {
      status: statusCode,
      location: headers.location ?? null,
      length: length === undefined ? null : Number(length),
      body: response,
      close: () => void response.destroy(),
    };
  };
}

class NotPublicError extends Error {
  override readonly name = "NotPublicError";
  constructor() {
    super("The link leads to an address that isn't on the public internet.");
  }
}

/** Looks a name up, and stops before anything is tried if it leads anywhere but the internet. */
const guardedLookup =
  (mayConnect: (address: string) => boolean): LookupFunction =>
  (name, options, done) => {
    lookup(name, { family: 4, all: true }, (error, found: LookupAddress[]) => {
      const [first] = found ?? [];
      if (error || !first) return done(error ?? new Error("The name has no address."), "", 4);
      if (!found.every(({ address }) => mayConnect(address))) {
        return done(new NotPublicError(), "", 4);
      }
      if (options.all) done(null, found);
      else done(null, first.address, first.family);
    });
  };
