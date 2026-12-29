/** The few calls to Cloudflare that an install needs, made with the access the person just gave. */

const API = "https://api.cloudflare.com/client/v4";
const OAUTH = "https://dash.cloudflare.com/oauth2";
/** Edit Workers, edit KV, and see which account was chosen. */
const SCOPES = ["account-settings.read", "workers-scripts.write", "workers-kv-storage.write"];

/** Its message is shown to the person, so it never holds a token. */
export class CloudflareError extends Error {
  override readonly name = "CloudflareError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function signInUrl(
  clientId: string,
  redirectUri: string,
  state: string,
  challenge: string,
): string {
  return `${OAUTH}/auth?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPES.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })}`;
}

export async function exchangeCode(
  clientId: string,
  redirectUri: string,
  code: string,
  verifier: string,
): Promise<string> {
  const response = await fetch(`${OAUTH}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }),
  });
  const body: { access_token?: unknown } = response.ok ? await response.json() : {};
  if (typeof body.access_token !== "string") {
    throw new CloudflareError(response.status, "Cloudflare did not finish the sign-in.");
  }
  return body.access_token;
}

/** Gives the access back. True if Cloudflare confirmed it. */
export async function revoke(clientId: string, token: string): Promise<boolean> {
  const response = await fetch(`${OAUTH}/revoke`, {
    method: "POST",
    body: new URLSearchParams({ client_id: clientId, token }),
  }).catch(() => null);
  return response?.ok ?? false;
}

export type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export function api(token: string): Call {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    const isForm = body instanceof FormData;
    if (body !== undefined && !isForm) headers.set("Content-Type", "application/json");
    const response = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body === undefined ? null : isForm ? body : JSON.stringify(body),
    });
    const answer = await response
      .json<{ success?: boolean; result?: T; errors?: { message?: string }[] }>()
      .catch(() => null);
    if (!response.ok || !answer?.success) {
      const reason = answer?.errors?.[0]?.message ?? `HTTP ${response.status}`;
      throw new CloudflareError(response.status, `Cloudflare answered: ${reason}`);
    }
    return answer.result as T;
  };
}
