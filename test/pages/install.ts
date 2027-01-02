/**
 * Every state of the install page, as its own code makes it, with a pretend Cloudflare. And the page to save
 * the passphrase, which only it leads to. Nothing here reaches another computer.
 */
import installer, { type Env } from "../../installer/src/index.ts";
import { savePage } from "../../src/pages.ts";
import { sha256Hex } from "../../src/picture.ts";

const ORIGIN = "https://onboarding.example";
const CODE = "export default {}";
const SCRIPT = "/accounts/acc/workers/scripts/image-frame-relay";

export async function installPages(): Promise<Record<string, string>> {
  const { fetch, setTimeout } = globalThis;
  // Cloudflare's own name for a stream that passes everything on.
  Object.assign(globalThis, { IdentityTransformStream: TransformStream });
  const env: Env = {
    CLIENT_ID: "client",
    RELEASE_TAG: "v1.2.3",
    RELEASE_SHA256: await sha256Hex(CODE),
    OLDEST_GOOD: "1.0.0",
    STOPPED: "",
    LEAKED: "",
    MAKERS: "SwitchBot and Samsung",
  };
  const get = (path: string, cookie = "", given = env) =>
    installer.fetch(
      new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }) as never,
      given,
      { waitUntil: (work: Promise<unknown>) => void work } as never,
    );
  const install = async (bindings: object[] | null): Promise<string> => {
    globalThis.fetch = pretend(bindings);
    const started = await get("/start");
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state");
    const cookie = (started.headers.get("Set-Cookie") ?? "").split(";")[0];
    return (await get(`/callback?code=c&state=${state}`, cookie)).text();
  };
  // The page waits for a new relay, and a pretend one is there at once.
  globalThis.setTimeout = ((run: () => void) => setTimeout(run)) as typeof setTimeout;
  try {
    const ready = await install(null);
    return {
      "install-welcome": await (await get("/")).text(),
      "install-not-open": await (await get("/", "", { ...env, CLIENT_ID: "" })).text(),
      // What is there until the end of the install arrives.
      "install-progress": ready.slice(0, ready.indexOf("<style>.progress")),
      "install-ready": ready,
      "install-up-to-date": await install([{ name: "RELAY", class_name: "Relay" }]),
      "install-failed": await install([]),
      "install-expired": await (await get("/callback")).text(),
      "relay-save": await savePage("abcd-efgh-jkmn-pqrs-tuvw").text(),
    };
  } finally {
    Object.assign(globalThis, { fetch, setTimeout });
  }
}

/** With the bindings of what is in the account already, or null if nothing is. */
function pretend(bindings: object[] | null): typeof fetch {
  const answers: Record<string, unknown> = {
    "GET /accounts": [{ id: "acc", name: "Someone" }],
    "GET /accounts/acc/workers/subdomain": { subdomain: "someone" },
    "GET /accounts/acc/storage/kv/namespaces": [],
    "POST /accounts/acc/storage/kv/namespaces": { id: "kv1" },
    [`PUT ${SCRIPT}`]: {},
    [`GET ${SCRIPT}/subdomain`]: { enabled: true },
    [`POST ${SCRIPT}/subdomain`]: {},
    ...(bindings && { [`GET ${SCRIPT}/settings`]: { bindings } }),
  };
  return async (input, init) => {
    const { hostname, pathname } = new URL(input instanceof Request ? input.url : input);
    if (hostname === "github.com") return new Response(CODE);
    if (hostname === "dash.cloudflare.com") return Response.json({ access_token: "pretend" });
    if (hostname.endsWith(".workers.dev")) return Response.json({ version: "1.2.3" });
    if (hostname !== "api.cloudflare.com") throw new Error(`${hostname} isn't pretended.`);
    const result = answers[`${init?.method ?? "GET"} ${pathname.replace("/client/v4", "")}`];
    return result === undefined
      ? Response.json({ success: false, errors: [{ message: "Not found" }] }, { status: 404 })
      : Response.json({ success: true, result });
  };
}
