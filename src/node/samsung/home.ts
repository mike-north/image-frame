import { createHash } from "node:crypto";
import { get } from "node:http";
import { BlockList, isIPv4 } from "node:net";
import type { MakerFields } from "../../backends/backend.ts";
import {
  ADDRESSES_HEADER,
  SAMSUNG_ORIGIN,
  type TvAnswer,
  type TvProblem,
  type TvStatusAnswer,
} from "../../backends/samsung/index.ts";
import {
  ArtChannel,
  askToAllow,
  parseObject,
  TV_TIMES,
  type TvAccess,
  type TvPlace,
  type TvTimes,
} from "./channel.ts";
import { NotAllowedError, TvError, UnreachableError } from "./errors.ts";

/** Keeps what a TV gives out when the owner chooses Allow. It is a credential, so it is kept sealed. */
export interface Secrets {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
}

export interface SamsungOptions {
  secrets: Secrets;
  times?: Partial<TvTimes>;
  /** Only for tests, whose made-up TVs are on this computer. */
  ports?: { info: number; channel: number };
  isAtHome?: (address: string) => boolean;
}

/** From this model year on, a TV says it is on standby while it shows art. */
const SAYS_STANDBY_SINCE = 25;

interface Tv {
  address: string;
  id: string;
  device: MakerFields;
  standby: boolean;
  year: number;
}

const privateNetworks = new BlockList();
privateNetworks.addSubnet("10.0.0.0", 8);
privateNetworks.addSubnet("172.16.0.0", 12);
privateNetworks.addSubnet("192.168.0.0", 16);

const isPrivate = (address: string) => isIPv4(address) && privateNetworks.check(address);

/**
 * Answers the Samsung adapter's calls by talking to the TVs at home. It gives null for every other
 * address, which then goes its usual way.
 */
export class SamsungHome {
  readonly #secrets: Secrets;
  readonly #times: TvTimes;
  readonly #ports: { info: number; channel: number };
  readonly #isAtHome: (address: string) => boolean;
  /** Where each TV was found last. */
  readonly #addresses = new Map<string, string>();
  /** A file that a TV stored and hasn't shown yet, so that a second try doesn't store it twice. */
  readonly #stored = new Map<string, { file: string; contentId: string }>();
  /** One conversation with a TV at a time. */
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(options: SamsungOptions) {
    this.#secrets = options.secrets;
    this.#times = { ...TV_TIMES, ...options.times };
    this.#ports = options.ports ?? { info: 8001, channel: 8002 };
    this.#isAtHome = options.isAtHome ?? isPrivate;
  }

  /** A `fetch` that answers for the TVs, and leaves everything else to `next`. */
  over(next: typeof fetch): typeof fetch {
    return async (input, init) =>
      typeof input === "string" && URL.parse(input)?.origin === SAMSUNG_ORIGIN
        ? this.#answer(new Request(input, init))
        : next(input, init);
  }

  async #answer(request: Request): Promise<Response> {
    const { signal } = request;
    const gone = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(tookTooLong()), { once: true });
    });
    try {
      return Response.json(await Promise.race([this.#do(request), gone]));
    } catch (error) {
      if (!(error instanceof TvError)) console.warn("A TV could not be used.", String(error));
      const { reason, message } =
        error instanceof TvError
          ? error
          : new TvError("no_answer", "Something went wrong while talking to the TV.");
      return Response.json({ reason, message } satisfies TvProblem, { status: 502 });
    }
  }

  async #do(request: Request): Promise<unknown> {
    const [, , id = "", what = ""] = new URL(request.url).pathname.split("/");
    const addresses = this.#addressesIn(request);
    if (id === "")
      return request.method === "POST"
        ? this.#pair(addresses, request.signal)
        : this.#list(addresses);
    const device = decodeURIComponent(id);
    return this.#inTurn(device, async () => {
      if (what === "status") return this.#status(device, addresses);
      const { image_base64, extra } = parseObject(await request.text());
      const file = Buffer.from(String(image_base64).replace(/^data:[^,]*,/, ""), "base64");
      await this.#show(device, addresses, file, parseObject(extra), request.signal);
      return {};
    });
  }

  #addressesIn(request: Request): string[] {
    const addresses = decodeURIComponent(request.headers.get(ADDRESSES_HEADER) ?? "")
      .split(/[\s,;]+/)
      .filter((address) => address !== "");
    if (addresses.length === 0 || !addresses.every((address) => this.#isAtHome(address))) {
      throw new TvError(
        "refused",
        "That isn't an address on a home network. A TV's address looks like 192.168.1.20.",
      );
    }
    return [...new Set(addresses)];
  }

  /**
   * Lets the TVs ask the owner, who is filling in the setup page. Nothing else may make a TV ask: another
   * device at its address could take its place, and the question would come up while someone watches.
   */
  async #pair(addresses: string[], signal: AbortSignal): Promise<object> {
    const done = await Promise.allSettled(
      addresses.map(async (address) => {
        const tv = await this.#describe(address);
        await this.#inTurn(tv.id, () => this.#makeSureOfAccess(tv, signal));
      }),
    );
    for (const each of done) if (each.status === "rejected") throw each.reason;
    return {};
  }

  /**
   * All or nothing. A TV that is left out would count as gone, and its waiting picture as failed, when
   * it may only be off.
   */
  async #list(addresses: string[]): Promise<TvAnswer[]> {
    // By id, because a TV may have two addresses, one by cable and one by Wi-Fi.
    const tvs = new Map<string, TvAnswer>();
    for (const address of addresses) {
      const { id, device } = await this.#describe(address);
      if (!(await this.#access(id))) throw new NotAllowedError();
      tvs.set(id, { device_id: id, device });
    }
    return [...tvs.values()];
  }

  /** What a TV tells anyone at home about itself. */
  async #describe(address: string): Promise<Tv> {
    let device: MakerFields;
    try {
      device = parseObject(
        parseObject(await read(address, this.#ports.info, this.#times.connectMs)).device,
      );
    } catch (cause) {
      throw new UnreachableError(cause);
    }
    const id = device.duid;
    if (String(device.FrameTVSupport) !== "true" || typeof id !== "string" || id === "") {
      throw new TvError("frame_unknown", "What answers at that address isn't a Samsung Frame TV.");
    }
    this.#addresses.set(id, address);
    return {
      address,
      id,
      device,
      standby: device.PowerState === "standby",
      // Such as 22_PONTUSM_FTV.
      year: Number.parseInt(String(device.model), 10) || 0,
    };
  }

  /** Finds a TV by what it says about itself, because addresses at home can move to another device. */
  async #find(id: string, addresses: string[]): Promise<Tv> {
    const last = this.#addresses.get(id);
    const sorted = addresses.toSorted((a, b) => Number(b === last) - Number(a === last));
    for (const address of sorted) {
      const tv = await this.#describe(address).catch((error: unknown) => {
        if (error instanceof TvError) return null;
        throw error;
      });
      if (tv?.id === id) return tv;
    }
    throw new UnreachableError();
  }

  async #makeSureOfAccess(tv: Tv, signal: AbortSignal): Promise<void> {
    const access = await this.#access(tv.id);
    if (access) {
      try {
        (await ArtChannel.open(this.#place(tv), access)).close();
        return;
      } catch (error) {
        if (!(error instanceof NotAllowedError)) throw error;
      }
    }
    // The owner was told that it failed, and isn't at the TV any more.
    mustNotBeLate(signal);
    const given = await askToAllow(this.#place(tv));
    const art = await ArtChannel.open(this.#place(tv), given);
    try {
      await checkVersion(art);
    } finally {
      art.close();
    }
    mustNotBeLate(signal);
    await this.#secrets.set(secretName(tv.id), JSON.stringify(given));
  }

  async #access(id: string): Promise<TvAccess | null> {
    const kept = await this.#secrets.get(secretName(id));
    return kept === null ? null : (JSON.parse(kept) as TvAccess);
  }

  async #openArt(tv: Tv): Promise<ArtChannel> {
    const access = await this.#access(tv.id);
    if (!access) throw new NotAllowedError();
    return ArtChannel.open(this.#place(tv), access);
  }

  async #status(id: string, addresses: string[]): Promise<TvStatusAnswer> {
    let isOff = false;
    try {
      const tv = await this.#find(id, addresses);
      isOff = tv.standby;
      return await this.#look(tv);
    } catch (error) {
      isOff ||= error instanceof UnreachableError;
      if (!isOff || error instanceof NotAllowedError) throw error;
      // What it showed before doesn't count: a picture may have been sent since.
      return { online: false, content_id: null, extra: {} };
    }
  }

  async #look(tv: Tv): Promise<TvStatusAnswer> {
    const art = await this.#openArt(tv);
    try {
      const mode = await artMode(art);
      const { event, id, request_id, target_client_id, ...current } =
        await art.need("get_current_artwork");
      const { content_id } = current;
      if (typeof content_id !== "string" || content_id === "") {
        throw new TvError("no_answer", "The TV didn't say which picture it shows.");
      }
      return {
        online: mode === "on" && !isAsleep(tv, mode),
        content_id,
        extra: { ...current, art_mode: mode },
      };
    } finally {
      art.close();
    }
  }

  async #show(
    id: string,
    addresses: string[],
    bytes: Buffer,
    extra: MakerFields,
    signal: AbortSignal,
  ): Promise<void> {
    const type = typeOf(bytes);
    const tv = await this.#find(id, addresses);
    const art = await this.#openArt(tv);
    try {
      await mustShowArt(tv, art);
      const file = createHash("sha256").update(JSON.stringify(extra)).update(bytes).digest("hex");
      const stored = this.#stored.get(id);
      mustNotBeLate(signal);
      if (stored?.file === file) {
        const found = await select(art, stored.contentId);
        // Used once: the same picture sent again later is a new one, and the TV has to say so.
        this.#stored.delete(id);
        if (found) return;
      }

      const contentId = await art.upload(bytes, type, extra);
      this.#stored.set(id, { file, contentId });
      // Storing takes a while, and someone may have begun to watch.
      await mustShowArt(tv, art);
      mustNotBeLate(signal);
      const found = await select(art, contentId);
      this.#stored.delete(id);
      if (!found) {
        throw new TvError(
          "no_answer",
          "The TV stored the picture, and then didn't find it. If the TV doesn't show it, send it again.",
        );
      }
    } finally {
      art.close();
    }
  }

  #place({ address }: Tv): TvPlace {
    return { address, port: this.#ports.channel, times: this.#times };
  }

  #inTurn<T>(id: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.#turns.get(id) ?? Promise.resolve()).then(run, run);
    this.#turns.set(id, turn);
    return turn;
  }
}

const MAX_DESCRIPTION_BYTES = 100_000;

/** Straight to the TV, past any proxy, and no more than a TV would say. */
async function read(address: string, port: number, ms: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const asked = get(
      // A connection kept from before would fail after the TV was off.
      { host: address, port, path: "/api/v2/", agent: false, signal: AbortSignal.timeout(ms) },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (part: string) => {
          text += part;
          if (text.length > MAX_DESCRIPTION_BYTES) {
            response.destroy(new Error("The answer is too long."));
          }
        });
        response.on("error", reject);
        response.on("end", () => resolve(text));
      },
    );
    asked.on("error", reject);
  });
}

const tookTooLong = () =>
  new TvError("no_answer", "The TV took too long, so it isn't known what it did.");

/** What was given up must not change anything later. */
function mustNotBeLate(signal: AbortSignal): void {
  if (signal.aborted) throw tookTooLong();
}

const PNG_START = Buffer.from("89504e470d0a1a0a", "hex");

function typeOf(file: Buffer): "jpg" | "png" {
  if (file.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "jpg";
  if (file.subarray(0, 8).equals(PNG_START)) return "png";
  throw new TvError("bad_picture", "That isn't a JPEG or PNG file. The relay never converts one.");
}

const secretName = (id: string) => `samsung ${id}`;

async function artMode(art: ArtChannel): Promise<"on" | "off"> {
  const { value } = await art.need("get_artmode_status");
  if (value === "on" || value === "off") return value;
  throw new TvError(
    "offline",
    "The TV doesn't say whether it is in Art Mode. If this goes on, unplug the TV for a minute.",
  );
}

const isAsleep = ({ standby, year }: Tv, mode: "on" | "off") =>
  standby && !(year >= SAYS_STANDBY_SINCE && mode === "on");

/** Never wakes a TV, and never takes the screen from someone who is watching. */
async function mustShowArt(tv: Tv, art: ArtChannel): Promise<void> {
  const mode = await artMode(art);
  if (isAsleep(tv, mode))
    throw new TvError("offline", "The TV is off. Switch it on and let it show art.");
  if (mode === "off")
    throw new TvError(
      "offline",
      "The TV isn't in Art Mode. Let it show art when nobody is watching.",
    );
}

/** False if the TV no longer has the picture. Some TVs don't answer, and then the status tells. */
async function select(art: ArtChannel, contentId: string): Promise<boolean> {
  try {
    await art.ask("select_image", { category_id: null, content_id: contentId, show: true });
    return true;
  } catch (error) {
    if (error instanceof TvError && error.tvCode === -7) return false;
    throw error;
  }
}

/** Null if the TV doesn't know this request. Older ones know only the next one. */
async function askVersion(art: ArtChannel): Promise<MakerFields | null> {
  try {
    return await art.ask("api_version");
  } catch (error) {
    if (!(error instanceof TvError) || error.tvCode === null) throw error;
    // Another problem is the better answer, unless the next request gets one.
    const next = await art.ask("get_api_version");
    if (next || error.tvCode === -9) return next;
    throw error;
  }
}

/** TVs before 2021 take pictures in another way. */
async function checkVersion(art: ArtChannel): Promise<void> {
  const answer = (await askVersion(art)) ?? (await art.need("get_api_version"));
  if (Number.parseInt(String(answer.version), 10) >= 2) return;
  throw new TvError(
    "refused",
    "This TV is too old for the relay. It works with Frame TVs from 2021 or later.",
  );
}
