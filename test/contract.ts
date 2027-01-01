import { type Schema, Validator } from "@cfworker/json-schema";
import openapi from "../openapi.json";

// biome-ignore lint/suspicious/noExplicitAny: parts of a JSON document, which the lookups below check.
type Json = any;

const METHODS = ["get", "post", "put", "patch", "delete"];

const at = (ref: string): Json =>
  ref
    .slice(2)
    .split("/")
    .reduce((part: Json, name) => part[name], openapi);

/** Follows a reference, and says where the thing is, so that what is shared counts as one. */
const follow = (part: Json, place: string): [Json, string] =>
  part.$ref ? [at(part.$ref), part.$ref] : [part, place];

/** The codes that an answer's description names, such as `resting`. */
const codesIn = ({ description }: Json): string[] =>
  at("#/components/schemas/Error").properties.error.properties.code.enum.filter((code: string) =>
    description.includes(`\`${code}\`:`),
  );

/** Puts every reference in its place. With `closed`, a field that isn't described is a mistake. */
export function inlined(schema: Json, closed = false): Json {
  if (Array.isArray(schema)) return schema.map((part) => inlined(part, closed));
  if (typeof schema !== "object" || schema === null) return schema;
  if (schema.$ref) return inlined(at(schema.$ref), closed);
  const result = Object.fromEntries(
    Object.entries(schema).map(([name, part]) => [name, inlined(part, closed)]),
  );
  return closed && schema.properties ? { additionalProperties: false, ...result } : result;
}

function mustMatch(value: unknown, schema: Json, what: string): void {
  const { valid, errors } = new Validator(inlined(schema, true) as Schema, "2020-12").validate(
    value,
  );
  if (valid) return;
  const why = errors.map(({ instanceLocation, error }) => `${instanceLocation}: ${error}`);
  throw new Error(`${what} isn't as openapi.json says.\n${why.join("\n")}`);
}

/** Compares what really happens with openapi.json, and remembers what was seen. */
export class Contract {
  readonly #seen = new Set<string>();

  /** Throws if an answer isn't one that the description promises. `path` starts after /api/v1. */
  async check(method: string, path: string, body: unknown, answer: Response): Promise<void> {
    const what = `${method} ${path}: ${answer.status}`;
    const { pathname } = new URL(path, "https://relay.example");
    const template = Object.keys(openapi.paths).find((name) =>
      new RegExp(`^${name.replace(/\{\w+\}/g, "[^/]+")}$`).test(pathname),
    );
    const operation = template && (openapi.paths as Json)[template][method.toLowerCase()];
    const given = (await answer.clone().json()) as Json;
    if (!operation) {
      // Any other address still answers in the way that the introduction describes.
      const { code } = given.error ?? {};
      if (!["unauthorized", "not_allowed", "not_found"].includes(code))
        throw new Error(`${what}: ${code}`);
      mustMatch(given, { $ref: "#/components/schemas/Error" }, what);
      this.#seen.add(code);
      return;
    }
    if (!operation.responses[answer.status]) throw new Error(`${what} isn't in openapi.json.`);
    const [promised, place] = follow(
      operation.responses[answer.status],
      `${method.toLowerCase()} ${template} ${answer.status}`,
    );
    mustMatch(given, promised.content["application/json"].schema, what);
    if (!answer.headers.get("Content-Type")?.startsWith("application/json")) {
      throw new Error(`${what} isn't marked as JSON.`);
    }
    for (const [name, { required }] of Object.entries<Json>(promised.headers ?? {})) {
      if (required && !answer.headers.has(name)) throw new Error(`${what} has no ${name}.`);
    }
    if (answer.ok) {
      // What the relay takes must be something that the description allows.
      const asked = operation.requestBody?.content["application/json"].schema;
      if (asked) mustMatch(body, asked, `The body of ${what}`);
      this.#seen.add(place);
      return;
    }
    const { code } = given.error;
    if (!codesIn(promised).includes(code)) {
      throw new Error(`${what} has the code ${code}, which its description doesn't name.`);
    }
    this.#seen.add(code).add(`${place} ${code}`);
  }

  /** What the description promises and nothing has shown yet. */
  unseen(): string[] {
    const promised = this.#answers().flatMap(({ place, status, codes }) => {
      if (status < 400) return [place];
      // An error without a code in its description would never be checked.
      return codes.length > 0 ? codes.map((code) => `${place} ${code}`) : [`${place} (no code)`];
    });
    const codes = at("#/components/schemas/Error").properties.error.properties.code.enum;
    return [...new Set([...promised, ...codes])].filter((one) => !this.#seen.has(one));
  }

  /** Each error code that the description names, with the status it comes with. */
  promisedCodes(): [code: string, status: number][] {
    return this.#answers().flatMap(({ status, codes }) =>
      codes.map((code): [string, number] => [code, status]),
    );
  }

  #answers(): { place: string; status: number; codes: string[] }[] {
    return Object.entries<Json>(openapi.paths).flatMap(([path, item]) =>
      METHODS.filter((method) => item[method]).flatMap((method) =>
        Object.entries<Json>(item[method].responses).flatMap(([status, response]) => {
          const [answer, place] = follow(response, `${method} ${path} ${status}`);
          return { place, status: Number(status), codes: codesIn(answer) };
        }),
      ),
    );
  }
}
