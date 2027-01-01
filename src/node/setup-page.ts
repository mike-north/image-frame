import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { messagePage } from "../pages.ts";
import type { Relay, SetupLink } from "../relay.ts";
import { type SetupWords, sealScript, setUp } from "../setup.ts";
import { createHttpServer } from "./http.ts";
import { GoneError } from "./share.ts";

const HOST = "127.0.0.1";

export interface SetupPage {
  createLink(): Promise<SetupLink>;
  close(): void;
}

/** Serves the page behind a setup link to this computer only, and only while a link is open. */
export function createSetupPage(relay: Relay, words: SetupWords): SetupPage {
  /** Kept before it is there, so that links made at the same moment share it. */
  let server: Promise<Server> | null = null;
  let end: NodeJS.Timeout | undefined;
  let closed = false;
  /** The links that are still open, and when they expire. */
  const links = new Map<string, number>();

  const close = (all = false) => {
    clearTimeout(end);
    links.clear();
    server
      ?.then((open) => {
        open.close();
        if (all) open.closeAllConnections();
        else open.closeIdleConnections();
      })
      .catch(() => {});
    server = null;
  };
  /** Closes the page once no link is open. */
  const tidy = () => {
    clearTimeout(end);
    const now = Date.now();
    for (const [secret, expiresAt] of links) if (expiresAt <= now) links.delete(secret);
    if (links.size === 0) return close();
    end = setTimeout(tidy, Math.max(...links.values()) - now).unref();
  };
  const open = async (): Promise<Server> => {
    const made = createHttpServer({ origin: null, behindProxy: false }, async (request) => {
      const { port } = made.address() as AddressInfo;
      const response = await answer(request, port);
      response.headers.set("Connection", "close");
      return response;
    });
    await new Promise<void>((resolve, reject) => {
      made.once("error", reject).listen(0, HOST, resolve);
    });
    return made;
  };
  const answer = async (request: Request, port: number): Promise<Response> => {
    const { hostname, port: asked, pathname } = new URL(request.url);
    // Another site's name can be made to lead here, and then that site could read the page.
    if (Number(asked) !== port || ![HOST, "localhost"].includes(hostname)) {
      return messagePage("Not found", "There is nothing at this address.", 421);
    }
    const from = request.headers.get("Sec-Fetch-Site");
    if (request.method === "POST" && from !== null && from !== "same-origin") {
      return messagePage("Not allowed", "This form can only be sent from its own page.", 403);
    }
    if (pathname === "/seal.js" && request.method === "GET") return sealScript();
    const secret = /^\/setup\/([\w-]{43})$/.exec(pathname)?.[1];
    if (!secret || !["GET", "HEAD", "POST"].includes(request.method)) {
      return messagePage("Not found", "There is nothing at this address.", 404);
    }
    const response = await setUp(request, relay, secret, words);
    if (request.method === "POST" && response.ok) {
      links.delete(secret);
      // Once this answer is out.
      setImmediate(tidy);
    }
    return response;
  };

  return {
    createLink: async () => {
      for (;;) {
        if (closed) throw new GoneError();
        server ??= open();
        const mine = server;
        let port: number;
        try {
          ({ port } = (await mine).address() as AddressInfo);
        } catch (error) {
          if (server === mine) server = null;
          throw error;
        }
        const link = await relay.createSetupLink(`http://${HOST}:${port}`).catch((error) => {
          tidy();
          throw error;
        });
        // It may have closed in the meantime, when the last other link was used.
        if (server !== mine) continue;
        links.set(link.url.split("/").at(-1) ?? "", Date.parse(link.expires_at));
        tidy();
        return link;
      }
    },
    close: () => {
      closed = true;
      close(true);
    },
  };
}
