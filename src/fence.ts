/**
 * One call that an adapter may make. `path` must match the whole path. A group called `device` in it
 * holds the device's id, and the call only goes out if that device is known to display art.
 */
export interface AllowedCall {
  method: "GET" | "POST";
  path: RegExp;
  /** Whether the body is fine, for a maker whose one address takes every command. */
  body?: (body: Readonly<Record<string, unknown>>) => boolean;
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
export function fenced(
  reach: Reach,
  isFrame: (deviceId: string) => boolean,
  send: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    const allowed =
      typeof input === "string" &&
      reach.calls.some((call) => matches(call, reach.origin, isFrame, input, init ?? {}));
    if (!allowed) throw new OutOfReachError("An adapter asked for a call that isn't on its list.");
    // Following a redirect would carry the credentials to another address.
    return send(input, { ...init, redirect: "manual" });
  };
}

function matches(
  call: AllowedCall,
  origin: string,
  isFrame: (deviceId: string) => boolean,
  address: string,
  init: RequestInit,
): boolean {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url?.origin !== origin || url.search !== "" || init.method !== call.method) return false;
  const path = call.path.exec(url.pathname);
  if (path?.[0] !== url.pathname) return false;
  const device = path.groups?.device;
  if (device !== undefined && !isFrame(decodeURIComponent(device))) return false;
  if (!call.body) return init.body === undefined || init.body === null;
  if (typeof init.body !== "string") return false;
  const body: unknown = JSON.parse(init.body);
  return typeof body === "object" && body !== null && call.body({ ...body });
}
