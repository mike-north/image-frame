import type { Reach } from "../../fence.ts";
import {
  type Backend,
  BackendError,
  type BackendFailure,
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
  // It gives out no links.
  imageUrlMs: 0,
};

/** What this side asks for, and all that the other side can do: list TVs, look at one, show a picture. */
export const SAMSUNG_REACH: Reach = {
  origin: SAMSUNG_ORIGIN,
  calls: [
    { method: "GET", path: /\/tvs/ },
    { method: "GET", path: /\/tvs\/(?<device>[^/]+)\/status/ },
    {
      method: "POST",
      path: /\/tvs\/(?<device>[^/]+)\/picture/,
      body: ({ image_url, image_base64, extra, ...rest }) =>
        (typeof image_url === "string") !== (typeof image_base64 === "string") &&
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
  /** The TV's own id for the picture that is selected for Art Mode. */
  content_id: string;
  extra: MakerFields;
}

export interface TvProblem {
  failure: BackendFailure;
  message: string;
}

/** Samsung The Frame, over the home network. Only for a relay that runs there. */
export function samsung(): Backend {
  return {
    id: "samsung",
    title: "Samsung The Frame",
    fields: [{ name: "address", label: "The TV's IP address" }],
    help: [
      "This hasn't been tried on a real TV yet. It is made for Frame TVs from 2021 or later.",
      "Turn the TV on, and find its IP address in its network settings. It looks like 192.168.1.20.",
      "Enter it here and choose Connect. For several TVs, put commas between the addresses.",
      "The TV asks whether to allow Image Frame Relay. Choose Allow with its remote.",
    ],
    traits: SAMSUNG_TRAITS,
    reach: SAMSUNG_REACH,
    pictureFields: PICTURE_FIELDS,
    refusal: () =>
      "A TV does more than show art, so the relay sends it nothing but pictures. Use send_picture.",
    connect,
  };
}

function connect(open: OpenCredentials, fetch: typeof globalThis.fetch): Connection {
  const call = async <T>(method: "GET" | "POST", path: string, body?: object): Promise<T> => {
    const { address = "" } = await open();
    const response = await fetch(`${SAMSUNG_ORIGIN}${path}`, {
      method,
      headers: { [ADDRESSES_HEADER]: encodeURIComponent(address) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const answer: unknown = await response.json();
    if (response.ok) return answer as T;
    const { failure, message } = answer as TvProblem;
    throw new BackendError(failure, message);
  };
  const path = (deviceId: string, what: string) => `/tvs/${encodeURIComponent(deviceId)}/${what}`;

  return {
    async listFrames() {
      const tvs = await call<TvAnswer[]>("GET", "/tvs");
      return tvs.map(({ device_id, device }) => ({
        device_id,
        name: textOf(device.name) ?? "Samsung The Frame",
        model: textOf(device.modelName) ?? "The Frame",
        extra: withoutPrivate(extraFields(device, ["modelName"], device_id)),
      }));
    },
    async status(deviceId) {
      const { online, content_id, extra } = await call<TvStatusAnswer>(
        "GET",
        path(deviceId, "status"),
      );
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
      // A TV can't open a link, so the home side downloads what is behind it.
      const picture = kind === "url" ? { image_url: value } : { image_base64: value };
      await call("POST", path(deviceId, "picture"), { ...picture, extra });
    },
    async command() {
      throw new BackendError("permanent", "The relay sends a TV nothing but pictures.");
    },
  };
}

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const withoutPrivate = (fields: MakerFields): MakerFields =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => !PRIVATE_FIELD.test(name)));
