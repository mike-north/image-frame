import { env as workerEnv } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { answer, type Providers, type RelayCalls } from "./front.ts";
import { isPrivateAddress } from "./private-address.ts";

// Cloudflare knows the object by this name, in every copy that was ever installed.
export { RelayObject as Relay } from "./cloudflare.ts";

const relayOf = (env: Env): RelayCalls => env.RELAY.get(env.RELAY.idFromName("relay"));

const providers: Providers = new Map();

export default {
  fetch: (request, env, ctx) =>
    answer(
      request,
      {
        relay: relayOf(env),
        OAUTH_KV: env.OAUTH_KV,
        OWNER_PASSPHRASE: env.OWNER_PASSPHRASE,
        passphraseIsIn: "in this Worker's settings on Cloudflare",
        caller: ({ headers }) => headers.get("CF-Connecting-IP") ?? "unknown",
        isPrivate: ({ url }) => isPrivateAddress(new URL(url)),
        hasInstallPage: true,
        lastingRelay: () => relayOf(workerEnv as Env),
        fetchIsPublicOnly: true,
        providers,
      },
      ctx,
    ),
} satisfies ExportedHandler<Env>;
