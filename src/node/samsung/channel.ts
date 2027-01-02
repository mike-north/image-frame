import { randomUUID } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { WebSocket } from "ws";
import type { BackendReason } from "../../backends/backend.ts";
import { NoConnectionError, NotAllowedError, TvError } from "./errors.ts";

/** How long each step with a TV may take. */
export interface TvTimes {
  connectMs: number;
  answerMs: number;
  /** For the owner to take the remote and choose Allow. */
  allowMs: number;
  /** For the TV to store a picture that it has received. */
  storeMs: number;
  /** A 2022 TV drops an encrypted transfer that starts at once after its answer. */
  beforeTransferMs: number;
}

export const TV_TIMES: TvTimes = {
  connectMs: 5_000,
  answerMs: 10_000,
  allowMs: 45_000,
  storeMs: 30_000,
  beforeTransferMs: 1_000,
};

/**
 * Everything the relay ever asks a TV. The token that a TV gives out works as a remote control too, so
 * this list is what keeps the relay to art.
 */
const ART_REQUESTS = [
  "api_version",
  "get_api_version",
  "get_artmode_status",
  "get_current_artwork",
  "send_image",
  "select_image",
] as const;
export type ArtRequest = (typeof ART_REQUESTS)[number];

export interface TvAccess {
  token: string;
  /** The fingerprint of the certificate that the TV had when the owner chose Allow. */
  certificate: string;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseObject(text: unknown): Json {
  if (isObject(text)) return text;
  try {
    const value: unknown = JSON.parse(String(text));
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

const APP_NAME = Buffer.from("Image Frame Relay").toString("base64");
const ART_CHANNEL = "com.samsung.art-app";
/** The only channel on which every model asks the owner. Nothing is ever sent on it. */
const ASKING_CHANNEL = "samsung.remote.control";

/** A TV makes its own certificate, so nobody vouches for it. It is compared with the one seen before. */
async function dial(
  address: string,
  port: number,
  secured: boolean,
  ms: number,
): Promise<net.Socket> {
  const socket = secured
    ? tls.connect({ host: address, port, rejectUnauthorized: false })
    : net.connect({ host: address, port });
  try {
    await once(socket, secured ? "secureConnect" : "connect", { signal: AbortSignal.timeout(ms) });
    return socket;
  } catch (error) {
    socket.destroy();
    throw new NoConnectionError(error);
  }
}

/** One conversation with a TV. What the TV says is kept until someone waits for it. */
class Channel {
  readonly #socket: WebSocket;
  readonly #messages: Json[] = [];
  readonly #waiters = new Set<() => void>();
  #closed = false;
  readonly certificate: string;

  private constructor(socket: WebSocket, certificate: string) {
    this.#socket = socket;
    this.certificate = certificate;
    socket.on("message", (data) => {
      this.#messages.push(parseObject(String(data)));
      this.#wake();
    });
    socket.on("error", () => this.#end());
    socket.on("close", () => this.#end());
  }

  static async open(
    options: { address: string; port: number; times: TvTimes },
    name: string,
    access: TvAccess | null,
  ): Promise<Channel> {
    const { address, port, times } = options;
    const connection = (await dial(address, port, true, times.connectMs)) as tls.TLSSocket;
    const certificate = connection.getPeerCertificate().fingerprint256;
    // Checked before the token leaves, so that another device at this address doesn't get it.
    if (access && access.certificate !== certificate) {
      connection.destroy();
      throw new NotAllowedError();
    }
    const query = new URLSearchParams({ name: APP_NAME, ...(access && { token: access.token }) });
    const socket = new WebSocket(`wss://${address}:${port}/api/v2/channels/${name}?${query}`, {
      createConnection: () => connection,
      maxPayload: 4_000_000,
      perMessageDeflate: false,
    });
    // Made before the connection opens, so that no early message is missed.
    const channel = new Channel(socket, certificate);
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(times.connectMs) });
      return channel;
    } catch (error) {
      channel.close();
      throw new NoConnectionError(error);
    }
  }

  send(message: object): void {
    this.#socket.send(JSON.stringify(message));
  }

  /** The first message for which `find` gives something. Null if none came in time. */
  async next<T>(find: (message: Json) => T | undefined, ms: number, from = 0): Promise<T | null> {
    const until = Date.now() + ms;
    for (let index = from; ; ) {
      for (; index < this.#messages.length; index++) {
        const found = find(this.#messages[index] ?? {});
        if (found !== undefined) return found;
      }
      const left = until - Date.now();
      if (this.#closed || left <= 0) return null;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.#waiters.add(done);
      });
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** How many messages came so far, to look only at later ones. */
  get received(): number {
    return this.#messages.length;
  }

  close(): void {
    this.#socket.terminate();
  }

  #end(): void {
    this.#closed = true;
    this.#wake();
  }

  #wake(): void {
    for (const done of [...this.#waiters]) done();
  }
}

type Entry = { token: string | null } | "denied" | "timed-out";

/** Waits for the TV to let the relay in or not. The TV may send a token. Null if it says nothing. */
async function entry(channel: Channel, ms: number): Promise<Entry | null> {
  return channel.next<Entry>(({ event, data }) => {
    if (event === "ms.channel.connect") {
      const { token } = parseObject(data);
      return { token: token === undefined ? null : String(token) };
    }
    if (event === "ms.channel.unauthorized") return "denied";
    return event === "ms.channel.timeOut" ? "timed-out" : undefined;
  }, ms);
}

export interface TvPlace {
  address: string;
  port: number;
  times: TvTimes;
}

/** Shows the question on the TV, and waits for the owner to choose Allow. */
export async function askToAllow(place: TvPlace): Promise<TvAccess> {
  const channel = await Channel.open(place, ASKING_CHANNEL, null);
  try {
    const answer = await entry(channel, place.times.allowMs);
    if (answer === "denied") {
      throw new TvError(
        "not_authorized",
        "The TV refuses Image Frame Relay. Someone may have chosen Deny. Open the Device Connection Manager in the TV's settings, remove Image Frame Relay from its list of devices, and try again.",
      );
    }
    if (answer === null && channel.isClosed) {
      throw new TvError(
        "not_authorized",
        "The TV ended the connection before anyone chose Allow. If it asked, try again and choose Allow with its remote. If it didn't, unplug it for a minute first.",
      );
    }
    // A TV also says at once that the time is up if the relay is on another part of the network.
    if (answer === null || answer === "timed-out") {
      throw new TvError(
        "not_authorized",
        "Nobody chose Allow on the TV. Turn it on, try again, and choose Allow with its remote. If it doesn't ask, check that the relay is on the same network as the TV, not on a guest network, and look for Image Frame Relay in the Device Connection Manager in the TV's settings.",
      );
    }
    return { token: answer.token ?? "", certificate: channel.certificate };
  } finally {
    channel.close();
  }
}

const BUSY =
  "The TV's Art Mode is busy. If this goes on, finish what is open on the TV, or unplug it for a minute.";
const FULL =
  "The TV has no room for more pictures. Delete some under My Photos, and send the picture again.";
const NOT_UNDERSTOOD =
  "The TV didn't understand the request. If maker_fields were sent with the picture, leave them out or correct them. If not, the relay may need an update for this TV.";

/** What each of the TV's own numbers means, and what its owner can do. See TVS.md. */
const MESSAGES: Record<number, [BackendReason, string]> = {
  [-1]: [
    "refused",
    "The TV failed, and doesn't say why. Unplug it for a minute, and try again. If only this picture fails, save it as a baseline JPEG.",
  ],
  [-2]: [
    "refused",
    "The TV wants its owner to accept the terms for Art Mode first. Open Art Mode on the TV, accept them, and try again.",
  ],
  [-5]: [
    "refused",
    "The TV can't read its own list of pictures. Unplug it for a minute, and try again.",
  ],
  [-6]: ["refused", NOT_UNDERSTOOD],
  [-7]: ["refused", NOT_UNDERSTOOD],
  [-8]: [
    "refused",
    "The TV wants its owner to sign in to a Samsung account first. Do that in the TV's settings, and try again.",
  ],
  [-9]: [
    "refused",
    "The TV doesn't know what the relay asked for. The TV or the relay may need an update.",
  ],
  [-10]: ["offline", BUSY],
  [-11]: ["frame_full", FULL],
  [-12]: ["offline", BUSY],
  [-14]: ["frame_full", FULL],
};

function refusedWith({ error_code }: Json): TvError {
  const code = Number(error_code);
  const isNumber = Number.isInteger(code);
  const [reason, message] = MESSAGES[code] ?? [
    "refused",
    "The TV refused, and the relay doesn't know why. Unplug the TV for a minute, and try again.",
  ];
  return new TvError(reason, isNumber ? `${message} (The TV's error ${code}.)` : message, { code });
}

/** The TV's art channel, which is undocumented. What is known comes from others' work on it. */
export class ArtChannel {
  readonly #channel: Channel;
  readonly #place: TvPlace;

  private constructor(channel: Channel, place: TvPlace) {
    this.#channel = channel;
    this.#place = place;
  }

  static async open(place: TvPlace, access: TvAccess): Promise<ArtChannel> {
    const channel = await Channel.open(place, ART_CHANNEL, access);
    try {
      const answer = await entry(channel, place.times.answerMs);
      if (answer === null) throw new NoConnectionError();
      if (answer === "denied" || answer === "timed-out") throw new NotAllowedError();
      // Without this, the TV's art app isn't there, and nothing would answer.
      const ready = await channel.next(
        ({ event }) => (event === "ms.channel.ready" ? true : undefined),
        place.times.answerMs,
      );
      if (!ready) throw silent();
      return new ArtChannel(channel, place);
    } catch (error) {
      channel.close();
      throw error;
    }
  }

  /** Null if the TV doesn't answer. Throws if it answers with a problem. */
  async ask(request: ArtRequest, fields: Json = {}, id: string = randomUUID()) {
    if (!ART_REQUESTS.includes(request)) throw new Error("That isn't a request about art.");
    this.#channel.send({
      method: "ms.channel.emit",
      params: {
        event: "art_app_request",
        to: "host",
        data: JSON.stringify({ ...fields, request, id, request_id: id }),
      },
    });
    const reply = await this.#channel.next(
      (message) => artMessage(message, ({ request_id, id: old }) => (request_id ?? old) === id),
      this.#place.times.answerMs,
    );
    if (reply?.event === "error") throw refusedWith(reply);
    return reply;
  }

  /** Asks something that every TV answers. */
  async need(request: ArtRequest): Promise<Json> {
    const reply = await this.ask(request);
    if (!reply) throw silent();
    return reply;
  }

  /** Puts a file among the TV's own pictures, and gives the TV's id for it. */
  async upload(file: Buffer, type: "jpg" | "png", extra: Json): Promise<string> {
    const { address, times } = this.#place;
    const id = randomUUID();
    const reply = await this.ask(
      "send_image",
      {
        // The TV would otherwise put a mat around the picture.
        matte_id: "none",
        portrait_matte_id: "none",
        image_date: dateForTv(new Date()),
        ...extra,
        file_type: type,
        file_size: file.length,
        conn_info: {
          d2d_mode: "socket",
          connection_id: Math.floor(Math.random() * 2 ** 32),
          id,
        },
      },
      id,
    );
    const { port, key, secured } = parseObject(unescaped(reply?.conn_info));
    const where = Number(port);
    if (!Number.isInteger(where) || where < 1 || where > 65_535) throw silent();

    const encrypted = secured === true || secured === "true";
    if (encrypted) await new Promise((resolve) => setTimeout(resolve, times.beforeTransferMs));
    // Always to the TV itself, whatever address its answer names.
    const socket = await dial(address, where, encrypted, times.connectMs);
    // A TV may hang up as soon as it has the file. What counts is what it says on the channel.
    socket.on("error", () => {});
    try {
      const header = Buffer.from(
        JSON.stringify({
          num: 0,
          total: 1,
          fileLength: file.length,
          fileName: "picture",
          fileType: type,
          secKey: key,
          version: "0.0.1",
        }),
      );
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      // Some TVs don't say which upload they mean, so at least nothing from before counts.
      const before = this.#channel.received;
      socket.write(Buffer.concat([length, header]));
      socket.end(file);
      const added = await this.#channel.next(
        (message) =>
          artMessage(message, (data) => {
            const about = data.request_id ?? data.id;
            return (
              (data.event === "image_added" && (about === undefined || about === id)) ||
              (data.event === "error" && about === id)
            );
          }),
        times.storeMs,
        before,
      );
      if (added?.event === "error") throw refusedWith(added);
      if (added?.event === "image_added" && typeof added.content_id === "string") {
        return added.content_id;
      }
      throw new TvError("no_answer", "The TV didn't say whether it stored the picture.");
    } finally {
      socket.destroy();
    }
  }

  close(): void {
    this.#channel.close();
  }
}

const silent = () =>
  new TvError(
    "offline",
    "The TV's Art Mode doesn't answer. If this goes on, unplug the TV for a minute.",
  );

/** Art messages are JSON inside a message of the channel. */
function artMessage({ event, data }: Json, matches: (data: Json) => boolean): Json | undefined {
  if (event !== "d2d_service_message") return undefined;
  const inner = parseObject(data);
  return matches(inner) ? inner : undefined;
}

/** Newer TVs sometimes write quotes as in HTML. */
const unescaped = (value: unknown) =>
  typeof value === "string" ? value.replace(/&#34;|&quot;/g, '"') : value;

/** Such as 2027:01:31 09:05:00. */
const dateForTv = (date: Date) =>
  date.toISOString().slice(0, 19).replaceAll("-", ":").replace("T", " ");
