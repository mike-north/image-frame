/** Seals like the setup page's script does, written separately so that the two check the format. */
export async function sealFor(relayKey: string, backend: string, text: string): Promise<string> {
  const encoder = new TextEncoder();
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const relayPoint = Buffer.from(relayKey, "base64url");
  const pair = (await crypto.subtle.generateKey(curve, true, ["deriveBits"])) as CryptoKeyPair;
  const point = Buffer.from((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const theirs = await crypto.subtle.importKey("raw", relayPoint, curve, false, []);
  const algorithm = { name: "ECDH", public: theirs } as unknown as Parameters<
    typeof crypto.subtle.deriveBits
  >[0];
  const bits = await crypto.subtle.deriveBits(algorithm, pair.privateKey, 256);
  const raw = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: Buffer.concat([point, relayPoint]),
      info: encoder.encode("image-frame-relay credentials v1"),
    },
    await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveBits"]),
    256,
  );
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(backend) },
    key,
    encoder.encode(text),
  );
  return Buffer.concat([point, iv, Buffer.from(sealed)]).toString("base64url");
}
