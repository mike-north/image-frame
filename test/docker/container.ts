/**
 * Tries the finished image from outside, as an owner and an app would, with made-up frames only.
 * Needs Docker: `pnpm test:docker`. IMAGE names an image to try instead of building one.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import packageJson from "../../package.json" with { type: "json" };
import { sealFor } from "../seal.ts";
import frozenTools from "../tools.json" with { type: "json" };

const PASSPHRASE = "only for the tests, not a secret";
const PUBLIC_URL = "https://relay.example";
const CALLBACK = "https://app.example/callback";
const name = `image-frame-test-${process.pid}`;
const image = process.env.IMAGE ?? "image-frame:test";
const folder = mkdtempSync(join(tmpdir(), "image-frame-"));

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let origin = "";
/** What the tests pass on from the first container to the one that replaces it. */
let apiKey = "";
let accessToken = "";
let taskId = "";

/** Starts a container on the same volume, as strictly as the README suggests. */
async function start(...options: string[]): Promise<void> {
  docker(
    ...["run", "--detach", "--name", name, "--publish", "127.0.0.1::8787"],
    ...["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
    ...["--volume", `${name}:/data`, "--volume", `${folder}/passphrase:/run/secrets/passphrase:ro`],
    ...["--env", "OWNER_PASSPHRASE_FILE=/run/secrets/passphrase", "--env", "DEMO_FRAMES=true"],
    ...options,
    image,
  );
  await untilHealthy();
}

const isRunning = () => docker("inspect", "--format", "{{.State.Running}}", name) === "true";

async function untilHealthy(): Promise<void> {
  for (let tries = 0; tries < 60; tries++) {
    const state = docker("inspect", "--format", "{{.State.Health.Status}}", name);
    if (state === "healthy") {
      origin = `http://${docker("port", name, "8787")}`;
      return;
    }
    await sleep(500);
  }
  throw new Error(`The container never became healthy:\n${docker("logs", name)}`);
}

const post = (path: string, values: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(origin + path, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(values),
  });

const api = async (path: string, body?: object) => {
  const response = await fetch(`${origin}/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
    ...(body && { body: JSON.stringify(body) }),
  });
  assert.ok(response.ok, `${path} answered ${response.status}`);
  return response.json();
};

/** Signs an app in the way AI apps do: register, ask the owner, swap the code for a token. */
async function signIn(): Promise<string> {
  const registered = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test app",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = "v".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: CALLBACK,
    code_challenge: Buffer.from(digest).toString("base64url"),
    code_challenge_method: "S256",
    resource: `${PUBLIC_URL}/mcp`,
    scope: "frames",
    state: "s",
  });
  const page = await fetch(`${origin}/authorize?${query}`);
  const cookie = page.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const approved = await post(
    `/authorize?${query}`,
    { handle, passphrase: PASSPHRASE, decision: "approve" },
    { Cookie: cookie },
  );
  assert.equal(approved.status, 302, "the owner's approval");
  const code = new URL(approved.headers.get("Location") ?? "").searchParams.get("code") ?? "";
  const token = await post("/oauth/token", {
    grant_type: "authorization_code",
    client_id,
    code,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
  });
  return ((await token.json()) as { access_token: string }).access_token;
}

async function withApp<T>(use: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

describe("the container", () => {
  before(async () => {
    writeFileSync(join(folder, "passphrase"), `${PASSPHRASE}\n`, { mode: 0o644 });
    if (!process.env.IMAGE) {
      const network = process.env.BUILD_NETWORK ? ["--network", process.env.BUILD_NETWORK] : [];
      execFileSync("docker", ["build", ...network, "--tag", image, "."], { stdio: "inherit" });
    }
    await start("--env", `PUBLIC_URL=${PUBLIC_URL}`);
  });

  after(() => {
    spawnSync("docker", ["rm", "--force", "--volumes", name]);
    spawnSync("docker", ["volume", "rm", name]);
    rmSync(folder, { recursive: true });
  });

  it("says that it is ready, and which version it is", async () => {
    const response = await fetch(`${origin}/health`);
    assert.equal(response.status, 200);
    const { status, version } = (await response.json()) as Record<string, string>;
    assert.deepEqual({ status, version }, { status: "ok", version: packageJson.version });
  });

  it("doesn't run as root", () => {
    assert.notEqual(docker("exec", name, "id", "-u"), "0");
  });

  it("lets nobody in without the passphrase or a key", async () => {
    assert.equal((await fetch(`${origin}/api/v1/frames`)).status, 401);
    assert.equal((await fetch(`${origin}/mcp`, { method: "POST" })).status, 401);
    assert.equal((await post("/owner", { passphrase: "wrong", action: "key" })).status, 403);
  });

  it("connects made-up frames over a setup link at the public address", async () => {
    const made = await post("/owner", { passphrase: PASSPHRASE, action: "setup" });
    const link = made.headers.get("Location") ?? "";
    assert.ok(link.startsWith(`${PUBLIC_URL}/setup/`), link);
    const path = new URL(link).pathname;
    const key = /data-key="([\w-]+)"/.exec(await (await fetch(origin + path)).text())?.[1] ?? "";
    const values = JSON.stringify({ token: "fake-token", secret: "fake-secret" });
    const sealed = await sealFor(key, "demo", values);
    const done = await post(path, { backend: "demo", sealed });
    assert.match(await done.text(), /Found 2 frames/);
  });

  it("lists frames and sends a picture over REST", async () => {
    const page = await post("/owner", {
      passphrase: PASSPHRASE,
      action: "key",
      name: "test",
      rights: "pictures",
    });
    apiKey = /ifr_[\w-]{43}/.exec(await page.text())?.[0] ?? "";
    const { frames } = (await api("/frames")) as { frames: { frame_id: string }[] };
    assert.equal(frames.length, 2);
    const task = (await api(`/frames/${frames[0]?.frame_id}/pictures`, {
      image_url: "https://art.example/a.png",
      reference: "before the restart",
    })) as { task_id: string };
    taskId = task.task_id;
  });

  it("signs an app in, with the same tools as everywhere", async () => {
    accessToken = await signIn();
    const { tools } = await withApp((client) => client.listTools());
    assert.deepEqual(JSON.parse(JSON.stringify(tools)), frozenTools);
  });

  it("names its public address to apps, whatever the request says", async () => {
    const path = "/.well-known/oauth-protected-resource/mcp";
    const response = await fetch(origin + path, {
      headers: { "X-Forwarded-Host": "evil.example" },
    });
    assert.equal(((await response.json()) as { resource: string }).resource, `${PUBLIC_URL}/mcp`);
  });

  it("doesn't offer to open links that strangers name", async () => {
    const response = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    const about = (await response.json()) as Record<string, unknown>;
    assert.ok(!about.client_id_metadata_document_supported);
  });

  it("stops at once and cleanly when Docker asks", () => {
    const asked = Date.now();
    docker("stop", name);
    assert.ok(Date.now() - asked < 8_000, "Docker had to kill it");
    assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", name), "0");
  });

  it("never logs the passphrase or a key", () => {
    const { stdout, stderr } = spawnSync("docker", ["logs", name], { encoding: "utf8" });
    for (const secret of [PASSPHRASE, apiKey, accessToken, "fake-secret", "/setup/"]) {
      assert.ok(secret && !(stdout + stderr).includes(secret));
    }
    assert.match(stdout, /The relay is ready/);
    assert.doesNotMatch(stderr, /wrangler/, "advice for Cloudflare");
  });

  it("keeps everything when the container is replaced (S15)", async () => {
    docker("rm", name);
    await start("--env", `PUBLIC_URL=${PUBLIC_URL}`);
    const task = (await api(`/tasks/${taskId}`)) as { reference: string; state: string };
    assert.deepEqual([task.reference, task.state], ["before the restart", "waiting"]);
    const frames = await withApp((client) =>
      client.callTool({ name: "list_frames", arguments: {} }),
    );
    assert.equal((frames.structuredContent as { frames: unknown[] }).frames.length, 2);
  });

  it("keeps everything when it is killed, also a picture that it had accepted", async () => {
    const { frames } = (await api("/frames")) as { frames: { frame_id: string }[] };
    const { task_id } = (await api(`/frames/${frames[1]?.frame_id}/pictures`, {
      image_url: "https://art.example/b.png",
      reference: "right before the crash",
    })) as { task_id: string };
    docker("kill", "--signal", "KILL", name);
    docker("start", name);
    await untilHealthy();
    const task = (await api(`/tasks/${task_id}`)) as { reference: string; state: string };
    assert.equal(task.reference, "right before the crash");
    assert.equal(task.state, "waiting");
    const older = (await api(`/tasks/${taskId}`)) as { reference: string };
    assert.equal(older.reference, "before the restart");
    const listed = await withApp((client) =>
      client.callTool({ name: "list_frames", arguments: {} }),
    );
    assert.equal((listed.structuredContent as { frames: unknown[] }).frames.length, 2);
  });

  it("counts wrong passphrases by the real caller, whatever address one claims", async () => {
    let last = "";
    for (let i = 0; i < 12; i++) {
      const claimed = `203.0.113.${i}`;
      const headers = { "X-Forwarded-For": claimed, "CF-Connecting-IP": claimed };
      last = await (await post("/owner", { passphrase: "wrong", action: "key" }, headers)).text();
    }
    assert.match(last, /Too many tries/);
  });

  it("stops and says why when its data can't be stored any more", async () => {
    docker("rm", "--force", "--volumes", name);
    docker(
      ...["run", "--detach", "--name", name, "--publish", "127.0.0.1::8787", "--read-only"],
      ...["--tmpfs", "/data:size=2m,mode=700,uid=1000", "--env", "DEMO_FRAMES=true"],
      ...["--env", `OWNER_PASSPHRASE=${PASSPHRASE}`, image],
    );
    await untilHealthy();
    spawnSync("docker", ["exec", name, "sh", "-c", "cat /dev/zero > /data/full"]);
    // Small changes can still fit in the pages that the database already has.
    for (let i = 0; i < 200 && isRunning(); i++) {
      await post("/owner", { passphrase: PASSPHRASE, action: "setup" }).catch(() => {});
    }
    for (let tries = 0; tries < 20 && isRunning(); tries++) await sleep(500);
    assert.equal(docker("inspect", "--format", "{{.State.Status}}", name), "exited");
    assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", name), "1");
    const { stderr } = spawnSync("docker", ["logs", name], { encoding: "utf8" });
    assert.match(stderr, /can't store its data in \/data any more/);
  });

  it("comes back from a backup on another computer, with the commands of the guide", async () => {
    const guide = readFileSync("guides/docker.md", "utf8");
    const between = (start: string, end: string) => {
      const text = guide.split(start)[1]?.split(end)[0];
      assert.ok(text, `The guide has no ${start}`);
      return text;
    };
    const commands = (test: string) =>
      between(`<!-- test: ${test} -->`, "   ```\n\n").replace("```sh", "");
    /** A computer with the guide's own compose.yaml. Only the image and the port are others. */
    const computer = (id: string, passphrase: string, volume = "") => {
      const cwd = join(folder, id);
      mkdirSync(cwd);
      const compose = between("```yaml\n", "```")
        .replace(/build: .*/, `image: ${image}`)
        .replace("127.0.0.1:8787:8787", "127.0.0.1::8787")
        .replace("# DEMO_FRAMES", "DEMO_FRAMES")
        .replace(/# PUBLIC_URL: .*/, `PUBLIC_URL: ${PUBLIC_URL}`)
        .replace("\n  relay:\nsecrets:", `\n  relay:${volume}\nsecrets:`);
      writeFileSync(join(cwd, "compose.yaml"), compose);
      writeFileSync(join(cwd, "passphrase.txt"), passphrase, { mode: 0o644 });
      const env = { ...process.env, COMPOSE_PROJECT_NAME: `${name}-${id}` };
      return {
        cwd,
        run: (script: string) =>
          // As if pasted into a terminal: a command that reads its input would swallow the next one. Unlike
          // other shells, bash reads no further than the line that it runs.
          execFileSync("bash", ["-e"], { cwd, env, encoding: "utf8", input: script }),
      };
    };
    spawnSync("docker", ["rm", "--force", name]);
    const before = computer("before", PASSPHRASE, ` { name: ${name}, external: true }`);
    const after = computer("after", "a new one, and not a secret either");
    try {
      before.run("docker compose up --detach --wait");
      before.run(commands("make a backup"));
      const backup = join(before.cwd, "relay-backup.tar");
      assert.equal(statSync(backup).mode & 0o777, 0o600, "only its owner can read it");
      assert.match(before.run("docker compose ps"), /\(healthy\)/, "the old relay runs again");
      before.run("docker compose down");

      renameSync(backup, join(after.cwd, "relay-backup.tar"));
      after.run(commands("bring it back"));
      assert.throws(() => after.run(commands("bring it back")), "never over a relay that is there");
      origin = `http://${after.run("docker compose port relay 8787").trim()}`;
      const task = (await api(`/tasks/${taskId}`)) as { reference: string; state: string };
      assert.equal(task.reference, "before the restart");
      assert.equal(task.state, "failed", "S22: nothing that waited in the copy is sent");
      // Asks the maker, so it needs the credentials.
      const shown = await withApp((client) =>
        client.callTool({ name: "get_current_picture", arguments: { frame_id: "hall" } }),
      );
      assert.ok(!shown.isError, JSON.stringify(shown.content));
    } finally {
      for (const { run } of [before, after]) run("docker compose down --volumes");
    }
  });

  it("doesn't start without a good passphrase, and says what to do", () => {
    const { status, stderr } = spawnSync(
      "docker",
      ["run", "--rm", "--env", "OWNER_PASSPHRASE=short", image],
      { encoding: "utf8" },
    );
    assert.equal(status, 1);
    assert.match(stderr, /at least 16 characters/);
    assert.ok(!stderr.includes("    at "), "a person gets no stack trace");
  });
});
