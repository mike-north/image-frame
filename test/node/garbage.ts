import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

setFlagsFromString("--expose-gc");
const clearAway = runInNewContext("gc") as () => void;

/** How much memory is really in use, in bytes. */
export function memoryInUse(): number {
  clearAway();
  return process.memoryUsage().heapUsed;
}
