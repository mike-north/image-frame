import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { messagePage } from "../pages.ts";
import type { Relay, SetupLink } from "../relay.ts";
import { type SetupWords, sealScript, setUp } from "../setup.ts";
import { createHttpServer } from "./http.ts";

const HOST = "127.0.0.1";

export interface SetupPage {
  createLink(): Promise<SetupLink>;
  close(): void;
}

/** Serves the page behind a setup link to this computer only, and only while a link is open. */
export function createSetupPage(relay: Relay, words: SetupWords): SetupPage {
  let server: Server | null = null;
  let end: NodeJS.Timeout | undefined;

  const close = () => {
    clearTimeout(end);
    server?.close();
    server?.closeIdleConnections();
    server = null;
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
    // The link was used, so there is nothing left to serve once this answer is out.
    if (request.method === "POST" && response.ok) setImmediate(close);
    return response;
  };

  return {
    createLink: async () => {
      server ??= await open();
      const { port } = server.address() as AddressInfo;
      const link = await relay.createSetupLink(`http://${HOST}:${port}`);
      clearTimeout(end);
      end = setTimeout(close, Date.parse(link.expires_at) - Date.now()).unref();
      return link;
    },
    close: () => {
      const open = server;
      close();
      open?.closeAllConnections();
    },
  };
}
