import { vi } from "vitest";
import { SAMSUNG_REACH, samsung } from "../../src/backends/samsung/index.ts";
import { fenced } from "../../src/fence.ts";
import { SamsungHome, type SamsungOptions } from "../../src/node/samsung/home.ts";
import type { FakeTv } from "./fake-tv.ts";

export const JPEG = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(300_000, 7)]);
export const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(50, 1)]);
export const base64 = (file: Buffer) => ({
  kind: "base64" as const,
  value: file.toString("base64"),
});

export const times = {
  connectMs: 2000,
  answerMs: 150,
  allowMs: 500,
  storeMs: 300,
  beforeTransferMs: 1,
};
export const isAtHome = (address: string) => address === "127.0.0.1";

/** The adapter, the fence and the home side, as a relay puts them together. */
export function connectTo(
  tv: FakeTv,
  options: Partial<SamsungOptions> & { address?: string } = {},
) {
  const kept = new Map<string, string>();
  const secrets = {
    get: async (name: string) => kept.get(name) ?? null,
    set: async (name: string, value: string) => void kept.set(name, value),
  };
  const start = () => {
    const home = new SamsungHome({ secrets, times, ports: tv.ports, isAtHome, ...options });
    const elsewhere = vi.fn(async () => new Response("elsewhere"));
    const open = async () => ({ address: options.address ?? "127.0.0.1" });
    const isFrame = (id: string) => id === tv.id;
    const connection = samsung().connect(
      open,
      fenced(SAMSUNG_REACH, isFrame, home.over(elsewhere)),
    );
    /** As the relay does during the setup. */
    const pair = async () => {
      await connection.pair?.();
      return connection.listFrames();
    };
    return { ...connection, pair, elsewhere, home };
  };
  return { ...start(), kept, restart: start };
}
