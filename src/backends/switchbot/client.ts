import { decoded, withoutSecrets } from "../backend.ts";
import { kindForHttpStatus, kindForStatusCode, linkStatusIn, SwitchBotError } from "./errors.ts";
import { type SwitchBotCredentials, signedHeaders } from "./sign.ts";

export interface ArtFrame {
  deviceId: string;
  name: string;
  deviceType: string;
  /** The device as SwitchBot lists it. */
  raw: Json;
}

export interface ArtFrameStatus {
  deviceId: string;
  /** Null if SwitchBot doesn't say. Its documentation of the first AI Art Frame has no such field. */
  online: boolean | null;
  /** 0 to 100. */
  battery: number | null;
  slideshow: boolean;
  /** Temporary link to the picture SwitchBot believes is showing. It expires after about 20 minutes. */
  imageUrl: string | null;
  firmware: string | null;
  /** The whole status as SwitchBot gives it. */
  raw: Json;
}

export interface SwitchBotClientOptions {
  /** Asked for at every request, so that nothing here holds on to them. */
  credentials: () => Promise<SwitchBotCredentials>;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  nonce?: () => string;
}

/**
 * Largest image we send as base64. SwitchBot refused a 1.07 MB JPEG and accepted 735 KB; the exact
 * limit isn't documented.
 */
export const MAX_IMAGE_BYTES = 750_000;

const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const ID = /(?<![0-9a-z])([0-9a-f]{2}[:-]?){5}[0-9a-f]{2}(?![0-9a-z])/gi;

/**
 * Whether a text seems to name a device, perhaps another one, such as a hub. SwitchBot's ids are 12
 * hexadecimal digits. With only 0 to 9 it is more likely a time.
 */
export const holdsAnId = (text: string): boolean =>
  [text, decoded(text)].some((each) =>
    (each.replace(UUID, "").match(ID) ?? []).some((found) => /[a-f]/i.test(found)),
  );

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null;

export class SwitchBotClient {
  readonly #credentials: () => Promise<SwitchBotCredentials>;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #nonce: () => string;

  constructor(options: SwitchBotClientOptions) {
    this.#credentials = options.credentials;
    this.#baseUrl = (options.baseUrl ?? "https://api.switch-bot.com").replace(/\/+$/, "");
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#now = options.now ?? Date.now;
    this.#nonce = options.nonce ?? (() => crypto.randomUUID());
  }

  async listFrames(): Promise<ArtFrame[]> {
    const body = await this.#request("GET", "/v1.1/devices");
    if (!Array.isArray(body.deviceList)) {
      throw new SwitchBotError("bad_response", "SwitchBot's device list was not in its answer.");
    }
    return body.deviceList.filter(isObject).flatMap((device) => {
      const { deviceId, deviceName, deviceType } = device;
      if (typeof deviceId !== "string" || typeof deviceType !== "string") return [];
      if (!deviceType.startsWith("AI Art Frame")) return [];
      const isNamed = typeof deviceName === "string" && deviceName.trim() !== "";
      const name = isNamed ? deviceName : deviceType;
      return [{ deviceId, deviceType, name, raw: device }];
    });
  }

  async getStatus(deviceId: string): Promise<ArtFrameStatus> {
    const body = await this.#request(
      "GET",
      `/v1.1/devices/${encodeURIComponent(deviceId)}/status`,
      deviceId,
    );
    const { deviceType, onlineStatus, battery } = body;
    // Only the first generation may leave it out. From any other frame such an answer is incomplete.
    const isFirstGeneration =
      onlineStatus === undefined && deviceType === "AI Art Frame" && typeof battery === "number";
    if (typeof onlineStatus !== "string" && !isFirstGeneration) {
      throw new SwitchBotError("bad_response", "SwitchBot's answer had no frame status in it.");
    }
    return {
      deviceId,
      online: isFirstGeneration ? null : onlineStatus === "online",
      battery: typeof body.battery === "number" ? body.battery : null,
      slideshow: body.displayMode === 1,
      imageUrl: typeof body.imageUrl === "string" && body.imageUrl !== "" ? body.imageUrl : null,
      firmware: typeof body.version === "string" ? body.version : null,
      raw: body,
    };
  }

  /**
   * Sends a picture to a frame. Resolving means SwitchBot accepted it, not that it is showing:
   * SwitchBot sometimes reports success and changes nothing, so watch `getStatus` afterwards.
   */
  async uploadImage(
    deviceId: string,
    image: { imageUrl: string } | { imageBase64: string },
    extra: Readonly<Json> = {},
  ): Promise<void> {
    await this.sendCommand(deviceId, "uploadImage", { ...extra, ...image });
  }

  /** Any command, as SwitchBot names it. Gives what is in its answer. */
  sendCommand(deviceId: string, command: string, parameter: unknown): Promise<Json> {
    const path = `/v1.1/devices/${encodeURIComponent(deviceId)}/commands`;
    return this.#request("POST", path, deviceId, { commandType: "command", command, parameter });
  }

  /** `deviceId` is the device that it's about, so that an error never names it. */
  async #request(
    method: "GET" | "POST",
    path: string,
    deviceId = "",
    payload?: Json,
  ): Promise<Json> {
    const credentials = await this.#credentials();
    const headers = await signedHeaders(credentials, this.#now(), this.#nonce());
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: { ...headers, "Content-Type": "application/json; charset=utf8" },
        body: payload ? JSON.stringify(payload) : null,
        // Never follow a redirect: it would carry the signed headers to another address.
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await response.text();
    } catch (cause) {
      throw new SwitchBotError("network", "SwitchBot could not be reached.", { cause });
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const message = isObject(json) && typeof json.message === "string" ? json.message : "";
    const { token, secret } = credentials;
    // Without a device to look for, such as in the list, nothing is quoted.
    const quoted =
      deviceId === "" || holdsAnId(message)
        ? ""
        : withoutSecrets(message, [token, secret, deviceId]);
    const said = quoted && `: ${quoted}`;

    if (!response.ok) {
      throw new SwitchBotError(
        kindForHttpStatus(response.status),
        `SwitchBot answered HTTP ${response.status}${said}.`,
        { httpStatus: response.status },
      );
    }
    if (!isObject(json) || typeof json.statusCode !== "number") {
      throw new SwitchBotError("bad_response", "SwitchBot's answer could not be read.", {
        httpStatus: response.status,
      });
    }
    if (json.statusCode !== 100) {
      throw new SwitchBotError(
        kindForStatusCode(json.statusCode, message),
        `SwitchBot answered status ${json.statusCode}${said}.`,
        {
          httpStatus: response.status,
          statusCode: json.statusCode,
          linkStatus: linkStatusIn(message),
        },
      );
    }
    return isObject(json.body) ? json.body : {};
  }
}
