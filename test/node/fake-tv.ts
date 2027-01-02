import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createSecureServer, type Server as SecureServer } from "node:https";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { expect, onTestFinished } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { createCertificate } from "./certificate.ts";

type Json = Record<string, unknown>;

/** What the next upload does. */
export type FakeStore =
  | "normal"
  /** Stores the file and never says so. */
  | "silent"
  /** Passes on news of other apps' uploads before it says that it has the file. */
  | "others-first"
  | "full"
  /** Takes the file first, and then says that it is full. */
  | "full-after"
  /** Someone begins to watch while the file is being stored. */
  | "watching"
  /** Hangs up in the middle of the file. */
  | "cut"
  /** Names a port on which nobody answers. */
  | "closed"
  /** Gives no port at all. */
  | "no-port";

/** What happens on the channel for art, in place of letting the relay in. */
export type FakeChannel =
  | "normal"
  /** Nothing listens there, though the TV still describes itself. */
  | "closed"
  /** Takes the connection, and never says a word. */
  | "mute"
  /** Lets the relay in, but the TV's art app isn't there. */
  | "no-art-app"
  /** Hangs up as soon as the relay is in. */
  | "hangs-up"
  /** Refuses the relay, as after the owner chose Deny in the TV's list of devices. */
  | "denied";

/** What the TV does when it should ask its owner. */
export type FakeQuestion =
  | "allowed"
  | "denied"
  /** Nobody chose anything in time. It is also what a TV says at once to another part of the network. */
  | "timed-out"
  | "never-asked"
  | "hangs-up";

/** All that the relay may ever ask a TV. Written out here on purpose, so that a longer list fails. */
const ALLOWED_REQUESTS = [
  "api_version",
  "get_api_version",
  "get_artmode_status",
  "get_current_artwork",
  "send_image",
  "select_image",
];

/** Where the relay may turn to. Any other path could start an app or press a key. */
const ALLOWED_VISITS = [
  "GET /api/v2/",
  "/api/v2/channels/samsung.remote.control",
  "/api/v2/channels/com.samsung.art-app",
];

/**
 * A made-up Frame TV on this computer. It speaks the undocumented protocol the way others recorded it
 * from real TVs: version 2.03 as in 2021, 4.3.4.0 as in 2022 and 6.0 as in 2022 after an update. It
 * can't show whether a real TV agrees. src/node/samsung/TVS.md says where each thing it does comes from.
 */
export class FakeTv {
  readonly id = `uuid:${randomUUID()}`;
  version = "4.3.4.0";
  model = "22_MADEUP_FTV";
  isFrame = true;
  artMode: "on" | "off" = "on";
  standby = false;
  question: FakeQuestion = "allowed";
  channel: FakeChannel = "normal";
  /** Some TVs from 2018 or before don't say whether they are on standby. */
  saysPower = true;
  /** The number of the error that it answers a request with. */
  readonly failsWith = new Map<string, unknown>();
  /** Where it listens. Every address of this computer is its own with 0.0.0.0. */
  listensOn = "127.0.0.1";
  /** Requests that it doesn't answer. */
  readonly ignores = new Set<string>();
  /** Requests at which it drops the connection without a word, as on the way to standby. */
  readonly hangsUpOn = new Set<string>();
  /** What it says to everyone on the channel before each answer, though nobody asked. */
  answersFirst: Json[] = [];
  /** Writes the quotes in an upload's answer as in HTML, as reported of 6.0. */
  writesHtml = false;
  /** Whether the transfer of a file is encrypted. */
  secured = true;
  /** Accepts connections, and then says nothing at all. */
  silent = false;
  nextStores: FakeStore[] = [];
  tokens = new Set<string>();
  /** How often it asked its owner. */
  asked = 0;
  /** Every token that arrived. */
  readonly tokensSeen: string[] = [];
  readonly requests: Json[] = [];
  /** Every path that was called, and every channel that was opened. */
  readonly visits: string[] = [];
  /** Everything that arrived on the channel that also takes the keys of a remote control. */
  readonly remoteMessages: string[] = [];
  /** Fields that nobody knows yet, in what it says about the current picture. */
  reported: Json = {};
  /** The same for Art Mode. */
  reportedMode: Json = {};
  readonly pictures = new Map<string, Buffer>();
  selected = "SAM-F0001";
  certificate = createCertificate();

  #info: Server | undefined;
  #channel: SecureServer | undefined;
  #sockets: WebSocketServer | undefined;
  readonly #transfers: net.Server[] = [];
  ports = { info: 0, channel: 0 };

  async start(): Promise<this> {
    this.#info = createServer((request, response) => {
      this.visits.push(`${request.method} ${request.url}`);
      response.end(JSON.stringify(this.#describe()));
    });
    this.#channel = createSecureServer(this.certificate, (request, response) => {
      this.visits.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
    });
    const sockets = new WebSocketServer({ noServer: true });
    this.#channel.on("upgrade", (request, socket, head) => {
      if (this.silent) return;
      sockets.handleUpgrade(request, socket, head, (each) =>
        sockets.emit("connection", each, request),
      );
    });
    this.#sockets = sockets;
    sockets.on("connection", (socket, request) => this.#greet(socket, request.url ?? ""));
    this.ports = {
      info: await listen(this.#info, this.ports.info, this.listensOn),
      channel: await listen(this.#channel, this.ports.channel, this.listensOn),
    };
    if (this.channel === "closed") await this.closeChannel();
    return this;
  }

  /** It still describes itself, but takes no more connections for art, as seen on the way to standby. */
  async closeChannel(): Promise<void> {
    for (const socket of this.#sockets?.clients ?? []) socket.terminate();
    await shut(this.#channel);
  }

  /** Off, or gone from the network. `start` brings it back at the same address. */
  async stop(): Promise<void> {
    for (const socket of this.#sockets?.clients ?? []) socket.terminate();
    for (const server of [this.#info, this.#channel]) await shut(server);
    for (const server of this.#transfers) server.close();
  }

  asks(request: string): Json[] {
    return this.requests.filter((each) => each.request === request);
  }

  #describe(): Json {
    return {
      id: this.id,
      name: "Made-up Frame",
      device: {
        FrameTVSupport: String(this.isFrame),
        ...(this.saysPower && { PowerState: this.standby ? "standby" : "on" }),
        duid: this.id,
        id: this.id,
        ip: "127.0.0.1",
        model: this.model,
        modelName: "QE55LS03",
        name: "Made-up Frame",
        resolution: "3840x2160",
        udn: this.id,
        wifiMac: "00:00:5e:00:53:01",
      },
    };
  }

  #greet(socket: WebSocket, address: string): void {
    const url = new URL(address, "wss://tv.invalid");
    this.visits.push(url.pathname);
    const given = url.searchParams.get("token");
    if (given !== null) this.tokensSeen.push(given);
    const say = (event: string, data: unknown = {}) => socket.send(JSON.stringify({ event, data }));
    if (url.pathname === "/api/v2/channels/samsung.remote.control") {
      socket.on("message", (data) => this.remoteMessages.push(String(data)));
      this.asked++;
      if (this.question === "denied") {
        say("ms.channel.unauthorized");
        return;
      }
      if (this.question === "timed-out") {
        say("ms.channel.timeOut");
        return;
      }
      if (this.question === "never-asked") return;
      if (this.question === "hangs-up") {
        socket.terminate();
        return;
      }
      const token = String(10_000_000 + this.tokens.size);
      this.tokens.add(token);
      say("ms.channel.connect", { token: Number(token) });
      return;
    }
    if (this.channel === "mute") return;
    if (this.channel === "denied") {
      say("ms.channel.unauthorized");
      return;
    }
    if (given === null || !this.tokens.has(given)) {
      say("ms.channel.timeOut");
      return;
    }
    say("ms.channel.connect");
    if (this.channel === "hangs-up") {
      socket.terminate();
      return;
    }
    if (this.channel === "no-art-app") return;
    // Another app that comes or goes is announced too, also before the channel is ready.
    say("ms.channel.clientDisconnect", { isHost: false });
    say("ms.channel.clientConnect", { isHost: true });
    say("ms.channel.ready");
    socket.on("message", (data) => {
      const { params } = JSON.parse(String(data)) as { params: { data: string } };
      const request = JSON.parse(params.data) as Json;
      this.requests.push(request);
      for (const news of this.answersFirst) say("d2d_service_message", JSON.stringify(news));
      const reply = (answer: Json) => {
        const { id } = request;
        const about = Number.parseInt(this.version, 10) < 4 ? { id } : { request_id: id };
        say("d2d_service_message", JSON.stringify({ ...answer, ...about }));
      };
      const fail = (code: unknown) => reply({ event: "error", error_code: String(code) });
      const name = String(request.request);
      if (this.hangsUpOn.has(name)) {
        socket.terminate();
        return;
      }
      if (this.ignores.has(name)) return;
      if (this.failsWith.has(name)) {
        fail(this.failsWith.get(name));
        return;
      }
      void this.#answer(request, reply, fail, (more) =>
        say("d2d_service_message", JSON.stringify(more)),
      );
    });
  }

  async #answer(
    request: Json,
    reply: (answer: Json) => void,
    fail: (code: number) => void,
    tell: (message: Json) => void,
  ): Promise<void> {
    const isOld = Number.parseInt(this.version, 10) < 4;
    switch (request.request) {
      case "api_version":
        return isOld ? fail(-9) : reply({ event: "api_version", version: this.version });
      case "get_api_version":
        // Newer TVs don't answer what they don't know.
        return isOld ? reply({ event: "api_version", version: this.version }) : undefined;
      case "get_artmode_status":
        return reply({
          event: isOld ? "artmode_status" : "get_artmode_status",
          value: this.artMode,
          ...this.reportedMode,
        });
      case "get_current_artwork":
        return reply({
          event: isOld ? "current_artwork" : "get_current_artwork",
          content_id: this.selected,
          matte_id: "none",
          ...(isOld && { target_client_id: "client" }),
          ...this.reported,
        });
      case "select_image": {
        const id = String(request.content_id);
        if (!this.pictures.has(id)) return fail(-7);
        this.selected = id;
        // Seen on some TVs: it is done, and nothing is answered.
        return isOld ? undefined : reply({ event: "image_selected", content_id: id });
      }
      case "send_image": {
        const store = this.nextStores.shift() ?? "normal";
        if (store === "full") return fail(-11);
        if (store === "no-port") return reply({ event: "ready_to_use" });
        const port = await this.#receive(store, (file) => {
          const content_id = `MY_F${String(this.pictures.size + 1).padStart(4, "0")}`;
          if (store === "full-after") {
            return tell({ event: "error", error_code: "-11", request_id: request.id });
          }
          this.pictures.set(content_id, file);
          if (store === "watching") this.artMode = "off";
          // The 2022 TV doesn't say which upload it means.
          const about = isOld ? { id: request.id } : {};
          if (store === "others-first") {
            tell({ event: "error", error_code: "-11", request_id: "another app's" });
            tell({ event: "image_added", content_id: "MY_F9999", request_id: "another app's" });
          }
          if (store !== "silent") tell({ event: "image_added", content_id, ...about });
        });
        const info = {
          ip: "192.0.2.1",
          port: String(port),
          key: "one-time",
          secured: this.secured,
        };
        const text = JSON.stringify(info);
        const conn_info = this.writesHtml ? text.replaceAll('"', "&#34;") : text;
        return reply({ event: "ready_to_use", conn_info });
      }
      default:
        return isOld ? fail(-9) : undefined;
    }
  }

  /** A connection for one file: the length of a header, the header, and the file. */
  async #receive(store: FakeStore, done: (file: Buffer) => void): Promise<number> {
    const receive = (socket: net.Socket) => {
      if (store === "cut") {
        socket.on("error", () => {});
        socket.once("data", () => socket.destroy());
        return;
      }
      const parts: Buffer[] = [];
      socket.on("error", () => {});
      socket.on("data", (part: Buffer) => {
        parts.push(part);
        const all = Buffer.concat(parts);
        if (all.length < 4) return;
        const start = 4 + all.readUInt32BE(0);
        if (all.length < start) return;
        const header = JSON.parse(all.subarray(4, start).toString()) as Json;
        if (header.secKey !== "one-time" || all.length < start + Number(header.fileLength)) return;
        socket.removeAllListeners("data");
        socket.end();
        done(all.subarray(start));
      });
    };
    const server = this.secured
      ? tls.createServer(this.certificate, receive)
      : net.createServer(receive);
    this.#transfers.push(server);
    const port = await listen(server, 0, this.listensOn);
    if (store === "closed") await new Promise((resolve) => server.close(resolve));
    return port;
  }
}

async function shut(server: Server | SecureServer | undefined): Promise<void> {
  if (!server?.listening) return;
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

async function listen(server: net.Server, port: number, on = "127.0.0.1"): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, on, resolve);
  });
  return (server.address() as AddressInfo).port;
}

export async function startTv(settings: Partial<FakeTv> = {}): Promise<FakeTv> {
  const tv = await Object.assign(new FakeTv(), settings).start();
  onTestFinished(async () => {
    await tv.stop();
    // S1, whatever the test was about.
    const others = tv.requests.filter(({ request }) => !ALLOWED_REQUESTS.includes(String(request)));
    const elsewhere = tv.visits.filter((visit) => !ALLOWED_VISITS.includes(visit));
    expect([others, elsewhere, tv.remoteMessages]).toEqual([[], [], []]);
  });
  return tv;
}
