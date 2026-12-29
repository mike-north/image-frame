import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Relay } from "./relay.ts";

export interface Env {
  RELAY: DurableObjectNamespace<Relay>;
  OAUTH_KV: KVNamespace;
  /** Made up by the owner when deploying. */
  OWNER_PASSPHRASE?: string;
  /** "true" uses made-up frames instead of real ones, to try the relay on your own computer. */
  DEMO_FRAMES?: string;
}

/** What requests outside the OAuth library's own pages get. */
export type EnvWithOAuth = Env & { OAUTH_PROVIDER: OAuthHelpers };
