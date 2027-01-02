/**
 * Tries all pages in a browser with Safari's engine, with made-up frames only: `pnpm test:pages`.
 * BROWSER is `safari` or `iphone` (a simulated one) on a Mac, or `webkitgtk` on Linux. SCREENSHOTS names a
 * folder for pictures of every page.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sealFor } from "../seal.ts";
import { Browser, type Kind } from "./browser.ts";

const PASSPHRASE = "only for the tests, not a secret";
const LONG_NAME =
  "A made-up program with a rather long name, and-one-word-that-has-no-good-place-to-break";
/** A small phone, a usual one, a tablet and a computer. Safari's windows don't get as narrow as the first two. */
const WIDTHS = [320, 390, 768, 1280];
const root = join(import.meta.dirname, "../..");
const kind = (process.env.BROWSER || "webkitgtk") as Kind;
const pictures = process.env.SCREENSHOTS;
const folder = mkdtempSync(join(tmpdir(), "image-frame-pages-"));
const browser = new Browser();

let server: ChildProcess | undefined;
/** The relay, by both names of this computer. Docker's guide uses the first, and npx the second. */
let relay = "";
let relayByNumber = "";
/** Our own server, which also shows pages inside a frame. */
let gallery = "";
let states: Record<string, string> = {};

/** Words that only this state has, so that no state can quietly become another. */
const WORDS: Record<string, RegExp> = {
  "": /Ask for a picture/,
  "rest-api": /The REST API.*Every error.*invalid_input/s,
  "install-welcome": /Sign in with Cloudflare, or/,
  "install-not-open": /Not open yet/,
  "install-progress": /Waiting until its address works/,
  "install-ready": /Your relay is ready/,
  "install-up-to-date": /Your relay is up to date/,
  "install-failed": /already has something else/,
  "install-expired": /This sign-in has expired/,
  "relay-save": /Save your passphrase/,
  "relay-home": /A personal relay/,
  "relay-not-found": /Not found/,
  "relay-owner": /^(?!.*That isn't).*Your relay's passphrase/s,
  "relay-owner-wrong": /That isn't the passphrase/,
  "relay-check-empty": /No frames are connected/,
  "relay-check": /Your relay looks fine/,
  "relay-keys-none": /^(?!.*Withdraw a key).*Make a key/s,
  "relay-keys": /Withdraw a key/,
  "relay-keys-wrong": /Give the key a short name/,
  "relay-key": /Copy it now/,
  "relay-sign-in": /^(?!.*That isn't).*Let Made-up AI app use your frames/s,
  "relay-sign-in-wrong": /That isn't the passphrase.*Access goes to/s,
  "relay-setup": /^(?!.*refused).*fake-token/s,
  "relay-setup-wrong": /refused the token/,
  "relay-connected": /Your frames are connected/,
  "relay-setup-used": /This link no longer works/,
};

const closing: (() => void)[] = [];
before(async () => {
  for (const name of ["relay", "install"]) {
    await build({
      entryPoints: [join(root, `test/pages/${name}.ts`)],
      outfile: join(folder, `${name}.mjs`),
      bundle: true,
      platform: "node",
      conditions: ["workerd"],
      format: "esm",
      target: "node22",
      alias: { "cloudflare:workers": join(root, "src/node/workers-stub.ts") },
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      logLevel: "warning",
    });
  }
  const port = await startRelay();
  relay = `http://localhost:${port}`;
  relayByNumber = `http://127.0.0.1:${port}`;
  const { installPages } = await import(pathToFileURL(join(folder, "install.mjs")).href);
  states = { ...(await installPages()), ...(await relayPages()) };
  states["rest-api"] = readFileSync(join(root, "home/drafts/api.html"), "utf8");
  gallery = await startGallery();
  await browser.open(kind);
  console.log(`In ${browser.about}.`);
});
after(async () => {
  await browser.close();
  server?.kill();
  for (const close of closing) close();
  rmSync(folder, { recursive: true, force: true });
});

async function startRelay(): Promise<string> {
  const args = ["--disable-warning=ExperimentalWarning", join(folder, "relay.mjs")];
  server = spawn(process.execPath, [...args, join(folder, "data"), PASSPHRASE], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  assert.ok(server.stdout);
  for await (const line of createInterface({ input: server.stdout })) {
    const port = /^port (\d+)$/.exec(line)?.[1];
    if (port) return port;
  }
  throw new Error("The relay didn't start.");
}

const post = (path: string, fields: Record<string, string>) =>
  fetch(`${relay}${path}`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ passphrase: PASSPHRASE, ...fields }),
  });
const asOwner = async (fields: Record<string, string>) => (await post("/owner", fields)).text();
const setupLink = async () =>
  new URL((await post("/owner", { action: "setup" })).headers.get("Location") ?? "").pathname;

/** As an AI app starts to sign in. It answers the address that the app opens in the browser. */
async function signInLink(callback: string): Promise<string> {
  const registered = await fetch(`${relay}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Made-up AI app",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  return `/authorize?${new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: callback,
    scope: "frames",
    state: "s",
    code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"),
    code_challenge_method: "S256",
  })}`;
}

/** Every page of the relay, in every state that looks different. */
async function relayPages(): Promise<Record<string, string>> {
  const read = async (path: string) => (await fetch(`${relay}${path}`)).text();
  const pages: Record<string, string> = {
    "relay-home": await read("/"),
    "relay-not-found": await read("/nothing"),
    "relay-owner": await read("/owner"),
    "relay-owner-wrong": await asOwner({ passphrase: "wrong", action: "setup" }),
    "relay-check-empty": await asOwner({ action: "check" }),
    "relay-keys-none": await asOwner({ action: "keys" }),
    "relay-key": await asOwner({ action: "key", name: LONG_NAME, rights: "pictures" }),
    "relay-keys": await asOwner({ action: "keys" }),
    "relay-keys-wrong": await asOwner({ action: "key", name: "", rights: "pictures" }),
  };
  const signIn = await signInLink("http://localhost:9/callback");
  pages["relay-sign-in"] = await read(signIn);
  pages["relay-sign-in-wrong"] = await (
    await post(signIn, { passphrase: "wrong", decision: "approve" })
  ).text();
  const link = await setupLink();
  const setup = await read(link);
  pages["relay-setup"] = setup;
  const key = /data-key="([^"]+)"/.exec(setup)?.[1] ?? "";
  const backend = /name="backend" value="([^"]+)"/.exec(setup)?.[1] ?? "";
  const connect = async (token: string) => {
    const sealed = await sealFor(key, backend, JSON.stringify({ token, secret: "fake-secret" }));
    return (await post(link, { backend, sealed })).text();
  };
  pages["relay-setup-wrong"] = await connect("wrong-token");
  pages["relay-connected"] = await connect("fake-token");
  pages["relay-setup-used"] = await read(link);
  pages["relay-check"] = await asOwner({ action: "check" });
  return pages;
}

/** Shows the pages above, and any page inside a frame, which real ones refuse. */
async function startGallery(): Promise<string> {
  const files = new Map([
    ["woff2", "font/woff2"],
    ["jpg", "image/jpeg"],
  ]);
  const gallery = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
    const html = (text: string) =>
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(text);
    if (pathname === "/callback") return html("The app has its answer.");
    if (pathname === "/framed") {
      const [name, width] = [searchParams.get("page"), searchParams.get("width")];
      return html(
        `<!doctype html><title>framed</title><style>body{margin:0}iframe{border:0}</style><iframe src="/${name}" width="${width}" height="800"></iframe>`,
      );
    }
    const state = states[pathname.slice(1)];
    if (state !== undefined) return html(state);
    if (pathname === "/") return html(readFileSync(join(root, "home/public/index.html"), "utf8"));
    const [, name, type = ""] = /^\/([\w-]+\.(\w+))$/.exec(pathname) ?? [];
    const known = files.get(type);
    if (!name || !known) return response.writeHead(404).end();
    response.writeHead(200, { "Content-Type": known });
    response.end(readFileSync(join(root, "home/public", name)));
  });
  closing.push(() => {
    gallery.close();
    gallery.closeAllConnections();
  });
  await new Promise<void>((resolve) => gallery.listen(0, "127.0.0.1", resolve));
  return `http://localhost:${(gallery.address() as AddressInfo).port}`;
}

/** Runs in the page. Answers what doesn't fit or is too small, in words. */
const MEASURE = `
const frame = document.querySelector("iframe[src]");
const view = frame ? frame.contentWindow : window;
const page = view.document;
if (arguments[0]) page.documentElement.style.fontSize = arguments[0];
const wrong = [];
const width = page.documentElement.clientWidth;
if (page.documentElement.scrollWidth > width) wrong.push("the page is " + page.documentElement.scrollWidth + " wide");
const name = (element) => element.tagName + " " + (element.textContent || element.name || "").trim().slice(0, 40);
for (const element of page.querySelectorAll("h1, h2, h3, p, li, label, input, button, a, code, legend, figure, img, strong, span")) {
  const style = view.getComputedStyle(element);
  const box = element.getBoundingClientRect();
  if (style.display === "none" || box.width === 0) continue;
  if (box.left < -1 || box.right > width + 1) wrong.push(name(element) + " ends at " + Math.round(box.right));
  if (element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0 && style.display !== "inline" && !element.matches("input"))
    wrong.push(name(element) + " has text outside of it");
  const isField = element.matches("input:not([type=radio])");
  // Safari on a phone zooms in when a field with smaller letters is touched, and doesn't zoom out again.
  if (isField && parseFloat(style.fontSize) < 16) wrong.push(name(element) + " makes a phone zoom in");
  if ((isField || element.matches("button, .button, .choice, .links a")) && box.height < 43.5)
    wrong.push(name(element) + " is only " + Math.round(box.height) + " high");
}
return { width, wrong, text: page.body.innerText };
`;
interface Measured {
  width: number;
  wrong: string[];
  text: string;
}

async function keepPicture(name: string): Promise<void> {
  if (!pictures) return;
  mkdirSync(pictures, { recursive: true });
  writeFileSync(join(pictures, `${kind}-${name}.png`), await browser.picture());
}

describe("every page", () => {
  it("fits its width, with fields and buttons that are large enough", async () => {
    const found: string[] = [];
    for (const name of ["", ...Object.keys(states)]) {
      const look = async (at: string, size = "") => {
        const { width, wrong, text } = await browser.run<Measured>(MEASURE, size);
        if (!WORDS[name]?.test(text)) wrong.push("this is another page");
        found.push(...wrong.map((each) => `${name || "home"} at ${at} (${width}): ${each}`));
      };
      await browser.goTo(`${gallery}/${name}`);
      await look("full size");
      await keepPicture(name || "home");
      // A frame would be a pretend phone inside a pretend phone.
      if (kind === "iphone") continue;
      for (const width of WIDTHS) {
        await browser.goTo(`${gallery}/framed?page=${name}&width=${width}`);
        await look(String(width));
        if (width <= 390) await keepPicture(`${name || "home"}-${width}`);
        // The home page's sizes are fixed, and Safari enlarges those in its own way.
        if (name !== "" && width === 390) await look("390 and text twice as large", "200%");
      }
    }
    assert.deepEqual(found, []);
    assert.deepEqual(Object.keys(WORDS).sort(), ["", ...Object.keys(states)].sort());
  });
});

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
/** `light-dark()` in the pages follows this, so both can be tried whatever the system is set to. */
const CHECK = `
document.documentElement.style.colorScheme = arguments[0];
const done = arguments[arguments.length - 1];
window.axe.run({ runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] }).then(
  ({ violations, passes }) => done(passes.length === 0 ? ["nothing was checked"] : violations.map(({ id, nodes }) =>
    id + ": " + nodes.map(({ target, any }) => target + " " + (any[0] ? any[0].message : "")).join(", "))),
  (error) => done([String(error)]));`;

describe("the automatic checks for screen readers", () => {
  for (const scheme of ["light", "dark"])
    it(`find nothing in any page, when it is ${scheme}`, async () => {
      const found: string[] = [];
      for (const name of ["", ...Object.keys(states)]) {
        await browser.goTo(`${gallery}/${name}`);
        await browser.run(`${AXE}; window.axe = axe;`);
        const wrong = await browser.runUntilDone<string[]>(CHECK, scheme);
        found.push(...wrong.map((each) => `${name || "home"}: ${each}`));
      }
      assert.deepEqual(found, []);
    });
});

describe("the home page", () => {
  it("loads its letters and pictures, and shows the picture that is asked for", async () => {
    await browser.goTo(`${gallery}/`);
    const loaded = `return [...document.fonts].map((font) => font.family + " " + font.status)
      .concat([...document.images].map((image) => image.complete && image.naturalWidth > 0))`;
    await settles(async () => {
      const all = await browser.run<(string | boolean)[]>(loaded);
      return all.length === 6 && all.every((each) => each === true || / loaded$/.test(`${each}`));
    }, "Something didn't load.");
    await browser.click(".ask:nth-child(2)");
    await browser.reads(/Evening Snow at Kanbara/);
    const snow = `const snow = document.querySelectorAll(".pic")[1];
      return [getComputedStyle(snow).opacity, snow.getAnimations().length, getComputedStyle(snow).clipPath]`;
    // Without the drawing where the system asks for less motion, as GitHub's Macs may.
    const still = await browser.run(
      "return matchMedia('(prefers-reduced-motion: reduce)').matches",
    );
    assert.deepEqual((await browser.run<unknown[]>(snow)).slice(0, 2), ["1", still ? 0 : 1]);
    await settles(
      async () => /^inset\(0(px|%)?\)|^none$/.test(String((await browser.run<unknown[]>(snow))[2])),
      "The picture is never finished.",
    );
  });
});

async function settles(isSo: () => Promise<boolean>, problem: string): Promise<void> {
  for (const end = Date.now() + 15_000; !(await isSo()); ) {
    assert.ok(Date.now() < end, problem);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const FOCUS = "return document.activeElement.id || document.activeElement.className";

describe("the relay's pages, at http://localhost as with Docker", () => {
  it("say what is wrong with the passphrase, and put the focus there", async () => {
    await browser.goTo(`${relay}/owner`);
    await browser.type("input[type=password]", "wrong");
    await browser.click("button[value=check]");
    await browser.reads(/That isn't the passphrase/);
    assert.equal(await browser.title(), "Problem: Your relay");
    await settles(async () => (await browser.run(FOCUS)) === "problem", "It has no focus.");
  });

  it("make a key and withdraw it", async () => {
    await browser.goTo(`${relay}/owner`);
    await browser.type("input[type=password]", PASSPHRASE);
    await browser.click("button[value=keys]");
    await browser.reads(/Make a key/);
    await browser.type("input[name=name]", "Short-lived");
    await browser.type("input[type=password]", PASSPHRASE);
    await browser.click("button[value=key]");
    await browser.reads(/It isn't shown again/);
    await browser.goTo(`${relay}/owner`);
    await browser.type("input[type=password]", PASSPHRASE);
    await browser.click("button[value=keys]");
    await browser.reads(/Short-lived/);
    const place = `const all = [...document.querySelectorAll("form")].at(-1).querySelectorAll(".choice");
      const at = [...all].findIndex((each) => each.innerText.includes("Short-lived"));
      all[at].id = "short-lived"`;
    await browser.run(place);
    await browser.click("#short-lived");
    await browser.type("form:last-of-type input[type=password]", PASSPHRASE);
    await browser.click("button[value=withdraw]");
    await browser.reads(/"Short-lived" has lost its access/);
    await settles(async () => (await browser.run(FOCUS)) === "done", "It has no focus.");
  });

  for (const [name, origin] of [
    ["localhost", () => relay],
    ["127.0.0.1", () => relayByNumber],
  ] as const) {
    it(`seal the codes of the frames in the browser, at ${name}`, async () => {
      await browser.goTo(`${origin()}${await setupLink()}`);
      await browser.type("[data-field=token]", "fake-token");
      await browser.type("[data-field=secret]", "fake-secret");
      await browser.click("form[data-key] button");
      await browser.reads(/Your frames are connected/);
    });
  }

  it("check the relay", async () => {
    await browser.goTo(`${relay}/owner`);
    await browser.type("input[type=password]", PASSPHRASE);
    await browser.click("button[value=check]");
    await browser.reads(/What works/);
  });

  // Safari refuses the sign-in's cookie without https, also from this computer: bugs.webkit.org/232088.
  it("let an AI app in", { todo: "Safari needs https for this" }, async () => {
    await browser.goTo(`${relay}${await signInLink(`${gallery}/callback`)}`);
    await browser.type("input[type=password]", PASSPHRASE);
    await browser.click("button[value=approve]");
    const text = await browser.reads(/The app has its answer|That didn't work/);
    assert.match(text, /The app has its answer/);
    assert.match(await browser.address(), /\/callback\?.*code=/);
  });
});

const [TAB, ENTER, SPACE, DOWN] = ["\uE004", "\uE007", " ", "\uE015"];
const FOCUSED = `
const element = document.activeElement;
if (!element || element === document.body) return null;
const { outlineStyle, outlineWidth } = getComputedStyle(element);
const { top, bottom } = element.getBoundingClientRect();
const isHidden = element.type === "hidden";
return {
  is: arguments[0] !== "" && element.matches(arguments[0]),
  name: element.tagName + " " + (element.innerText || element.name || "").slice(0, 30),
  isMarked: element.matches("#problem, .done") || (outlineStyle !== "none" && parseFloat(outlineWidth) >= 2),
  isHidden,
  isInView: isHidden || (bottom > 0 && top < innerHeight),
};`;
interface Focused {
  is: boolean;
  name: string;
  isMarked: boolean;
  isHidden: boolean;
  isInView: boolean;
}

/** Goes on with the Tab key, and sees on the way that it always shows where it is. */
async function tabTo(selector: string): Promise<void> {
  const passed: string[] = [];
  for (let step = 0; step < 25; step++) {
    await browser.press(TAB);
    const at = await browser.run<Focused | null>(FOCUSED, selector);
    if (!at) continue;
    passed.push(at.name);
    assert.ok(at.isMarked, `Nothing marks the focus at ${at.name}.`);
    await settles(
      async () => !!(await browser.run<Focused | null>(FOCUSED, selector))?.isInView,
      `The focus is out of sight at ${at.name}.`,
    );
    if (at.is) return;
  }
  throw new Error(`The Tab key never reached ${selector}, only: ${passed.join(", ")}`);
}

// On a Mac and an iPhone, which elements Tab reaches is a setting of the person.
describe("with the keyboard alone", { skip: kind !== "webkitgtk" }, () => {
  const signIn = async (button: string) => {
    await tabTo("input[type=password]");
    await browser.press(PASSPHRASE);
    await tabTo(`button[value=${button}]`);
    await browser.press(ENTER);
  };

  it("an owner can connect frames, also after a mistake", async () => {
    await browser.goTo(`${relay}/owner`);
    await tabTo("input[type=password]");
    await browser.press(`wrong${ENTER}`);
    await browser.reads(/That isn't the passphrase/);
    await signIn("setup");
    await browser.reads(/The token is/);
    await tabTo("[data-field=token]");
    await browser.press("wrong-token");
    await tabTo("[data-field=secret]");
    await browser.press(`fake-secret${ENTER}`);
    await browser.reads(/refused the token/);
    await tabTo("[data-field=token]");
    await browser.press("fake-token");
    await tabTo("[data-field=secret]");
    await browser.press("fake-secret");
    await tabTo("form[data-key] button");
    await browser.press(SPACE);
    await browser.reads(/Your frames are connected/);
  });

  it("an owner can make a key, withdraw it, and check the relay", async () => {
    await browser.goTo(`${relay}/owner`);
    await signIn("keys");
    await browser.reads(/Make a key/);
    await tabTo("input[name=name]");
    await browser.press("By keyboard");
    await tabTo("input[name=rights]");
    await browser.press(DOWN);
    assert.equal(
      await browser.run("return document.querySelector('[name=rights]:checked').value"),
      "everything",
    );
    await signIn("key");
    await browser.reads(/It isn't shown again/);
    await tabTo("a[href='/owner']");
    await browser.press(ENTER);
    await browser.reads(/Connect my frames/);
    await signIn("keys");
    await browser.reads(/By keyboard/);
    await tabTo("input[name=key]");
    // The newest key is the last one.
    const isChosen = `const chosen = document.querySelector("[name=key]:checked");
      return !!chosen && chosen.closest("label").innerText.includes("By keyboard")`;
    await browser.press(SPACE);
    for (let step = 0; step < 9 && !(await browser.run<boolean>(isChosen)); step++) {
      await browser.press(DOWN);
    }
    await signIn("withdraw");
    await browser.reads(/"By keyboard" has lost its access/);
    await browser.goTo(`${relay}/owner`);
    await signIn("check");
    await browser.reads(/What works/);
    await tabTo("a[href='/owner']");
  });

  // Our style gives every input a display, and WebKit then lets Tab stop at the hidden ones.
  it("Tab stops only at what can be seen", {
    todo: "Hidden fields need display: none",
  }, async () => {
    for (const name of ["relay-sign-in", "relay-setup", "install-ready"]) {
      await browser.goTo(`${gallery}/${name}`);
      for (let step = 0; step < 6; step++) {
        await browser.press(TAB);
        const at = await browser.run<Focused | null>(FOCUSED, "");
        assert.ok(!at?.isHidden, `${name} has an invisible stop: ${at?.name}`);
      }
    }
  });

  it("an owner can get to both answers for an app, and a visitor to all of the other pages", async () => {
    await browser.goTo(`${relay}${await signInLink(`${gallery}/callback`)}`);
    await tabTo("button[value=approve]");
    await tabTo("button[value=deny]");
    await browser.goTo(`${gallery}/install-welcome`);
    await tabTo("a[href='/start']");
    await browser.goTo(`${gallery}/install-ready`);
    await tabTo("button[value=save]");
    await browser.goTo(`${gallery}/relay-save`);
    await tabTo("button[value=setup]");
    await browser.goTo(`${gallery}/`);
    await tabTo(".ask:nth-child(3)");
    await browser.press(SPACE);
    await browser.reads(/The Repast of the Lion/);
    await tabTo("footer a");
  });
});

describe("for people who asked for less motion", { skip: kind !== "webkitgtk" }, () => {
  it("nothing moves in any page", async () => {
    await browser.close();
    await browser.open(kind, join(folder, "still"));
    const moving = `return [matchMedia("(prefers-reduced-motion: reduce)").matches, document.getAnimations().length]`;
    for (const name of ["", ...Object.keys(states)]) {
      await browser.goTo(`${gallery}/${name}`);
      assert.deepEqual(await browser.run(moving), [true, 0], name || "home");
    }
  });
});
