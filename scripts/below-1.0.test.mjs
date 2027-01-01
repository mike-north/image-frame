import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isBelow1 } from "./versions.mjs";

test("versions below 1.0 pass", () => {
  for (const version of ["0.0.1", "0.3.2", "0.10.0", "0.99.99", "0.4.0-beta.1"]) {
    assert.equal(isBelow1(version), true, version);
  }
});

test("1.0, its prereleases, later versions and anything odd are stopped", () => {
  const stopped = ["1.0.0", "1.0.0-rc.0", "1.2.3", "2.0.0", "10.0.0", "v0.3.2", " 1.0.0", "01.0.0"];
  for (const version of [...stopped, "0.3", "0.3.2\n1.0.0", "", null, undefined, 0]) {
    assert.equal(isBelow1(version), false, String(version));
  }
});

test("the command fails when either package is at 1.0", () => {
  const repo = mkdtempSync(join(tmpdir(), "below-1.0-"));
  try {
    cpSync(import.meta.dirname, join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, "npm"));
    writeFileSync(join(repo, "built.json"), JSON.stringify({ version: "1.0.0" }));
    const run = (relay, npm, ...more) => {
      writeFileSync(join(repo, "package.json"), JSON.stringify({ version: relay }));
      writeFileSync(join(repo, "npm/package.json"), JSON.stringify({ version: npm }));
      return spawnSync(process.execPath, [join(repo, "scripts/below-1.0.mjs"), ...more]).status;
    };
    assert.equal(run("0.3.2", "0.0.1"), 0);
    assert.equal(run("0.3.2", "0.0.1", "built.json"), 1);
    assert.equal(run("1.0.0", "0.0.1"), 1);
    assert.equal(run("0.3.2", "1.0.0"), 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
