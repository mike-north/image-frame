import { BackendError, type Image } from "./backends/backend.ts";

const MAX_REDIRECTS = 3;
const MAX_MS = 30_000;
/** A multiple of 3, so that each part's base64 can stand beside the next. */
const PART_BYTES = 3 * 8192;

export interface OpenedLink {
  status: number;
  /** Where it forwards to. */
  location: string | null;
  /** In bytes, if the server says so. */
  length: number | null;
  body: AsyncIterable<Uint8Array>;
  /** Ends the connection. It may be called twice. */
  close(): void;
}

/**
 * A host's way to open one https link. Its part of the guard can't be shared: it must refuse every address
 * that isn't on the public internet, and check the one that it really reaches. It follows no redirect,
 * and sends nothing that tells who asks.
 */
export type OpenLink = (url: URL, signal: AbortSignal) => Promise<OpenedLink>;

/**
 * Gets the file behind a link, for a maker that takes files alone. The link may come from anyone who may
 * send pictures, so it must not become a way into the home: nothing of what was found there is told, and
 * every reason why a connection failed looks the same.
 */
export async function download(
  link: string,
  open: OpenLink,
  { maxBytes, maxMs = MAX_MS }: { maxBytes: number; maxMs?: number },
): Promise<Image> {
  const signal = AbortSignal.timeout(maxMs);
  let url = checked(link);
  for (let redirects = 0; ; redirects++) {
    const opened = await inTime(open(url, signal), signal).catch(cantOpen);
    try {
      const { status, location } = opened;
      if ([301, 302, 303, 307, 308].includes(status) && location !== null) {
        if (redirects === MAX_REDIRECTS) throw bad("The link was forwarded too many times.");
        url = checked(location, url);
        continue;
      }
      if (status >= 500 || status === 429) throw unreachable(answered(status));
      if (status !== 200) throw bad(answered(status));
      return { kind: "base64", value: await read(opened, maxBytes, signal) };
    } finally {
      opened.close();
    }
  }
}

/** Nothing may wait longer, whatever a host does with the signal, because other frames wait too. */
function inTime<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    work.then(resolve, reject);
  });
}

const bad = (message: string) => new BackendError("permanent", message, { reason: "bad_picture" });

const unreachable = (message: string, cause?: unknown) =>
  new BackendError("retry", message, { reason: "link_unreachable", cause });

const answered = (status: number) =>
  `The picture's link answered HTTP ${status}. It must still work when the picture is sent.`;

/** It may pass, such as when the internet is down for a moment. */
function cantOpen(cause: unknown): never {
  throw unreachable(
    "The picture's link couldn't be opened. It must lead to a public address on the internet.",
    cause,
  );
}

function checked(link: string, base?: URL): URL {
  const url = URL.parse(link, base?.href);
  if (url?.protocol !== "https:") throw bad("The picture's link must start with https.");
  if (url.port !== "") throw bad("The picture's link must not name a port.");
  // Some hosts would send these along as a password.
  if (url.username !== "" || url.password !== "") {
    throw bad("The picture's link must not hold a name or password.");
  }
  return url;
}

async function read(
  { length, body }: OpenedLink,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const tooLarge = new BackendError(
    "permanent",
    `The picture behind the link is larger than ${maxBytes} bytes.`,
    { reason: "file_too_large" },
  );
  if (length !== null && length > maxBytes) throw tooLarge;
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of body) {
      size += part.length;
      if (size > maxBytes) throw tooLarge;
      parts.push(part);
    }
    // Where the server doesn't say the size, a connection that was ended for lack of time looks like the
    // end of the file.
    signal.throwIfAborted();
  } catch (error) {
    if (error === tooLarge) throw error;
    cantOpen(error);
  }
  const file = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  const text = base64(file);
  // What every JPEG and every PNG starts with.
  if (!text.startsWith("/9j/") && !text.startsWith("iVBORw0KGgo")) {
    throw bad("There is no JPEG or PNG file behind the link. The relay never converts one.");
  }
  return text;
}

function base64(file: Uint8Array): string {
  let text = "";
  for (let at = 0; at < file.length; at += PART_BYTES) {
    text += btoa(String.fromCharCode(...file.subarray(at, at + PART_BYTES)));
  }
  return text;
}
