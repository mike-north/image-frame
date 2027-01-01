import type { Backend } from "./backend.ts";
import { demo } from "./demo.ts";
import { switchbot } from "./switchbot/index.ts";

/** Every maker whose frames can be reached from anywhere, or only the made-up one. Add an adapter here. */
export function createBackends(isDemo = false): Map<string, Backend> {
  const offered = isDemo ? [demo()] : [switchbot()];
  return new Map(offered.map((backend) => [backend.id, backend]));
}
