import { type Call, CloudflareError } from "./cloudflare.ts";

/** The same name as in the relay's wrangler.jsonc, so that each way of installing finds the other's. */
export const SCRIPT = "image-frame-relay";
const KV_TITLE = `${SCRIPT}-OAUTH_KV`;
const MODULE = "index.js";
const BINDINGS = ["RELAY", "OAUTH_KV", "OWNER_PASSPHRASE"];

export interface Installed {
  origin: string;
  /** Null when a relay was already there and kept the one it has. */
  passphrase: string | null;
  /** False when this address is off: its owner wanted that, or Cloudflare failed to turn it on. */
  reachable: boolean;
}

export interface Options {
  /** Gives a relay that is already there a new passphrase, for an owner who lost it. */
  newPassphrase: boolean;
  /** Called before the passphrase is used, so that it isn't lost if the visitor leaves too soon. */
  onPassphrase: (passphrase: string) => void;
}

interface Binding {
  type: string;
  name: string;
  class_name?: string;
}

/** Puts the relay into the account, or brings the one that is there up to date. */
export async function install(
  call: Call,
  accountId: string,
  code: string,
  options: Options,
): Promise<Installed> {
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
  const passphrase = existing && !options.newPassphrase ? null : newPassphrase();
  if (passphrase) options.onPassphrase(passphrase);
  const metadata = {
    main_module: MODULE,
    // Otherwise the old relay keeps running next to the new for up to five minutes.
    code_update_strategy: { mode: "immediate" },
    compatibility_date: "2026-12-01",
    compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
    observability: { enabled: true },
    ...(existing
      ? {
          // Storage, sign-ins and whatever the owner added stay as they are.
          bindings: [
            ...new Set([...BINDINGS, ...(existing.bindings ?? []).map(({ name }) => name)]),
          ].map((name) =>
            passphrase && name === "OWNER_PASSPHRASE"
              ? { type: "secret_text", name, text: passphrase }
              : { type: "inherit", name },
          ),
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
  // The relay is in place by now, so a failure here isn't a failed install. Without a new passphrase
  // it is a plain upgrade, and its owner may have turned the address off.
  const reachable = await (passphrase
    ? call("POST", `${script}/subdomain`, { enabled: true, previews_enabled: false }).then(
        () => true,
        () => false,
      )
    : call<{ enabled?: boolean }>("GET", `${script}/subdomain`).then(
        ({ enabled }) => enabled !== false,
        () => true,
      ));
  return { origin: `https://${SCRIPT}.${subdomain}.workers.dev`, passphrase, reachable };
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

/**
 * Always a new one. One that is there already may hold the sign-ins of a relay that was deleted, and
 * those apps must not get into the new relay.
 */
async function kvNamespace(call: Call, accountId: string): Promise<string> {
  const path = `/accounts/${accountId}/storage/kv/namespaces`;
  const all = await call<{ id: string; title: string }[]>("GET", `${path}?per_page=1000`);
  const taken = all.some(({ title }) => title === KV_TITLE);
  const title = taken ? `${KV_TITLE}-${letters(6)}` : KV_TITLE;
  return (await call<{ id: string }>("POST", path, { title })).id;
}

/** 100 random bits, without letters that look alike, in groups that are easy to copy by hand. */
const newPassphrase = (): string => Array.from({ length: 5 }, () => letters(4)).join("-");

function letters(count: number): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(count))]
    .map((byte) => alphabet[byte % alphabet.length])
    .join("");
}
