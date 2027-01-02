/**
 * A pretend internet on this computer: Cloudflare's sign-in and API, GitHub's downloads, and the frames'
 * maker. The real install page and real relays run on it, in Cloudflare's own runtime. Every address that
 * isn't pretended is refused and noted, so nothing here can reach an account or a frame.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer as createProxy, type Server } from "node:http";
import { createServer, type Server as SecureServer } from "node:https";
import { createRequire } from "node:module";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { FakeSwitchBot } from "../../src/backends/switchbot/fake.ts";

export const PAGE = "onboarding.image-frame.com";
export const RELAY = "image-frame-relay.someone.workers.dev";
const TOKEN = "pretend-token";
const SCRIPT = "/accounts/acc/workers/scripts/image-frame-relay";

interface Worker {
  ready: Promise<unknown>;
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
}
/** The part of Miniflare, Cloudflare's runtime for one computer, that is used here. */
interface Runtime {
  Miniflare: new (options: object) => Worker;
  convertV4MiniflareOptions(options: object): object;
}
interface Binding {
  type: string;
  name: string;
  namespace_id?: string;
  text?: string;
}
interface Upload {
  main_module: string;
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: Binding[];
  migrations?: { new_tag: string; old_tag?: string };
}

/** It comes with wrangler, so it is always the version that builds the relay. */
async function loadRuntime(): Promise<Runtime> {
  const wrangler = createRequire(import.meta.url).resolve("wrangler/package.json");
  const path = createRequire(wrangler).resolve("miniflare");
  const loaded = await import(pathToFileURL(path).href);
  return loaded.default ?? loaded;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const answer = (result: unknown) => json({ success: true, errors: [], result });
const refuse = (message: string, status = 400) =>
  json({ success: false, errors: [{ code: 1, message }], result: null }, status);

export class Stage {
  readonly maker = new FakeSwitchBot([
    { deviceId: "d1", name: "Hall", imageUrl: "https://images.invalid/1.jpg" },
    { deviceId: "d2", name: "Stairs", imageUrl: "https://images.invalid/2.jpg" },
  ]);
  /** Every address that something tried to reach, and that isn't pretended. */
  readonly unexpected: string[] = [];
  /** How often the install page gave its access back. */
  revoked = 0;
  /** How often a relay looked up which versions were stopped. */
  lookUps = 0;
  /** What it gets then, in place of the install page's answer. */
  brokenAnswer: (() => Response) | null = null;
  /** What is set up in the pretend account. */
  bindings: Binding[] = [];

  readonly #folder: string;
  /** The relay.js of each release, by its tag. */
  readonly #releases: Map<string, string>;
  readonly #codes = new Map<string, { challenge: string; redirect: string }>();
  readonly #namespaces: { id: string; title: string }[] = [];
  #runtime!: Runtime;
  #upload: Upload | undefined;
  #migrated: string | undefined;
  #addressIsOn = false;
  #page: Worker | undefined;
  #relay: Worker | undefined;
  #server!: SecureServer;
  #proxy!: Server;

  constructor(folder: string, releases: Map<string, string>) {
    this.#folder = folder;
    this.#releases = releases;
    this.maker.drawMs = 500;
  }

  /** Answers the address of a proxy for the browser. It leads only to the install page and the relay. */
  async open(): Promise<string> {
    this.#runtime = await loadRuntime();
    mkdirSync(this.#folder, { recursive: true });
    const [key, cert] = ["key.pem", "cert.pem"].map((name) => join(this.#folder, name)) as [
      string,
      string,
    ];
    execFileSync(
      "openssl",
      // biome-ignore format: one line of a command
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=pretend"],
      { stdio: "ignore" },
    );
    this.#server = createServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", `https://${request.headers.host}`);
          const body = Buffer.concat(await request.toArray());
          const { host, connection, "content-length": _, ...headers } = request.headers;
          const answered = await this.#visit(url, {
            method: request.method ?? "GET",
            headers: { ...(headers as Record<string, string>), "accept-encoding": "identity" },
            redirect: "manual",
            ...(body.length > 0 && { body }),
          });
          const sent = Object.fromEntries(
            [...answered.headers].filter(([name]) => !/^(content-|transfer-)(e|l)/.test(name)),
          );
          const cookies = answered.headers.getSetCookie();
          response.writeHead(answered.status, {
            ...sent,
            ...(cookies.length > 0 && { "set-cookie": cookies }),
          });
          if (answered.body) Readable.fromWeb(answered.body as never).pipe(response);
          else response.end();
        } catch (error) {
          console.error("The pretend internet failed.", error);
          response.writeHead(500).end();
        }
      },
    );
    const { port } = await listen(this.#server);
    this.#proxy = createProxy((_, response) => response.writeHead(502).end());
    this.#proxy.on("connect", (_, socket, head) => {
      const inside = connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        inside.write(head);
        inside.pipe(socket).pipe(inside);
      });
      inside.on("error", () => socket.destroy());
      socket.on("error", () => inside.destroy());
    });
    return `http://127.0.0.1:${(await listen(this.#proxy)).port}`;
  }

  async close(): Promise<void> {
    this.#proxy?.close();
    this.#server?.close();
    this.#server?.closeAllConnections();
    await this.#page?.dispose();
    await this.#relay?.dispose();
  }

  /** Opens the install page with one release to install. */
  async offer(tag: string, code: string, settings: object): Promise<void> {
    await this.#page?.dispose();
    const fingerprint = createHash("sha256").update(this.#release(tag)).digest("hex");
    this.#page = await this.#start({
      name: "page",
      modules: [{ type: "ESModule", path: "index.js", contents: code }],
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["global_fetch_strictly_public"],
      bindings: { ...settings, RELEASE_TAG: tag, RELEASE_SHA256: fingerprint },
    });
  }

  /** Runs a release in place of the one before, without the install page. */
  async swap(tag: string, whileStopped?: (database: DatabaseSync) => void): Promise<void> {
    if (!this.#upload) throw new Error("No relay is installed yet.");
    await this.#run(this.#release(tag), this.#upload, whileStopped);
  }

  relay(path: string, init?: RequestInit): Promise<Response> {
    if (!this.#relay) throw new Error("No relay is installed yet.");
    return this.#relay.dispatchFetch(`https://${RELAY}${path}`, { redirect: "manual", ...init });
  }

  #release(tag: string): string {
    const code = this.#releases.get(tag);
    if (code === undefined) throw new Error(`There is no release ${tag}.`);
    return code;
  }

  async #start(options: object): Promise<Worker> {
    const { Miniflare, convertV4MiniflareOptions } = this.#runtime;
    const worker = new Miniflare({
      ...convertV4MiniflareOptions({
        ...options,
        outboundService: (request: Request) => this.#outside(request),
      }),
      resourcePersistencePath: join(this.#folder, "kept"),
    });
    await worker.ready;
    return worker;
  }

  async #run(code: string, upload: Upload, whileStopped?: (database: DatabaseSync) => void) {
    await this.#relay?.dispose();
    this.#relay = undefined;
    if (whileStopped) {
      const database = this.#database();
      whileStopped(database);
      database.close();
    }
    const of = (type: string) => this.bindings.filter((binding) => binding.type === type);
    this.#relay = await this.#start({
      name: "relay",
      modules: [{ type: "ESModule", path: "index.js", contents: code }],
      compatibilityDate: upload.compatibility_date,
      compatibilityFlags: upload.compatibility_flags,
      durableObjects: { RELAY: { className: "Relay", useSQLite: true } },
      kvNamespaces: Object.fromEntries(of("kv_namespace").map((kv) => [kv.name, kv.namespace_id])),
      bindings: Object.fromEntries(of("secret_text").map(({ name, text }) => [name, text])),
    });
  }

  #database(): DatabaseSync {
    for (const name of readdirSync(this.#folder, { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".sqlite")) continue;
      const database = new DatabaseSync(join(this.#folder, name));
      const isRelay = database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'frames'").get();
      if (isRelay) return database;
      database.close();
    }
    throw new Error("The relay's database wasn't found.");
  }

  /** What the browser sees. */
  async #visit(url: URL, init: RequestInit): Promise<Response> {
    if (url.hostname === PAGE && this.#page) return this.#page.dispatchFetch(url.href, init);
    if (url.hostname === RELAY && this.#relay) return this.#relay.dispatchFetch(url.href, init);
    if (url.hostname === "dash.cloudflare.com" && url.searchParams.has("redirect_uri"))
      return this.#signIn(url);
    return new Response("There is nothing here.", { status: 404 });
  }

  #signIn({ searchParams }: URL): Response {
    const redirect = searchParams.get("redirect_uri") ?? "";
    const code = randomUUID();
    this.#codes.set(code, { redirect, challenge: searchParams.get("code_challenge") ?? "" });
    const back = new URL(redirect);
    back.searchParams.set("state", searchParams.get("state") ?? "");
    back.searchParams.set("code", code);
    const html = `<h1>Pretend Cloudflare</h1><a id="allow" href="${back.href.replaceAll("&", "&amp;")}">Allow</a>`;
    return new Response(html, { headers: { "Content-Type": "text/html" } });
  }

  /** What the install page and the relay reach. */
  async #outside(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const call = `${request.method} ${url.pathname}`;
    switch (url.hostname) {
      case PAGE:
        if (url.pathname === "/latest.json") {
          this.lookUps++;
          if (this.brokenAnswer) return this.brokenAnswer();
        }
        if (this.#page) return this.#page.dispatchFetch(url.href, { method: request.method });
        break;
      case RELAY:
        // As Cloudflare answers for an address that isn't on.
        if (!this.#relay || !this.#addressIsOn) return new Response("No", { status: 404 });
        return this.#relay.dispatchFetch(url.href, { method: request.method });
      case "github.com": {
        const tag = /\/releases\/download\/([^/]+)\/relay\.js$/.exec(url.pathname)?.[1];
        if (tag) return new Response(this.#release(tag));
        break;
      }
      case "api.switch-bot.com": {
        const body = request.method === "POST" ? await request.text() : null;
        return this.maker.fetch(url.href, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          body,
        });
      }
      case "dash.cloudflare.com":
        if (call === "POST /oauth2/token") return this.#token(await request.text());
        if (call === "POST /oauth2/revoke") {
          this.revoked++;
          return new Response("");
        }
        break;
      case "api.cloudflare.com":
        if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) {
          return refuse("Authentication error", 403);
        }
        return this.#cloudflare(call.replace("/client/v4", ""), request);
    }
    this.unexpected.push(`${request.method} ${request.url}`);
    return new Response("This isn't pretended.", { status: 599 });
  }

  #token(body: string): Response {
    const given = new URLSearchParams(body);
    const code = given.get("code") ?? "";
    const asked = this.#codes.get(code);
    this.#codes.delete(code);
    const proof = createHash("sha256").update(given.get("code_verifier") ?? "");
    return asked?.challenge === proof.digest("base64url") &&
      asked.redirect === given.get("redirect_uri")
      ? json({ access_token: TOKEN, token_type: "bearer" })
      : json({ error: "invalid_grant" }, 400);
  }

  async #cloudflare(call: string, request: Request): Promise<Response> {
    switch (call) {
      case "GET /accounts":
        return answer([{ id: "acc", name: "Someone" }]);
      case "GET /accounts/acc/workers/subdomain":
        return answer({ subdomain: "someone" });
      case "GET /accounts/acc/storage/kv/namespaces":
        return answer(this.#namespaces);
      case "POST /accounts/acc/storage/kv/namespaces": {
        const { title } = (await request.json()) as { title: string };
        const made = { id: `kv${this.#namespaces.length + 1}`, title };
        this.#namespaces.push(made);
        return answer(made);
      }
      case `GET ${SCRIPT}/settings`:
        return this.#upload
          ? answer({ bindings: this.bindings.map(({ text, ...binding }) => binding) })
          : refuse("This Worker does not exist on your account.", 404);
      case `GET ${SCRIPT}/subdomain`:
        return answer({ enabled: this.#addressIsOn });
      case `POST ${SCRIPT}/subdomain`:
        this.#addressIsOn = true;
        return answer({ enabled: true });
      case `PUT ${SCRIPT}`:
        return this.#install(await request.formData());
    }
    this.unexpected.push(call);
    return refuse("This isn't pretended.", 404);
  }

  async #install(form: FormData): Promise<Response> {
    const upload = JSON.parse(await (form.get("metadata") as File).text()) as Upload;
    const code = await (form.get(upload.main_module) as File).text();
    if (!this.#upload && !upload.migrations) return refuse("The first upload needs migrations.");
    if (this.#upload && upload.migrations && upload.migrations.old_tag !== this.#migrated) {
      return refuse("The migrations start from another tag.", 412);
    }
    const kept = upload.bindings.map((binding) =>
      binding.type === "inherit"
        ? this.bindings.find(({ name }) => name === binding.name)
        : binding,
    );
    if (kept.includes(undefined)) return refuse("There is nothing to inherit.");
    this.bindings = kept as Binding[];
    this.#upload = upload;
    this.#migrated = upload.migrations?.new_tag ?? this.#migrated;
    await this.#run(code, upload);
    return answer({ id: "image-frame-relay" });
  }
}

const listen = (server: Server | SecureServer): Promise<AddressInfo> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address() as AddressInfo));
  });
