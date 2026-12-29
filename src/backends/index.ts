import type { Env } from "../env.ts";
import type { Backend } from "./backend.ts";
import { FakeSwitchBot } from "./switchbot/fake.ts";
import { switchbot } from "./switchbot/index.ts";

/** Every maker the relay can talk to. Add an adapter here. */
export function createBackends(env: Pick<Env, "DEMO_FRAMES">): Map<string, Backend> {
  const backends = [env.DEMO_FRAMES === "true" ? demoFrames() : switchbot()];
  return new Map(backends.map((backend) => [backend.id, backend]));
}

/** Made-up frames that touch nothing. Set them up with "fake-token" and "fake-secret". */
function demoFrames(): Backend {
  const fake = new FakeSwitchBot(
    ["Hall", "Stairs"].map((name, index) => ({
      deviceId: `demo-${index}`,
      name,
      imageUrl: `https://images.invalid/before-${index}.jpg`,
    })),
  );
  return switchbot({ fetch: fake.fetch });
}
