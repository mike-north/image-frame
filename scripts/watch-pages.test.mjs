import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { load, watchPages } from "./watch-pages.mjs";

const root = join(import.meta.dirname, "..");
const HOME = "https://image-frame.com/";
const INSTALL = "https://onboarding.image-frame.com/";
const REPO = "https://github.com/mike-north/image-frame";
const text = (path) => readFileSync(join(root, path), "utf8");
/** Without what a release or a stopped version changes, so that neither makes these tests fail. */
const none = { version: "", oldest_good: "", stopped: [], leaked: [] };
const settings = {
  ...JSON.parse(text("installer/wrangler.jsonc").replace(/^\s*\/\/.*$/gm, "")).vars,
  ...{ CLIENT_ID: "client", STOPPED: "", LEAKED: "", NPX: none, DOCKER: none },
};
const version = settings.RELEASE_TAG.slice(1);
const RELAY_JS = `${REPO}/releases/download/v${version}/relay.js`;
const npx = { version: "0.4.0", oldest_good: "0.4.0", stopped: [], leaked: [] };
const TARBALL = "https://registry.npmjs.org/image-frame/-/image-frame-0.4.0.tgz";

let installer;
before(async () => {
  installer = (await load("installer/src/index.ts")).default;
});

/**
 * The real pages, on a pretend internet. `broken` says what some addresses answer instead, and
 * `env` changes the settings of the install page.
 */
async function watch(broken = {}, env = {}, waits = [0, 0]) {
  const asked = [];
  const fetch = async (input, init) => {
    const url = String(input);
    asked.push(url);
    if (broken[url]) return broken[url](asked.filter((each) => each === url).length);
    if (url.startsWith(HOME)) {
      const path = join(root, "home/public", new URL(url).pathname.replace(/\/$/, "/index.html"));
      if (!existsSync(path)) return new Response("", { status: 404 });
      const type = path.endsWith(".html") ? "text/html" : "application/octet-stream";
      return new Response(readFileSync(path), { headers: { "Content-Type": type } });
    }
    if (url.startsWith(INSTALL)) {
      return installer.fetch(new Request(url, init), { ...settings, ...env }, {});
    }
    if (url === "https://registry.npmjs.org/image-frame/0.4.0") {
      return Response.json({ dist: { tarball: TARBALL } });
    }
    return new Response("fine");
  };
  return { ...(await watchPages({ fetch, waits })), asked };
}

/** The released file isn't here, so its fingerprint is that of a stand-in. */
const wrongFile = (result) => result.problems.filter(({ where }) => where !== RELAY_JS);
const gone = () => new Response("", { status: 404 });
const html = (body) => () => new Response(body, { headers: { "Content-Type": "text/html" } });

async function finds(where, what, broken, env) {
  const problems = wrongFile(await watch(broken, env));
  const found = problems.find((each) => each.where.startsWith(where) && what.test(each.what));
  assert.ok(found, JSON.stringify(problems));
}

describe("the watch over the public pages", () => {
  it("finds nothing wrong with the pages and guides as they are", async () => {
    const result = await watch();
    assert.deepEqual(wrongFile(result), []);
    assert.ok(result.looked > 20);
    for (const url of [`${HOME}wheat.jpg`, RELAY_JS, `${INSTALL}latest.json`]) {
      assert.ok(result.asked.includes(url), url);
    }
  });

  it("finds a page that is gone, fails, or shows something else", async () => {
    await finds(HOME, /404/, { [HOME]: gone });
    await finds(HOME, /something else/, { [HOME]: html("<title>Parked</title>") });
    await finds(HOME, /no web page/, { [HOME]: () => new Response("x") });
    await finds(INSTALL, /500/, { [INSTALL]: () => new Response("", { status: 500 }) });
    await finds(INSTALL, /something else/, { [INSTALL]: html("<h1>Parked</h1>") });
    const down = () =>
      Promise.reject(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }));
    await finds(HOME, /fetch failed \(ENOTFOUND\)/, { [HOME]: down });
  });

  it("finds an install page that can't be used", async () => {
    await finds(INSTALL, /button .* is missing/, {}, { CLIENT_ID: "" });
    await finds(`${INSTALL}start`, /doesn't lead to Cloudflare/, { [`${INSTALL}start`]: gone });
  });

  it("finds a latest.json that relays can't read, or would read in part", async () => {
    const url = `${INSTALL}latest.json`;
    await finds(url, /404/, { [url]: gone });
    await finds(url, /JSON/, { [url]: () => new Response("<html>") });
    await finds(url, /isn't what relays can read/, {}, { RELEASE_TAG: "v1" });
    await finds(url, /"stopped" that relays skip/, {}, { STOPPED: "v0.3.1" });
    await finds(url, /part "npx" isn't/, {}, { NPX: { ...npx, oldest_good: "" } });
    await finds(
      url,
      /part "docker" has something in "leaked"/,
      {},
      {
        DOCKER: { ...npx, leaked: ["0.4"] },
      },
    );
  });

  it("finds a version that can't be downloaded", async () => {
    const { problems } = await watch({ [RELAY_JS]: gone });
    assert.ok(problems.some(({ where, what }) => where === RELAY_JS && /404/.test(what)));
    const registry = "https://registry.npmjs.org/image-frame/0.4.0";
    await finds(registry, /404/, { [registry]: gone }, { NPX: npx });
    await finds(registry, /404/, { [TARBALL]: gone }, { NPX: npx });
    const tag = `${REPO}/archive/refs/tags/v0.4.0.tar.gz`;
    await finds(tag, /404/, { [tag]: gone }, { DOCKER: npx });
    assert.deepEqual(wrongFile(await watch({}, { NPX: npx, DOCKER: npx })), []);
  });

  it("finds a release that isn't the one that the install page expects", async () => {
    const { problems } = await watch();
    assert.match(problems.find(({ where }) => where === RELAY_JS).what, /every install fails/);
    assert.notEqual(createHash("sha256").update("fine").digest("hex"), settings.RELEASE_SHA256);
  });

  it("finds links that lead nowhere, and says where they are", async () => {
    const docker = "https://docs.docker.com/get-started/get-docker/";
    await finds(`${docker} (linked from guides/docker.md`, /404/, { [docker]: gone });
    await finds(`${HOME}snow.jpg`, /404/, { [`${HOME}snow.jpg`]: gone });
    const page = (link) => html(`<title>Image Frame</title><a href="${link}">x</a>`);
    await finds(HOME, /#nowhere leads nowhere/, { [HOME]: page("#nowhere") });
    await finds(HOME, /NO\.md, which isn't/, { [HOME]: page(`${REPO}/blob/main/NO.md`) });
    await finds(HOME, /#no in README\.md, which isn't/, { [HOME]: page(`${REPO}#no`) });
  });

  it("only notes links that let no program in", async () => {
    const url = "https://dash.cloudflare.com/sign-up";
    const result = await watch({ [url]: () => new Response("", { status: 403 }) });
    assert.deepEqual(wrongFile(result), []);
    assert.match(result.unsure.join("\n"), /dash\.cloudflare\.com\/sign-up .*403/);
  });

  it("tries again before it complains", async () => {
    const twice = (tries) =>
      tries < 3
        ? gone()
        : new Response(text("home/public/index.html"), {
            headers: { "Content-Type": "text/html" },
          });
    assert.deepEqual(wrongFile(await watch({ [HOME]: twice })), []);
  });

  it("doesn't miss the button while the offered version is stopped", async () => {
    const result = await watch({}, { STOPPED: version });
    assert.deepEqual(wrongFile(result), []);
  });

  it("tells everything that it found, whatever a page holds", async () => {
    const odd = '<title>Image Frame</title><a href="https://">x</a><a href="#a\n::error::b">y</a>';
    const { problems } = await watch({ [HOME]: html(odd), [INSTALL]: gone });
    const said = problems.map(({ where, what }) => `${where} ${what}`);
    assert.ok(said.some((line) => /"https:\/\/" is no address/.test(line)));
    assert.ok(said.some((line) => line.startsWith(INSTALL) && /404/.test(line)));
    assert.ok(said.some((line) => /#a ::error::b leads nowhere/.test(line)));
    assert.ok(said.every((line) => !/[\r\n]/.test(line)));
  });

  it("lets all that failed wait together, so that it can still tell in time", async () => {
    const down = Object.fromEntries((await watch()).asked.map((url) => [url, gone]));
    const began = Date.now();
    const { problems } = await watch(down, {}, [100, 100]);
    assert.ok(problems.length > 20);
    assert.ok(Date.now() - began < 2_500);
  });
});
