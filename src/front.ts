import {
  AuthorizationError,
  type AuthRequest,
  CimdFetchError,
  type OAuthHelpers,
  OAuthProvider,
} from "@cloudflare/workers-oauth-provider";
import { findings } from "./checkup.ts";
import { RelayError } from "./errors.ts";
import { tooManyTries } from "./guesses.ts";
import {
  checkupPage,
  consentPage,
  homePage,
  keyPage,
  keysPage,
  MAX_KEY_NAME,
  messagePage,
  ownerPage,
  savePage,
} from "./pages.ts";
import { sha256Hex } from "./picture.ts";
import type { Relay } from "./relay.ts";
import { sealScript, setUp, setupSecret } from "./setup.ts";

const MINUTE = 60_000;
/** The library takes an explicit `undefined` as "never", which its types don't say. */
const NEVER_EXPIRE = { refreshTokenTTL: undefined, clientRegistrationTTL: undefined } as object;
/** Everyone who signs in is the same person: the owner of this copy. */
const OWNER = "owner";
const SCOPE = "frames";
const TOKEN_PATH = "/oauth/token";
/** In bytes. The longest that an app really sends is about one thousand. */
const MAX_TOKEN_FORM = 16_384;

/** What the front asks of the relay. On Cloudflare each of these is a call to another object. */
type Asked =
  | "allow"
  | "apiKeys"
  | "addApiKey"
  | "checkup"
  | "createSetupLink"
  | "deleteApiKey"
  | "deleteApiKeys"
  | "handleApi"
  | "handleMcp"
  | "isHealthy"
  | "makers"
  | "setUp"
  | "setupForms"
  | "takeBackTries"
  | "version";
export type RelayCalls = {
  [Name in Asked]: (
    ...given: Parameters<Relay[Name]>
  ) => ReturnType<Relay[Name]> | Promise<Awaited<ReturnType<Relay[Name]>>>;
};

/** The part of Cloudflare's KV that the OAuth library uses. */
export interface Store {
  get(key: string, options?: { type: "json" }): Promise<unknown>;
  put(key: string, value: string, options?: StoreOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<unknown>;
}
export interface StoreOptions {
  /** In seconds from now. */
  expirationTtl?: number;
  /** In seconds since 1970. */
  expiration?: number;
  metadata?: unknown;
}

/** What differs between the places where the relay runs. */
export interface Front {
  relay: RelayCalls;
  /** Remembers the apps that are signed in. */
  OAUTH_KV: Store;
  OWNER_PASSPHRASE?: string | undefined;
  /** Where the owner sets the passphrase, as the end of a sentence. */
  passphraseIsIn: string;
  /** Who is asking. The limit on wrong passphrases counts by it, so a caller must not choose it. */
  caller(request: Request): string;
  /** Whether nobody on the way can read this request. Only then may it carry the passphrase. */
  isPrivate(request: Request): boolean;
  /** What the owner does to upgrade, where no page does it for them. Null if there is nothing to do. */
  upgradeAdvice?(): string | null;
  /** Whether the install page, which is another site, may hand over the passphrase to be saved. */
  hasInstallPage: boolean;
  /** The relay for use after this request, because what comes with a request may end with it. */
  lastingRelay(): Pick<RelayCalls, "allow">;
  /**
   * Whether `fetch` can't reach private addresses here. Only then may an app name itself by a link,
   * because the relay opens that link for anyone who asks.
   */
  fetchIsPublicOnly: boolean;
  /** What answers at each address of this relay. Empty at first, and kept between requests. */
  providers: Providers;
}
export type Providers = Map<string, OAuthProvider<Front>>;
type FrontWithOAuth = Front & { OAUTH_PROVIDER: OAuthHelpers };

export const MIN_PASSPHRASE = 16;
export const isReady = ({ OWNER_PASSPHRASE = "" }: Pick<Front, "OWNER_PASSPHRASE">) =>
  OWNER_PASSPHRASE.length >= MIN_PASSPHRASE;

/** Where the address isn't fixed, a caller can make up new ones, so only so many are kept. */
const MAX_PROVIDERS = 20;

/** The relay learns its own address from the request, because it differs for every copy. */
function providerFor(origin: string, front: Front): OAuthProvider<Front> {
  const { providers } = front;
  const known = providers.get(origin);
  if (known) return known;
  const provider = new OAuthProvider<Front>({
    apiRoute: "/mcp",
    apiHandler: { fetch: async (request: Request, { relay }: Front) => relay.handleMcp(request) },
    defaultHandler: {
      fetch: (request: Request, given: Front) => handlePages(request, given as FrontWithOAuth),
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: front.fetchIsPublicOnly,
    // Anyone can ask to register, so a flood must not use up the day's free storage writes.
    clientRegistrationCallback: async () => {
      if (await front.lastingRelay().allow("register", 30, 60 * MINUTE)) return;
      return { code: "access_denied", description: "Too many new apps. Try later.", status: 429 };
    },
    scopesSupported: [SCOPE, "offline_access"],
    requiredScopes: [SCOPE],
    // An app stays signed in until the owner signs it out. The library's own defaults would end that
    // after some months, and the owner would have to connect the app again.
    ...NEVER_EXPIRE,
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      resource_name: "Image Frame Relay",
    },
  });
  if (providers.size >= MAX_PROVIDERS) providers.clear();
  providers.set(origin, provider);
  return provider;
}

/** Everything that the relay answers, wherever it runs. */
export async function answer(
  request: Request,
  front: Front,
  ctx: Parameters<OAuthProvider<Front>["fetch"]>[2],
): Promise<Response> {
  const { origin, pathname } = new URL(request.url);
  if (pathname === "/health") return health(front);
  const isApi = pathname.startsWith("/api/v1/");
  if (!isReady(front)) {
    const todo = `Set the secret OWNER_PASSPHRASE to at least ${MIN_PASSPHRASE} characters ${front.passphraseIsIn}`;
    if (!isApi) return messagePage("Almost there", `${todo}, then reload.`, 503);
    const error = new RelayError(
      "not_ready",
      "The owner hasn't set a passphrase that is long enough yet.",
      `${todo}.`,
    );
    return Response.json({ error: error.toBody() }, { status: error.httpStatus });
  }
  if (isApi) {
    const response = await front.relay.handleApi(request);
    return (
      response ??
      Response.json(
        {
          error: {
            code: "unauthorized",
            message: "The API key is missing or wrong.",
            next_step: `Make one at ${origin}/owner and send it as "Authorization: Bearer <key>".`,
          },
        },
        { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
      )
    );
  }
  // The same rule as in the OAuth library. Browsers don't let a page seal the credentials either.
  if (!front.isPrivate(request)) {
    return messagePage(
      "This address needs https",
      "Your passphrase could be read on its way here. Open the relay at its https address, or at localhost on the computer that runs it. If you did, your proxy has to pass on the Host header, and must not set X-Forwarded-Proto to http.",
      403,
    );
  }
  const given = pathname === TOKEN_PATH ? await withoutRepeatedClientId(request) : request;
  return providerFor(origin, front).fetch(given, front, ctx);
}

/**
 * Version 1 of the Python SDK names the app in the form too when it proves who it is in the header. OAuth
 * allows that, but the library takes it for a second proof and refuses. So the name is left out where
 * it only repeats the header. Nothing else is changed, and a different name is still refused.
 */
async function withoutRepeatedClientId(request: Request): Promise<Request> {
  if (request.method !== "POST") return request;
  const proof = /^Basic +([\w+/=-]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  const isForm = request.headers
    .get("Content-Type")
    ?.toLowerCase()
    .startsWith("application/x-www-form-urlencoded");
  // Only a small form is read here. Any other, or one that doesn't say its length, goes on unchanged.
  const length = Number(request.headers.get("Content-Length") ?? Number.POSITIVE_INFINITY);
  if (!proof || !isForm || !(length <= MAX_TOKEN_FORM)) return request;
  const text = await request.text();
  const form = new URLSearchParams(text);
  const names = form.getAll("client_id");
  const isRepeated = names.length === 1 && names[0] === clientIdIn(proof);
  if (isRepeated) form.delete("client_id");
  const headers = new Headers(request.headers);
  headers.delete("Content-Length");
  const { url, method } = request;
  return new Request(url, { method, headers, body: isRepeated ? form.toString() : text });
}

function clientIdIn(proof: string): string | null {
  try {
    return decodeURIComponent((atob(proof).split(":")[0] ?? "").replaceAll("+", " "));
  } catch {
    return null;
  }
}

/**
 * Anyone may ask, so it says only whether the relay is ready, never why not, and whether a newer
 * version is out. An older version still works, so that alone never makes it unhealthy. One that
 * was stopped is.
 */
async function health(front: Front): Promise<Response> {
  const { relay } = front;
  const healthy = isReady(front) && (await orNull(async () => relay.isHealthy()));
  const about = healthy ? await orNull(async () => relay.version()) : null;
  const status = !healthy ? "unavailable" : about?.stopped ? "stopped" : "ok";
  return Response.json(
    { status, ...about },
    {
      status: status === "ok" ? 200 : 503,
      headers: {
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        ...(status !== "unavailable" ? {} : { "Retry-After": "5" }),
      },
    },
  );
}

/** Browsers say so themselves. The address they give as Origin doesn't help: our pages hide it. */
const isFromAnotherSite = ({ method, headers }: Request): boolean =>
  method === "POST" && !["same-origin", "none", null].includes(headers.get("Sec-Fetch-Site"));
const fromAnotherSite = () =>
  messagePage(
    "That didn't work",
    "Another site sent this. Open this page itself and try again.",
    403,
  );

const orNull = <T>(ask: () => Promise<T>): Promise<T | null> => ask().catch(() => null);

async function handlePages(request: Request, front: FrontWithOAuth): Promise<Response> {
  const { origin, pathname } = new URL(request.url);
  if (!["GET", "HEAD", "POST"].includes(request.method)) {
    return messagePage("Not allowed", "This page can't be used that way.", 405);
  }
  const type = request.headers.get("Content-Type") ?? "";
  if (request.method === "POST" && !type.startsWith("application/x-www-form-urlencoded")) {
    return messagePage("That didn't work", "This page takes only its own form.", 400);
  }
  // The install page's only button is let through, and checked with the rest of its form.
  const elsewhere = isFromAnotherSite(request);
  if (elsewhere && !(front.hasInstallPage && pathname === "/owner")) return fromAnotherSite();
  if (pathname === "/") return homePage(origin);
  if (pathname === "/authorize") return authorize(request, front);
  if (pathname === "/owner") return owner(request, front);
  if (pathname === "/seal.js") return sealScript();
  const secret = setupSecret(pathname);
  if (secret) return setUp(request, front.relay, secret);
  return messagePage("Not found", "There is nothing at this address.", 404);
}

/** Null if the passphrase is right, or else what to tell the person. */
async function refusal(request: Request, front: Front, given: string): Promise<string | null> {
  const passphrase = front.OWNER_PASSPHRASE ?? "";
  // Counted before the passphrase is compared, so that many tries at once don't get past the limit.
  const counted: string[] = [];
  const allow = async (name: string, max: number, ms: number) => {
    const allowed = await front.relay.allow(name, max, ms);
    if (allowed) counted.push(name);
    return allowed;
  };
  const tooMany = await tooManyTries(allow, front.caller(request), passphrase);
  if (tooMany) return tooMany;
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(passphrase)]);
  const right = sameText(a, b);
  if (!right || !isReady(front)) return "That isn't the passphrase.";
  // The owner may do as much as they like, so only wrong tries stay counted.
  // If that fails, the passphrase is still right. It can fail for a moment during an upgrade.
  try {
    await front.relay.takeBackTries(counted);
  } catch (error) {
    console.error("A right try of the passphrase stays counted.", String(error));
  }
  return null;
}

/** For two texts of the same length. It takes the same time wherever the first difference is. */
function sameText(a: string, b: string): boolean {
  let different = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}

async function authorize(request: Request, front: FrontWithOAuth): Promise<Response> {
  const oauth = front.OAUTH_PROVIDER;
  try {
    // The form posts to the same address, so the request can be read again to show it once more.
    const asked: AuthRequest = await oauth.parseAuthRequest(
      request.method === "POST" ? new Request(request.url) : request,
    );
    const details = await oauth.describeConsent(asked);
    const show = async (message?: string) => {
      const consent = await oauth.beginConsent(asked);
      return consentPage(
        details,
        consent.handle,
        { headers: consent.headers, status: message ? 403 : 200 },
        message,
      );
    };
    if (request.method !== "POST") return await show();

    const form = await request.formData();
    const handle = String(form.get("handle"));
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const refused = await refusal(request, front, String(form.get("passphrase") ?? ""));
    if (refused) return await show(refused);
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER,
      metadata: { clientName: details.clientName },
      scope: [SCOPE],
      props: {},
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
      return messagePage("That didn't work", `${error.description} Start again from the app.`, 400);
    }
    if (error instanceof CimdFetchError) {
      return messagePage("That didn't work", "This app could not be verified.", 400);
    }
    throw error;
  }
}

/**
 * The owner's own page. Every action needs the passphrase itself, so there is no session to steal
 * and no other site can press a button here.
 */
async function owner(request: Request, front: FrontWithOAuth): Promise<Response> {
  const { relay } = front;
  const show = async (message?: string, status = 200) =>
    ownerPage(
      await relay.version(),
      await relay.makers(),
      message,
      status,
      front.upgradeAdvice?.(),
    );
  const showKeys = async (message?: string, wrong?: "name" | "rights" | "key") =>
    keysPage(await relay.apiKeys(), message, wrong);
  if (request.method !== "POST") return show();
  const form = await request.formData();
  if (isFromAnotherSite(request) && form.get("action") !== "save") return fromAnotherSite();
  const given = String(form.get("passphrase") ?? "");
  const refused = await refusal(request, front, given);
  if (refused) return show(refused, 403);
  switch (form.get("action")) {
    // Sent by the install page, which can't have the passphrase saved for this address itself.
    case "save":
      return savePage(given);
    case "setup": {
      const { url } = await relay.createSetupLink(new URL(request.url).origin);
      return Response.redirect(url, 303);
    }
    case "check": {
      const apps = await orNull(() => front.OAUTH_PROVIDER.listUserGrants(OWNER));
      const names = apps?.items.map(({ metadata }) => String(metadata?.clientName || "An app"));
      const checkup = await relay.checkup();
      return checkupPage(
        findings(checkup, {
          connect: 'Go back to your relay, and choose "Connect my frames".',
          addApp: `In your AI app, add ${new URL(request.url).origin}/mcp as a custom connector, and sign in with your passphrase. For your own programs, go back to your relay and make an API key.`,
          apps: names ? [...new Set(names)] : null,
        }),
        checkup.version.stopped !== undefined,
      );
    }
    case "keys":
      return showKeys();
    case "key": {
      const name = String(form.get("name") ?? "").trim();
      const rights = form.get("rights");
      if (!name || name.length > MAX_KEY_NAME)
        return showKeys("Give the key a short name.", "name");
      if (rights !== "everything" && rights !== "pictures") {
        return showKeys("Choose what the key may do.", "rights");
      }
      return keyPage(name, await relay.addApiKey(name, rights));
    }
    case "withdraw": {
      const gone = await relay.deleteApiKey(String(form.get("key") ?? ""));
      return gone === null
        ? showKeys("Choose the key to withdraw.", "key")
        : showKeys(
            `The key "${gone}" has lost its access. Pictures that it sent and that still wait are sent, unless you cancel them.`,
          );
    }
    case "reset": {
      await relay.deleteApiKeys();
      const oauth = front.OAUTH_PROVIDER;
      for (let cursor: string | undefined; ; ) {
        const grants = await oauth.listUserGrants(OWNER, cursor ? { cursor } : {});
        await Promise.all(grants.items.map(({ id }) => oauth.revokeGrant(id, OWNER)));
        cursor = grants.cursor;
        if (!cursor) break;
      }
      // Again, because an app that wasn't signed out yet can have made a setup link.
      await relay.deleteApiKeys();
      return messagePage(
        "Signed out",
        `Every app and API key has lost its access. If you think someone knows your passphrase, change OWNER_PASSPHRASE ${front.passphraseIsIn} too.`,
      );
    }
    default:
      return show("Choose one of the buttons.", 400);
  }
}
