export type SwitchBotErrorKind =
  /** Wrong keys, or the 10,000 calls a day are used up: SwitchBot answers both the same way. */
  | "unauthorized"
  | "rate_limited"
  /** The request body was over SwitchBot's size limit. */
  | "too_large"
  /** SwitchBot couldn't open the link, or couldn't read the picture. Nothing was changed. */
  | "bad_picture"
  /** The frame's upload limit was reached (statusCode 402). */
  | "upload_limit"
  | "device_offline"
  | "device_not_found"
  | "unsupported"
  /** The request may or may not have been carried out. */
  | "network"
  | "bad_response"
  | "unknown";

export class SwitchBotError extends Error {
  override readonly name = "SwitchBotError";
  readonly kind: SwitchBotErrorKind;
  readonly httpStatus: number | undefined;
  readonly statusCode: number | undefined;
  /** What the picture's link answered, if SwitchBot said so. */
  readonly linkStatus: number | undefined;

  constructor(
    kind: SwitchBotErrorKind,
    message: string,
    details: {
      httpStatus?: number;
      statusCode?: number;
      linkStatus?: number | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.kind = kind;
    this.httpStatus = details.httpStatus;
    this.statusCode = details.statusCode;
    this.linkStatus = details.linkStatus;
  }
}

export function kindForHttpStatus(status: number): SwitchBotErrorKind {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "device_not_found";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limited";
  return "unknown";
}

export function kindForStatusCode(code: number, message = ""): SwitchBotErrorKind {
  // SwitchBot uses 190 for many things. Seen with a link that answered 404.
  if (code === 190 && message.includes("prepare original image failed")) return "bad_picture";
  if (code === 401) return "unauthorized";
  if (code === 402) return "upload_limit";
  if (code === 152) return "device_not_found";
  if (code === 151 || code === 160) return "unsupported";
  if (code === 161 || code === 171) return "device_offline";
  return "unknown";
}

/** What a link answered, from SwitchBot's words about a picture that it couldn't open. */
export function linkStatusIn(message: string): number | undefined {
  const status = /failed.*status (\d{3})/.exec(message)?.[1];
  return status === undefined ? undefined : Number(status);
}
