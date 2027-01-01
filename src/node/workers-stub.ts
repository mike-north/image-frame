/**
 * Takes the place of `cloudflare:workers` when the relay is built for Node. The OAuth library only
 * asks whether a handler is one of these, and ours never are.
 */
export class WorkerEntrypoint {}

// That library warns when it starts that a setting for Cloudflare is missing. It isn't missing here:
// see `fetchIsPublicOnly`. The owner would only wonder what to do about it.
const { warn } = console;
console.warn = (...given: unknown[]) => {
  if (!String(given[0]).startsWith("CIMD (Client ID Metadata Document) is disabled"))
    warn(...given);
};
