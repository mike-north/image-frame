import type { RelayObject } from "./cloudflare.ts";

export interface Env {
  RELAY: DurableObjectNamespace<RelayObject>;
  OAUTH_KV: KVNamespace;
  /** Made up by the owner when deploying. */
  OWNER_PASSPHRASE?: string;
  /** "true" uses made-up frames instead of real ones, to try the relay on your own computer. */
  DEMO_FRAMES?: string;
}
