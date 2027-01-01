import { describe, expect, it, vi } from "vitest";
import { SwitchBotClient } from "../src/backends/switchbot/client.ts";
import { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import { signedHeaders } from "../src/backends/switchbot/sign.ts";

function setup() {
  let time = 1_700_000_000_000;
  const fake = new FakeSwitchBot(
    [{ deviceId: "frame-a", name: "Hall", imageUrl: "https://images.example/old.jpg" }],
    () => time,
  );
  const client = new SwitchBotClient({ credentials: async () => fake, fetch: fake.fetch });
  return {
    fake,
    client,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

const answering = (body: unknown, status = 200) =>
  new SwitchBotClient({
    credentials: async () => ({ token: "fake-token", secret: "fake-secret" }),
    fetch: async () => Response.json(body, { status }),
  });

describe("signing", () => {
  it("matches a signature computed independently", async () => {
    // printf 'tok1700000000000abc' | openssl dgst -sha256 -hmac sec -binary | base64
    const headers = await signedHeaders({ token: "tok", secret: "sec" }, 1_700_000_000_000, "abc");
    expect(headers).toEqual({
      Authorization: "tok",
      sign: "EbpDdMwP/0yzP+eoJF/QvsF/QYkSSstGBlOa51/DHzU=",
      t: "1700000000000",
      nonce: "abc",
    });
  });
});

describe("reading", () => {
  it("S2: lists only art frames", async () => {
    const client = answering({
      statusCode: 100,
      body: {
        deviceList: [
          { deviceId: "1", deviceName: "Hall", deviceType: "AI Art Frame 2" },
          { deviceId: "2", deviceName: "Lamp", deviceType: "Color Bulb" },
        ],
      },
    });
    const frames = await client.listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ deviceId: "1", name: "Hall", deviceType: "AI Art Frame 2" });
  });

  it("reads a frame's status", async () => {
    const { client } = setup();
    expect(await client.getStatus("frame-a")).toMatchObject({
      deviceId: "frame-a",
      online: true,
      battery: 100,
      slideshow: false,
      imageUrl: "https://images.example/old.jpg",
      firmware: "V1.3-2.4",
    });
  });
});

describe("a status that doesn't say whether the frame is online", () => {
  const status = { deviceId: "x", deviceType: "AI Art Frame", battery: 80, version: "V0.0-0.5" };

  it("is taken from a first-generation frame", async () => {
    const client = answering({ statusCode: 100, body: status });
    expect(await client.getStatus("x")).toMatchObject({ online: null, battery: 80 });
  });

  for (const [what, body] of [
    ["empty", {}],
    ["from a newer frame", { ...status, deviceType: "AI Art Frame 2" }],
    ["incomplete", { deviceType: "AI Art Frame" }],
    ["from another device", { ...status, deviceType: "Smart Lock" }],
    ["unreadable", { ...status, onlineStatus: 1 }],
  ] as const) {
    it(`is refused when it is ${what}`, async () => {
      const client = answering({ statusCode: 100, body });
      await expect(client.getStatus("x")).rejects.toMatchObject({ kind: "bad_response" });
    });
  }
});

describe("uploading", () => {
  it("passes a picture on as it is, and the status changes only after the frame has drawn", async () => {
    const { client, fake, advance } = setup();
    await client.uploadImage("frame-a", { imageBase64: "AQ==" });
    expect(fake.uploads[0]?.image).toBe("AQ==");
    expect((await client.getStatus("frame-a")).imageUrl).toBe("https://images.example/old.jpg");
    advance(60_000);
    expect((await client.getStatus("frame-a")).imageUrl).toContain("frame-a/1.jpg");
    await client.uploadImage("frame-a", { imageUrl: "https://art.example/a.png" });
    expect(fake.uploads[1]?.image).toBe("https://art.example/a.png");
  });

  it.each([
    ["upload_limit", "upload_limit"],
    ["too_large", "too_large"],
    ["rate_limited", "rate_limited"],
    ["network_error", "network"],
    ["dead_link", "bad_picture"],
  ] as const)("reports %s as %s", async (behavior, kind) => {
    const { client, fake } = setup();
    fake.nextUploads.push(behavior);
    await expect(client.uploadImage("frame-a", { imageBase64: "AQ==" })).rejects.toMatchObject({
      kind,
    });
  });
});

describe("failures", () => {
  it("asks for the credentials again at every request", async () => {
    const { fake } = setup();
    const credentials = vi.fn(async () => fake);
    const client = new SwitchBotClient({ credentials, fetch: fake.fetch });
    expect(credentials).not.toHaveBeenCalled();
    await client.listFrames();
    await client.getStatus("frame-a");
    expect(credentials).toHaveBeenCalledTimes(2);
  });

  it("reports wrong keys without repeating them", async () => {
    const { fake } = setup();
    const client = new SwitchBotClient({
      credentials: async () => ({ token: "wrong", secret: "hush" }),
      fetch: fake.fetch,
    });
    const error = await client.listFrames().catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized", httpStatus: 401 });
    expect(String(error)).not.toMatch(/wrong|hush/);
  });

  it("S5: leaves out SwitchBot's own words if they name the device or a credential", async () => {
    const says = (message: string) =>
      answering({ statusCode: 190, body: {}, message })
        .getStatus("AB:12-cd")
        .catch((error: unknown) => String(error));
    expect(await says("wrong parameter")).toContain("status 190: wrong parameter.");
    expect(await says("device ab12CD is busy")).toMatch(/status 190\.$/);
    expect(await says("no route /devices/AB%3A12-cd")).toMatch(/status 190\.$/);
    expect(await says("hub 0A1B2C3D4E5F is busy")).toMatch(/status 190\.$/);
  });

  it("does not treat an unreadable answer or a redirect as success", async () => {
    await expect(answering("hello").listFrames()).rejects.toMatchObject({ kind: "bad_response" });
    const redirecting = vi.fn(async () => new Response(null, { status: 302 }));
    const client = new SwitchBotClient({
      credentials: async () => ({ token: "fake-token", secret: "fake-secret" }),
      fetch: redirecting,
    });
    await expect(client.listFrames()).rejects.toMatchObject({ httpStatus: 302 });
    expect(redirecting).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("reports an offline device", async () => {
    const client = answering({ statusCode: 161, body: {}, message: "device offline" });
    await expect(client.getStatus("x")).rejects.toMatchObject({ kind: "device_offline" });
  });
});
