import { describe, expect, it } from "vitest";
import { z } from "zod";
import openapi from "../openapi.json";
import { version } from "../package.json";
import { MAX_WAIT_SECONDS } from "../src/api.ts";
import type { FakeSwitchBot } from "../src/backends/switchbot/fake.ts";
import { HTTP_STATUS } from "../src/errors.ts";
import type { KeyRights } from "../src/relay.ts";
import * as shapes from "../src/shapes.ts";
import { Contract, inlined } from "./contract.ts";

/** A relay with made-up frames, on any platform. Its one frame is called "Hall". */
export interface ApiSetting {
  /** Asks the relay in the way a program does. `path` starts with /api/v1. */
  fetch(path: string, init: RequestInit): Promise<Response>;
  key: string;
  fake: FakeSwitchBot;
  /** Changes what the relay has stored, for what would take minutes or days to happen. */
  sql(query: string, ...values: (string | number)[]): Promise<void>;
  /** Lets the relay do what is due. */
  wake(): Promise<void>;
}

export interface ApiOptions {
  /** Whether the made-up maker is connected. */
  connected: boolean;
  /** Whether the owner has set a passphrase. */
  ready: boolean;
  /** What the key may do. */
  rights: KeyRights;
}

const DAY = 24 * 60 * 60 * 1000;
const LINK = "https://art.example/a.png?key=1&utm=2";
/** Starts the way every PNG does. */
const PNG = `iVBORw0KGgo${"A".repeat(89)}`;

/** Checks that the REST API of one version of the relay is what openapi.json says. */
export function describeApi(open: (options: ApiOptions) => Promise<ApiSetting>): void {
  const contract = new Contract();

  async function api(options: Partial<ApiOptions> = {}) {
    const setting = await open({ connected: true, ready: true, rights: "everything", ...options });
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = { Authorization: `Bearer ${setting.key}` },
    ) => {
      const answer = await setting.fetch(`/api/v1${path}`, {
        method,
        headers,
        ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
      });
      await contract.check(method, path, body, answer);
      return answer;
    };
    /** The status and the code, such as "409 resting". */
    const refused = async (...asked: Parameters<typeof call>) => {
      const answer = await call(...asked);
      return `${answer.status} ${((await answer.json()) as { error: { code: string } }).error.code}`;
    };
    // With the picture it shows, so that a first look still under way doesn't take it for a change.
    const rest = () =>
      setting.sql("UPDATE frames SET rested_from = 1, image_key = 'images.example/old.jpg'");
    return { ...setting, call, refused, rest };
  }

  const PICTURES = "/frames/hall/pictures";
  const COMMANDS = "/frames/hall/commands";

  describe("the REST API is as openapi.json says", () => {
    it("for frames", async () => {
      const { call, refused } = await api();
      for (const path of ["/frames", "/frames/hall", "/frames/hall/current-picture"]) {
        expect((await call("GET", path)).status).toBe(200);
      }
      for (const details of [
        { room: "Dining room", width: 1200, height: 1600 },
        { room: null },
        {},
        { width: null, height: null },
      ]) {
        expect((await call("PATCH", "/frames/hall", details)).status).toBe(200);
      }
      for (const wrong of ["{", { width: 1200 }, { room: " " }, { width: 0, height: 1 }]) {
        expect(await refused("PATCH", "/frames/hall", wrong)).toBe("400 invalid_input");
      }
      expect(await refused("GET", "/frames/none")).toBe("404 frame_not_found");
      expect(await refused("PATCH", "/frames/none", {})).toBe("404 frame_not_found");
      expect(await refused("GET", "/frames/none/current-picture")).toBe("404 frame_not_found");
    });

    it("for a picture, from waiting to showing", async () => {
      const { call, refused, rest, wake, sql, fake } = await api();
      await call("GET", "/frames");
      const send_before = "2999-01-01T02:00:00+02:00";
      const picture = { image_url: LINK, reference: "x1", request_id: "r1", send_before };
      const sent = await call("POST", PICTURES, picture);
      expect(sent.status).toBe(202);
      const { task_id } = (await sent.json()) as { task_id: string };
      expect(sent.headers.get("Location")).toBe(`/api/v1/tasks/${task_id}`);
      const state = async () =>
        ((await (await call("GET", `/tasks/${task_id}`)).json()) as { state: string }).state;
      expect(await state()).toBe("waiting");

      await rest();
      await wake();
      expect(await state()).toBe("sent");
      expect(await refused("DELETE", `/tasks/${task_id}`)).toBe("409 too_late");
      await call("GET", "/frames/hall");
      fake.changeElsewhere("SECRET-DEVICE", "https://images.example/new.jpg?sig=1");
      await sql("UPDATE frames SET polled_at = 1");
      await sql("UPDATE tasks SET sent_at = sent_at - 120000");
      await wake();
      expect(await state()).toBe("probably_showing");
      expect(await (await call("GET", "/frames/hall")).json()).toMatchObject({
        last_changed_by: "relay",
        last_sent: { task_id, reference: "x1" },
        task: {
          task_id,
          sends_at: null,
          finished_at: expect.any(String),
          send_before: "2999-01-01T00:00:00.000Z",
          error_code: null,
          attempts: 1,
        },
      });
      // Used before, so this is the same task, and it is finished.
      expect(await (await call("POST", PICTURES, picture)).json()).toMatchObject({
        task_id,
        finished: true,
      });
    });

    it("for pictures that are replaced, cancelled or refused", async () => {
      const { call, refused, sql } = await api();
      const taskOf = async (body: object) =>
        ((await (await call("POST", PICTURES, body)).json()) as { task_id: string }).task_id;
      const first = await taskOf({ image_base64: PNG, maker_fields: { matte: "ivory" } });
      const second = await taskOf({ image_base64: `data:image/png;base64,${PNG}` });
      expect(await (await call("GET", `/tasks/${first}?wait=50`)).json()).toMatchObject({
        state: "replaced",
      });
      for (const wait of ["-5", "soon", "0.01"]) {
        expect((await call("GET", `/tasks/${second}?wait=${wait}`)).status).toBe(200);
      }
      for (let times = 0; times < 2; times++) {
        expect(await (await call("DELETE", `/tasks/${second}`)).json()).toMatchObject({
          state: "cancelled",
        });
      }
      expect(await refused("GET", "/tasks/none")).toBe("404 task_not_found");
      expect(await refused("DELETE", "/tasks/none")).toBe("404 task_not_found");

      await taskOf({ image_url: LINK, request_id: "r1" });
      for (const wrong of [
        "{",
        {},
        { image_url: LINK, image_base64: PNG },
        { image_url: "http://art.example/a.png" },
        { image_base64: "PGh0bWw+" },
        { image_url: LINK, reference: "" },
        { image_url: LINK, send_before: "2020-01-01T00:00:00Z" },
        { image_url: LINK, send_before: "tomorrow" },
        { image_url: LINK, maker_fields: { imageUrl: LINK } },
        { image_url: `${LINK}&other=1`, request_id: "r1" },
      ]) {
        expect(await refused("POST", PICTURES, wrong)).toBe("400 invalid_input");
      }
      const large = { image_base64: PNG + "A".repeat(1_000_004) };
      expect(await refused("POST", PICTURES, large)).toBe("413 file_too_large");
      const picture = { image_url: LINK };
      expect(await refused("POST", "/frames/none/pictures", picture)).toBe("404 frame_not_found");

      // Kept for 30 days. Every send forgets older ones.
      const age = (days: number) =>
        sql("UPDATE tasks SET ended_at = ? WHERE task_id = ?", Date.now() - days * DAY, first);
      await age(29);
      await taskOf(picture);
      expect((await call("GET", `/tasks/${first}`)).status).toBe(200);
      await age(31);
      await taskOf(picture);
      expect(await refused("GET", `/tasks/${first}`)).toBe("404 task_not_found");
    });

    it("up to the lengths it names", async () => {
      const { call, refused, rest } = await api();
      await call("GET", "/frames");
      const link = (length: number) => ({ image_url: LINK.padEnd(length, "x") });
      const matte = (length: number) => ({
        image_url: LINK,
        maker_fields: { matte: "x".repeat(length - '{"matte":""}'.length) },
      });
      for (const body of [link(4000), matte(100_000)]) {
        expect((await call("POST", PICTURES, body)).status).toBe(202);
      }
      for (const body of [link(4001), matte(100_001)]) {
        expect(await refused("POST", PICTURES, body)).toBe("400 invalid_input");
      }
      await rest();
      const next = (length: number) => ({ command: "next", parameter: "x".repeat(length - 2) });
      expect(await refused("POST", COMMANDS, next(100_001))).toBe("400 invalid_input");
      // As text, because a list this deep can't be written as JSON here either.
      const deep = `${"[".repeat(10_000)}${"]".repeat(10_000)}`;
      const nested = `{"command":"next","parameter":${deep}}`;
      expect(await refused("POST", COMMANDS, nested)).toBe("400 invalid_input");
      const fields = `{"image_url":"${LINK}","maker_fields":{"a":${deep}}}`;
      expect(await refused("POST", PICTURES, fields)).toBe("400 invalid_input");
      expect((await call("POST", COMMANDS, next(100_000))).status).toBe(200);
    });

    it("for other commands", async () => {
      const { call, refused, rest, sql, fake } = await api();
      await call("GET", "/frames");
      const next = { command: "next" };
      expect(await refused("POST", COMMANDS, next)).toBe("409 resting");
      await rest();
      for (const wrong of ["{", {}, { command: "deleteImage" }, { command: "uploadImage" }]) {
        expect(await refused("POST", COMMANDS, wrong)).toBe("400 invalid_input");
      }
      expect(await refused("POST", "/frames/none/commands", next)).toBe("404 frame_not_found");
      expect(await refused("POST", COMMANDS, { command: "unheard" })).toBe("502 backend_failed");
      expect((await call("POST", COMMANDS, { command: "next", parameter: null })).status).toBe(200);
      expect(fake.commands).toMatchObject([{ command: "next", parameter: "default" }]);

      await rest();
      await useUpCalls(sql);
      expect(await refused("POST", COMMANDS, next)).toBe("429 limit_reached");
      // There are calls again in a minute, but the frame rests for longer.
      await sql("UPDATE calls SET at = ?", Date.now() - DAY + 60_000);
      await sql("UPDATE frames SET rested_from = ?", Date.now());
      expect(await refused("POST", COMMANDS, next)).toBe("409 resting");
    });

    it("for failures at the maker", async () => {
      const { refused, sql } = await api();
      await sql("UPDATE frames SET device_id = 'GONE'");
      const path = "/frames/hall/current-picture";
      expect(await refused("GET", path)).toBe("502 backend_failed");
      await useUpCalls(sql);
      expect(await refused("GET", path)).toBe("429 limit_reached");
    });

    it("for a frame that leaves the account while its picture is being sent", async () => {
      const { call, refused, rest, wake, sql, fake } = await api();
      await call("GET", "/frames");
      await rest();
      const picture = { image_url: LINK };
      const sent = await call("POST", PICTURES, picture);
      const { task_id } = (await sent.json()) as { task_id: string };
      await wake();
      await sql("UPDATE frames SET present = 0");
      for (const [method, path, body] of [
        ["GET", "/frames/hall", undefined],
        ["PATCH", "/frames/hall", { room: "Hall" }],
        ["GET", "/frames/hall/current-picture", undefined],
        ["POST", PICTURES, picture],
        ["POST", COMMANDS, { command: "next" }],
      ] as const) {
        expect(await refused(method, path, body)).toBe("404 frame_not_found");
      }
      const state = async () =>
        ((await (await call("GET", `/tasks/${task_id}`)).json()) as { state: string }).state;
      expect(await state()).toBe("sent");
      fake.changeElsewhere("SECRET-DEVICE", "https://images.example/new.jpg?sig=1");
      await sql("UPDATE frames SET polled_at = 1");
      await sql("UPDATE tasks SET sent_at = sent_at - 120000");
      await wake();
      expect(await state()).toBe("probably_showing");
    });

    it("for a picture that could only be sent again to a frame that has left", async () => {
      const { call, rest, wake, sql, fake } = await api();
      fake.nextUploads.push("ignored");
      await call("GET", "/frames");
      await rest();
      const sent = await call("POST", PICTURES, { image_url: LINK });
      const { task_id } = (await sent.json()) as { task_id: string };
      await wake();
      await sql("UPDATE frames SET present = 0, polled_at = 1");
      await sql("UPDATE tasks SET sent_at = sent_at - 200000");
      await wake();
      expect(fake.uploads).toHaveLength(1);
      expect(await (await call("GET", `/tasks/${task_id}`)).json()).toMatchObject({
        state: "unconfirmed",
        sends_at: null,
      });
    });

    it("S20: for a key that may only look at frames and send pictures", async () => {
      const { call, refused } = await api({ rights: "pictures" });
      await call("GET", "/frames");
      await call("GET", "/frames/hall");
      await call("GET", "/frames/hall/current-picture");
      const sent = await call("POST", PICTURES, { image_url: LINK });
      expect(sent.status).toBe(202);
      const { task_id } = (await sent.json()) as { task_id: string };
      expect((await call("GET", `/tasks/${task_id}`)).status).toBe(200);
      expect((await call("DELETE", `/tasks/${task_id}`)).status).toBe(200);

      for (const [method, path, body] of [
        ["PATCH", "/frames/hall", { room: "Hall" }],
        ["POST", COMMANDS, { command: "next" }],
        ["POST", "/setup-links", undefined],
        // Ways to write the same that must not get around it.
        ["POST", "/frames/hall/%63ommands", { command: "next" }],
        ["POST", "/%73etup-links", undefined],
        ["POST", "/frames/hall/pictures/../commands", { command: "next" }],
        ["GET", "/nothing", undefined],
      ] as const) {
        expect(await refused(method, path, body)).toBe("403 not_allowed");
      }
    });

    it("before the owner has set a passphrase", async () => {
      const { refused } = await api({ connected: false, ready: false });
      expect(await refused("GET", "/frames")).toBe("503 not_ready");
    });

    it("before any frames are connected", async () => {
      const { call, refused } = await api({ connected: false });
      expect(await refused("GET", "/frames")).toBe("409 not_set_up");
      expect(await refused("POST", PICTURES, { image_url: LINK })).toBe("409 not_set_up");
      expect(await refused("POST", COMMANDS, { command: "next" })).toBe("409 not_set_up");
      expect(await refused("GET", "/frames/hall")).toBe("404 frame_not_found");
      const link = await call("POST", "/setup-links");
      expect(link.status).toBe(201);
      const { expires_at } = (await link.json()) as { expires_at: string };
      const minutes = (Date.parse(expires_at) - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(14);
      expect(minutes).toBeLessThanOrEqual(15);
    });

    it("without a key, at other addresses, and when nothing works", async () => {
      const { refused, sql } = await api();
      expect(await refused("GET", "/frames", undefined, {})).toBe("401 unauthorized");
      const wrong = { Authorization: "Bearer ifr_wrong" };
      expect(await refused("GET", "/nothing", undefined, wrong)).toBe("401 unauthorized");
      expect(await refused("GET", "/nothing")).toBe("404 not_found");
      for (const [path, item] of [...Object.entries(openapi.paths), ["/tasks", {}] as const]) {
        for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
          if (method.toLowerCase() in item) continue;
          const real = path.replace("{frame_id}", "hall").replace("{task_id}", "any");
          const body = method === "GET" ? undefined : {};
          expect(await refused(method, real, body)).toBe("404 not_found");
        }
      }

      await sql(
        "INSERT OR REPLACE INTO latest (id, asked_at, answer) VALUES (1, ?, ?)",
        Date.now(),
        JSON.stringify({ version, oldest_good: version, stopped: [version], leaked: [] }),
      );
      expect(await refused("GET", "/frames")).toBe("503 stopped");
      await sql("DELETE FROM latest");
      await sql("DROP TABLE tasks");
      expect(await refused("GET", "/tasks/any")).toBe("500 internal");
    });

    it("and every answer it promises was seen above", () => {
      expect(contract.unseen()).toEqual([]);
    });
  });

  it("openapi.json has the relay's own error codes, statuses and longest wait", () => {
    const { code } = openapi.components.schemas.Error.properties.error.properties;
    const known = { ...HTTP_STATUS, unauthorized: 401, not_found: 404 };
    expect([...code.enum].sort()).toEqual(Object.keys(known).sort());
    for (const [name, status] of contract.promisedCodes()) {
      expect([name, status]).toEqual([name, known[name as keyof typeof known]]);
    }
    const [wait] = openapi.paths["/tasks/{task_id}"].get.parameters;
    expect(wait?.schema.maximum).toBe(MAX_WAIT_SECONDS);
  });

  it.each([
    ["Picture", z.object({ ...shapes.picture, ...shapes.restSending })],
    ["FrameDetails", shapes.frameDetails],
    ["Command", shapes.command],
    ["CommandAnswer", shapes.commandAnswer],
    ["Task", shapes.restTask],
    ["Frame", shapes.restFrame],
    ["FrameList", shapes.restFrameList],
    ["CurrentPicture", shapes.restCurrentPicture],
    ["SetupLink", shapes.setupLink],
  ] as const)("openapi.json has the same fields as the relay's own shape: %s", (name, shape) => {
    expect(fieldsOf(inlined(openapi.components.schemas[name]))).toEqual(
      fieldsOf(z.toJSONSchema(shape, { io: "input" })),
    );
  });
}

const useUpCalls = (sql: ApiSetting["sql"]) =>
  sql(
    `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
     INSERT INTO calls (backend, at) SELECT 'switchbot', ? FROM n`,
    Date.now(),
  );

/** What two ways of writing the same schema have in common: types, limits and required fields. */
function fieldsOf(schema: unknown): unknown {
  const { type, anyOf, properties, items, required, ...rest } = schema as Record<string, unknown>;
  const limits = Object.fromEntries(
    ["minimum", "maximum", "minLength", "maxLength"]
      .filter((name) => name in rest)
      .map((name) => [name, rest[name]]),
  );
  if (Array.isArray(anyOf)) {
    const [some, none] = anyOf.map(fieldsOf) as { type: string[] }[];
    if (anyOf.length !== 2 || `${none?.type}` !== "null") throw new Error("Not a nullable value.");
    return { ...some, type: [...(some?.type ?? []), "null"].sort() };
  }
  return {
    type: [type ?? "any"].flat().sort(),
    ...limits,
    ...(rest.enum ? { enum: (rest.enum as unknown[]).filter((value) => value !== null) } : {}),
    ...(items ? { items: fieldsOf(items) } : {}),
    ...(properties
      ? {
          required: [...((required as string[]) ?? [])].sort(),
          properties: Object.fromEntries(
            Object.entries(properties).map(([name, part]) => [name, fieldsOf(part)]),
          ),
        }
      : {}),
  };
}
