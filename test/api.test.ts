import { env, reset, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, expect, vi } from "vitest";
import { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { LATEST_URL } from "../src/version.ts";
import { describeApi } from "./api.cases.ts";
import { sealFor } from "./seal.ts";

const ORIGIN = "https://relay.example";

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describeApi(async ({ connected, ready, rights }) => {
  const fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name: "Hall", imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init as RequestInit);
    if (request.url === LATEST_URL) return new Response(null, { status: 503 });
    if (new URL(request.url).hostname === "api.switch-bot.com") return fake.fetch(request);
    throw new Error(`The relay must not open ${request.url}`);
  });
  const { RELAY } = env as unknown as Env;
  const relay = RELAY.get(RELAY.idFromName("relay"));
  if (connected) {
    const secret = (await relay.createSetupLink(ORIGIN)).url.split("/").at(-1) ?? "";
    const [form] = (await relay.setupForms(secret)) ?? [];
    const values = JSON.stringify({ token: fake.token, secret: fake.secret });
    const sealed = await sealFor(form?.publicKey ?? "", "switchbot", values);
    expect(await relay.setUp(secret, "switchbot", sealed)).toEqual({ ok: true, frames: 1 });
  }
  return {
    fake,
    key: await relay.createApiKey("test", rights),
    fetch: (path, init) =>
      ready
        ? SELF.fetch(`${ORIGIN}${path}`, init)
        : worker.fetch(
            new Request(`${ORIGIN}${path}`, init) as never,
            { ...(env as unknown as Env), OWNER_PASSPHRASE: "" },
            {} as ExecutionContext,
          ),
    sql: (query, ...values) =>
      runInDurableObject(relay, (_, { storage }) => {
        storage.sql.exec(query, ...values);
      }),
    wake: async () => {
      await runDurableObjectAlarm(relay);
    },
  };
});
