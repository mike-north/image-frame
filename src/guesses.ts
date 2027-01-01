/** How often someone may try the passphrase. */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The same as the relay's own `allow`. */
type Allow = (name: string, max: number, ms: number) => boolean | Promise<boolean>;

/** What the install page makes up: 100 random bits, which can't be guessed however many try. */
const MADE_UP_BY_US = /^(?:[a-km-np-z2-9]{4}-){4}[a-km-np-z2-9]{4}$/;

/**
 * One address gets ten wrong tries in 15 minutes. That alone is enough for a random passphrase. One that
 * the owner made up may be easier to guess, so for that there are limits for the whole day too.
 * Gives null if this try is fine, or else what to tell the person.
 */
export async function tooManyTries(
  allow: Allow,
  address: string,
  passphrase: string,
): Promise<string | null> {
  const who = network(address);
  if (!(await allow(`passphrase:${who}`, 10, 15 * MINUTE))) {
    return "Too many tries. Wait 15 minutes and try again.";
  }
  if (MADE_UP_BY_US.test(passphrase)) return null;
  // Each address has its own limit for the day. Without a known address, all would share it.
  const ownDay = who === "unknown" || (await allow(`passphrase-day:${who}`, 30, DAY));
  const fine = ownDay && (await allow("passphrase", 500, DAY));
  return fine ? null : "Too many tries for today. Try again tomorrow.";
}

/** One person usually has a whole /64 of IPv6 addresses, so those count as one. */
export function network(address: string): string {
  const text = address.toLowerCase();
  const old = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (old) return old;
  if (!text.includes(":")) return text;
  const [start = "", end] = text.split("::");
  const head = start.split(":").filter(Boolean);
  const tail = end?.split(":").filter(Boolean) ?? [];
  const zeros = Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0");
  const groups = [...head, ...(end === undefined ? [] : zeros), ...tail].slice(0, 4);
  return `${groups.map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
