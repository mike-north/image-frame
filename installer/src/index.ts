import { escapeHtml, messagePage, page } from "../../src/pages.ts";
import { sha256Hex } from "../../src/picture.ts";
import type { Latest } from "../../src/version.ts";
import { api, type Call, CloudflareError, exchangeCode, revoke, signInUrl } from "./cloudflare.ts";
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
  /** What relays that run with npx, or in Docker, are told instead. Left out until there is a version. */
  NPX?: Latest;
  DOCKER?: Latest;
}

/** A relay that runs at home reads its own part if there is one, and otherwise the top level. */
interface VersionFile extends Latest {
  npx?: Latest;
  docker?: Latest;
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
      return Response.json(versionFile(env), {
        headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
      });
    }
    if (pathname === "/start" && ready) {
      // Only this page's own buttons start an install, never a link on another site.
      if (request.headers.get("Sec-Fetch-Site") === "cross-site")
        return Response.redirect(origin, 302);
      return start(env, origin, searchParams.get("passphrase") === "new");
    }
    if (pathname === "/callback" && ready) return finish(request, env, ctx, origin, searchParams);
    return messagePage("Not found", "There is nothing at this address.", 404);
  },
} satisfies ExportedHandler<Env>;

/** Every relay reads this once an hour, to know whether it is behind, or was stopped. */
const versionFile = (env: Env): VersionFile => ({
  ...latest(env),
  ...(env.NPX?.version && { npx: env.NPX }),
  ...(env.DOCKER?.version && { docker: env.DOCKER }),
});

/** For relays on Cloudflare, which are the ones that this page installs. */
const latest = (env: Env): Latest => ({
  version: env.RELEASE_TAG.replace(/^v/, ""),
  oldest_good: env.OLDEST_GOOD,
  stopped: versionsIn(env.STOPPED),
  leaked: versionsIn(env.LEAKED),
});

const versionsIn = (text: string) => text.split(/\s+/).filter(Boolean);

async function start(env: Env, origin: string, newPassphrase: boolean): Promise<Response> {
  const state = randomText();
  const verifier = randomText();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = signInUrl(env.CLIENT_ID, `${origin}/callback`, state, base64Url(digest));
  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      "Set-Cookie": cookie(`${state}.${verifier}${newPassphrase ? ".new" : ""}`, 600),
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
  const [state, verifier, passphrase] = readCookie(request).split(".");
  const code = query.get("code");
  if (!state || !verifier || query.get("state") !== state) {
    return problemPage(
      "This sign-in has expired or was already used. If your install had finished before, your relay is fine. Lost its passphrase? Start again, and at the end you can get a new one.",
      400,
    );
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
    const result = await installFor(env, origin, code, verifier, passphrase === "new", send);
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
  newPassphrase: boolean,
  send: (html: string) => void,
): Promise<string> {
  let token: string;
  try {
    token = await exchangeCode(env.CLIENT_ID, `${origin}/callback`, code, verifier);
  } catch (error) {
    return failed(error);
  }
  let installed: Installed | null = null;
  let result = "";
  try {
    // Before anything is changed, so that a bad release can't leave half an install.
    const release = await relayCode(env);
    const call = api(token);
    const account = await onlyAccount(call);
    installed = await install(call, account, release, {
      newPassphrase,
      onPassphrase: (passphrase) => send(early(passphrase)),
    });
  } catch (error) {
    result = failed(error);
  }
  // At once, and not after the wait below, because the visitor may close the page during it.
  const gaveBack = await revoke(env.CLIENT_ID, token);
  if (!gaveBack) console.warn("Access was not given back.");
  if (installed) {
    send('<p class="progress">Installed. Waiting until its address works…</p>');
    const healthy = installed.reachable && (await untilHealthy(installed, latest(env).version));
    // Right after a change of passphrase, the relay may still ask for the old one.
    result = done(installed, healthy && !newPassphrase);
  }
  return gaveBack ? result : `${result}\n${KEPT_ACCESS}`;
}

/** Logs only the kind of error, because its text could hold something private. */
function failed(error: unknown): string {
  if (error instanceof CloudflareError) {
    console.warn("The install stopped.", error.status);
    return problem(error.message);
  }
  console.error("The install failed.", error instanceof Error ? error.name : "unknown");
  return problem("Something went wrong on our side.");
}

async function onlyAccount(call: Call): Promise<string> {
  // Two would do, but Cloudflare documents 5 as the smallest page.
  const accounts = await call<{ id: string }[]>("GET", "/accounts?per_page=5");
  const [account] = accounts;
  if (!account) {
    throw new CloudflareError(
      403,
      "Cloudflare gave this page no account to install in. If the account isn't only yours, its administrator may not allow other apps. Nothing was changed.",
    );
  }
  if (accounts.length > 1) {
    throw new CloudflareError(
      409,
      "Choose exactly one Cloudflare account on the permission page, so that it's clear where the relay goes. Nothing was changed.",
    );
  }
  return account.id;
}

/**
 * Shown while the install runs, so that the passphrase isn't lost with a page that closes too soon.
 * It isn't read out by itself, because others may be listening.
 */
const early = (passphrase: string) =>
  `<div class="early" aria-live="off"><p>This will be your relay's passphrase:</p><p class="copy"><code>${escapeHtml(passphrase)}</code></p></div>`;

/** The page promises to give the access back, so it says so when Cloudflare didn't confirm that. */
const KEPT_ACCESS =
  '<p class="problem"><strong>One thing to do yourself:</strong> this page couldn\'t give its access to your Cloudflare account back. <a href="https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/" target="_blank" rel="noopener">Remove it in your Cloudflare profile (opens in a new tab)</a>.</p>';

/** Only the exact release this page was published for, whatever happens to the repository later. */
async function relayCode(env: Env): Promise<string> {
  const response = await fetch(`${RELEASES}/${env.RELEASE_TAG}/relay.js`, {
    signal: AbortSignal.timeout(20_000),
  });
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
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000) }).catch(
      () => null,
    );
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
    : latest(env).stopped.includes(latest(env).version)
      ? "<p class=\"problem\"><strong>A fixed version isn't out yet.</strong> The newest one has a serious problem, so this page doesn't install it. Come back soon.</p>"
      : '<p class="problem"><strong>Not open yet.</strong> Come back soon.</p>'
}
<ol role="list">
  <li>Sign in with Cloudflare, or make a <a href="https://dash.cloudflare.com/sign-up">free account</a> first.</li>
  <li>Choose your account and allow the install.</li>
  <li>Connect your frames on your own relay.</li>
</ol>
<h2>What this page may do</h2>
<p>For the install, Cloudflare lets this page change the Workers and the storage in your account. It uses that only to install the relay, then gives the access back. It keeps nothing, and it never sees the keys to your frames.</p>
${ready ? `<p class="small">Version ${escapeHtml(latest(env).version)} works with ${escapeHtml(env.MAKERS)}.</p>` : ""}
<p class="small links">${
      ready
        ? `<a href="https://github.com/mike-north/image-frame/releases/tag/${escapeHtml(env.RELEASE_TAG)}">What's new</a>`
        : ""
    }<a href="https://github.com/mike-north/image-frame">Read the code</a></p>`,
    {},
    "large",
  );

/** The page's first title and its progress have had their time, and the picture is as good as drawn. */
const FINISHED =
  "<style>.progress, .early, h1:not(.result), .drawing .blank { display: none; }</style>";

/** Ends the log with how it went. The rest isn't read out by itself. */
const ending = (title: string) => `${FINISHED}<h1 class="result">${title}</h1></div>`;

/** The rest happens on the relay itself: the credentials for the frames are typed there, never here. */
function done({ origin, passphrase, reachable }: Installed, healthy: boolean): string {
  const address = escapeHtml(origin);
  if (passphrase && !reachable) {
    return `${ending("One step is left")}
<p>Your relay is installed, but Cloudflare didn't turn on its address. Wait a minute, then try that step again. You get a new passphrase with it.</p>
<p><a class="button" href="/start?passphrase=new">Finish the install</a></p>`;
  }
  return passphrase
    ? `${ending("Your relay is ready")}
<form method="post" action="${address}/owner" target="_blank">
  <input type="hidden" name="passphrase" value="${escapeHtml(passphrase)}">
  <button name="action" value="save" aria-describedby="new-tab">Open my relay</button>
</form>
<p><span id="new-tab">It opens in a new tab.</span> There you save your passphrase and connect your frames.${healthy ? "" : " <strong>It is still starting</strong>, so wait a minute first. If it shows an error, press the button again a little later."}</p>
<p>Keep this page open until then. Your passphrase isn't shown here again:</p>
<p class="copy"><code>${escapeHtml(passphrase)}</code></p>
<h2>Then add your AI app</h2>
<p>Add this address as a custom connector, and sign in with the passphrase:</p>
<p class="copy"><code>${address}/mcp</code></p>`
    : `${ending("Your relay is up to date")}
<p>Your relay at <code>${address}</code> ${healthy || !reachable ? "now has the newest version" : "is getting the newest version, which can take a few minutes"}. Your frames, apps and passphrase stay as they were.</p>
${reachable ? "" : "<p>That address is turned off in your Cloudflare account, and this page left it off.</p>\n"}<p class="small"><strong>Never got a passphrase, or lost it?</strong> <a href="/start?passphrase=new">Get a new one</a>. This also turns the relay's address on. Your frames and apps stay connected.</p>`;
}

const progressPage = () =>
  page(
    "Setting up your relay",
    // Screen readers say what is added to a log. It stays open until `ending` has closed it.
    '<div role="log"><p class="progress">Installing. This can take half a minute, so keep this page open…</p>',
    {
      // The title was sent before the end is known, so it has to fit both.
      tabTitle: "Image Frame Relay install",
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
  `<style>.wall svg { transform: rotate(-7deg) scale(.92); }</style>
${ending("That didn't work")}<p>${escapeHtml(message)}</p><p><a class="button" href="/">Start again</a></p>`;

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
