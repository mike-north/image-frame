import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { Finding } from "./checkup.ts";
import { PICTURE, STYLE } from "./look.ts";
import type { ApiKey, KeyRights, SetupForm } from "./relay.ts";
import { HELP_URL } from "./report.ts";
import { NO_FIX, type VersionInfo } from "./version.ts";

/** Names come from apps and makers, so everything is escaped before it goes into a page. */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** What the picture beside the words does: it is larger, still being drawn, or hangs askew. */
export type Mood = "large" | "drawing" | "fallen" | "";

/** The browser tab's title, where it must say something else than the page's heading. */
interface PageInit extends ResponseInit {
  tabTitle?: string;
}

/** Pages load nothing, can't be framed and are never stored. Only the setup page runs a script. */
export function page(
  title: string,
  body: string,
  { tabTitle = title, ...init }: PageInit = {},
  mood: Mood = "",
): Response {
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
<title>${escapeHtml(tabTitle)}</title>
<style>${STYLE}</style>
<body class="${mood}">
<div class="wall">${PICTURE}</div>
<main>
<p class="name">Image Frame Relay</p>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>`,
    { ...init, headers },
  );
}

/**
 * What went wrong with the form that was just sent. Screen readers often skip an alert that is there
 * from the start, so it also gets the focus, and the tab's title says it first.
 */
const problem = (message?: string) =>
  message
    ? `<p class="problem" role="alert" id="problem" tabindex="-1" autofocus>${escapeHtml(message)}</p>`
    : "";
/** What went well, on a page that opens again afterwards. It gets the focus for the same reason. */
const done = (message?: string) =>
  message ? `<p class="done" role="status" tabindex="-1" autofocus>${escapeHtml(message)}</p>` : "";
const problemTitle = (title: string, message?: string) => ({
  tabTitle: message ? `Problem: ${title}` : title,
});

/** Password managers save a login under a name, and offer it again where they see that name. */
const LOGIN_NAME = "owner";

const passphrase = (
  message?: string,
) => `<input name="username" autocomplete="username" value="${LOGIN_NAME}" hidden>
  <label>Your relay's passphrase
  <input type="password" name="passphrase" autocomplete="current-password" required${message ? ' aria-describedby="problem"' : ""}></label>`;

export const homePage = (origin: string) =>
  page(
    "A personal relay to someone's picture frames",
    `<p>To connect an AI app, add this address as a custom connector:</p>
<p class="copy"><code>${escapeHtml(origin)}/mcp</code></p>
<p>If this is your relay, <a href="/owner">connect your frames here</a>.</p>`,
  );

export const messagePage = (title: string, message: string, status = 200) =>
  page(title, `<p>${escapeHtml(message)}</p>`, { status }, status < 400 ? "" : "fallen");

export function consentPage(
  details: ConsentDescription,
  handle: string,
  init: ResponseInit,
  message?: string,
): Response {
  const source = details.clientDomain
    ? `It is published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "It registered itself, so its name isn't verified.";
  const title = `Let ${details.clientName} use your frames?`;
  return page(
    title,
    `${problem(message)}
<p>${source} Access goes to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${
  details.redirectIsLoopback
    ? "<p><strong>This gives access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>"
    : ""
}
<p>It will be able to list your frames, send pictures and other commands to them, and make links for setting up the relay. It can't see your maker's token or reach any other device.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  ${passphrase(message)}
  <button name="decision" value="approve">Allow</button>
  <button name="decision" value="deny" class="quiet" formnovalidate>Deny</button>
</form>`,
    { ...init, ...problemTitle(title, message) },
  );
}

export const ownerPage = (
  { version, latest_version, upgrade_url, stopped }: VersionInfo,
  makers: string[],
  message?: string,
  status = 200,
  /** In place of the button, for a relay that no page can upgrade. */
  advice?: string | null,
) =>
  page(
    "Your relay",
    `${stopped ? `<p class="problem">${escapeHtml(stopped)}</p>` : ""}
${problem(message)}
<form method="post">
  ${passphrase(message)}
  <button name="action" value="setup">Connect my frames</button>
  <button name="action" value="check" class="quiet" aria-describedby="about-check">Check my relay</button>
  <button name="action" value="keys" class="quiet" aria-describedby="about-access">API keys</button>
  <button name="action" value="reset" class="quiet" aria-describedby="about-access">Sign everything out</button>
</form>
<p class="small" id="about-check">Something doesn't work? Checking your relay tells you what is wrong and what to do.</p>
<p class="small" id="about-access">An API key is for your own programs, and each can have one of its own. Signing everything out cancels every API key and every app's access. Your frames stay connected.</p>
<h2>Version ${escapeHtml(version)}</h2>
<p>It works with frames from ${escapeHtml(makers.join(", "))}.</p>
${advice ? `<p>${escapeHtml(advice)}</p>` : ""}
${
  advice && upgrade_url
    ? `<p class="links"><a href="${escapeHtml(upgrade_url)}">More about upgrading</a></p>`
    : ""
}
${
  advice === undefined && upgrade_url && latest_version
    ? `<p>Version ${escapeHtml(latest_version)} is out. Your frames, apps and passphrase stay as they are.</p>
<p><a class="button" href="${escapeHtml(upgrade_url)}">Upgrade</a></p>`
    : ""
}
${advice === undefined && stopped && !upgrade_url ? `<p>${NO_FIX}</p>` : ""}`,
    { status, ...problemTitle("Your relay", message) },
  );

const PARTS = [
  ["todo", "What to do"],
  ["note", "Good to know"],
  ["works", "What works"],
] as const;

/** What works, what doesn't and what to do about it. The title alone says whether all is well. */
export function checkupPage(found: Finding[], isStopped: boolean, report: string): Response {
  const todo = found.filter(({ kind }) => kind === "todo").length;
  return page(
    todo === 0
      ? "Your relay looks fine"
      : todo === 1
        ? "One thing needs you"
        : `${todo} things need you`,
    `${PARTS.map(([kind, heading]) => {
      const items = found.filter((each) => each.kind === kind);
      return items.length === 0
        ? ""
        : `<h2>${heading}</h2>
${items
  .map(
    ({ title, text, link }) => `<div${kind === "todo" ? ' class="problem"' : ""}>
<h3>${escapeHtml(title)}</h3>
<p>${escapeHtml(text)}</p>
${link ? `<p class="links"><a href="${escapeHtml(link.url)}">${escapeHtml(link.text)}</a></p>` : ""}
</div>`,
  )
  .join("\n")}`;
    }).join("\n")}
<p class="small">This is what the relay knew when you opened this page. It didn't ask your frames anything for it.${isStopped ? "" : " To have it look again, ask your AI app to list your frames, and then check once more."}</p>
<h2>Ask for help</h2>
<p id="about-report">Copy this report into your question. Everyone can read it there, so it holds no names, keys, ids or addresses. What is above it can have names in it.</p>
<label>A report to copy
<textarea readonly rows="12" spellcheck="false" aria-describedby="about-report">
${escapeHtml(report)}</textarea></label>
<p class="links"><a href="${HELP_URL}">Ask for help on GitHub</a></p>
<p class="links"><a href="/owner">Back to your relay</a></p>`,
  );
}

/**
 * Shown once, right after an install. It is a plain sign-in form on the relay's own address, so
 * password managers offer to save the passphrase, and for the site where it is needed.
 */
export const savePage = (given: string) =>
  page(
    "Save your passphrase",
    `<p>You need it whenever you add an AI app or change this relay. If your password manager offers to save it, say yes. If not, copy it yourself.</p>
<p class="copy"><code>${escapeHtml(given)}</code></p>
<form method="post" action="/owner">
  <label>Name
  <input name="username" autocomplete="username" value="${LOGIN_NAME}" readonly></label>
  <label>Passphrase
  <input type="password" name="passphrase" autocomplete="new-password" value="${escapeHtml(given)}" readonly></label>
  <button name="action" value="setup">Continue</button>
</form>`,
  );

export const MAX_KEY_NAME = 100;

const RIGHTS: Record<KeyRights, string> = {
  pictures: "See frames, send pictures, and follow and cancel any that wait",
  everything: "Everything, also other commands, notes about frames, and setup links",
};

const invalid = (yes: boolean): string =>
  yes ? ' aria-invalid="true" aria-describedby="problem"' : "";

/** Two forms, so that the Enter key in the first can never withdraw a key. */
export const keysPage = (
  keys: ApiKey[],
  message?: string,
  /** The field that the message is about. Left out if nothing went wrong. */
  wrong?: "name" | "rights" | "key",
) =>
  page(
    "API keys",
    `${wrong ? problem(message) : done(message)}
<p>An API key lets one of your own programs use the relay. Make one for each, so that you can withdraw it without the others.</p>
<h2 id="make">Make a key</h2>
<form method="post" aria-labelledby="make">
  <label>Name
  <input name="name" maxlength="${MAX_KEY_NAME}" autocomplete="off" required${invalid(wrong === "name")}></label>
  <fieldset${invalid(wrong === "rights")}>
  <legend>What may it do?</legend>
  ${Object.entries(RIGHTS)
    .map(
      ([rights, text], index) =>
        `<label class="choice"><input type="radio" name="rights" value="${rights}"${index === 0 ? " checked" : ""}> ${text}</label>`,
    )
    .join("\n  ")}
  </fieldset>
  ${passphrase()}
  <button name="action" value="key">Make a key</button>
</form>
${
  keys.length === 0
    ? ""
    : `<h2 id="withdraw">Withdraw a key</h2>
<form method="post" aria-labelledby="withdraw">
  <fieldset${invalid(wrong === "key")}>
  <legend>Which key?</legend>
  ${keys
    .map(
      ({ id, name, rights, created_at }) =>
        `<label class="choice"><input type="radio" name="key" value="${escapeHtml(id)}" required> <span><strong>${escapeHtml(name)}</strong><br>Made on ${created_at.slice(0, 10)}. ${RIGHTS[rights]}.</span></label>`,
    )
    .join("\n  ")}
  </fieldset>
  ${passphrase()}
  <button name="action" value="withdraw" class="quiet">Withdraw the key</button>
</form>`
}
<p class="links"><a href="/owner">Back to your relay</a></p>`,
    { status: wrong ? 400 : 200, ...problemTitle("API keys", wrong && message) },
  );

export const keyPage = (name: string, key: string) =>
  page(
    `Your API key for ${name}`,
    `<p class="copy"><code>${escapeHtml(key)}</code></p>
<p>Copy it now. It isn't shown again.</p>
<p class="links"><a href="/owner">Back to your relay</a></p>`,
  );

export const setupPage = (
  forms: SetupForm[],
  {
    message,
    status = 200,
    kept = "",
  }: { message?: string; status?: number; kept?: string | undefined } = {},
) =>
  page(
    "Connect your frames",
    `${problem(message)}
${forms.length > 1 ? "<p>Fill in the form of one maker. To connect another one later, use a new link.</p>" : ""}
${forms
  .map(
    ({
      id,
      title,
      fields,
      help,
      publicKey,
      frames,
    }) => `<h2 id="${escapeHtml(id)}">${escapeHtml(title)}</h2>
${
  frames === null
    ? ""
    : `<p>Connected now, with ${frames === 1 ? "1 frame" : `${frames} frames`}. What you enter here replaces what the relay has for ${escapeHtml(title)}.</p>`
}
<ol role="list">${help.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
<form method="post" autocomplete="off" aria-labelledby="${escapeHtml(id)}" data-key="${escapeHtml(publicKey)}">
  <p role="alert"></p>
  <input type="hidden" name="backend" value="${escapeHtml(id)}">
  <input type="hidden" name="sealed">
  ${fields
    .map(
      ({ name, label, isVisible }) => `<label>${escapeHtml(label)}
  <input type="${isVisible ? "text" : "password"}" data-field="${escapeHtml(name)}" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>`,
    )
    .join("\n  ")}
  <button disabled aria-label="Connect ${escapeHtml(title)}">Connect</button>
  <p role="status"></p>
</form>`,
  )
  .join("\n")}
<noscript><p class="problem">This page needs JavaScript, to seal the values before they are sent.</p></noscript>
<p class="small">Your browser seals these so that only your own relay can open them. The relay uses them only for your frames.${kept && ` ${escapeHtml(kept)}`}</p>
<script src="/seal.js" defer></script>`,
    {
      status,
      ...problemTitle("Connect your frames", message),
      headers: {
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
