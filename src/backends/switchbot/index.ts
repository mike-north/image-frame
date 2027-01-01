import type { Reach } from "../../fence.ts";
import {
  BACKEND_REASONS,
  type Backend,
  BackendError,
  type BackendReason,
  type Connection,
  extraFields,
  type FrameTraits,
  type OpenCredentials,
} from "../backend.ts";
import {
  holdsAnId,
  MAX_IMAGE_BYTES,
  SwitchBotClient,
  type SwitchBotClientOptions,
} from "./client.ts";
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
  offlineIsNormal: false,
};

const PICTURE_COMMAND = "uploadImage";
/** Pictures that are deleted from a frame can't be brought back. */
const DELETING = /delete|remove|erase|clear|wipe|reset|format|unbind/i;

/**
 * The account may also hold locks and cameras, at the same addresses. What keeps the relay away from
 * them is the device: a frame can't do anything but display art, so any command for one is fine unless
 * it deletes.
 */
export const SWITCHBOT_REACH: Reach = {
  origin: "https://api.switch-bot.com",
  calls: [
    { method: "GET", path: /\/v1\.1\/devices/ },
    { method: "GET", path: /\/v1\.1\/devices\/(?<device>[^/]+)\/status/ },
    {
      method: "POST",
      path: /\/v1\.1\/devices\/(?<device>[^/]+)\/commands/,
      body: ({ commandType, command }) =>
        commandType === "command" && typeof command === "string" && !DELETING.test(command),
    },
  ],
};

/** Read here or shown elsewhere. The link opens the picture for anyone, so it is only given on request. */
const LIST_FIELDS = ["deviceName", "deviceType"];
const STATUS_FIELDS = ["deviceType", "onlineStatus", "battery", "version", "imageUrl"];

/** SwitchBot AI Art Frames, through SwitchBot's cloud API v1.1. */
export function switchbot(options: Pick<SwitchBotClientOptions, "now"> = {}): Backend {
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
    whenRefused:
      "Either the token and secret were replaced, or something else has used up the 10,000 calls that SwitchBot allows in a day. If they were replaced, or it still happens tomorrow, connect again.",
    oneKeyForAll: true,
    traits: SWITCHBOT_TRAITS,
    reach: SWITCHBOT_REACH,
    takes: ["url", "base64"],
    pictureFields: ["imageUrl", "imageBase64"],
    refusal: (command) => {
      if (command.toLowerCase() === PICTURE_COMMAND.toLowerCase()) {
        return "Pictures are sent with send_picture, which waits for the frame and follows them.";
      }
      return DELETING.test(command)
        ? "The relay passes on nothing that deletes or resets, because it can't be undone."
        : null;
    },
    connect: (credentials, fetch) => connect(credentials, { ...options, fetch }),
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
        (await client.listFrames()).map(({ deviceId, name, deviceType, raw }) => ({
          device_id: deviceId,
          name,
          model: deviceType,
          extra: extraFields(raw, LIST_FIELDS, deviceId, holdsAnId),
        })),
      ),
    status: (deviceId) =>
      translated(async () => {
        const { online, battery, firmware, imageUrl, raw } = await client.getStatus(deviceId);
        return {
          online,
          battery,
          firmware,
          image_url: imageUrl,
          image_key: imageUrl && withoutSignature(imageUrl),
          extra: extraFields(raw, STATUS_FIELDS, deviceId, holdsAnId),
        };
      }),
    send: (deviceId, { kind, value }, extra) =>
      translated(() =>
        client.uploadImage(
          deviceId,
          kind === "url" ? { imageUrl: value } : { imageBase64: value },
          extra,
        ),
      ),
    command: (deviceId, command, parameter) =>
      translated(async () =>
        extraFields(
          await client.sendCommand(deviceId, command, parameter),
          [],
          deviceId,
          holdsAnId,
        ),
      ),
  };
}

async function translated<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    if (!(cause instanceof SwitchBotError)) throw cause;
    const reason = reasonFor(cause);
    throw new BackendError(BACKEND_REASONS[reason], messageFor(cause), { reason, cause });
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

function reasonFor(error: SwitchBotError): BackendReason {
  switch (error.kind) {
    case "device_offline":
      return "offline";
    case "rate_limited":
      return "rate_limited";
    case "bad_picture":
      return "bad_picture";
    case "network":
    case "bad_response":
      return "no_answer";
  }
  if ((error.httpStatus ?? 0) >= 500 || error.statusCode === 190) return "no_answer";
  switch (error.kind) {
    case "too_large":
      return "file_too_large";
    case "upload_limit":
      return "frame_full";
    case "unauthorized":
      return "not_authorized";
    case "device_not_found":
      return "frame_unknown";
    default:
      return "refused";
  }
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
      const status = error.linkStatus;
      return `SwitchBot couldn't open the picture${status ? ` (HTTP ${status})` : ""}. A link must still work when the picture is sent.`;
    }
    case "upload_limit":
      return "The frame's upload limit is reached. Remove pictures from its album in the SwitchBot app.";
    case "unauthorized":
      return "SwitchBot refused the token and secret, or its daily limit of 10,000 calls is used up. Copy both values again, and check that they aren't swapped.";
    case "device_not_found":
      return "SwitchBot doesn't know this frame.";
    default:
      return error.message;
  }
}
