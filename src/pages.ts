import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { SetupForm } from "./relay.ts";
import type { VersionInfo } from "./version.ts";

const STYLE = `
  :root { color-scheme: light dark; font: 17px/1.5 system-ui, sans-serif; }
  body { max-width: 30rem; margin: 3rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.5rem; line-height: 1.25; }
  label { display: block; margin: 1rem 0; }
  input { display: block; box-sizing: border-box; width: 100%; padding: .7rem; font: inherit; }
  button { padding: .7rem 1.2rem; margin: 0 .5rem .5rem 0; font: inherit; }
  .button { display: inline-block; padding: .6rem 1.2rem; border: 1px solid; border-radius: 4px; text-decoration: none; }
  [hidden] { display: none; }
  code { overflow-wrap: anywhere; }
  .problem { border-left: 4px solid #c33; padding-left: .8rem; }
`;

/** Names come from apps and makers, so everything is escaped before it goes into a page. */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Pages load nothing, can't be framed and are never stored. Only the setup page runs a script. */
export function page(title: string, body: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  if (!headers.has("Content-Security-Policy")) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
  }
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
<h1>${escapeHtml(title)}</h1>
${body}
</html>`,
    { ...init, headers },
  );
}

const problem = (message?: string) =>
  message ? `<p class="problem" role="alert">${escapeHtml(message)}</p>` : "";

/** Password managers save a login under a name, and offer it again where they see that name. */
const LOGIN_NAME = "owner";

const passphrase = `<input name="username" autocomplete="username" value="${LOGIN_NAME}" hidden>
  <label>Your relay's passphrase
  <input type="password" name="passphrase" autocomplete="current-password" required></label>`;

export const homePage = (origin: string) =>
  page(
    "Image Frame Relay",
    `<p>This is someone's personal relay to their picture frames.</p>
<p>To connect an AI app, add this address as a custom connector:</p>
<p><code>${escapeHtml(origin)}/mcp</code></p>
<p>If this is your relay, <a href="/owner">connect your frames here</a>.</p>`,
  );

export const messagePage = (title: string, message: string, status = 200) =>
  page(title, `<p>${escapeHtml(message)}</p>`, { status });

export function consentPage(
  details: ConsentDescription,
  handle: string,
  init: ResponseInit,
  message?: string,
): Response {
  const source = details.clientDomain
    ? `It is published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "It registered itself, so its name isn't verified.";
  return page(
    `Let ${details.clientName} use your frames?`,
    `${problem(message)}
<p>${source} Access goes to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${
  details.redirectIsLoopback
    ? "<p><strong>This gives access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>"
    : ""
}
<p>It will be able to list your frames, send pictures to them, and make links for setting up the relay. It can't see your maker's token or reach any other device.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  ${passphrase}
  <button name="decision" value="approve">Allow</button>
  <button name="decision" value="deny" formnovalidate>Deny</button>
</form>`,
    init,
  );
}

export const ownerPage = (
  { version, latest_version, upgrade_url, stopped }: VersionInfo,
  makers: string[],
  message?: string,
  status = 200,
) =>
  page(
    "Your relay",
    `${problem(stopped)}
${problem(message)}
<form method="post">
  ${passphrase}
  <button name="action" value="setup">Connect my frames</button>
  <button name="action" value="key">Make an API key</button>
  <button name="action" value="reset">Sign everything out</button>
</form>
<p>An API key is for your own programs. Signing everything out cancels every API key and every app's access. Your frames stay connected.</p>
<h2>Version ${escapeHtml(version)}</h2>
<p>It works with frames from ${escapeHtml(makers.join(", "))}.</p>
${
  upgrade_url && latest_version
    ? `<p>Version ${escapeHtml(latest_version)} is out. Your frames, apps and passphrase stay as they are.</p>
<p><a class="button" href="${escapeHtml(upgrade_url)}">Upgrade</a></p>`
    : ""
}`,
    { status },
  );

/**
 * Shown once, right after an install. It is a plain sign-in form on the relay's own address, so
 * password managers offer to save the passphrase, and for the site where it is needed.
 */
export const savePage = (given: string) =>
  page(
    "Save your passphrase",
    `<p>You need it whenever you add an AI app or change this relay. If your password manager offers to save it, say yes. If not, copy it yourself.</p>
<p><code>${escapeHtml(given)}</code></p>
<form method="post" action="/owner">
  <label>Name
  <input name="username" autocomplete="username" value="${LOGIN_NAME}" readonly></label>
  <label>Passphrase
  <input type="password" name="passphrase" autocomplete="new-password" value="${escapeHtml(given)}" readonly></label>
  <button name="action" value="setup">Continue</button>
</form>`,
  );

export const keyPage = (key: string) =>
  page(
    "Your new API key",
    `<p><code>${escapeHtml(key)}</code></p>
<p>Copy it now. It isn't shown again.</p>`,
  );

export const setupPage = (forms: SetupForm[], message?: string, status = 200) =>
  page(
    "Connect your frames",
    `${problem(message)}
${forms
  .map(
    ({ id, title, fields, help, publicKey }) => `<h2>${escapeHtml(title)}</h2>
<ol>${help.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
<form method="post" autocomplete="off" data-key="${escapeHtml(publicKey)}">
  <p role="alert"></p>
  <input type="hidden" name="backend" value="${escapeHtml(id)}">
  <input type="hidden" name="sealed">
  ${fields
    .map(
      ({ name, label }) => `<label>${escapeHtml(label)}
  <input type="password" data-field="${escapeHtml(name)}" autocomplete="off" required></label>`,
    )
    .join("\n  ")}
  <button disabled>Connect</button>
</form>`,
  )
  .join("\n")}
<noscript><p class="problem">This page needs JavaScript, to seal the values before they are sent.</p></noscript>
<p>Your browser seals these so that only your own relay can open them. The relay does so only to list your frames, check them and send pictures.</p>
<script src="/seal.js" defer></script>`,
    {
      status,
      headers: {
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
