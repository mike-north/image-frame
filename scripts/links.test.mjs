import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

const HOME = "https://github.com/mike-north/image-frame";

/** Headings that the README once had. Released versions and other sites may still link to them. */
const OLD_HEADINGS = `set-it-up on-your-own-computer upgrade-on-your-own-computer run-it-with-docker
  upgrade-with-docker what-an-app-can-do how-a-task-goes names-for-a-picture good-to-know
  frames-of-several-makers samsung-the-frame rest reminders-to-charge-a-frame upgrading getting-help
  removing-it what-stays-at-your-frames-maker keeping-it-safe`.split(/\s+/);

/** What a link can lead to in a page: its headings, as GitHub names them, and its own anchors. */
function anchors(file) {
  const text = readFileSync(file, "utf8").replace(/^\s*```[\s\S]*?^\s*```/gm, "");
  const headings = [...text.matchAll(/^#+ (.*)$/gm)].map(([, heading]) =>
    heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-"),
  );
  return new Set([
    ...headings,
    ...[...text.matchAll(/<a name="([^"]+)"/g)].map(([, name]) => name),
  ]);
}

const inRepo = ["ls-files", "--cached", "--others", "--exclude-standard"];
const files = execFileSync("git", [...inRepo, "*.md", "*.yml", "src", "installer", "home"], {
  encoding: "utf8",
})
  .trim()
  .split("\n")
  .filter((file) => /\.(md|yml|ts|html)$/.test(file) && existsSync(file));

test("every link between the documents, and from the code to them, leads somewhere", () => {
  const broken = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const own = file.endsWith(".md") ? [...text.matchAll(/\]\(([^)\s]+)\)/g)] : [];
    const full = [...text.matchAll(new RegExp(`(${HOME}(?:/blob/main/|#)[\\w./#-]*[\\w-])`, "g"))];
    for (const [, link] of [...own, ...full]) {
      const path = link.replace(`${HOME}/blob/main/`, "/").replace(`${HOME}#`, "/README.md#");
      if (/^[a-z]+:/.test(path)) continue;
      const [page, anchor] = path.split("#");
      const target = page.startsWith("/") ? page.slice(1) : page ? join(dirname(file), page) : file;
      if (!existsSync(target) || (anchor && !anchors(target).has(anchor))) {
        broken.push(`${file}: ${link}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

test("old links to the README's headings still lead somewhere", () => {
  const now = anchors("README.md");
  assert.deepEqual(
    OLD_HEADINGS.filter((heading) => !now.has(heading)),
    [],
  );
});
