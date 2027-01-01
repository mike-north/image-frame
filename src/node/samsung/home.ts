import { createHash } from "node:crypto";
import { BlockList, isIPv4 } from "node:net";
import type { MakerFields } from "../../backends/backend.ts";
import {
  ADDRESSES_HEADER,
  SAMSUNG_ORIGIN,
  SAMSUNG_TRAITS,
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
import { type DownloadOptions, download } from "./download.ts";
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
  links?: Omit<DownloadOptions, "maxBytes">;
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
  readonly #links: DownloadOptions;
  /** Where each TV was found last. */
  readonly #addresses = new Map<string, string>();
  /** What was selected when a TV last answered, for while it is off. */
  readonly #selected = new Map<string, string>();
  /** The last file each TV stored, so that a second try doesn't store it twice. */
  readonly #stored = new Map<string, { file: string; contentId: string }>();
  /** One conversation with a TV at a time. */
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(options: SamsungOptions) {
    this.#secrets = options.secrets;
    this.#times = { ...TV_TIMES, ...options.times };
    this.#ports = options.ports ?? { info: 8001, channel: 8002 };
    this.#isAtHome = options.isAtHome ?? isPrivate;
    this.#links = { ...options.links, maxBytes: SAMSUNG_TRAITS.maxFileBytes };
  }

  /** A `fetch` that answers for the TVs, and leaves everything else to `next`. */
  over(next: typeof fetch): typeof fetch {
    return async (input, init) =>
      typeof input === "string" && URL.parse(input)?.origin === SAMSUNG_ORIGIN
        ? this.#answer(new Request(input, init))
        : next(input, init);
  }

  async #answer(request: Request): Promise<Response> {
    try {
      const [, , id = "", what = ""] = new URL(request.url).pathname.split("/");
      const addresses = this.#addressesIn(request);
      if (id === "") return Response.json(await this.#list(addresses));
      const device = decodeURIComponent(id);
      const answer = await this.#inTurn(device, async () => {
        if (what === "status") return this.#status(device, addresses);
        const { extra, ...picture } = parseObject(await request.text());
        await this.#show(device, addresses, picture, parseObject(extra));
        return {};
      });
      return Response.json(answer);
    } catch (error) {
      const problem: TvProblem =
        error instanceof TvError
          ? { failure: error.failure, message: error.message }
          : { failure: "unknown", message: "Something went wrong while talking to the TV." };
      if (!(error instanceof TvError)) console.warn("A TV could not be used.", String(error));
      return Response.json(problem, { status: 502 });
    }
  }

  #addressesIn(request: Request): string[] {
    const addresses = decodeURIComponent(request.headers.get(ADDRESSES_HEADER) ?? "")
      .split(/[\s,;]+/)
      .filter((address) => address !== "");
    if (addresses.length === 0 || !addresses.every((address) => this.#isAtHome(address))) {
      throw new TvError(
        "permanent",
        "That isn't an address on a home network. A TV's address looks like 192.168.1.20.",
      );
    }
    return [...new Set(addresses)];
  }

  /**
   * All or nothing. A TV that is left out would count as gone, and its waiting picture as failed, when
   * it may only be off.
   */
  async #list(addresses: string[]): Promise<TvAnswer[]> {
    const tvs: TvAnswer[] = [];
    for (const address of addresses) {
      const tv = await this.#describe(address);
      await this.#inTurn(tv.id, () => this.#makeSureOfAccess(tv));
      tvs.push({ device_id: tv.id, device: tv.device });
    }
    return tvs;
  }

  /** What a TV tells anyone at home about itself. */
  async #describe(address: string): Promise<Tv> {
    let device: MakerFields;
    try {
      const response = await fetch(`http://${address}:${this.#ports.info}/api/v2/`, {
        redirect: "error",
        // A connection kept from before would fail after the TV was off.
        headers: { Connection: "close" },
        signal: AbortSignal.timeout(this.#times.connectMs),
      });
      device = parseObject(parseObject(await response.text()).device);
    } catch (cause) {
      throw new UnreachableError(cause);
    }
    const id = device.duid;
    if (String(device.FrameTVSupport) !== "true" || typeof id !== "string" || id === "") {
      throw new TvError("permanent", "What answers at that address isn't a Samsung Frame TV.");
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

  async #makeSureOfAccess(tv: Tv): Promise<void> {
    const access = await this.#access(tv.id);
    if (access) {
      try {
        (await ArtChannel.open(this.#place(tv), access)).close();
        return;
      } catch (error) {
        if (!(error instanceof NotAllowedError)) throw error;
      }
    }
    const given = await askToAllow(this.#place(tv));
    const art = await ArtChannel.open(this.#place(tv), given);
    try {
      await checkVersion(art);
    } finally {
      art.close();
    }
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
      // A TV that is off still has its picture. Without having seen it, nothing can be said.
      const selected = this.#selected.get(id);
      if (!isOff || selected === undefined || error instanceof NotAllowedError) throw error;
      return { online: false, content_id: selected, extra: {} };
    }
  }

  async #look(tv: Tv): Promise<TvStatusAnswer> {
    const art = await this.#openArt(tv);
    try {
      const mode = await artMode(art);
      const { event, id, request_id, target_client_id, ...current } =
        await art.need("get_current_artwork");
      const content_id = String(current.content_id ?? "");
      this.#selected.set(tv.id, content_id);
      return { online: !isAsleep(tv, mode), content_id, extra: { ...current, art_mode: mode } };
    } finally {
      art.close();
    }
  }

  async #show(
    id: string,
    addresses: string[],
    picture: PictureGiven,
    extra: MakerFields,
  ): Promise<void> {
    const tv = await this.#find(id, addresses);
    const art = await this.#openArt(tv);
    try {
      await mustShowArt(tv, art);
      const bytes = await this.#bytesOf(picture);
      const type = typeOf(bytes);
      const file = createHash("sha256").update(JSON.stringify(extra)).update(bytes).digest("hex");
      const stored = this.#stored.get(id);
      if (stored?.file === file && (await select(art, stored.contentId))) return;

      const contentId = await art.upload(bytes, type, extra);
      this.#stored.set(id, { file, contentId });
      // Storing takes a while, and someone may have begun to watch.
      await mustShowArt(tv, art);
      if (!(await select(art, contentId))) {
        throw new TvError("unknown", "The TV stored the picture, and then didn't find it.");
      }
    } finally {
      art.close();
    }
  }

  /** The file exactly as it was given, or exactly as it is behind the link. */
  async #bytesOf({ image_url, image_base64 }: PictureGiven): Promise<Buffer> {
    return typeof image_url === "string"
      ? download(image_url, this.#links)
      : Buffer.from(String(image_base64).replace(/^data:[^,]*,/, ""), "base64");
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

/** One of the two. */
interface PictureGiven {
  image_url?: unknown;
  image_base64?: unknown;
}

const PNG_START = Buffer.from("89504e470d0a1a0a", "hex");

function typeOf(file: Buffer): "jpg" | "png" {
  if (file.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "jpg";
  if (file.subarray(0, 8).equals(PNG_START)) return "png";
  throw new TvError("permanent", "That isn't a JPEG or PNG file. The relay never converts one.");
}

const secretName = (id: string) => `samsung ${id}`;

const artMode = async (art: ArtChannel): Promise<"on" | "off"> =>
  (await art.need("get_artmode_status")).value === "on" ? "on" : "off";

const isAsleep = ({ standby, year }: Tv, mode: "on" | "off") =>
  standby && !(year >= SAYS_STANDBY_SINCE && mode === "on");

/** Never wakes a TV, and never takes the screen from someone who is watching. */
async function mustShowArt(tv: Tv, art: ArtChannel): Promise<void> {
  const mode = await artMode(art);
  if (isAsleep(tv, mode)) throw new TvError("retry", "The TV is off.");
  if (mode === "off") throw new TvError("retry", "The TV isn't in Art Mode.");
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

/** TVs before 2021 take pictures in another way. */
async function checkVersion(art: ArtChannel): Promise<void> {
  const answer =
    (await art.ask("api_version").catch((error: unknown) => {
      // Older TVs don't know this request, only the next one.
      if (error instanceof TvError && error.tvCode !== null) return null;
      throw error;
    })) ?? (await art.need("get_api_version"));
  if (Number.parseInt(String(answer.version), 10) >= 2) return;
  throw new TvError(
    "permanent",
    "This TV is too old for the relay. It works with Frame TVs from 2021 or later.",
  );
}
