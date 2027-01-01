/**
 * Seals the maker's credentials in the owner's browser, so that they travel and are stored as
 * something only this relay can open. Each relay has its own key pair: the browser gets the public
 * half, and the private half never leaves the relay.
 *
 * A sealed text is base64url of: a one-time P-256 public key (65 bytes), an IV (12 bytes), and the
 * AES-256-GCM ciphertext. The AES key comes from ECDH and HKDF-SHA256, with both public keys as the
 * salt. The id of the backend is authenticated too, so it can't be opened for another one.
 */

const INFO = "image-frame-relay credentials v1";
const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const POINT_BYTES = 65;
const IV_BYTES = 12;
const encoder = new TextEncoder();

export interface KeyPair {
  /** Raw point in base64url. Safe to show to anyone. */
  publicKey: string;
  /** JWK as JSON. Never leaves the relay. */
  privateKey: string;
}

export async function createKeyPair(): Promise<KeyPair> {
  const pair = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  const [raw, jwk] = await Promise.all([
    crypto.subtle.exportKey("raw", pair.publicKey) as Promise<ArrayBuffer>,
    crypto.subtle.exportKey("jwk", pair.privateKey),
  ]);
  return { publicKey: toBase64Url(new Uint8Array(raw)), privateKey: JSON.stringify(jwk) };
}

/** Rejects if the text was sealed for another relay or backend, or was changed. */
export async function open(keys: KeyPair, backend: string, sealed: string): Promise<string> {
  const bytes = fromBase64Url(sealed);
  const oneTime = bytes.slice(0, POINT_BYTES);
  const ours = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(keys.privateKey) as JsonWebKey,
    CURVE,
    false,
    ["deriveBits"],
  );
  const key = await sharedKey(ours, oneTime, [...oneTime, ...fromBase64Url(keys.publicKey)]);
  const text = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes.slice(POINT_BYTES, POINT_BYTES + IV_BYTES),
      additionalData: encoder.encode(backend),
    },
    key,
    bytes.slice(POINT_BYTES + IV_BYTES),
  );
  return new TextDecoder().decode(text);
}

/** Seals what a maker gives out only after the setup, in the same way as the browser does. */
export async function seal(publicKey: string, backend: string, text: string): Promise<string> {
  const pair = (await crypto.subtle.generateKey(CURVE, false, ["deriveBits"])) as CryptoKeyPair;
  const oneTime = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const theirs = fromBase64Url(publicKey);
  const key = await sharedKey(pair.privateKey, theirs, [...oneTime, ...theirs]);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(backend) },
    key,
    encoder.encode(text),
  );
  return toBase64Url(new Uint8Array([...oneTime, ...iv, ...new Uint8Array(sealed)]));
}

async function sharedKey(
  ours: CryptoKey,
  theirPoint: Uint8Array<ArrayBuffer>,
  salt: number[],
): Promise<CryptoKey> {
  const theirs = await crypto.subtle.importKey("raw", theirPoint, CURVE, false, []);
  // Cloudflare's types call the field "$public", but every runtime follows the standard.
  const algorithm = { name: "ECDH", public: theirs } as unknown as Parameters<
    typeof crypto.subtle.deriveBits
  >[0];
  const shared = await crypto.subtle.importKey(
    "raw",
    await crypto.subtle.deriveBits(algorithm, ours, 256),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(salt),
      info: encoder.encode(INFO),
    },
    shared,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * The setup page's script. The inputs have no name, so a browser never sends them by itself. What
 * is sent is the sealed text.
 */
export const SEAL_SCRIPT = `"use strict";
const encoder = new TextEncoder();
const toBase64Url = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function seal(relayKey, backend, text) {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const relayPoint = fromBase64Url(relayKey);
  const theirs = await crypto.subtle.importKey("raw", relayPoint, curve, false, []);
  const pair = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, pair.privateKey, 256);
  const shared = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array([...point, ...relayPoint]),
      info: encoder.encode("${INFO}"),
    },
    shared,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(${IV_BYTES}));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(backend) },
    key,
    encoder.encode(text),
  );
  return toBase64Url(new Uint8Array([...point, ...iv, ...new Uint8Array(sealed)]));
}

for (const form of document.querySelectorAll("form[data-key]")) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    // A disabled button would lose the focus.
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    const say = (role, text) => {
      form.querySelector("[role=" + role + "]").textContent = text;
    };
    say("alert", "");
    say("status", "Connecting. This can take a moment…");
    try {
      const values = {};
      for (const input of form.querySelectorAll("input[data-field]")) {
        values[input.dataset.field] = input.value.trim();
      }
      form.elements.sealed.value = await seal(
        form.dataset.key,
        form.elements.backend.value,
        JSON.stringify(values),
      );
      form.submit();
    } catch {
      button.removeAttribute("aria-disabled");
      say("status", "");
      say(
        "alert",
        "This browser couldn't seal the values, so nothing was sent. Try another browser.",
      );
    }
  });
  form.querySelector("button").disabled = false;
}
`;

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );
}
