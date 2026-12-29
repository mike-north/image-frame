/** One call that an adapter may make. `path` must match the whole path. */
export interface AllowedCall {
  method: "GET" | "POST";
  path: RegExp;
  /** What the body must say, for a maker whose one address takes every command. */
  body?: Readonly<Record<string, string>>;
}

/** Everything that an adapter may ask of its maker. */
export interface Reach {
  origin: string;
  calls: readonly AllowedCall[];
}

export class OutOfReachError extends Error {
  override readonly name = "OutOfReachError";
}

/**
 * The only way out for an adapter. The credentials it holds may also open doors, so a call that isn't
 * on its list is stopped here, even if the adapter asks for it by mistake.
 */
export function fenced(reach: Reach, send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const allowed =
      typeof input === "string" &&
      reach.calls.some((call) => matches(call, reach.origin, input, init ?? {}));
    if (!allowed) throw new OutOfReachError("An adapter asked for a call that isn't on its list.");
    // Following a redirect would carry the credentials to another address.
    return send(input, { ...init, redirect: "manual" });
  };
}

function matches(call: AllowedCall, origin: string, address: string, init: RequestInit): boolean {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url?.origin !== origin || url.search !== "" || init.method !== call.method) return false;
  if (call.path.exec(url.pathname)?.[0] !== url.pathname) return false;
  if (!call.body) return init.body === undefined || init.body === null;
  if (typeof init.body !== "string") return false;
  const body: unknown = JSON.parse(init.body);
  return Object.entries(call.body).every(
    ([name, value]) => (body as Record<string, unknown> | null)?.[name] === value,
  );
}
