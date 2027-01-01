import type { AddressInfo } from "node:net";
import { createBackends, createFetch } from "../backends/index.ts";
import { answer, type Front } from "../front.ts";
import { type Address, createHttpServer } from "./http.ts";
import { createKv } from "./kv.ts";
import { type OpenOptions, type OpenRelay, openRelay } from "./open.ts";

/** How long requests that are under way get to finish when the relay stops. */
const FINISH_MS = 3_000;

export interface ServeOptions extends Address, OpenOptions {
  host: string;
  /** 0 takes any free one. */
  port: number;
  passphrase: string;
  passphraseIsIn: string;
  /** Made-up frames instead of real ones, if no `fetch` is given. */
  demo: boolean;
}

export interface Serving extends Pick<OpenRelay, "relay" | "sql" | "broken"> {
  port: number;
  /** Stopping at any moment is safe: what waits is stored, and goes on at the next start. */
  stop(): Promise<void>;
}

/** Runs the whole relay, with its pages, MCP and REST, on this computer. */
export async function serve(options: ServeOptions): Promise<Serving> {
  const { host, port, passphrase, passphraseIsIn, demo, origin, behindProxy, ...rest } = options;
  const open = openRelay({
    // The makers that are reached only from home have no made-up frames.
    ...(demo && { backends: [...createBackends().values()] }),
    fetch: createFetch(demo),
    ...rest,
  });
  const front: Omit<Front, "caller" | "isPrivate"> = {
    relay: open.relay,
    upgradeAdvice: () => open.relay.upgradeAdvice(),
    hasInstallPage: false,
    lastingRelay: () => open.relay,
    OAUTH_KV: createKv(open.sql),
    OWNER_PASSPHRASE: passphrase,
    passphraseIsIn,
    // The container is inside the owner's home network, and nothing here keeps a fetch out of it.
    fetchIsPublicOnly: false,
    providers: new Map(),
  };
  const server = createHttpServer({ origin, behindProxy }, (request, { caller, isPrivate }) =>
    // The OAuth library adds to what it is given, so every request gets its own.
    answer(
      request,
      { ...front, caller: () => caller, isPrivate: () => isPrivate },
      createContext(),
    ),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(port, host, resolve);
    });
  } catch (error) {
    await open.close();
    throw error;
  }

  const close = async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections();
    const late = setTimeout(() => server.closeAllConnections(), FINISH_MS);
    await closed;
    clearTimeout(late);
    await open.close();
  };
  let stopping: Promise<void> | undefined;
  return {
    relay: open.relay,
    sql: open.sql,
    broken: open.broken,
    port: (server.address() as AddressInfo).port,
    stop: () => {
      stopping ??= close();
      return stopping;
    },
  };
}

function createContext(): Parameters<typeof answer>[2] {
  const waitUntil = (promise: Promise<unknown>) => {
    promise.catch((error: unknown) => console.error("Something in the background failed.", error));
  };
  return { waitUntil, passThroughOnException() {}, props: {} } as unknown as Parameters<
    typeof answer
  >[2];
}
