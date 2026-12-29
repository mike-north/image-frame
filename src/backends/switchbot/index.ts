import {
  type Backend,
  BackendError,
  type BackendFailure,
  type Connection,
  type FrameTraits,
  type OpenCredentials,
} from "../backend.ts";
import { MAX_IMAGE_BYTES, SwitchBotClient, type SwitchBotClientOptions } from "./client.ts";
import { SwitchBotError } from "./errors.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const SWITCHBOT_TRAITS: FrameTraits = {
  maxFileBytes: MAX_IMAGE_BYTES,
  // SwitchBot allows 10,000, shared with everything else that uses the account.
  callsPerDay: 1000,
  drawMs: MINUTE,
  restMs: 6 * MINUTE,
  confirmMs: 3 * MINUTE,
  // Real changes took 57 seconds or more. A stuck frame's status changed after about 8.
  suspiciouslyFastMs: 20 * SECOND,
  imageUrlMs: 20 * MINUTE,
};

/** SwitchBot AI Art Frames, through SwitchBot's cloud API v1.1. */
export function switchbot(options: Pick<SwitchBotClientOptions, "fetch" | "now"> = {}): Backend {
  return {
    id: "switchbot",
    title: "SwitchBot",
    fields: [
      { name: "token", label: "Token" },
      { name: "secret", label: "Secret key" },
    ],
    help: [
      "Open the SwitchBot app and go to Profile, Preferences, About.",
      "Tap App Version 10 times. Developer Options appears.",
      "Tap Developer Options, then Get Token, and copy both values.",
    ],
    traits: SWITCHBOT_TRAITS,
    connect: (credentials) => connect(credentials, options),
  };
}

function connect(
  open: OpenCredentials,
  options: Pick<SwitchBotClientOptions, "fetch" | "now">,
): Connection {
  const client = new SwitchBotClient({
    ...options,
    credentials: async () => {
      const { token = "", secret = "" } = await open();
      return { token, secret };
    },
  });
  return {
    listFrames: () =>
      translated(async () =>
        (await client.listFrames()).map(({ deviceId, name, deviceType }) => ({
          device_id: deviceId,
          name,
          model: deviceType,
        })),
      ),
    status: (deviceId) =>
      translated(async () => {
        const { online, battery, firmware, imageUrl } = await client.getStatus(deviceId);
        return {
          online,
          battery,
          firmware,
          image_url: imageUrl,
          image_key: imageUrl && withoutSignature(imageUrl),
        };
      }),
    send: (deviceId, { kind, value }) =>
      translated(() =>
        client.uploadImage(deviceId, kind === "url" ? { imageUrl: value } : { imageBase64: value }),
      ),
  };
}

async function translated<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    if (!(cause instanceof SwitchBotError)) throw cause;
    throw new BackendError(failureFor(cause), messageFor(cause), { cause });
  }
}

/** The link is signed again on every status call. Only the path names the picture. */
function withoutSignature(imageUrl: string): string {
  try {
    const { host, pathname } = new URL(imageUrl);
    return host + pathname;
  } catch {
    return imageUrl;
  }
}

function failureFor(error: SwitchBotError): BackendFailure {
  if (error.kind === "device_offline" || error.kind === "rate_limited") return "retry";
  if (error.kind === "bad_picture") return "permanent";
  if (error.kind === "network" || error.kind === "bad_response") return "unknown";
  if ((error.httpStatus ?? 0) >= 500 || error.statusCode === 190) return "unknown";
  return "permanent";
}

function messageFor(error: SwitchBotError): string {
  switch (error.kind) {
    case "device_offline":
      return "The frame is offline.";
    case "rate_limited":
      return "SwitchBot is asking for fewer requests.";
    case "too_large":
      return "SwitchBot refused the picture because the file is too large.";
    case "bad_picture": {
      const status = /status (\d{3})/.exec(error.message.split("failed").pop() ?? "")?.[1];
      return `SwitchBot couldn't open the picture${status ? ` (HTTP ${status})` : ""}. A link must still work when the picture is sent.`;
    }
    case "upload_limit":
      return "The frame's upload limit is reached. Remove pictures from its album in the SwitchBot app.";
    case "unauthorized":
      return "SwitchBot refused the token and secret, or its daily limit of 10,000 calls is used up.";
    case "device_not_found":
      return "SwitchBot doesn't know this frame.";
    default:
      return error.message;
  }
}
