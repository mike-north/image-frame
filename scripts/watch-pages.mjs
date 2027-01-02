/**
 * Looks at the public pages the way strangers and running relays do. It only reads, and it never
 * visits anyone's relay. The workflow "Watch the public pages" runs it every day.
 * Run it with `node scripts/watch-pages.mjs`.
 */
import { createHash } from "node:crypto";
import { appendFileSync, globSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const HOME = "https://image-frame.com/";
const INSTALL = "https://onboarding.image-frame.com/";
const LATEST = `${INSTALL}latest.json`;
const REPO = "https://github.com/mike-north/image-frame";
/** How long to wait before each new try. */
const WAITS_MS = [10_000, 60_000];
const TIMEOUT_MS = 20_000;
/** These many links at a time, so that no site sees a flood. */
const AT_ONCE = 8;
/** Sites answer so when they want a person or a sign-in. The page may well be there. */
const KEEPS_PROGRAMS_OUT = [401, 403, 429];
/** Examples in the guides, which lead nowhere on purpose. */
const EXAMPLE = /^(localhost|127\.0\.0\.1|(.+\.)?example(\.com)?|my-relay-name\.fly\.dev)$/;

const read = (path) => readFileSync(join(root, path), "utf8");

/** Bundles a file of ours, because Node alone can't load all that it imports. */
export async function load(path) {
  const { outputFiles } = await build({
    entryPoints: [join(root, path)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    logLevel: "error",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
  );
}

/**
 * Answers what is broken, each with its address and the reason, and the links that couldn't be judged.
 * The options are for the tests.
 */
export async function watchPages({ fetch = globalThis.fetch, waits = WAITS_MS } = {}) {
  const found = { problems: [], unsure: [], links: new Map() };
  try {
    await look(fetch, waits, found);
  } catch (error) {
    // What was found until then must still be told.
    found.problems.push({ where: "The watch itself", what: `It stopped early. ${reason(error)}` });
  }
  return {
    problems: found.problems.map(({ where, what }) => ({
      where: oneLine(where),
      what: oneLine(what),
    })),
    unsure: found.unsure.map(oneLine),
    looked: found.links.size,
  };
}

/** Text from a page must not start a line of its own, where GitHub would take it for a command. */
const oneLine = (text) => text.replace(/[\s\p{Cc}]+/gu, " ").slice(0, 400);

async function look(fetch, waits, { problems, unsure, links }) {
  const { readLatest } = await load("src/version.ts");

  /**
   * Does all checks, and then only those again that failed, so that many of them wait together.
   * Answers what each one gave, by its address.
   */
  const check = async (checks) => {
    const results = new Map();
    let left = Object.entries(checks);
    for (let tries = 0; left.length > 0; tries++) {
      if (tries > 0) await sleep(waits[tries - 1]);
      const waiting = left;
      left = [];
      const work = async () => {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          const [where, run] = next;
          try {
            results.set(where, await run());
          } catch (error) {
            if (tries < waits.length) left.push(next);
            else problems.push({ where, what: reason(error) });
          }
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
    }
    return results;
  };
  const get = (url, options) => fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), ...options });
  const getGood = async (url) => {
    const response = await get(url);
    if (!response.ok) throw new Error(`It answers ${response.status}.`);
    return response;
  };
  const getPage = async (url) => {
    const response = await getGood(url);
    const type = response.headers.get("Content-Type") ?? "nothing";
    if (!type.startsWith("text/html")) throw new Error(`It is no web page, but ${type}.`);
    return response.text();
  };

  const first = await check({
    [HOME]: async () => {
      const html = await getPage(HOME);
      if (!html.includes("<title>Image Frame")) throw new Error("It shows something else.");
      return html;
    },
    [LATEST]: async () => {
      const file = await (await getGood(LATEST)).json();
      for (const part of [undefined, "npx", "docker"]) {
        const given = part ? file[part] : file;
        if (part && given === undefined) continue;
        const understood = readLatest(part ? { [part]: given } : given, part);
        const name = part ? `The part "${part}"` : "The file";
        if (!understood) throw new Error(`${name} isn't what relays can read.`);
        for (const field of Object.keys(understood)) {
          // Relays skip what they can't read, so a version that is written wrong would go on running.
          if (JSON.stringify(understood[field]) !== JSON.stringify(given[field])) {
            throw new Error(`${name} has something in "${field}" that relays skip.`);
          }
        }
      }
      return file;
    },
  });
  const latest = first.get(LATEST);

  const isStopped = latest?.stopped.includes(latest.version);
  const second = await check({
    [INSTALL]: async () => {
      const html = await getPage(INSTALL);
      if (!html.includes("Let your AI apps hang pictures")) {
        throw new Error("It shows something else.");
      }
      // A version that was stopped isn't offered, and the page says so itself.
      if (!isStopped && !html.includes('href="/start"')) {
        throw new Error("The button to sign in with Cloudflare is missing.");
      }
      return html;
    },
  });

  const rest = {};
  if (second.has(INSTALL) && !isStopped) {
    rest[`${INSTALL}start`] = async () => {
      const response = await get(`${INSTALL}start`, { redirect: "manual" });
      const to = response.headers.get("Location") ?? "";
      if (response.status !== 302 || !to.startsWith("https://dash.cloudflare.com/")) {
        throw new Error(`The button doesn't lead to Cloudflare. It answers ${response.status}.`);
      }
    };
  }
  if (latest) {
    const url = `${REPO}/releases/download/v${latest.version}/relay.js`;
    rest[url] = async () => {
      const code = Buffer.from(await (await getGood(url)).arrayBuffer());
      const settings = read("installer/wrangler.jsonc");
      const setting = (name) => new RegExp(`"${name}": "([^"]*)"`).exec(settings)?.[1];
      // After a release, the page that is online can be one version behind this file for a while.
      if (setting("RELEASE_TAG") !== `v${latest.version}`) return;
      if (createHash("sha256").update(code).digest("hex") !== setting("RELEASE_SHA256")) {
        throw new Error("It isn't the file that the install page expects, so every install fails.");
      }
    };
  }
  if (latest?.npx) {
    const url = `https://registry.npmjs.org/image-frame/${latest.npx.version}`;
    rest[url] = async () => {
      const { dist } = await (await getGood(url)).json();
      await (await getGood(dist.tarball)).body?.cancel();
    };
  }
  if (latest?.docker) {
    // Docker builds the relay from this tag.
    const url = `${REPO}/archive/refs/tags/v${latest.docker.version}.tar.gz`;
    rest[url] = async () => (await getGood(url)).body?.cancel();
  }

  /** Each link, with every place that has it. */
  const note = (url, place) => links.set(url, (links.get(url) ?? new Set()).add(place));
  if (first.has(HOME)) linksOfPage(first.get(HOME), HOME, note, problems);
  if (second.has(INSTALL)) linksOfPage(second.get(INSTALL), INSTALL, note, problems);
  for (const path of globSync(["README.md", "npm/README.md", "guides/*.md"], { cwd: root })) {
    linksOfText(path, note, problems);
  }
  for (const done of [HOME, INSTALL, `${INSTALL}start`]) links.delete(done);
  for (const [url, places] of links) {
    const where = `${url} (linked from ${[...places].join(", ")})`;
    rest[where] = async () => {
      const response = await get(url);
      await response.body?.cancel();
      if (KEEPS_PROGRAMS_OUT.includes(response.status)) {
        unsure.push(`${where}: ${response.status}`);
      } else if (!response.ok) throw new Error(`It answers ${response.status}.`);
    };
  }
  await check(rest);
}

function reason(error) {
  if (error.name === "TimeoutError") return `It didn't answer within ${TIMEOUT_MS / 1000} seconds.`;
  const cause = error.cause?.code ?? error.cause?.message;
  return cause ? `${error.message} (${cause})` : error.message;
}

function linksOfPage(html, base, note, problems) {
  const text = html.replace(/<!--[\s\S]*?-->/g, "");
  const found = [
    ...text.matchAll(/\s(?:href|src)="([^"]+)"/g),
    ...text.matchAll(/url\(['"]?(\/[^)'"]+)/g),
  ];
  for (const [, given] of found) {
    const link = given.replaceAll("&amp;", "&");
    const url = URL.parse(link, base);
    if (!url) problems.push({ where: base, what: `Its link "${link}" is no address.` });
    else if (link.startsWith("#")) {
      if (link !== "#" && !text.includes(`id="${link.slice(1)}"`)) {
        problems.push({ where: base, what: `Its link ${link} leads nowhere.` });
      }
    } else if (/^https?:$/.test(url.protocol)) noteLink(url, base, note, problems);
  }
}

function linksOfText(path, note, problems) {
  const text = withoutCode(read(path));
  const found = [
    ...text.matchAll(/\]\(([^)\s]+)\)/g),
    ...text.matchAll(/\s(?:href|src)="([^"]+)"/g),
    ...text.matchAll(/(?<![("])(https?:\/\/[^\s)<>"|]+)/g),
  ];
  for (const [, link] of found) {
    const url = URL.parse(link);
    if (url) {
      if (/^https?:$/.test(url.protocol)) noteLink(url, path, note, problems);
    } else if (/^https?:/.test(link)) {
      problems.push({ where: path, what: `Its link "${link}" is no address.` });
    } else {
      const [file, anchor] = link.split("#");
      checkFile(file ? normalize(join(dirname(path), file)) : path, anchor, path, problems);
    }
  }
}

function noteLink(url, place, note, problems) {
  const { href, hash, hostname, origin, pathname } = url;
  if (EXAMPLE.test(hostname)) return;
  // The server can't say whether a part of a page is there, but for our own files we can.
  const address = `${origin}${pathname}`;
  const file = address === REPO ? "README.md" : address.split(`${REPO}/blob/main/`)[1];
  // An anchor such as #L10 is a line, not a heading.
  if (file) checkFile(file, hash.slice(1).replace(/^L\d.*/, ""), place, problems);
  note(hash ? href.slice(0, -hash.length) : href, place);
}

function checkFile(file, anchor, place, problems) {
  let text;
  try {
    text = read(file);
  } catch {
    problems.push({ where: place, what: `It links to ${file}, which isn't there.` });
    return;
  }
  if (anchor && !anchorsOf(text).has(anchor)) {
    problems.push({ where: place, what: `It links to #${anchor} in ${file}, which isn't there.` });
  }
}

const withoutCode = (text) =>
  text.replace(/^( *)```[\s\S]*?^\1```/gm, "").replace(/`[^`\n]+`/g, "");

/** What GitHub makes of the headings of a text. */
function anchorsOf(text) {
  const anchors = new Set();
  for (const [, heading] of text.replace(/^( *)```[\s\S]*?^\1```/gm, "").matchAll(/^#+ (.+)$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s/g, "-");
    let name = slug;
    for (let again = 1; anchors.has(name); again++) name = `${slug}-${again}`;
    anchors.add(name);
  }
  return anchors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { problems, unsure, looked } = await watchPages();
  const lines = [
    problems.length === 0
      ? `All is well. ${looked} links lead somewhere.`
      : `Broken, also after ${WAITS_MS.length + 1} tries:`,
    ...problems.map(({ where, what }) => `- ${where}: ${what}`),
    ...(unsure.length > 0 ? ["", "These let no program in, so a person has to look:"] : []),
    ...unsure.map((line) => `- ${line}`),
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
    for (const { where, what } of problems) {
      console.log(`::error title=Broken page::${`${where}: ${what}`.replaceAll("%", "%25")}`);
    }
  }
  process.exit(problems.length > 0 ? 1 : 0);
}
