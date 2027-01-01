import { expect, it } from "vitest";
import { network, tooManyTries } from "../src/guesses.ts";

const RANDOM = "abcd-efgh-jkmn-pqrs-tuvw";
const OWN = "something long I made up";

const mayGuess = async (...args: Parameters<typeof tooManyTries>) =>
  (await tooManyTries(...args)) === null;

/** Counts the way the relay does, within one moment. */
function counter() {
  const tries = new Map<string, number>();
  return (name: string, max: number) => {
    const count = tries.get(name) ?? 0;
    if (count >= max) return false;
    tries.set(name, count + 1);
    return true;
  };
}

it("counts a whole IPv6 network as one, however its addresses are written", () => {
  for (const address of ["2001:db8:0:7::1", "2001:DB8:0:7:ffff::", "2001:0db8:0000:0007:1:2:3:4"]) {
    expect(network(address)).toBe("2001:db8:0:7::/64");
  }
  expect(network("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(network("::1")).toBe("0:0:0:0::/64");
  expect(network("2001:db8:0:8::1")).not.toBe(network("2001:db8:0:7::1"));
  expect(network("::ffff:198.51.100.9")).toBe("198.51.100.9");
  expect(network("198.51.100.9")).toBe("198.51.100.9");
  expect(network("unknown")).toBe("unknown");
});

it("gives one network ten tries, whatever the passphrase", async () => {
  for (const passphrase of [RANDOM, OWN]) {
    const allow = counter();
    for (let count = 0; count < 10; count++) {
      expect(await mayGuess(allow, `2001:db8::${count}`, passphrase)).toBe(true);
    }
    expect(await mayGuess(allow, "2001:db8::ffff", passphrase)).toBe(false);
    expect(await mayGuess(allow, "198.51.100.1", passphrase)).toBe(true);
  }
});

it("has one more limit for a passphrase that the owner made up", async () => {
  const allowed = async (passphrase: string) => {
    const allow = counter();
    let count = 0;
    for (let who = 0; who < 600; who++) {
      if (await mayGuess(allow, `10.0.${who >> 8}.${who & 255}`, passphrase)) count++;
    }
    return count;
  };
  expect(await allowed(RANDOM)).toBe(600);
  expect(await allowed(OWN)).toBe(500);
  expect(await allowed("blue-fish-swim-deep-lake")).toBe(500);
});

it("limits the tries of one address for the day too", async () => {
  const allow = counter();
  let count = 0;
  for (let quarter = 0; quarter < 96; quarter++) {
    const fresh = (name: string, max: number) => name === "passphrase:10.0.0.1" || allow(name, max);
    if (await mayGuess(fresh, "10.0.0.1", OWN)) count++;
  }
  expect(count).toBe(30);
});
