import { env as workerEnv } from "cloudflare:workers";
import {
  AuthorizationError,
  type AuthRequest,
  CimdFetchError,
  OAuthProvider,
} from "@cloudflare/workers-oauth-provider";
import type { Env, EnvWithOAuth } from "./env.ts";
import {
  consentPage,
  homePage,
  keyPage,
  messagePage,
  ownerPage,
  savePage,
  setupPage,
} from "./pages.ts";
import { sha256Hex } from "./picture.ts";
import { SEAL_SCRIPT } from "./seal.ts";

export { Relay } from "./relay.ts";

const MINUTE = 60_000;
const MIN_PASSPHRASE = 16;
/** The library takes an explicit `undefined` as "never", which its types don't say. */
const NEVER_EXPIRE = { refreshTokenTTL: undefined, clientRegistrationTTL: undefined } as object;
/** Everyone who signs in is the same person: the owner of this copy. */
const OWNER = "owner";
const SCOPE = "frames";

const relayOf = (env: Env) => env.RELAY.get(env.RELAY.idFromName("relay"));

const isReady = ({ OWNER_PASSPHRASE = "" }: Env) => OWNER_PASSPHRASE.length >= MIN_PASSPHRASE;

/** The relay learns its own address from the request, because it differs for every copy. */
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string): OAuthProvider<Env> {
  const known = providers.get(origin);
  if (known) return known;
  const provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: { fetch: (request, env) => relayOf(env).handleMcp(request) },
    defaultHandler: { fetch: (request, env) => handlePages(request, env as EnvWithOAuth) },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    // Anyone can ask to register, so a flood must not use up the day's free storage writes.
    clientRegistrationCallback: async () => {
      if (await relayOf(workerEnv as Env).allow("register", 30, 60 * MINUTE)) return;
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
  providers.set(origin, provider);
  return provider;
}

export default {
  async fetch(request, env, ctx) {
    const { origin, pathname } = new URL(request.url);
    if (pathname === "/health") return health(env);
    if (!isReady(env)) {
      return messagePage(
        "Almost there",
        `Set the secret OWNER_PASSPHRASE to at least ${MIN_PASSPHRASE} characters in this Worker's settings on Cloudflare, then reload.`,
        503,
      );
    }
    if (pathname.startsWith("/api/v1/")) {
      const response = await relayOf(env).handleApi(request);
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
    return providerFor(origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

/**
 * Anyone may ask, so it says only whether the relay is ready, never why not, and whether a newer
 * version is out. An older version still works, so that alone never makes it unhealthy. One that
 * was stopped is.
 */
async function health(env: Env): Promise<Response> {
  const relay = relayOf(env);
  const healthy = isReady(env) && (await relay.isHealthy().catch(() => false));
  const about = healthy ? await relay.version().catch(() => null) : null;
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

async function handlePages(request: Request, env: EnvWithOAuth): Promise<Response> {
  const { origin, pathname } = new URL(request.url);
  if (!["GET", "HEAD", "POST"].includes(request.method)) {
    return messagePage("Not allowed", "This page can't be used that way.", 405);
  }
  if (pathname === "/") return homePage(origin);
  if (pathname === "/authorize") return authorize(request, env);
  if (pathname === "/owner") return owner(request, env);
  if (pathname === "/seal.js") {
    return new Response(SEAL_SCRIPT, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const secret = /^\/setup\/([\w-]{43})$/.exec(pathname)?.[1];
  if (secret) return setUp(request, env, secret);
  return messagePage("Not found", "There is nothing at this address.", 404);
}

/** Null if the passphrase is right, or else what to tell the person. */
async function refusal(request: Request, env: Env, given: string): Promise<string | null> {
  const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const relay = relayOf(env);
  // Two limits, so that neither one guesser nor many together get far.
  if (
    !(await relay.allow(`passphrase:${address}`, 10, 15 * MINUTE)) ||
    !(await relay.allow("passphrase", 200, 24 * 60 * MINUTE))
  ) {
    return "Too many tries. Wait 15 minutes and try again.";
  }
  // Comparing fingerprints takes the same time wherever the first difference is.
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(env.OWNER_PASSPHRASE ?? "")]);
  const encoder = new TextEncoder();
  const right = crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
  return right && isReady(env) ? null : "That isn't the passphrase.";
}

async function authorize(request: Request, env: EnvWithOAuth): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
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
    const refused = await refusal(request, env, String(form.get("passphrase") ?? ""));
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
async function owner(request: Request, env: EnvWithOAuth): Promise<Response> {
  const relay = relayOf(env);
  const show = async (message?: string, status = 200) =>
    ownerPage(await relay.version(), await relay.makers(), message, status);
  if (request.method !== "POST") return show();
  const form = await request.formData();
  const given = String(form.get("passphrase") ?? "");
  const refused = await refusal(request, env, given);
  if (refused) return show(refused, 403);
  switch (form.get("action")) {
    // Sent by the install page, which can't have the passphrase saved for this address itself.
    case "save":
      return savePage(given);
    case "setup": {
      const { url } = await relay.createSetupLink(new URL(request.url).origin);
      return Response.redirect(url, 303);
    }
    case "key":
      return keyPage(await relay.createApiKey("made on the owner page"));
    case "reset": {
      await relay.deleteApiKeys();
      const oauth = env.OAUTH_PROVIDER;
      for (let cursor: string | undefined; ; ) {
        const grants = await oauth.listUserGrants(OWNER, cursor ? { cursor } : {});
        await Promise.all(grants.items.map(({ id }) => oauth.revokeGrant(id, OWNER)));
        cursor = grants.cursor;
        if (!cursor) break;
      }
      return messagePage(
        "Signed out",
        "Every app and API key has lost its access. If you think someone knows your passphrase, change OWNER_PASSPHRASE in the Worker's settings on Cloudflare too.",
      );
    }
    default:
      return show("Choose one of the buttons.", 400);
  }
}

async function setUp(request: Request, env: Env, secret: string): Promise<Response> {
  const relay = relayOf(env);
  const forms = await relay.setupForms(secret);
  if (!forms) {
    return messagePage(
      "This link no longer works",
      "It has been used or has expired. Ask your AI app for a new one, or make one on your relay's owner page.",
      410,
    );
  }
  // Opening the page doesn't use up the link, because chat apps open links to preview them.
  if (request.method !== "POST") return setupPage(forms);
  const form = await request.formData();
  const result = await relay.setUp(
    secret,
    String(form.get("backend")),
    String(form.get("sealed") ?? ""),
  );
  if (!result.ok) return setupPage(forms, result.message, 422);
  return messagePage(
    result.frames === 0 ? "Connected, but no frames found" : "Your frames are connected",
    result.frames === 0
      ? "The account has no picture frames that its maker shares with other services. Check that Cloud Service is on for each frame in the maker's app."
      : `Found ${result.frames === 1 ? "1 frame" : `${result.frames} frames`}. You can close this page and go back to your app.`,
  );
}
