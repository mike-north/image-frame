import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Checkup } from "../../src/checkup.ts";
import { RelayError } from "../../src/errors.ts";
import type { CallTool } from "../../src/mcp.ts";
import { FolderInUseError } from "../../src/node/database.ts";
import { dataFolder } from "../../src/node/folder.ts";
import { type OwnRelay, takePart } from "../../src/node/member.ts";
import { GoneError, joinRelay, share } from "../../src/node/share.ts";
import { tempFolder } from "./temp.ts";

/** No test here looks at it. */
const nothing = () => ({}) as Checkup;
const echo: CallTool = async (name, input) => ({ name, input });

async function setting(call: CallTool = echo) {
  const folder = tempFolder();
  await mkdir(folder);
  const sharing = await share(folder, call, nothing);
  onTestFinished(() => sharing.close());
  const file = join(folder, "share.json");
  const meeting = JSON.parse(readFileSync(file, "utf8")) as { address: string; secret: string };
  return { folder, sharing, file, meeting };
}

/** Everything the relay says to someone who sends this. Resolves when the relay hangs up. */
const answersTo = (address: string, ...texts: string[]) =>
  new Promise<string>((resolve) => {
    let heard = "";
    const socket = connect(address);
    socket.on("data", (part) => {
      heard += part;
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve(heard));
    for (const text of texts) socket.write(text);
  });

it("passes calls, answers and errors on", async () => {
  const { folder } = await setting(async (name, input) => {
    if (name === "cancel_task")
      throw new RelayError("task_not_found", "No such task.", "Look again.");
    return { name, input };
  });
  const shared = await joinRelay(folder);
  const input = { image_base64: "x".repeat(1_100_000) };
  expect(await shared.call("send_picture", input)).toEqual({ name: "send_picture", input });
  await expect(shared.call("cancel_task", {})).rejects.toMatchObject({
    code: "task_not_found",
    message: "No such task.",
    nextStep: "Look again.",
  });
  shared.close();
});

it("says so when the relay goes away before it answers", async () => {
  const { folder, sharing } = await setting(() => new Promise(() => {}));
  const shared = await joinRelay(folder);
  const call = shared.call("list_frames", {});
  sharing.close();
  await expect(call).rejects.toBeInstanceOf(GoneError);
  await shared.gone;
});

it("does nothing for someone without the secret of the folder", async () => {
  let calls = 0;
  const { folder, file, meeting } = await setting(async () => {
    calls++;
    return {};
  });
  const call = `${JSON.stringify({ id: 1, name: "list_frames", input: {} })}\n`;
  const heard = await answersTo(meeting.address, '{"nonce":"a"}\n', '{"proof":"b"}\n', call);
  expect(heard).not.toContain("welcome");
  expect(heard).not.toContain(meeting.secret);
  await answersTo(meeting.address, "x".repeat(5000));
  await answersTo(meeting.address, "not json\n");

  writeFileSync(file, JSON.stringify({ ...meeting, secret: "0".repeat(64) }));
  await expect(joinRelay(folder)).rejects.toThrow("Something else");
  expect(calls).toBe(0);
});

it("doesn't use something else that answers in place of the relay", async () => {
  const { folder, file, meeting, sharing } = await setting();
  sharing.close();
  const heard: string[] = [];
  const impostor = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (part) => {
      heard.push(String(part));
      const { nonce } = JSON.parse(String(part)) as { nonce: string };
      socket.write(`${JSON.stringify({ nonces: `${nonce} 1`, proof: "0".repeat(64) })}\n`);
    });
  });
  await new Promise<void>((resolve) => impostor.listen(meeting.address, resolve));
  onTestFinished(() => void impostor.close());
  writeFileSync(file, JSON.stringify(meeting));
  await expect(joinRelay(folder)).rejects.toThrow("Something else");
  expect(heard).toHaveLength(1);
});

it("goes on with the relay when the other process ends, and hands a picture over once", async () => {
  const folder = tempFolder();
  await mkdir(folder);
  let taken = false;
  const seen: { by: string; id: unknown }[] = [];
  /** As if in a process of its own. The first one never answers. */
  const start = (by: string, answers: boolean) => (): OwnRelay => {
    if (taken) throw new FolderInUseError();
    taken = true;
    return {
      call: async (_, input) => {
        seen.push({ by, id: (input as { request_id?: string }).request_id });
        return answers ? { by } : new Promise(() => {});
      },
      checkup: nothing,
      broken: new Promise(() => {}),
      close: async () => {
        taken = false;
      },
    };
  };
  const first = takePart(folder, start("first", false));
  const second = takePart(folder, start("second", true));
  const sent = second.call("send_picture", { frame_id: "hall" });
  await expect.poll(() => seen.length).toBe(1);
  await first.close();
  expect(await sent).toEqual({ by: "second" });
  expect(seen.map(({ by }) => by)).toEqual(["first", "second"]);
  expect(seen[0]?.id).toBeTruthy();
  expect(seen[1]?.id).toBe(seen[0]?.id);
  await second.close();
});

it.skipIf(process.platform === "win32")(
  "leaves no socket when it can't say where it is",
  async () => {
    const folder = tempFolder();
    await mkdir(join(folder, "share.json.new"), { recursive: true });
    await expect(share(folder, echo, nothing)).rejects.toThrow("EISDIR");
    expect(readdirSync(folder)).toEqual(["share.json.new"]);
  },
);

it("waits only for what is left of the time after a hand-over", async () => {
  const folder = tempFolder();
  await mkdir(folder);
  let taken = false;
  const waits: number[] = [];
  const start = (answers: boolean) => (): OwnRelay => {
    if (taken) throw new FolderInUseError();
    taken = true;
    return {
      call: async (_, input) => {
        waits.push((input as { max_seconds: number }).max_seconds);
        return answers ? {} : new Promise(() => {});
      },
      checkup: nothing,
      broken: new Promise(() => {}),
      close: async () => {
        taken = false;
      },
    };
  };
  const first = takePart(folder, start(false));
  const second = takePart(folder, start(true));
  const startedAt = performance.now();
  const waited = second.call("wait_for_task", { task_id: "task_a", max_seconds: 0.5 });
  const long = second.call("wait_for_task", { task_id: "task_a", max_seconds: 50 });
  await expect.poll(() => waits.length).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await first.close();
  await Promise.all([waited, long]);
  const passed = (performance.now() - startedAt) / 1000;
  const [short = -1, rest = -1] = waits.slice(2).sort((a, b) => a - b);
  expect(short).toBe(0);
  expect(rest).toBeLessThanOrEqual(49.4);
  expect(rest).toBeGreaterThanOrEqual(50 - passed);
  await second.close();
});

it("doesn't look for the next relay for longer than it was asked to wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => void vi.useRealTimers());
  // It isn't made, so nothing is shared, and no real socket meets the clock of this test.
  const folder = tempFolder();
  let free = true;
  let calls = 0;
  const member = takePart(folder, () => {
    if (!free) throw new FolderInUseError();
    return {
      // The relay goes away 45 seconds into the wait, and somebody else holds its folder.
      call: async () => {
        if (calls++ > 0) return { state: "waiting" };
        await new Promise((resolve) => setTimeout(resolve, 45_000));
        free = false;
        throw new GoneError();
      },
      checkup: nothing,
      broken: new Promise(() => {}),
      close: async () => {},
    };
  });
  const startedAt = performance.now();
  const waited = member
    .call("wait_for_task", { task_id: "task_a", max_seconds: 50 })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(50_500);
  expect(await waited).toMatchObject({
    code: "internal",
    nextStep: expect.stringContaining("again in a moment"),
  });
  expect(performance.now() - startedAt).toBeLessThan(51_000);
  // The search went on.
  free = true;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await member.call("wait_for_task", { task_id: "task_a", max_seconds: 0 })).toEqual({
    state: "waiting",
  });
  await member.close();
});

it("never repeats a command that may have been done", async () => {
  const folder = tempFolder();
  await mkdir(folder);
  const sharing = await share(folder, () => new Promise(() => {}), nothing);
  const member = takePart(folder, () => {
    throw new FolderInUseError();
  });
  const call = member.call("send_command", { frame_id: "hall", command: "next" });
  const refused = expect(call).rejects.toThrow("closed before it answered");
  await new Promise((resolve) => setTimeout(resolve, 300));
  sharing.close();
  await refused;
  await member.close();
});

it("keeps its data in the user's own profile", () => {
  const folder = (platform: NodeJS.Platform, env = {}) => dataFolder(env, platform, "/home/me");
  expect(folder("darwin")).toBe("/home/me/Library/Application Support/image-frame");
  expect(folder("linux")).toBe("/home/me/.local/share/image-frame");
  expect(folder("linux", { XDG_DATA_HOME: "/data" })).toBe("/data/image-frame");
  expect(folder("linux", { XDG_DATA_HOME: "data" })).toBe("/home/me/.local/share/image-frame");
  // What Claude Desktop starts may see another AppData than a terminal does.
  expect(folder("win32", { LOCALAPPDATA: "/local" })).toBe("/home/me/.image-frame");
  expect(folder("linux", { IMAGE_FRAME_FOLDER: "/own" })).toBe("/own");
  expect(() => folder("linux", { IMAGE_FRAME_FOLDER: "own" })).toThrow("full path");
});

it("keeps its data where the README and the guide say", () => {
  const home = "/home/me";
  const read = (file: string) => readFileSync(join(import.meta.dirname, "../..", file), "utf8");
  /** The folders in a table with one row for each kind of computer. */
  const named = (file: string) =>
    [...read(file).matchAll(/^\| (Mac|Windows|Linux) \| `([^`]+)` \|$/gm)].map(
      ([, computer, folder = ""]) => [
        computer,
        folder.replace(/^(~|%USERPROFILE%)/, home).replaceAll("\\", "/"),
      ],
    );
  const mac = ["Mac", dataFolder({}, "darwin", home)];
  const others = [
    ["Windows", dataFolder({}, "win32", home)],
    ["Linux", dataFolder({}, "linux", home)],
  ];
  expect(named("README.md")).toEqual([mac, ...others]);
  // On a Mac, a copy of the folder is no backup.
  expect(named("guides/own-computer.md")).toEqual(others);
  expect(read("README.md") + read("guides/own-computer.md")).not.toContain("LOCALAPPDATA");
});

it("starts the relay again when its data could not be stored", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const folder = tempFolder();
  await mkdir(folder);
  const events: string[] = [];
  let fail = () => {};
  const member = takePart(folder, () => {
    const number = events.push("start");
    return {
      call: async () => ({ number }),
      checkup: nothing,
      broken: new Promise<void>((resolve) => {
        fail = resolve;
      }),
      close: async () => void events.push("close"),
    };
  });
  expect(await member.call("list_frames", {})).toEqual({ number: 1 });
  fail();
  await expect.poll(() => events).toEqual(["start", "close"]);
  const next = member.call("list_frames", {});
  await vi.advanceTimersByTimeAsync(4000);
  expect(await next).toEqual({ number: 3 });
  await member.close();
});

it("says why the folder can't be used, and looks again by itself", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const folder = tempFolder();
  let tries = 0;
  const member = takePart(folder, () => {
    tries++;
    throw Object.assign(new Error(`no access to ${folder}`), { code: "EACCES" });
  });
  const refused = await member.call("list_frames", {}).catch((error: unknown) => error);
  expect(refused).toMatchObject({ code: "internal", message: expect.stringContaining("(EACCES)") });
  expect(String(refused)).not.toContain(folder);
  const before = tries;
  await vi.advanceTimersByTimeAsync(31_000);
  expect(tries).toBeGreaterThan(before);
  await member.close();
});
