import type { Reach } from "../fence.ts";

/**
 * What the relay needs from a maker's API. ADAPTERS.md says how it must behave. The same credentials may also open doors, so an adapter
 * offers these few actions, and only for devices that display art.
 */
export interface Backend {
  /** Stays the same forever: it is stored with every frame. */
  readonly id: string;
  readonly title: string;
  /** What the setup page asks for. */
  readonly fields: readonly CredentialField[];
  /** Where to find those, one step per line. */
  readonly help: readonly string[];
  /** Why the maker may refuse the credentials, and what the owner can do, before connecting again. */
  readonly whenRefused?: string;
  /** Whether the same credentials open all frames, so that one answer shows that they work for all. */
  readonly oneKeyForAll?: boolean;
  readonly traits: FrameTraits;
  /** What the maker takes: links that it opens itself, files, or both. */
  readonly takes: readonly Image["kind"][];
  /** The fields of the maker's request that hold the picture, so nothing extra may use them. */
  readonly pictureFields: readonly string[];
  /**
   * Why a command isn't passed on, for people. Null if it is. Where a device does nothing but display
   * art, let through every command, also ones that don't exist yet, but none that deletes. Where it
   * does more, as a TV does, let through only a list.
   */
  refusal(command: string): string | null;
  /** Every call it may make. The relay stops all others. */
  readonly reach: Reach;
  /**
   * Opens the credentials for each call, just before signing it, and never keeps them. Uses only the
   * `fetch` it is given, which lets nothing through that isn't within `reach`.
   */
  connect(credentials: OpenCredentials, fetch: typeof globalThis.fetch): Connection;
}

export interface CredentialField {
  name: string;
  label: string;
  /** True if anyone may see it, such as an address. The setup page then shows what is typed. */
  isVisible?: boolean;
}

export type Credentials = Readonly<Record<string, string>>;
export type OpenCredentials = () => Promise<Credentials>;

export interface Connection {
  /**
   * Only for frames that ask their owner whether to let the relay in. Called before `listFrames` while the
   * owner fills in the setup page, and at no other time. Rejects with a BackendError.
   */
  pair?(): Promise<void>;
  /** Only picture frames, whatever else the account holds. Rejects with a BackendError. */
  listFrames(): Promise<Device[]>;
  /** Rejects with a BackendError. */
  status(deviceId: string): Promise<DeviceStatus>;
  /**
   * Resolving means accepted, not shown. Rejects with a BackendError. `extra` goes into the maker's
   * request beside the picture, untouched, whether or not the adapter knows its fields.
   */
  send(deviceId: string, image: Image, extra: MakerFields): Promise<void>;
  /** Passes a command on, and gives the maker's answer without device ids. Rejects as `send` does. */
  command(deviceId: string, command: string, parameter: unknown): Promise<MakerFields>;
}

/** Fields as the maker names them. The relay doesn't need to know them. */
export type MakerFields = Readonly<Record<string, unknown>>;

/**
 * A picture as its sender gave it: a link for the maker to open, or a file as base64, which may start with
 * "data:image/jpeg;base64," or the same for PNG.
 */
export interface Image {
  kind: "url" | "base64";
  value: string;
}

export interface Device {
  device_id: string;
  name: string;
  model: string;
  /** Left out when the maker's API doesn't say. */
  room?: string;
  /** Everything else that the maker's list says about it, without device ids. */
  extra: MakerFields;
}

export interface DeviceStatus {
  /** Whether a picture that is sent now would be taken. Null if the maker doesn't say. */
  online: boolean | null;
  /** 0 to 100. */
  battery: number | null;
  firmware: string | null;
  /**
   * Changes when, and only when, the picture that the maker reports changes. Null if the maker doesn't
   * say. It stays inside the relay.
   */
  image_key: string | null;
  /** The maker's own link to that picture. */
  image_url: string | null;
  /** Everything else that the maker reports, without device ids. */
  extra: MakerFields;
}

/** Limits and waits, so that nothing else has to know which frames these are. */
export interface FrameTraits {
  /** The largest file it takes as base64, counted before the encoding. */
  maxFileBytes: number;
  /** The most calls to the maker in any 24 hours, over all frames together. */
  callsPerDay: number;
  /** How long drawing a picture takes, roughly. */
  drawMs: number;
  /** Rest a frame needs after a change before the next one. */
  restMs: number;
  /** How long to wait for the status to change before sending once more, and then giving up. */
  confirmMs: number;
  /** A status that changes sooner than this may mean that the frame is stuck. */
  suspiciouslyFastMs: number;
  /** How long the link to the current picture works. */
  imageUrlMs: number;
  /** Whether such a frame is often offline in daily use, as a TV is, so that it is no reason to worry. */
  offlineIsNormal: boolean;
}

export type BackendFailure =
  /** Worth trying the same again later: offline or rate limited. */
  | "retry"
  /** Trying again won't help. */
  | "permanent"
  /** The answer was lost, so it may or may not have been done. */
  | "unknown";

/** What went wrong, for programs, and the failure that it always goes with. The same for every maker. */
export const BACKEND_REASONS = {
  /** The frame can't take a picture now. */
  offline: "retry",
  rate_limited: "retry",
  /** The picture's link can't be opened right now. */
  link_unreachable: "retry",
  /** No answer came, or none that says whether it was done. */
  no_answer: "unknown",
  /** The picture can't be opened or read. */
  bad_picture: "permanent",
  file_too_large: "permanent",
  /** The frame has no room for more pictures. */
  frame_full: "permanent",
  not_authorized: "permanent",
  /** The maker doesn't know this frame. */
  frame_unknown: "permanent",
  /** The maker said no for any other reason. */
  refused: "permanent",
} as const satisfies Record<string, BackendFailure>;
export type BackendReason = keyof typeof BACKEND_REASONS;

/** Its message is shown to people, so it never holds credentials or device ids. */
export class BackendError extends Error {
  override readonly name = "BackendError";
  readonly failure: BackendFailure;
  /** Null if the adapter didn't say. */
  readonly reason: BackendReason | null;
  constructor(
    failure: BackendFailure,
    message: string,
    options: ErrorOptions & { reason?: BackendReason } = {},
  ) {
    const { reason, ...rest } = options;
    super(message, rest);
    this.failure = failure;
    this.reason = reason ?? null;
  }
}

/** Undoes the encoding of a link, and leaves everything else as it is. */
export const decoded = (text: string): string =>
  text.replace(/%([0-9a-f]{2})/gi, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );

/** Whether a text holds a secret, however that is written, also encoded as in a link. */
function holds(text: string, secret: string): boolean {
  const plain = (from: string) => from.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const wanted = plain(secret);
  return wanted !== "" && [text, decoded(text)].some((each) => plain(each).includes(wanted));
}

/**
 * A maker's own words, for a message to people. Left out altogether if they hold one of the secrets, a
 * credential or a device id, however it is written. It can't know the ids of other devices.
 */
export function withoutSecrets(text: string, secrets: readonly string[]): string {
  return secrets.some((secret) => holds(text, secret)) ? "" : text;
}

/**
 * What the maker says beyond the fields the adapter reads. Device ids are taken out at any depth: a
 * field named like one, and any text that holds the id of this device, however it is written, or in
 * which the adapter recognises one.
 */
export function extraFields(
  answer: MakerFields,
  read: readonly string[],
  deviceId: string,
  holdsAnId: (text: string) => boolean = () => false,
): MakerFields {
  const isPrivate = (text: string) => holds(text, deviceId) || holdsAnId(text);
  const rest = Object.entries(answer).filter(([name]) => !read.includes(name));
  return JSON.parse(JSON.stringify(Object.fromEntries(rest)), (name, value) =>
    /device_?ids?$/i.test(name) ||
    isPrivate(name) ||
    (typeof value === "string" && isPrivate(value))
      ? undefined
      : value,
  );
}
