import {
  BACKEND_REASONS,
  type Backend,
  BackendError,
  type BackendReason,
  type Credentials,
  extraFields,
  type MakerFields,
  withoutSecrets,
} from "../src/backends/backend.ts";

/*
 * A made-up TV and the adapter for it. Nobody sells it. It shows that the contract in ADAPTERS.md isn't
 * only about SwitchBot, because it works differently wherever it can: it also does other things than
 * display art, it can't open links, it says nothing about its picture while it is off, and its names for
 * pictures are numbers.
 */

const ORIGIN = "https://pretend-tv.invalid";
const ART_COMMANDS = ["nextPicture"];
const NO_LINKS = "This TV can't open links. Send the file itself.";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const pretendTv: Backend = {
  id: "pretend-tv",
  title: "Pretend TV",
  fields: [{ name: "pin", label: "PIN" }],
  help: ["The PIN is on the back of the TV."],
  traits: {
    maxFileBytes: 1_000_000,
    callsPerDay: 2000,
    drawMs: 5_000,
    restMs: 60_000,
    confirmMs: 30_000,
    suspiciouslyFastMs: 0,
    imageUrlMs: 60_000,
  },
  pictureFields: ["file"],
  reach: {
    origin: ORIGIN,
    calls: [
      { method: "GET", path: /\/tvs/ },
      { method: "GET", path: /\/tvs\/(?<device>[^/]+)\/art/ },
      { method: "POST", path: /\/tvs\/(?<device>[^/]+)\/art/, body: () => true },
      {
        method: "POST",
        path: /\/tvs\/(?<device>[^/]+)\/do/,
        body: ({ command }) => ART_COMMANDS.includes(String(command)),
      },
    ],
  },
  refusal: (command) =>
    ART_COMMANDS.includes(command) ? null : "The relay passes on only what has to do with art.",
  connect: (open, fetch) => {
    async function ask(
      method: "GET" | "POST",
      path: string,
      id = "",
      body?: MakerFields,
    ): Promise<Json> {
      const { pin = "" } = await open();
      let response: Response;
      let text: string;
      try {
        response = await fetch(`${ORIGIN}${path}`, {
          method,
          headers: { "X-Pin": pin },
          body: body ? JSON.stringify(body) : null,
          signal: AbortSignal.timeout(20_000),
        });
        text = await response.text();
      } catch (cause) {
        throw failed("no_answer", "The TV didn't answer.", cause);
      }
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {}
      if (response.ok && isObject(answer)) return answer;
      if (response.ok || response.status >= 500) {
        throw failed("no_answer", "The TV's answer could not be read.");
      }
      if (response.status === 401) throw failed("not_authorized", "The TV refused the PIN.");
      if (response.status === 409) throw failed("offline", "The TV is off.");
      const said = withoutSecrets(isObject(answer) ? String(answer.message) : "", [pin, id]);
      throw failed("refused", `The TV refused it${said && `: ${said}`}.`);
    }
    const at = (id: string, what: string) => `/tvs/${encodeURIComponent(id)}/${what}`;
    return {
      listFrames: async () => {
        const { tvs } = await ask("GET", "/tvs");
        if (!Array.isArray(tvs)) throw failed("no_answer", "The TV's answer had no list in it.");
        return tvs
          .filter(isObject)
          .filter(({ art }) => art === true)
          .map(({ id, name, ...rest }) => ({
            device_id: String(id),
            name: String(name),
            model: "Pretend TV",
            extra: extraFields(rest, [], String(id)),
          }));
      },
      status: async (id) => {
        const answer = await ask("GET", at(id, "art"), id);
        if (typeof answer.on !== "boolean") {
          throw failed("no_answer", "The TV's answer had no status in it.");
        }
        return {
          online: answer.on,
          battery: null,
          firmware: null,
          image_key: typeof answer.picture === "number" ? String(answer.picture) : null,
          image_url: null,
          extra: extraFields(answer, ["on", "picture"], id),
        };
      },
      send: async (id, { kind, value }, extra) => {
        if (kind === "url") throw failed("bad_picture", NO_LINKS);
        const { accepted } = await ask("POST", at(id, "art"), id, { ...extra, file: value });
        if (accepted !== true) throw failed("no_answer", "The TV's answer could not be read.");
      },
      command: async (id, command, parameter) =>
        extraFields(await ask("POST", at(id, "do"), id, { command, parameter }), [], id),
    };
  },
};

function failed(reason: BackendReason, message: string, cause?: unknown): BackendError {
  return new BackendError(BACKEND_REASONS[reason], message, { reason, cause });
}

/** The TVs themselves, and a radio with the same PIN. */
export class FakeTvs {
  readonly credentials: Credentials = { pin: "pin-83520" };
  readonly frames = ["tv:Living/7f", "tv:Office/8a"] as const;
  readonly others = ["radio:9c"] as const;
  time = 1_800_000_000_000;
  readonly arrived: { deviceId: string; image: string; extra: MakerFields }[] = [];
  readonly commands: string[] = [];
  readonly #tvs = new Map(
    this.frames.map((id, index) => [
      id as string,
      {
        on: true,
        picture: index + 1,
        next: null as { at: number } | null,
        more: {} as MakerFields,
      },
    ]),
  );
  #pictures = 100;

  change(id: string, change: { on?: boolean; more?: MakerFields }): void {
    Object.assign(this.#tv(id), change);
  }

  #tv(id: string) {
    const tv = this.#tvs.get(id);
    if (!tv) throw new Error(`There is no TV ${id}.`);
    if (tv.next && tv.next.at <= this.time) {
      tv.next = null;
      tv.picture = ++this.#pictures;
    }
    return tv;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (request.headers.get("X-Pin") !== this.credentials.pin) {
      return Response.json({}, { status: 401 });
    }
    const [, , encoded, what] = new URL(request.url).pathname.split("/");
    if (encoded === undefined) {
      const radio = { id: this.others[0], name: "Radio", art: false };
      const tvs = this.frames.map((id) => ({ id, name: "TV", art: true, ...this.#tv(id).more }));
      return Response.json({ tvs: [radio, ...tvs] });
    }
    const id = decodeURIComponent(encoded);
    const tv = this.#tv(id);
    if (request.method === "GET") {
      const { on, picture, more } = tv;
      return Response.json({ id, on, ...(on && { picture }), ...more });
    }
    if (!tv.on) return Response.json({}, { status: 409 });
    const body = (await request.json()) as Json;
    if (what === "do") {
      this.commands.push(String(body.command));
      return Response.json({ done: body.command, id });
    }
    const { file, ...extra } = body;
    this.arrived.push({ deviceId: id, image: String(file), extra });
    tv.next = { at: this.time + 5_000 };
    return Response.json({ accepted: true });
  };
}
