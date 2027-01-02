import type { Image, MakerFields } from "./backends/backend.ts";
import { RelayError } from "./errors.ts";

const MAX_LINK_LENGTH = 4000;
/** The most characters of the sender's own fields that go into one request to a maker. */
export const MAX_EXTRA_LENGTH = 100_000;
/** How deep lists and objects may stand in each other there. Node can't write much deeper ones as JSON. */
const MAX_DEPTH = 1000;
const DATA_START = /^data:image\/(jpeg|png);base64,/;

export interface Picture {
  image: Image;
  /**
   * The SHA-256 fingerprint of the text that was given: the link, or the base64. It says what the
   * sender handed over, not what the picture looks like. Nothing is decoded or tidied first.
   */
  etag: string;
  /** Fields for the maker's request beside the picture, as JSON, and their fingerprint. */
  extra: { json: string; etag: string } | null;
}

/**
 * Takes a picture as it is. A link isn't opened, because what is behind it is the sender's
 * business, and base64 isn't decoded. Only what can never work is refused.
 */
export async function takePicture(
  given: {
    image_url?: string | undefined;
    image_base64?: string | undefined;
    maker_fields?: MakerFields | undefined;
  },
  maxBytes: number,
  pictureFields: readonly string[],
): Promise<Picture> {
  const { image_url: url, image_base64: base64, maker_fields } = given;
  const extra = await takeExtra(maker_fields, pictureFields);
  if (url !== undefined && base64 === undefined) {
    checkLink(url);
    return { image: { kind: "url", value: url }, etag: await sha256Hex(url), extra };
  }
  if (base64 !== undefined && url === undefined) {
    checkBase64(base64, maxBytes);
    return { image: { kind: "base64", value: base64 }, etag: await sha256Hex(base64), extra };
  }
  throw new RelayError(
    "invalid_input",
    "Give either image_url or image_base64.",
    "Use image_url if the picture is on the web.",
  );
}

async function takeExtra(
  fields: MakerFields | undefined,
  pictureFields: readonly string[],
): Promise<Picture["extra"]> {
  if (!fields || Object.keys(fields).length === 0) return null;
  const taken = pictureFields.filter((name) => name in fields);
  if (taken.length > 0) {
    throw new RelayError(
      "invalid_input",
      `maker_fields can't hold the picture itself (${taken.join(", ")}).`,
      "Give the picture as image_url or image_base64.",
    );
  }
  mustNotBeDeep("maker_fields", fields);
  const json = JSON.stringify(fields);
  if (json.length > MAX_EXTRA_LENGTH) {
    throw new RelayError(
      "invalid_input",
      `maker_fields has ${json.length} characters. At most ${MAX_EXTRA_LENGTH} are passed on.`,
      "Send less in it.",
    );
  }
  return { json, etag: await sha256Hex(json) };
}

/** Refuses what can't be written as JSON again, although it arrived as JSON. */
export function mustNotBeDeep(name: string, value: unknown): void {
  let level = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_DEPTH) {
      throw new RelayError(
        "invalid_input",
        `${name} has more than ${MAX_DEPTH} lists or objects inside each other.`,
        "Send something simpler.",
      );
    }
    level = level.flatMap((each) =>
      typeof each === "object" && each !== null ? Object.values(each) : [],
    );
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function checkLink(link: string): void {
  const url = URL.canParse(link) ? new URL(link) : null;
  if (url?.protocol === "https:" && link.length <= MAX_LINK_LENGTH) return;
  throw new RelayError(
    "invalid_input",
    `image_url must be an https link of at most ${MAX_LINK_LENGTH} characters.`,
    "Use a direct link to a finished JPEG or PNG that opens without signing in.",
  );
}

function checkBase64(text: string, maxBytes: number): void {
  const data = text.replace(DATA_START, "");
  // What every JPEG and every PNG starts with, in base64.
  if (!data.startsWith("/9j/") && !data.startsWith("iVBORw0KGgo")) {
    throw new RelayError(
      "invalid_input",
      "image_base64 is not the base64 of a JPEG or PNG file.",
      "Send a finished JPEG or PNG. The relay never converts one.",
    );
  }
  const size = Math.floor((data.length * 3) / 4);
  if (size > maxBytes + 2) {
    throw new RelayError(
      "file_too_large",
      `The file has about ${size} bytes. This frame takes at most ${maxBytes}.`,
      "Send a smaller file. The relay never shrinks one.",
    );
  }
}
