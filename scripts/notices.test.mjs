import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundledFiles, notices, packagesInside, packagesOf } from "./notices.mjs";

test("finds the packages whose code is in the bundle, and no others", () => {
  const inputs = {
    "src/index.ts": { bytesInOutput: 9 },
    "node_modules/.pnpm/zod@1.0.0/node_modules/zod/v4/index.js": { bytesInOutput: 5 },
    "node_modules/.pnpm/zod@1.0.0/node_modules/zod/v4/core.js": { bytesInOutput: 5 },
    "node_modules/@a/b/index.js": { bytesInOutput: 5 },
    "node_modules/unused/index.js": { bytesInOutput: 0 },
  };
  assert.deepEqual(packagesOf(bundledFiles({ outputs: { "index.js": { inputs } } })), [
    "node_modules/.pnpm/zod@1.0.0/node_modules/zod",
    "node_modules/@a/b",
  ]);
});

test("finds the packages that another one brings along in its own files", () => {
  const region = (path) => `//#region ../../node_modules/.pnpm/${path}\ncode();\n//#endregion\n`;
  const text = region("@a+b@1.0.0/node_modules/@a/b/x.js") + region("c@2.0.0/node_modules/c/y.js");
  assert.deepEqual(packagesInside(`//#region src/own.ts\n${text}${text}`), ["@a/b", "c"]);
});

test("copies each license, can't end its comment early, and stops when one is missing", () => {
  const folder = mkdtempSync(join(tmpdir(), "notices-"));
  try {
    const add = (name, files) => {
      mkdirSync(join(folder, name));
      const all = { "package.json": JSON.stringify({ name, version: "1.2.3" }), ...files };
      for (const [file, text] of Object.entries(all)) writeFileSync(join(folder, name, file), text);
      return join(folder, name);
    };
    const good = add("good", { "LICENSE.txt": "Be nice */ evil()", NOTICE: "Made by us" });
    writeFileSync(join(folder, "@a+b.txt"), "Be kind");
    const text = notices([good], ["@a/b"], folder);
    assert.match(text, /good 1\.2\.3\n\nBe nice \* \/ evil\(\)\n\nMade by us/);
    assert.match(text, /@a\/b\n\nBe kind/);
    assert.equal(text.indexOf("*/"), text.length - 3);
    assert.throws(() => notices([add("bad", { NOTICE: "Only this" })], [], folder), /bad/);
    assert.throws(() => notices([good], ["c"], folder), /for c,/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
