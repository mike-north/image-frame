/**
 * Whether the relay may look up which versions are out, and which were stopped. `VERSION_CHECK=off`
 * turns it off. Anything else leaves it on, so that a typing mistake can't turn off the stop.
 */
export function readVersionCheck(env: NodeJS.ProcessEnv): boolean {
  const value = env.VERSION_CHECK?.trim().toLowerCase() ?? "";
  if (value === "off") return false;
  if (value !== "" && value !== "on") {
    console.warn('VERSION_CHECK can only be "on" or "off". It stays on.');
  }
  return true;
}
