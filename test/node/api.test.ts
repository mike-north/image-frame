import { afterEach, expect, onTestFinished, vi } from "vitest";
import { FakeSwitchBot } from "../../src/backends/switchbot/fake.ts";
import { serve } from "../../src/node/serve.ts";
import { describeApi } from "../api.cases.ts";
import { sealFor } from "../seal.ts";
import { tempFolder } from "./temp.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  vi.restoreAllMocks();
});

/** The server that the Docker image runs, asked over HTTP. */
describeApi(async ({ connected, ready, rights }) => {
  // The relay finds no newer version, and must not open anything else.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
  const fake = new FakeSwitchBot([
    { deviceId: "SECRET-DEVICE", name: "Hall", imageUrl: "https://images.example/old.jpg?sig=1" },
  ]);
  let asking = 0;
  const { port, relay, sql, stop } = await serve({
    folder: tempFolder(),
    host: "127.0.0.1",
    port: 0,
    passphrase: ready ? "only for the tests, not a secret" : "",
    passphraseIsIn: "where the tests say",
    origin: null,
    behindProxy: false,
    demo: false,
    fetch: async (...call) => {
      asking++;
      try {
        return await fake.fetch(...call);
      } finally {
        asking--;
      }
    },
    upgrade: { url: "https://upgrade.example", nextStep: () => "", advice: () => "" },
    runsAs: "docker",
  });
  onTestFinished(stop);
  const origin = `http://127.0.0.1:${port}`;
  if (connected) {
    const secret = (await relay.createSetupLink(origin)).url.split("/").at(-1) ?? "";
    const [form] = (await relay.setupForms(secret)) ?? [];
    const values = JSON.stringify({ token: fake.token, secret: fake.secret });
    const sealed = await sealFor(form?.publicKey ?? "", "switchbot", values);
    expect(await relay.setUp(secret, "switchbot", sealed)).toEqual({ ok: true, frames: 1 });
  }
  return {
    fake,
    key: await relay.createApiKey("test", rights),
    fetch: (path, init) => realFetch(`${origin}${path}`, init),
    sql: async (query, ...values) => {
      sql.exec(query, ...values);
    },
    wake: async () => {
      // The relay may have begun work by itself before the latest change, and an alarm doesn't wait for that.
      for (let times = 0; times < 2; times++) {
        await relay.alarm();
        do await new Promise((resolve) => setTimeout(resolve, 10));
        while (asking > 0);
      }
    },
  };
});
