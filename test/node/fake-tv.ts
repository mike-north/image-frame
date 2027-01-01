import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createSecureServer, type Server as SecureServer } from "node:https";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { onTestFinished } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { createCertificate } from "./certificate.ts";

type Json = Record<string, unknown>;

/** What the next upload does. */
export type FakeStore =
  | "normal"
  /** Stores the file and never says so. */
  | "silent"
  | "full"
  /** Takes the file first, and then says that it is full. */
  | "full-after"
  /** Someone begins to watch while the file is being stored. */
  | "watching";

/**
 * A made-up Frame TV on this computer. It speaks the undocumented protocol the way others recorded it
 * from real TVs: version 2.03 as in 2021, 4.3.4.0 as in 2022 and 6.0 as in 2022 after an update. It
 * can't show whether a real TV agrees.
 */
export class FakeTv {
  readonly id = `uuid:${randomUUID()}`;
  version = "4.3.4.0";
  model = "22_MADEUP_FTV";
  isFrame = true;
  artMode: "on" | "off" = "on";
  standby = false;
  /** Whether the owner chooses Allow. */
  allows = true;
  /** Whether the transfer of a file is encrypted. */
  secured = true;
  artAnswers = true;
  /** Accepts connections, and then says nothing at all. */
  silent = false;
  nextStores: FakeStore[] = [];
  tokens = new Set<string>();
  /** How often it asked its owner. */
  asked = 0;
  /** Every token that arrived. */
  readonly tokensSeen: string[] = [];
  readonly requests: Json[] = [];
  /** Everything that arrived on the channel that also takes the keys of a remote control. */
  readonly remoteMessages: string[] = [];
  /** Fields that nobody knows yet, in what it says about the current picture. */
  reported: Json = {};
  readonly pictures = new Map<string, Buffer>();
  selected = "SAM-F0001";
  certificate = createCertificate();

  #info: Server | undefined;
  #channel: SecureServer | undefined;
  #sockets: WebSocketServer | undefined;
  readonly #transfers: net.Server[] = [];
  ports = { info: 0, channel: 0 };

  async start(): Promise<this> {
    this.#info = createServer((_, response) => response.end(JSON.stringify(this.#describe())));
    this.#channel = createSecureServer(this.certificate);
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
      info: await listen(this.#info, this.ports.info),
      channel: await listen(this.#channel, this.ports.channel),
    };
    return this;
  }

  /** Off, or gone from the network. `start` brings it back at the same address. */
  async stop(): Promise<void> {
    for (const socket of this.#sockets?.clients ?? []) socket.terminate();
    for (const server of [this.#info, this.#channel]) {
      if (!server?.listening) continue;
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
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
        PowerState: this.standby ? "standby" : "on",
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
    const given = url.searchParams.get("token");
    if (given !== null) this.tokensSeen.push(given);
    const say = (event: string, data: unknown = {}) => socket.send(JSON.stringify({ event, data }));
    if (url.pathname === "/api/v2/channels/samsung.remote.control") {
      socket.on("message", (data) => this.remoteMessages.push(String(data)));
      this.asked++;
      if (!this.allows) {
        say("ms.channel.unauthorized");
        return;
      }
      const token = String(10_000_000 + this.tokens.size);
      this.tokens.add(token);
      say("ms.channel.connect", { token: Number(token) });
      return;
    }
    if (given === null || !this.tokens.has(given)) {
      say("ms.channel.timeOut");
      return;
    }
    say("ms.channel.connect");
    if (!this.artAnswers) return;
    say("ms.channel.clientConnect", { isHost: true });
    say("ms.channel.ready");
    socket.on("message", (data) => {
      const { params } = JSON.parse(String(data)) as { params: { data: string } };
      const request = JSON.parse(params.data) as Json;
      this.requests.push(request);
      const reply = (answer: Json) => {
        const { id } = request;
        const about = this.version.startsWith("2.") ? { id } : { request_id: id };
        say("d2d_service_message", JSON.stringify({ ...answer, ...about }));
      };
      const fail = (code: number) => reply({ event: "error", error_code: String(code) });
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
    const isOld = this.version.startsWith("2.");
    switch (request.request) {
      case "api_version":
        return isOld ? fail(-9) : reply({ event: "api_version", version: this.version });
      case "get_api_version":
        // Newer TVs don't answer what they don't know.
        return isOld ? reply({ event: "api_version", version: this.version }) : undefined;
      case "get_artmode_status":
        return reply({ event: "artmode_status", value: this.artMode });
      case "get_current_artwork":
        return reply({
          event: "current_artwork",
          content_id: this.selected,
          matte_id: "none",
          target_client_id: "client",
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
        const port = await this.#receive((file) => {
          const content_id = `MY_F${String(this.pictures.size + 1).padStart(4, "0")}`;
          if (store === "full-after") {
            return tell({ event: "error", error_code: "-11", request_id: request.id });
          }
          this.pictures.set(content_id, file);
          if (store === "watching") this.artMode = "off";
          // The 2022 TV doesn't say which upload it means.
          const about = isOld ? { id: request.id } : {};
          if (store !== "silent") tell({ event: "image_added", content_id, ...about });
        });
        const info = {
          ip: "192.0.2.1",
          port: String(port),
          key: "one-time",
          secured: this.secured,
        };
        return reply({ event: "ready_to_use", conn_info: JSON.stringify(info) });
      }
      default:
        return isOld ? fail(-9) : undefined;
    }
  }

  /** A connection for one file: the length of a header, the header, and the file. */
  async #receive(done: (file: Buffer) => void): Promise<number> {
    const receive = (socket: net.Socket) => {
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
    return listen(server, 0);
  }
}

async function listen(server: net.Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

export async function startTv(settings: Partial<FakeTv> = {}): Promise<FakeTv> {
  const tv = await Object.assign(new FakeTv(), settings).start();
  onTestFinished(() => tv.stop());
  return tv;
}
