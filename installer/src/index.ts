import { escapeHtml, messagePage, page } from "../../src/pages.ts";
import { sha256Hex } from "../../src/picture.ts";
import type { Latest } from "../../src/version.ts";
import { api, CloudflareError, exchangeCode, revoke, signInUrl } from "./cloudflare.ts";
import { type Installed, install } from "./install.ts";

export interface Env {
  CLIENT_ID: string;
  RELEASE_TAG: string;
  RELEASE_SHA256: string;
  /** Relays older than this version tell their owner to upgrade. */
  OLDEST_GOOD: string;
  /** Versions, separated by spaces, that must not reach a maker any more. */
  STOPPED: string;
  /** Versions, separated by spaces, that may have let the maker's credentials leak. */
  LEAKED: string;
  /** The makers that the release works with. */
  MAKERS: string;
}

const RELEASES = "https://github.com/mike-north/image-frame/releases/download";
const COOKIE = "__Host-install";

/**
 * Installs a relay into the visitor's own Cloudflare account. It keeps nothing: the access that the
 * visitor gives lives only as long as one request, and is given back at the end of it.
 */
export default {
  async fetch(request, env, ctx) {
    const { origin, pathname, searchParams } = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return messagePage("Not allowed", "This page can't be used that way.", 405);
    }
    const { version, stopped } = latest(env);
    // A version that was stopped isn't installed again either.
    const ready = env.CLIENT_ID !== "" && version !== "" && !stopped.includes(version);
    if (pathname === "/") return welcomePage(env, ready);
    if (pathname === "/latest.json" && version !== "") {
      return Response.json(latest(env), {
        headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
      });
    }
    if (pathname === "/start" && ready) return start(env, origin);
    if (pathname === "/callback" && ready) return finish(request, env, ctx, origin, searchParams);
    return messagePage("Not found", "There is nothing at this address.", 404);
  },
} satisfies ExportedHandler<Env>;

/** Every relay reads this once an hour, to know whether it is behind, or was stopped. */
const latest = (env: Env): Latest => ({
  version: env.RELEASE_TAG.replace(/^v/, ""),
  oldest_good: env.OLDEST_GOOD,
  stopped: versionsIn(env.STOPPED),
  leaked: versionsIn(env.LEAKED),
});

const versionsIn = (text: string) => text.split(/\s+/).filter(Boolean);

async function start(env: Env, origin: string): Promise<Response> {
  const state = randomText();
  const verifier = randomText();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = signInUrl(env.CLIENT_ID, `${origin}/callback`, state, base64Url(digest));
  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      "Set-Cookie": cookie(`${state}.${verifier}`, 600),
      "Cache-Control": "no-store",
    },
  });
}

async function finish(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  origin: string,
  query: URLSearchParams,
): Promise<Response> {
  const [state, verifier] = readCookie(request).split(".");
  const code = query.get("code");
  if (!state || !verifier || query.get("state") !== state) {
    return problemPage("This sign-in has expired or was already used.", 400);
  }
  if (!code) return problemPage("Cloudflare wasn't given permission, so nothing was changed.", 400);
  // The page is sent in pieces, so that the visitor sees what happens instead of a blank wait.
  const { readable, writable } = new IdentityTransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const send = (html: string) => {
    // A visitor who leaves must not stop the install halfway.
    writer.write(encoder.encode(html)).catch(() => {});
  };
  const shell = progressPage();
  send((await shell.text()).replace(/<\/main>\s*<\/body>\s*<\/html>/, ""));
  const work = async () => {
    const result = await installFor(env, origin, code, verifier, send);
    send(`${result}\n</main>\n</body>\n</html>`);
    await writer.close().catch(() => {});
  };
  ctx.waitUntil(work());
  return new Response(readable, shell);
}

/** Does the whole install, and gives the rest of the page. */
async function installFor(
  env: Env,
  origin: string,
  code: string,
  verifier: string,
  send: (html: string) => void,
): Promise<string> {
  let token: string | null = null;
  const work = async (): Promise<string> => {
    // Before any access is asked for, so that a bad release can't leave half an install.
    const release = await relayCode(env);
    const access = await exchangeCode(env.CLIENT_ID, `${origin}/callback`, code, verifier);
    token = access;
    const call = api(access);
    const accounts = await call<{ id: string; name: string }[]>("GET", "/accounts?per_page=2");
    const [account] = accounts;
    if (!account || accounts.length > 1) {
      return problem(
        "Choose exactly one Cloudflare account on the permission page, so that it's clear where the relay goes. Nothing was changed.",
      );
    }
    const installed = await install(call, account.id, release);
    send('<p class="progress" role="status">Installed. Waiting until its address works…</p>');
    return done(installed, await untilHealthy(installed, latest(env).version));
  };
  const result = await work().catch((error: unknown) => {
    if (error instanceof CloudflareError) return problem(error.message);
    // Only the kind of error, because its text could hold something private.
    console.error("The install failed.", error instanceof Error ? error.name : "unknown");
    return problem("Something went wrong on our side.");
  });
  if (!token || (await revoke(env.CLIENT_ID, token))) return result;
  console.warn("Access was not given back.");
  return `${result}\n${KEPT_ACCESS}`;
}

/** The page promises to give the access back, so it says so when Cloudflare didn't confirm that. */
const KEPT_ACCESS =
  '<p class="problem"><strong>One thing to do yourself:</strong> this page couldn\'t give its access to your Cloudflare account back. <a href="https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/" target="_blank" rel="noopener">Remove it in your Cloudflare profile</a>.</p>';

/** Only the exact release this page was published for, whatever happens to the repository later. */
async function relayCode(env: Env): Promise<string> {
  const response = await fetch(`${RELEASES}/${env.RELEASE_TAG}/relay.js`);
  if (!response.ok) throw new CloudflareError(502, "The relay could not be downloaded.");
  const code = await response.text();
  if ((await sha256Hex(code)) !== env.RELEASE_SHA256) {
    throw new CloudflareError(502, "The downloaded relay isn't the one we published.");
  }
  return code;
}

/**
 * Waits for the relay's health check. Until a new address works everywhere, Cloudflare itself answers
 * with errors now and then, and after an upgrade the old version may still answer. So it takes a few
 * good answers from the new one.
 */
async function untilHealthy({ origin }: Installed, version: string): Promise<boolean> {
  let good = 0;
  for (let attempt = 0; attempt < 15; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
    const response = await fetch(`${origin}/health`).catch(() => null);
    const about = response?.ok
      ? await response.json<{ version?: string }>().catch(() => null)
      : null;
    good = about?.version === version ? good + 1 : 0;
    if (good === 3) return true;
  }
  return false;
}

const welcomePage = (env: Env, ready: boolean) =>
  page(
    "Let your AI apps hang pictures on your frames",
    `<p>This puts your own relay into your own Cloudflare account. It sends pictures to your frames, gently, and it can't reach any other device. The free plan is enough.</p>
${
  ready
    ? `<p><a class="button" href="/start">Sign in with Cloudflare</a></p>
<p class="small"><strong>Already have a relay?</strong> The same button upgrades it. Your frames, apps and passphrase stay as they are.</p>`
    : '<p class="problem"><strong>Not open yet.</strong> Come back soon.</p>'
}
<ol>
  <li>Sign in with Cloudflare, or make a <a href="https://dash.cloudflare.com/sign-up">free account</a> first.</li>
  <li>Choose your account and allow the install.</li>
  <li>Connect your frames on your own relay.</li>
</ol>
<h2>What this page may do</h2>
<p>For the install, Cloudflare lets this page change the Workers and the storage in your account. It uses that only to install the relay, then gives the access back. It keeps nothing, and it never sees the keys to your frames.</p>
<p class="small">${
      ready
        ? `Version ${escapeHtml(latest(env).version)} works with ${escapeHtml(env.MAKERS)}. <a href="https://github.com/mike-north/image-frame/releases/tag/${escapeHtml(env.RELEASE_TAG)}">What's new</a> · `
        : ""
    }<a href="https://github.com/mike-north/image-frame">Read the code</a></p>`,
    {},
    "large",
  );

/** The page's first title and its progress have had their time, and the picture is as good as drawn. */
const FINISHED = "<style>.progress, h1:not(.result), .drawing .blank { display: none; }</style>";

/** The rest happens on the relay itself: the credentials for the frames are typed there, never here. */
function done({ origin, passphrase }: Installed, healthy: boolean): string {
  const address = escapeHtml(origin);
  return passphrase
    ? `${FINISHED}<h1 class="result">Your relay is ready</h1>
<form method="post" action="${address}/owner" target="_blank">
  <input type="hidden" name="passphrase" value="${escapeHtml(passphrase)}">
  <button name="action" value="save">Open my relay</button>
</form>
<p>There you save your passphrase and connect your frames.${healthy ? "" : " <strong>It is still starting</strong>, so wait a minute first. If it shows an error, press the button again a little later."}</p>
<p>Keep this page open until then. Your passphrase isn't shown here again:</p>
<p class="copy"><code>${escapeHtml(passphrase)}</code></p>
<h2>Then add your AI app</h2>
<p>Add this address as a custom connector, and sign in with the passphrase:</p>
<p class="copy"><code>${address}/mcp</code></p>`
    : `${FINISHED}<h1 class="result">Your relay is up to date</h1>
<p>Your relay at <code>${address}</code> ${healthy ? "now has the newest version" : "is getting the newest version, which can take a few minutes"}. Your frames, apps and passphrase stay as they were.</p>`;
}

const progressPage = () =>
  page(
    "Setting up your relay",
    '<p class="progress" role="status">Installing. This can take half a minute, so keep this page open…</p>',
    {
      headers: {
        "Set-Cookie": cookie("", 0),
        // The page is sent before the relay's address is known.
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://*.workers.dev; base-uri 'none'; frame-ancestors 'none'",
      },
    },
    "drawing",
  );

const problem = (message: string) =>
  `${FINISHED}<style>.wall svg { transform: rotate(-7deg) scale(.92); }</style>
<h1 class="result">That didn't work</h1><p>${escapeHtml(message)}</p><p><a class="button" href="/">Start again</a></p>`;

const problemPage = (message: string, status: number) =>
  page(
    "That didn't work",
    `<p>${escapeHtml(message)}</p><p><a class="button" href="/">Start again</a></p>`,
    { status, headers: { "Set-Cookie": cookie("", 0) } },
    "fallen",
  );

const cookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;

const readCookie = (request: Request): string =>
  new RegExp(`(?:^|; )${COOKIE}=([^;]*)`).exec(request.headers.get("Cookie") ?? "")?.[1] ?? "";

const randomText = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
