import type { Env } from "../env.ts";
import type { Backend } from "./backend.ts";
import { FakeSwitchBot } from "./switchbot/fake.ts";
import { switchbot } from "./switchbot/index.ts";

/** Every maker the relay can talk to. Add an adapter here. */
export function createBackends(): Map<string, Backend> {
  return new Map([switchbot()].map((backend) => [backend.id, backend]));
}

/** The way to the makers, or to made-up frames. */
export function createFetch(env: Pick<Env, "DEMO_FRAMES">): typeof fetch {
  return env.DEMO_FRAMES === "true" ? demoFrames() : (input, init) => fetch(input, init);
}

/** Made-up frames that touch nothing. Set them up with "fake-token" and "fake-secret". */
function demoFrames(): typeof fetch {
  const fake = new FakeSwitchBot(
    ["Hall", "Stairs"].map((name, index) => ({
      deviceId: `demo-${index}`,
      name,
      imageUrl: `https://images.invalid/before-${index}.jpg`,
    })),
  );
  return fake.fetch;
}
