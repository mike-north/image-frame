import type { Connection } from "../src/backends/backend.ts";

/** A call to a maker that hangs until the test ends it. */
export type HeldCall = {
  name: "listFrames" | "status" | "send" | "command";
  deviceId: string | null;
  /** The maker does what it was asked, and answers. */
  answer: () => void;
  /** The call fails, and the maker did nothing. */
  fail: (error: Error) => void;
  /** The maker does what it was asked, but the answer is lost. */
  loseAnswer: (error: Error) => void;
};

/** Makes any connection one whose calls can hang, each for as long as the test wants. */
export function hanging(real: Connection) {
  const held: HeldCall[] = [];
  /** How many calls are under way and don't hang. */
  let running = 0;
  let hangs: (name: HeldCall["name"], deviceId: string | null) => boolean = () => false;

  const call = <T>(name: HeldCall["name"], deviceId: string | null, ask: () => Promise<T>) => {
    const go = async () => {
      running++;
      try {
        return await ask();
      } finally {
        running--;
      }
    };
    if (!hangs(name, deviceId)) return go();
    return new Promise<T>((resolve, reject) => {
      const end = (how: () => void) => {
        const at = held.indexOf(one);
        if (at < 0) throw new Error("This call has ended already.");
        held.splice(at, 1);
        how();
      };
      const one: HeldCall = {
        name,
        deviceId,
        answer: () => end(() => go().then(resolve, reject)),
        fail: (error) => end(() => reject(error)),
        loseAnswer: (error) =>
          end(() => {
            const lost = () => reject(error);
            go().then(lost, lost);
          }),
      };
      held.push(one);
    });
  };

  const connection: Connection = {
    listFrames: () => call("listFrames", null, () => real.listFrames()),
    status: (id) => call("status", id, () => real.status(id)),
    send: (id, image, extra) => call("send", id, () => real.send(id, image, extra)),
    command: (id, command, parameter) =>
      call("command", id, () => real.command(id, command, parameter)),
  };
  if (real.pair) connection.pair = () => real.pair?.() ?? Promise.resolve();

  return {
    connection,
    /** The calls that hang now, the oldest first. */
    held,
    /** Which calls hang from now on. Those that hang already go on until the test ends them. */
    hang: (which: typeof hangs) => {
      hangs = which;
    },
    /** Waits until nothing goes on by itself any more: every call has ended, or hangs. */
    settled: async () => {
      // What follows a call, such as the next one, begins before the next turn.
      do await new Promise((resolve) => setTimeout(resolve, 0));
      while (running > 0);
    },
  };
}
