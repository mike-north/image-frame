export interface SwitchBotCredentials {
  token: string;
  secret: string;
}

const encoder = new TextEncoder();

/** Headers for a SwitchBot v1.1 request: HMAC-SHA256 over token + time + nonce, in base64. */
export async function signedHeaders(
  { token, secret }: SwitchBotCredentials,
  t: number,
  nonce: string,
): Promise<Record<string, string>> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${token}${t}${nonce}`));
  return {
    Authorization: token,
    sign: btoa(String.fromCharCode(...new Uint8Array(mac))),
    t: String(t),
    nonce,
  };
}
