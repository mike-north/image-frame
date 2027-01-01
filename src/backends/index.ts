import type { Backend } from "./backend.ts";
import { FakeSwitchBot } from "./switchbot/fake.ts";
import { switchbot } from "./switchbot/index.ts";

/** Every maker whose frames can be reached from anywhere. Add an adapter here. */
export function createBackends(): Map<string, Backend> {
  return new Map([switchbot()].map((backend) => [backend.id, backend]));
}

/** The way to the makers, or to made-up frames. */
export function createFetch(demo: boolean): typeof fetch {
  return demo ? demoFrames() : (input, init) => fetch(input, init);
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
