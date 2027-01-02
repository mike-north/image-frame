/**
 * Follows the way out at the end of guides/docker.md, with the compose.yaml of that guide, and looks at what
 * is left. Needs Docker: `pnpm test:docker`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const guide = readFileSync(join(root, "guides/docker.md"), "utf8");
/** Compose names everything after the folder. A developer's own settings could lead it to another project. */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("COMPOSE_")),
);
const folder = mkdtempSync(join(tmpdir(), "image-frame-remove-"));
const project = basename(folder).toLowerCase();

const run = (command: string) =>
  execFileSync("/bin/sh", ["-c", command], { cwd: folder, env, encoding: "utf8", stdio: "pipe" });
const block = (text: string, kind: string) =>
  new RegExp(`\`\`\`${kind}\\n([\\s\\S]*?)\`\`\``).exec(text)?.[1] ?? "";
const left = () =>
  ["container ls --all", "volume ls", "network ls", "image ls"].map(
    (list) =>
      run(`docker ${list} --quiet --filter label=com.docker.compose.project=${project}`)
        .split("\n")
        .filter(Boolean).length,
  );

after(() => {
  spawnSync("docker", ["compose", "down", "--volumes", "--rmi", "all"], { cwd: folder, env });
  rmSync(folder, { recursive: true, force: true });
});

it("the guide's way to remove the relay leaves nothing in Docker", () => {
  const compose = block(guide, "yaml")
    .replace(/build: https:.*/, `build: ${JSON.stringify(root)}`)
    .replace("127.0.0.1:8787:8787", "127.0.0.1::8787")
    .replace("# DEMO_FRAMES", "DEMO_FRAMES");
  assert.ok(compose.includes(root) && compose.includes("127.0.0.1::8787"), "the guide has changed");
  writeFileSync(join(folder, "compose.yaml"), compose);
  writeFileSync(join(folder, "passphrase.txt"), "only for the tests, not a secret");
  run("docker compose up --detach --wait");
  assert.deepEqual(left(), [1, 1, 1, 1]);

  const command = block(guide.slice(guide.indexOf("\n## Remove it")), "sh").trim();
  assert.match(command, /^docker compose down /);
  run(command);
  assert.deepEqual(left(), [0, 0, 0, 0]);
});
