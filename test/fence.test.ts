import { describe, expect, it, vi } from "vitest";
import { SWITCHBOT_REACH } from "../src/backends/switchbot/index.ts";
import { fenced } from "../src/fence.ts";

const API = "https://api.switch-bot.com/v1.1";
const upload = (more: object = {}) =>
  JSON.stringify({ commandType: "command", command: "uploadImage", parameter: {}, ...more });

function setup() {
  const send = vi.fn(async () => new Response("ok"));
  return { send, call: fenced(SWITCHBOT_REACH, (id) => id === "a" || id === "a b", send) };
}

describe("the fence around the SwitchBot adapter", () => {
  it.each([
    [`${API}/devices`, { method: "GET" }],
    [`${API}/devices/a%20b/status`, { method: "GET", body: null }],
    [`${API}/devices/a/commands`, { method: "POST", body: upload() }],
    [`${API}/devices/a/commands`, { method: "POST", body: upload({ command: "brandNew" }) }],
  ])("lets %s through, without following redirects", async (address, init) => {
    const { send, call } = setup();
    await call(address, { ...init, redirect: "follow" });
    expect(send).toHaveBeenCalledWith(address, expect.objectContaining({ redirect: "manual" }));
  });

  it("S1: stops every other call", async () => {
    const post = (body: BodyInit) => ({ method: "POST", body });
    const calls: [string, RequestInit?][] = [
      // Another device, such as a lock at the same kind of address.
      [`${API}/devices/lock/commands`, post(upload({ command: "unlock" }))],
      [`${API}/devices/lock/commands`, post(upload())],
      [`${API}/devices/lock/status`, { method: "GET" }],
      [`${API}/devices/a%2F..%2Flock/commands`, post(upload())],
      [`${API}/devices/a/commands`, post(upload({ command: 1 }))],
      [`${API}/devices/a/commands`, post(upload({ commandType: "customize" }))],
      [`${API}/devices/a/commands`, post("null")],
      [`${API}/devices/a/commands`, post("not JSON")],
      [`${API}/devices/a/commands`, post(new Uint8Array([1]))],
      [`${API}/devices/a/commands`, { method: "GET" }],
      [`${API}/devices`],
      [`${API}/devices`, { method: "DELETE" }],
      [`${API}/devices?a=1`, { method: "GET" }],
      [`${API}/devices/a/status/more`, { method: "GET" }],
      [`${API}/devices/../scenes`, { method: "GET" }],
      [`${API}/scenes`, { method: "GET" }],
      ["https://api.switch-bot.com.evil.example/v1.1/devices", { method: "GET" }],
      ["http://api.switch-bot.com/v1.1/devices", { method: "GET" }],
      ["nonsense", { method: "GET" }],
    ];
    for (const [address, init] of calls) {
      const { send, call } = setup();
      await expect(call(address, init), address).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("S19: stops commands that delete or reset, also on a frame", async () => {
    for (const command of ["deleteImage", "DeleteImage", "clearAlbum", "factoryReset"]) {
      const { send, call } = setup();
      const init = { method: "POST", body: upload({ command }) };
      await expect(call(`${API}/devices/a/commands`, init), command).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    }
  });
});
