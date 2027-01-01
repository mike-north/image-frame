import type { Reach } from "../../fence.ts";
import {
  BACKEND_REASONS,
  type Backend,
  BackendError,
  type BackendReason,
  type Connection,
  extraFields,
  type FrameTraits,
  type MakerFields,
  type OpenCredentials,
} from "../backend.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/**
 * An address that exists nowhere. A TV has no service on the internet, so a relay that runs at home
 * answers these calls itself, and talks to the TV (`src/node/samsung/`).
 */
export const SAMSUNG_ORIGIN = "https://samsung-tv.invalid";
/** Holds the TVs' addresses at home, as the owner typed them, encoded as in a link. */
export const ADDRESSES_HEADER = "tv-addresses";

export const SAMSUNG_TRAITS: FrameTraits = {
  // A guess that fits any finished 4K picture. The TV's own limit isn't documented.
  maxFileBytes: 20_000_000,
  // The TV has no limit that we know of. This only keeps a mistake from keeping it busy.
  callsPerDay: 2000,
  drawMs: 10 * SECOND,
  // A TV needs no rest. This keeps apps from making it flicker.
  restMs: MINUTE,
  confirmMs: MINUTE,
  suspiciouslyFastMs: 0,
  // It gives out no links, so this is never used.
  imageUrlMs: MINUTE,
  offlineIsNormal: true,
};

/** Longer than the relay's side waits for a TV in the usual case. Nothing may hold up other frames. */
const CALL_MS = MINUTE;
/** The owner has to find the remote. */
const PAIR_MS = 2 * MINUTE;

/** All that the home side can do: let TVs ask their owner, list them, look at one, show a picture. */
export const SAMSUNG_REACH: Reach = {
  origin: SAMSUNG_ORIGIN,
  calls: [
    { method: "POST", path: /\/tvs/ },
    { method: "GET", path: /\/tvs/ },
    { method: "GET", path: /\/tvs\/(?<device>[^/]+)\/status/ },
    {
      method: "POST",
      path: /\/tvs\/(?<device>[^/]+)\/picture/,
      body: ({ image_base64, extra, ...rest }) =>
        typeof image_base64 === "string" &&
        typeof extra === "object" &&
        extra !== null &&
        Object.keys(rest).length === 0,
    },
  ],
};

/** The parts of the TV's upload request that describe the file, or say what the request is. */
export const PICTURE_FIELDS = [
  "request",
  "id",
  "request_id",
  "conn_info",
  "file_type",
  "file_size",
] as const;

/** Fields that say which TV it is, or where. They never leave the relay. */
const PRIVATE_FIELD = /^(id|ip|name|uri)$|udn|duid|uuid|ssid|mac$|serial|developerIP/i;

/** What the home side answers about a TV. `device` is as the TV describes itself. */
export interface TvAnswer {
  device_id: string;
  device: MakerFields;
}

export interface TvStatusAnswer {
  online: boolean;
  /** The TV's own id for the picture that is selected for Art Mode. Null while it is off. */
  content_id: string | null;
  extra: MakerFields;
}

export interface TvProblem {
  reason: BackendReason;
  message: string;
}

/** Samsung The Frame, over the home network. Only for a relay that runs there. */
export function samsung(): Backend {
  return {
    id: "samsung",
    title: "Samsung The Frame",
    fields: [{ name: "address", label: "The TV's IP address", isVisible: true }],
    help: [
      "This hasn't been tried on a real TV yet. It is made for Frame TVs from 2021 or later.",
      "Turn the TV on, and find its IP address in its network settings. It looks like 192.168.1.20.",
      "Enter it here and choose Connect. For several TVs, put commas between the addresses.",
      "The TV asks whether to allow Image Frame Relay. Choose Allow with its remote.",
    ],
    whenRefused:
      "The TV doesn't allow Image Frame Relay any more. Turn it on, connect it again, and choose Allow with its remote.",
    // A TV can't open a link.
    takes: ["base64"],
    traits: SAMSUNG_TRAITS,
    reach: SAMSUNG_REACH,
    pictureFields: PICTURE_FIELDS,
    refusal: () =>
      "A TV does more than show art, so the relay sends it nothing but pictures. Use send_picture.",
    connect,
  };
}

const isObject = (value: unknown): value is MakerFields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTv = (value: unknown): value is TvAnswer =>
  isObject(value) && typeof value.device_id === "string" && isObject(value.device);

const isStatus = (value: unknown): value is MakerFields & TvStatusAnswer =>
  isObject(value) &&
  typeof value.online === "boolean" &&
  (typeof value.content_id === "string" || value.content_id === null) &&
  isObject(value.extra);

const noAnswer = (cause?: unknown) =>
  new BackendError("unknown", "The TV gave no answer that can be read.", {
    reason: "no_answer",
    cause,
  });

function connect(open: OpenCredentials, fetch: typeof globalThis.fetch): Connection {
  const call = async (
    method: "GET" | "POST",
    path: string,
    { body, ms = CALL_MS }: { body?: object; ms?: number } = {},
  ): Promise<unknown> => {
    const { address = "" } = await open();
    let ok: boolean;
    let text: string;
    try {
      const response = await fetch(`${SAMSUNG_ORIGIN}${path}`, {
        method,
        headers: { [ADDRESSES_HEADER]: encodeURIComponent(address) },
        signal: AbortSignal.timeout(ms),
        ...(body && { body: JSON.stringify(body) }),
      });
      ok = response.ok;
      text = await response.text();
    } catch (cause) {
      throw noAnswer(cause);
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      throw noAnswer();
    }
    if (ok) return answer;
    const { reason, message } = isObject(answer) ? answer : {};
    if (typeof reason !== "string" || !Object.hasOwn(BACKEND_REASONS, reason)) throw noAnswer();
    // The home side writes its messages itself, and puts nothing private in them.
    const known = reason as BackendReason;
    throw new BackendError(BACKEND_REASONS[known], String(message), { reason: known });
  };
  const path = (deviceId: string, what: string) => `/tvs/${encodeURIComponent(deviceId)}/${what}`;

  return {
    async pair() {
      await call("POST", "/tvs", { ms: PAIR_MS });
    },
    async listFrames() {
      const tvs = await call("GET", "/tvs");
      // There is at least one, or it couldn't have been set up.
      if (!Array.isArray(tvs) || tvs.length === 0 || !tvs.every(isTv)) throw noAnswer();
      return tvs.map(({ device_id, device }) => ({
        device_id,
        name: textOf(device.name) ?? "Samsung The Frame",
        // Beside other makers' frames, the model alone wouldn't tell whose it is.
        model: ["Samsung The Frame", textOf(device.modelName)].filter(Boolean).join(" "),
        extra: withoutPrivate(extraFields(device, ["modelName"], device_id)),
      }));
    },
    async status(deviceId) {
      const answer = await call("GET", path(deviceId, "status"));
      if (!isStatus(answer)) throw noAnswer();
      const { online, content_id, extra } = answer;
      return {
        online,
        battery: null,
        // The TV answers "Unknown" when it is asked.
        firmware: null,
        image_key: content_id,
        image_url: null,
        extra: withoutPrivate(extraFields(extra, [], deviceId)),
      };
    },
    async send(deviceId, { kind, value }, extra) {
      if (kind !== "base64") {
        throw new BackendError("permanent", "A TV can't open links. Send the file itself.", {
          reason: "refused",
        });
      }
      const body = { image_base64: value, extra };
      const answer = await call("POST", path(deviceId, "picture"), { body });
      if (!isObject(answer)) throw noAnswer();
    },
    async command() {
      throw new BackendError("permanent", "The relay sends a TV nothing but pictures.", {
        reason: "refused",
      });
    },
  };
}

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const withoutPrivate = (fields: MakerFields): MakerFields =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => !PRIVATE_FIELD.test(name)));
