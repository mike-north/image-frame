import { type Call, CloudflareError } from "./cloudflare.ts";

/** The same name as in the relay's wrangler.jsonc, so that each way of installing finds the other's. */
export const SCRIPT = "image-frame-relay";
const KV_TITLE = `${SCRIPT}-OAUTH_KV`;
const MODULE = "index.js";

export interface Installed {
  origin: string;
  /** Null when a relay was already there and only its code was replaced. */
  passphrase: string | null;
}

interface Binding {
  type: string;
  name: string;
  class_name?: string;
}

/** Puts the relay into the account, or brings the one that is there up to date. */
export async function install(call: Call, accountId: string, code: string): Promise<Installed> {
  const workers = `/accounts/${accountId}/workers`;
  const script = `${workers}/scripts/${SCRIPT}`;
  const existing = await orNull(call<{ bindings?: Binding[] }>("GET", `${script}/settings`));
  if (existing && !isRelay(existing.bindings ?? [])) {
    throw new CloudflareError(
      409,
      `This account already has something else called ${SCRIPT}, so nothing was changed.`,
    );
  }
  const subdomain = await workersSubdomain(call, workers);
  const passphrase = existing ? null : newPassphrase();
  const metadata = {
    main_module: MODULE,
    // Otherwise the old relay keeps running next to the new for up to five minutes.
    code_update_strategy: { mode: "immediate" },
    compatibility_date: "2026-12-01",
    compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
    observability: { enabled: true },
    ...(existing
      ? {
          // Storage, sign-ins and the passphrase stay as they are.
          bindings: [
            { type: "inherit", name: "RELAY" },
            { type: "inherit", name: "OAUTH_KV" },
            { type: "inherit", name: "OWNER_PASSPHRASE" },
          ],
        }
      : {
          bindings: [
            { type: "durable_object_namespace", name: "RELAY", class_name: "Relay" },
            {
              type: "kv_namespace",
              name: "OAUTH_KV",
              namespace_id: await kvNamespace(call, accountId),
            },
            { type: "secret_text", name: "OWNER_PASSPHRASE", text: passphrase },
          ],
          migrations: { new_tag: "v1", new_sqlite_classes: ["Relay"] },
        }),
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append(MODULE, new Blob([code], { type: "application/javascript+module" }), MODULE);
  await call("PUT", script, form);
  await call("POST", `${script}/subdomain`, { enabled: true, previews_enabled: false });
  return { origin: `https://${SCRIPT}.${subdomain}.workers.dev`, passphrase };
}

const isRelay = (bindings: Binding[]): boolean =>
  bindings.some(({ name, class_name }) => name === "RELAY" && class_name === "Relay");

async function orNull<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof CloudflareError && error.status === 404) return null;
    throw error;
  }
}

/** A new account has no address for its Workers yet, so it gets a made-up one. */
async function workersSubdomain(call: Call, workers: string): Promise<string> {
  const known = await orNull(call<{ subdomain?: string } | null>("GET", `${workers}/subdomain`));
  if (known?.subdomain) return known.subdomain;
  const subdomain = `frames-${letters(8)}`;
  await call("PUT", `${workers}/subdomain`, { subdomain });
  return subdomain;
}

/** Uses the one that an install which stopped halfway left behind. */
async function kvNamespace(call: Call, accountId: string): Promise<string> {
  const path = `/accounts/${accountId}/storage/kv/namespaces`;
  const all = await call<{ id: string; title: string }[]>("GET", `${path}?per_page=1000`);
  const known = all.find(({ title }) => title === KV_TITLE);
  return known?.id ?? (await call<{ id: string }>("POST", path, { title: KV_TITLE })).id;
}

/** 100 random bits, without letters that look alike, in groups that are easy to copy by hand. */
const newPassphrase = (): string => Array.from({ length: 5 }, () => letters(4)).join("-");

function letters(count: number): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(count))]
    .map((byte) => alphabet[byte % alphabet.length])
    .join("");
}
