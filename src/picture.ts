import type { Image } from "./backends/backend.ts";
import { RelayError } from "./errors.ts";

const MAX_LINK_LENGTH = 4000;
const DATA_START = /^data:image\/(jpeg|png);base64,/;

export interface Picture {
  image: Image;
  /**
   * The SHA-256 fingerprint of the text that was given: the link, or the base64. It says what the
   * sender handed over, not what the picture looks like. Nothing is decoded or tidied first.
   */
  etag: string;
}

/**
 * Takes a picture as it is. A link isn't opened, because what is behind it is the sender's
 * business, and base64 isn't decoded. Only what can never work is refused.
 */
export async function takePicture(
  given: { image_url?: string | undefined; image_base64?: string | undefined },
  maxBytes: number,
): Promise<Picture> {
  const { image_url: url, image_base64: base64 } = given;
  if (url !== undefined && base64 === undefined) {
    checkLink(url);
    return { image: { kind: "url", value: url }, etag: await sha256Hex(url) };
  }
  if (base64 !== undefined && url === undefined) {
    checkBase64(base64, maxBytes);
    return { image: { kind: "base64", value: base64 }, etag: await sha256Hex(base64) };
  }
  throw new RelayError(
    "invalid_input",
    "Give either image_url or image_base64.",
    "Use image_url if the picture is on the web.",
  );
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
