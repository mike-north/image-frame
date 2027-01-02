/**
 * Stops the version in the container as CONTRIBUTING.md says, and changes to a fixed one. The frames are
 * made up, and another container pretends to be the install page. Needs Docker: `pnpm test:docker`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { laterInDemo, latestJson, pretendRelease } from "../pretend.ts";
import { sealFor } from "../seal.ts";

const PAGE = "onboarding.image-frame.com";
const PASSPHRASE = "only for the tests, not a secret";
const BAD = "0.998.0";
const FIXED = "0.999.0";
const name = `image-frame-stop-${process.pid}`;
const pageName = `${name}-page`;
/** The one that container.ts has built, so that only the relay inside is another. */
const IMAGE = process.env.IMAGE ?? "image-frame:test";
const imageOf = (version: string) => `${name}:${version}`;
const folder = mkdtempSync(join(tmpdir(), "image-frame-stop-"));
/** What both containers see as /pretend. */
const shared = join(folder, "shared");

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let origin = "";
let apiKey = "";
let isReachable = false;

before(() => {
  mkdirSync(shared);
  execFileSync(
    "openssl",
    // biome-ignore format: one line of a command
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(shared, "key.pem"), "-out", join(shared, "cert.pem"), "-days", "2", "-subj", `/CN=${PAGE}`, "-addext", `subjectAltName=DNS:${PAGE}`],
    { stdio: "ignore" },
  );
  writeFileSync(
    join(shared, "page.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
    import { createServer } from "node:https";
    const read = (name) => readFileSync("/pretend/" + name);
    createServer({ key: read("key.pem"), cert: read("cert.pem") }, (request, response) => {
      console.log(request.url);
      response.end(read("latest.json"));
    }).listen(443, () => console.log("ready"));
    process.on("SIGTERM", () => process.exit());`,
  );
  // Its user is another one than here.
  execFileSync("chmod", ["-R", "a+rX", shared]);
  for (const version of [BAD, FIXED]) {
    const copy = pretendRelease("docker", version);
    writeFileSync(join(copy, "Dockerfile"), `FROM ${IMAGE}\nCOPY dist/docker/ /app/\n`);
    docker("build", "--tag", imageOf(version), copy);
  }
  docker("network", "create", name);
});

after(() => {
  for (const args of [
    ["rm", "--force", "--volumes", name, pageName],
    ["volume", "rm", name],
    ["network", "rm", name],
    ["image", "rm", imageOf(BAD), imageOf(FIXED)],
  ]) {
    spawnSync("docker", args);
  }
  rmSync(folder, { recursive: true, force: true });
});

/** What the install page answers from now on. Null while it can't be reached. */
async function say(answer: string | null): Promise<void> {
  isReachable = answer !== null;
  spawnSync("docker", ["rm", "--force", "--volumes", pageName]);
  if (answer === null) return;
  writeFileSync(join(shared, "latest.json"), answer);
  docker(
    ...["run", "--detach", "--name", pageName, "--network", name, "--network-alias", PAGE],
    ...["--volume", `${shared}:/pretend:ro`, imageOf(BAD), "node", "/pretend/page.mjs"],
  );
  for (let tries = 0; docker("logs", pageName) !== "ready"; tries++) {
    assert.ok(tries < 100, "The pretend install page doesn't start.");
    await sleep(100);
  }
}

/** Puts a container with this version in place of the one before. */
async function start(version: string): Promise<void> {
  docker(
    ...["run", "--detach", "--name", name, "--network", name, "--publish", "127.0.0.1::8787"],
    ...["--read-only", "--volume", `${name}:/data`, "--volume", `${shared}:/pretend:ro`],
    // Otherwise Docker would lead to the real page while there is no pretend one.
    ...(isReachable ? [] : ["--add-host", `${PAGE}:127.0.0.1`]),
    ...["--env", "NODE_EXTRA_CA_CERTS=/pretend/cert.pem", "--env", "DEMO_FRAMES=true"],
    ...["--env", `OWNER_PASSPHRASE=${PASSPHRASE}`, imageOf(version)],
  );
  for (let tries = 0; tries < 60; tries++) {
    if (docker("inspect", "--format", "{{.State.Health.Status}}", name) === "healthy") {
      origin = `http://${docker("port", name, "8787")}`;
      return;
    }
    await sleep(500);
  }
  throw new Error(`The container never became healthy:\n${docker("logs", name)}`);
}

function stop(): void {
  docker("stop", name);
  docker("rm", "--volumes", name);
}

/** Runs a script with the relay's database, while the relay is off. */
function inDatabase(script: string): string {
  const code = `const { DatabaseSync } = require("node:sqlite");
    const sql = new DatabaseSync("/data/relay.db"); ${script}; sql.close();`;
  return docker("run", "--rm", "--volume", `${name}:/data`, imageOf(BAD), "node", "-e", code);
}
const wait = (minutes: number) => inDatabase(`sql.exec(${JSON.stringify(laterInDemo(minutes))})`);
/** How often the made-up maker was asked anything, and how many pictures it got. */
const atMaker = (): { calls: object; pictures: number } =>
  JSON.parse(
    inDatabase(`console.log(JSON.stringify({
      calls: sql.prepare("SELECT count(*) AS count, max(at) AS last FROM calls").get(),
      pictures: JSON.parse(sql.prepare("SELECT state FROM demo").get().state).uploadCount,
    }))`),
  );

const ask = async (path: string, fields?: Record<string, string>) => {
  const response = await fetch(origin + path, {
    redirect: "manual",
    ...(fields && { method: "POST", body: new URLSearchParams(fields) }),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
};
const askOwner = (action: string, more = {}) =>
  ask("/owner", { passphrase: PASSPHRASE, action, ...more });

async function api(path: string, body?: object) {
  const response = await fetch(`${origin}/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: response.status, text: await response.text() };
}

async function send(frame: string): Promise<string> {
  const image_url = `https://art.example/${frame}.png`;
  const { status, text } = await api(`/frames/${frame}/pictures`, { image_url });
  assert.equal(status, 202, text);
  return JSON.parse(text).task_id;
}

async function becomes(task: string, wanted: string): Promise<void> {
  let state: unknown;
  for (let tries = 0; tries < 60; tries++) {
    state = JSON.parse((await api(`/tasks/${task}`)).text).state;
    if (state === wanted) return;
    await sleep(250);
  }
  assert.fail(`The picture is ${state}, not ${wanted}.`);
}

it("S18: a stopped version sends nothing and says why, and a fixed one goes on", async () => {
  const fault = { version: BAD, oldest_good: BAD, stopped: [BAD], leaked: [BAD] };

  // Neither a page that can't be reached nor a broken answer stops anything.
  await say(null);
  await start(BAD);
  const { stderr } = spawnSync("docker", ["logs", name], { encoding: "utf8" });
  assert.match(stderr, /could not be looked up/);
  const path = new URL((await askOwner("setup")).headers.get("Location") ?? "", origin).pathname;
  const key = /data-key="([\w-]+)"/.exec((await ask(path)).text)?.[1] ?? "";
  const values = JSON.stringify({ token: "fake-token", secret: "fake-secret" });
  const sealed = await sealFor(key, "demo", values);
  assert.match((await ask(path, { backend: "demo", sealed })).text, /Found 2 frames/);
  const keyPage = await askOwner("key", { name: "test", rights: "everything" });
  apiKey = /ifr_[\w-]{43}/.exec(keyPage.text)?.[0] ?? "";
  for (const broken of [
    `{"version": "${BAD}", "stopped": ["${BAD}"]`,
    JSON.stringify({ ...fault, version: "latest" }),
  ]) {
    stop();
    wait(61);
    await say(broken);
    await start(BAD);
    const { status, text } = await api("/frames");
    assert.equal(status, 200, text);
    assert.match(docker("logs", pageName), /latest\.json/, "It didn't look.");
  }

  // One picture is at the frame, and the other one waits.
  stop();
  wait(10);
  inDatabase(`sql.exec("UPDATE frames SET rested_from = ${Date.now()} WHERE frame_id = 'stairs'")`);
  await start(BAD);
  const first = await send("hall");
  const second = await send("stairs");
  await becomes(first, "sent");
  await becomes(second, "waiting");
  stop();
  const before = atMaker();
  assert.equal(before.pictures, 1);

  // Its own part counts, and the one for npx doesn't.
  await say(await latestJson({ DOCKER: fault, NPX: { ...fault, stopped: [] } }));
  wait(61);
  await start(BAD);
  for (const answered of [
    await api("/frames"),
    await api("/frames/hall/pictures", { image_url: "https://art.example/c.png" }),
  ]) {
    assert.equal(answered.status, 503);
    assert.match(answered.text, /was stopped.*may have leaked.*No fixed version is out yet/);
  }
  assert.match((await ask("/owner")).text, /was stopped/);
  assert.match((await askOwner("check")).text, /This version was stopped/);
  const health = await ask("/health");
  assert.equal(health.status, 503);
  assert.equal(JSON.parse(health.text).status, "stopped");
  // Both pictures are due by now, so this is when it would send or ask.
  await sleep(3_000);
  stop();
  assert.deepEqual(atMaker(), before);

  await say(await latestJson({ DOCKER: { ...fault, version: FIXED, oldest_good: FIXED } }));
  wait(61);
  await start(BAD);
  assert.match((await api("/frames")).text, /compose\.yaml to v0\.999\.0/);
  stop();
  assert.deepEqual(atMaker(), before);

  await start(FIXED);
  assert.equal((await api("/frames")).status, 200);
  // Its relay was off for hours, so it can't be sure any more. It must not send that picture again.
  await becomes(first, "unconfirmed");
  await becomes(second, "sent");
  stop();
  wait(10);
  await start(FIXED);
  assert.equal((await api("/frames")).status, 200);
  await becomes(second, "probably_showing");
  stop();
  assert.equal(atMaker().pictures, 2);

  // Whoever starts the old one again is told at once.
  await start(BAD);
  assert.match((await api("/frames")).text, /was stopped/);
});
