import { describe, expect, it } from "vitest";
import type { BackendError } from "../../src/backends/backend.ts";
import { base64, connectTo, JPEG, PNG, times } from "./connect-to-tv.ts";
import { type FakeStore, type FakeTv, startTv } from "./fake-tv.ts";

/*
 * The ways in which a TV is known to fail. src/node/samsung/TVS.md lists them, and says who saw each.
 * `startTv` checks after every test that the TV was asked about nothing but art (S1).
 */

/** What the owner's relay reports, and whether the picture waits ("retry") or fails ("permanent"). */
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => expect.fail("It should have failed."),
    (reason: BackendError) => reason,
  );
  return { failure: error.failure, reason: error.reason, message: error.message };
};
const says = (reason: string, kind: string, message: string) => ({
  reason,
  failure: kind,
  message: expect.stringContaining(message),
});
const NOT_IN = says("not_authorized", "permanent", "choose Allow");
const ART_SILENT = says("offline", "retry", "Art Mode doesn't answer");
const ART_BUSY = says("offline", "retry", "busy");
const AWAY = says("offline", "retry", "can't be reached");

/** A TV that has let the relay in, and then begins to fail. */
async function connected(change: Partial<FakeTv> = {}, settings: Partial<FakeTv> = {}) {
  const tv = await startTv(settings);
  const relay = connectTo(tv);
  await relay.pair();
  Object.assign(tv, change);
  return { tv, relay, send: (file = JPEG) => relay.send(tv.id, base64(file), {}) };
}

describe("switched off, or in use", () => {
  it.each([
    ["is off, and still answers that Art Mode is on", { standby: true }],
    ["is off, and its art channel is silent", { standby: true, channel: "no-art-app" }],
    ["is off, and hangs up", { standby: true, channel: "hangs-up" }],
    ["is off, and never says a word", { standby: true, channel: "mute" }],
    ["is being watched", { artMode: "off" }],
  ] as [string, Partial<FakeTv>][])("waits while the TV %s", async (_, change) => {
    const { tv, relay, send } = await connected(change);
    expect(await relay.status(tv.id)).toMatchObject({ online: false });
    expect(await failure(send())).toMatchObject({ reason: "offline", failure: "retry" });
    expect([tv.asks("send_image"), tv.asks("select_image")]).toEqual([[], []]);

    Object.assign(tv, { standby: false, channel: "normal", artMode: "on" });
    await send();
    expect(tv.pictures.size).toBe(1);
  });

  it("waits for a TV that describes itself, and takes no more connections", async () => {
    const { tv, relay, send } = await connected({ standby: true });
    await tv.closeChannel();
    expect(await relay.status(tv.id)).toMatchObject({ online: false });
    expect(await failure(send())).toMatchObject({ reason: "offline", failure: "retry" });
  });

  it("works with a TV that doesn't say whether it is on standby", async () => {
    const { tv, relay, send } = await connected({}, { saysPower: false });
    expect(await relay.status(tv.id)).toMatchObject({ online: true });
    await send();
    expect(tv.pictures.size).toBe(1);
  });
});

describe("the TV's permission", () => {
  it.each(["denied", "timed-out", "never-asked"] as const)(
    "gets no further when the question is %s, and keeps nothing",
    async (question) => {
      const tv = await startTv({ question });
      const relay = connectTo(tv);
      expect(await failure(relay.pair())).toEqual(NOT_IN);
      expect(relay.kept.size).toBe(0);
      expect(tv.requests).toEqual([]);
    },
  );

  it.each([
    ["forgot the relay", (tv: FakeTv) => tv.tokens.clear()],
    ["was told to refuse it", (tv: FakeTv) => Object.assign(tv, { channel: "denied" })],
  ])("says how to get in again when the TV %s", async (_, change) => {
    const { tv, relay, send } = await connected();
    change(tv);
    for (const work of [relay.status(tv.id), send()]) expect(await failure(work)).toEqual(NOT_IN);
    // Only the owner's setup link may bring up the question.
    expect(tv.asked).toBe(1);
  });
});

describe("another address", () => {
  // A Mac has only 127.0.0.1, unless someone adds more.
  const canHaveTwo = process.platform !== "darwin";
  it.runIf(canHaveTwo)("sends to a TV with a cable and Wi-Fi at either address", async () => {
    const tv = await startTv({ listensOn: "0.0.0.0" });
    const relay = connectTo(tv, {
      address: "127.0.0.2, 127.0.0.3",
      isAtHome: (address) => address.startsWith("127."),
    });
    const listed = await relay.pair();
    expect(new Set(listed.map(({ device_id }) => device_id))).toEqual(new Set([tv.id]));
    // Both in turn, so that the one that worked last is gone at least once.
    for (const [index, listensOn] of ["127.0.0.2", "127.0.0.3", "127.0.0.2"].entries()) {
      await tv.stop();
      await Object.assign(tv, { listensOn }).start();
      await relay.send(tv.id, base64(index % 2 ? PNG : JPEG), {});
      expect(tv.pictures.get(tv.selected)?.equals(index % 2 ? PNG : JPEG), listensOn).toBe(true);
    }
  });

  it("says so when something else answers at the TV's address", async () => {
    const { tv, relay, send } = await connected();
    await tv.stop();
    await startTv({ ports: tv.ports, isFrame: false });
    expect(await relay.status(tv.id)).toMatchObject({ online: false, image_key: null });
    expect(await failure(send())).toEqual(AWAY);
    // Not "gone", because its waiting picture would count as failed.
    await expect(relay.listFrames()).rejects.toThrow();
  });
});

describe("a dropped connection, or no answer", () => {
  it.each(["get_artmode_status", "get_current_artwork"])("in place of %s", async (request) => {
    for (const how of ["ignores", "hangsUpOn"] as const) {
      const { tv, relay } = await connected();
      tv[how].add(request);
      expect(await failure(relay.status(tv.id)), how).toEqual(ART_SILENT);
    }
  });

  it("when a picture is offered: nothing was changed, so it is sent again", async () => {
    for (const how of ["ignores", "hangsUpOn"] as const) {
      const { tv, send } = await connected();
      tv[how].add("send_image");
      expect(await failure(send()), how).toEqual(ART_SILENT);
      tv[how].clear();
      await send();
      expect(tv.pictures.size).toBe(1);
    }
  });

  it("when a stored picture is selected: only the status can tell", async () => {
    for (const how of ["ignores", "hangsUpOn"] as const) {
      const { tv, relay, send } = await connected();
      const before = await relay.status(tv.id);
      tv[how].add("select_image");
      await send();
      tv[how].clear();
      expect((await relay.status(tv.id)).image_key, how).toBe(before.image_key);
      await send();
      expect((await relay.status(tv.id)).image_key, how).not.toBe(before.image_key);
    }
  });

  it.each<[FakeStore, object]>([
    ["cut", says("no_answer", "unknown", "didn't say whether it stored")],
    ["silent", says("no_answer", "unknown", "didn't say whether it stored")],
    ["no-port", ART_SILENT],
    ["closed", says("offline", "retry", "TV")],
  ])("while the file is on its way (%s): never says that it is there", async (store, expected) => {
    const { tv, send } = await connected({ nextStores: [store] });
    expect(await failure(send())).toEqual(expected);
    expect(tv.asks("select_image")).toEqual([]);
    await send();
    expect(tv.pictures.get(tv.selected)?.equals(JPEG)).toBe(true);
  });

  it("says that Art Mode is silent when the TV's art app isn't there", async () => {
    const { tv, relay, send } = await connected({ channel: "no-art-app" });
    for (const work of [relay.status(tv.id), send(), relay.pair()]) {
      expect(await failure(work)).toEqual(ART_SILENT);
    }
  });
});

describe("the TV's own errors", () => {
  const REQUESTS = ["get_artmode_status", "get_current_artwork", "send_image", "select_image"];
  const onError = async (request: string, code: unknown) => {
    const { tv, relay, send } = await connected();
    tv.failsWith.set(request, code);
    const found = await failure(request.startsWith("get") ? relay.status(tv.id) : send());
    return { tv, send, found };
  };

  it.each([
    [-2, says("refused", "permanent", "accept the terms")],
    [-10, ART_BUSY],
    [-11, says("frame_full", "permanent", "no room")],
    [-12, ART_BUSY],
    [-14, says("frame_full", "permanent", "no room")],
  ])("knows error %s", async (code, expected) => {
    for (const request of REQUESTS) {
      expect((await onError(request, code)).found, request).toEqual(expected);
    }
  });

  it.each([-1, -5, -6, -7, -8, -99])("passes on error %s, and doesn't try again", async (code) => {
    const { tv, found } = await onError("send_image", code);
    expect(found).toMatchObject({ reason: "refused", failure: "permanent" });
    expect(found.message).toContain(`error ${code}`);
    expect(tv.pictures.size).toBe(0);
  });

  it("stores a picture only once when the TV was busy as it should show it", async () => {
    const { tv, send } = await onError("select_image", -10);
    tv.failsWith.clear();
    await send();
    expect(tv.asks("send_image")).toHaveLength(1);
    expect(tv.pictures.has(tv.selected)).toBe(true);
  });

  it("isn't misled by an error about another request, and by news that nobody asked for", async () => {
    const { tv, relay, send } = await connected();
    tv.answersFirst = [
      { event: "error", error_code: "-11", request_id: "of a minute ago" },
      { event: "art_mode_changed", status: "off" },
      { event: "go_to_standby" },
      { event: "image_added", content_id: "MY_F9998", request_id: "of another app" },
      // A 2022 TV doesn't say whose it is. It came before the file, so it can't be the relay's.
      { event: "image_added", content_id: "MY_F9999" },
    ];
    tv.nextStores = ["others-first"];
    expect(await relay.status(tv.id)).toMatchObject({ online: true });
    await send();
    expect(tv.pictures.get(tv.selected)?.equals(JPEG)).toBe(true);
  });
});

describe("older and newer models", () => {
  it.each(["0.97", "1.07"])("sends nothing to a TV with version %s", async (version) => {
    const tv = await startTv({ version });
    const relay = connectTo(tv);
    expect(await failure(relay.pair())).toEqual(says("refused", "permanent", "too old"));
    expect(relay.kept.size).toBe(0);
  });

  it("reads an upload's answer that is written as in HTML", async () => {
    const { tv, send } = await connected({ writesHtml: true });
    await send(PNG);
    expect(tv.pictures.get(tv.selected)?.equals(PNG)).toBe(true);
  });

  it("refuses a TV with Art Mode that says it is no Frame", async () => {
    const tv = await startTv({ isFrame: false });
    expect(await failure(connectTo(tv).pair())).toMatchObject({ reason: "frame_unknown" });
  });

  it("gives up in time on a TV that takes connections and never answers", async () => {
    const tv = await startTv({ channel: "mute" });
    const began = Date.now();
    await expect(connectTo(tv).pair()).rejects.toThrow("TV");
    expect(Date.now() - began).toBeLessThan(10 * times.answerMs + times.connectMs);
  });
});
