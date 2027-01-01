import { expect, it } from "vitest";
import now from "../openapi.json";
import promised from "./api-v1.json";

// biome-ignore lint/suspicious/noExplicitAny: parts of two JSON documents.
type Json = any;

const same = (a: Json, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What `compare` looks at by itself, and what only explains. */
const COMPARED = new Set(
  "type anyOf enum minimum minLength maximum maxLength required properties items description example examples".split(
    " ",
  ),
);

/** What would break a program that was written for the promised description. */
export function broken(before: Json, after: Json): string[] {
  const found: string[] = [];
  const say = (place: string, what: string) => found.push(`${place}: ${what}`);
  const follow = (document: Json, part: Json): Json =>
    part?.$ref
      ? part.$ref
          .slice(2)
          .split("/")
          .reduce((at: Json, name: string) => at?.[name], document)
      : part;
  const typesOf = (schema: Json): string[] =>
    schema.anyOf
      ? schema.anyOf.map((each: Json) => each.type ?? "object")
      : [schema.type ?? "any"].flat();
  const solid = (document: Json, schema: Json): Json => {
    const some = schema?.anyOf?.find(({ type }: Json) => type !== "null") ?? schema;
    return follow(document, some);
  };

  const compare = (place: string, was: Json, is: Json, direction: "request" | "answer") => {
    const [old, next] = [follow(before, was), follow(after, is)];
    if (!next) return say(place, "is gone");
    const [less, more] = direction === "answer" ? [next, old] : [old, next];
    for (const type of typesOf(less)) {
      if (!typesOf(more).includes(type) && !typesOf(more).includes("any"))
        say(place, `type ${type}`);
    }
    const [from, to] = [solid(before, old), solid(after, next)];
    for (const name of ["minimum", "minLength"]) {
      if (direction === "request" && (to[name] ?? 0) > (from[name] ?? 0)) say(place, name);
    }
    for (const name of ["maximum", "maxLength"]) {
      const limit = Number.POSITIVE_INFINITY;
      if (direction === "request" && (to[name] ?? limit) < (from[name] ?? limit)) say(place, name);
    }
    // Anything else counts as a change, also what JSON Schema can say and this test has never met.
    for (const name of new Set([...Object.keys(from), ...Object.keys(to)])) {
      if (!COMPARED.has(name) && !same(from[name], to[name])) say(place, name);
    }
    if (direction === "request" && to.enum && !from.enum) say(place, "enum");
    if (from.enum || to.enum) {
      for (const value of from.enum ?? []) {
        if (!to.enum?.includes(value)) say(place, `${value} is gone`);
      }
      const open = from.description?.includes("More may be added");
      for (const value of to.enum ?? []) {
        if (direction === "answer" && !from.enum?.includes(value) && !open)
          say(place, `${value} is new`);
      }
    }
    const [must, may] = direction === "answer" ? [from, to] : [to, from];
    for (const name of must.required ?? []) {
      if (!may.required?.includes(name)) say(`${place}.${name}`, "required");
    }
    for (const [name, part] of Object.entries(from.properties ?? {})) {
      compare(`${place}.${name}`, part, to.properties?.[name], direction);
    }
    if (from.items) compare(`${place}[]`, from.items, to.items, direction);
  };
  for (const name of ["servers", "security"]) {
    if (!same(before[name], after[name])) say(name, "changed");
  }
  for (const [name, scheme] of Object.entries<Json>(before.components.securitySchemes)) {
    const next = after.components.securitySchemes[name];
    if (scheme.type !== next?.type || scheme.scheme !== next?.scheme) say(name, "changed");
  }

  const json = (part: Json) => part?.content?.["application/json"]?.schema;
  const codes = (answer: Json): string[] =>
    [...(answer?.description ?? "").matchAll(/`(\w+)`:/g)].map(([, code]) => code ?? "");

  for (const [path, item] of Object.entries<Json>(before.paths)) {
    for (const [method, operation] of Object.entries<Json>(item)) {
      if (method === "parameters") continue;
      const place = `${method} ${path}`;
      const next = after.paths[path]?.[method];
      if (!next) {
        say(place, "is gone");
        continue;
      }
      if (operation.operationId !== next.operationId) say(place, "operationId");
      const named = (document: Json, from: Json, on: Json) =>
        new Map<string, Json>(
          [...(on.parameters ?? []), ...(from.parameters ?? [])]
            .map((each) => follow(document, each))
            .map((each) => [`${each.in} ${each.name}`, each]),
        );
      const [had, has] = [named(before, operation, item), named(after, next, after.paths[path])];
      for (const [name, each] of had) {
        compare(`${place} ${name}`, each.schema, has.get(name)?.schema, "request");
      }
      for (const [name, each] of has) {
        if (each.required && !had.get(name)?.required) say(`${place} ${name}`, "required");
      }
      if (!same(operation.security, next.security)) say(place, "security");
      for (const status of Object.keys(next.responses)) {
        if (/^[123]/.test(status) && !operation.responses[status]) say(place, `${status} is new`);
      }
      if (next.requestBody?.required && !operation.requestBody?.required)
        say(place, "needs a body");
      if (operation.requestBody) {
        compare(`${place} body`, json(operation.requestBody), json(next.requestBody), "request");
      }
      for (const [status, response] of Object.entries<Json>(operation.responses)) {
        const [old, answer] = [follow(before, response), follow(after, next.responses[status])];
        compare(`${place} ${status}`, json(old), json(answer), "answer");
        for (const code of codes(old)) {
          if (!codes(answer).includes(code)) say(`${place} ${status}`, `${code} is gone`);
        }
        for (const header of Object.keys(old.headers ?? {})) {
          if (!answer?.headers?.[header]?.required) say(`${place} ${status}`, `${header} is gone`);
        }
      }
    }
  }
  return found;
}

it("S21: nothing that the REST API promised has gone or changed", () => {
  expect(broken(promised, now)).toEqual([]);
});

it("would notice what breaks a program, and lets additions pass", () => {
  const changed = (change: (document: Json, schemas: Json) => void): string[] => {
    const document = structuredClone(promised) as Json;
    change(document, document.components.schemas);
    return broken(promised, document);
  };
  const post = "/frames/{frame_id}/pictures";
  for (const breaking of [
    (d) => delete d.paths["/setup-links"],
    (d) => delete d.paths[post].post.responses[413],
    (d) => delete d.paths[post].post.responses[202].headers,
    (d) => d.paths["/tasks/{task_id}"].get.parameters.pop(),
    (_, s) => delete s.Task.properties.etag,
    (_, s) => s.Task.required.pop(),
    (_, s) => s.Task.properties.state.enum.push("lost"),
    (_, s) => s.Error.properties.error.properties.code.enum.pop(),
    (_, s) => (s.Frame.properties.name.type = ["string", "null"]),
    (_, s) => (s.Picture.required = ["reference"]),
    (_, s) => (s.Picture.properties.reference.maxLength = 10),
    (_, s) => delete s.Picture.properties.request_id,
    (_, s) => (s.FrameDetails.properties.room.type = "string"),
    (_, s) => (s.Picture.properties.reference.pattern = "^a"),
    (_, s) => (s.Picture.properties.reference.enum = ["a"]),
    (_, s) => (s.Picture.additionalProperties = false),
    (_, s) => (s.Picture.properties.maker_fields.maxProperties = 1),
    (d) => (d.paths["/tasks/{task_id}"].get.parameters[0].schema.default = 5),
    (d) => (d.paths["/setup-links"].post.responses[200] = {}),
    (d) => (d.paths["/setup-links"].post.security = []),
    (d) => (d.components.securitySchemes.key.scheme = "basic"),
    (d) => (d.servers[0].url = "https://{relay}/api/v2"),
  ] satisfies ((document: Json, schemas: Json) => unknown)[]) {
    expect(changed(breaking), String(breaking)).not.toEqual([]);
  }
  expect(
    changed((d, s) => {
      d.paths["/new"] = { get: { responses: {} } };
      d.paths["/setup-links"].post.requestBody = { content: {} };
      s.Task.properties.extra = { type: "string" };
      s.Task.required.push("extra");
      s.Picture.properties.extra = { type: "string" };
      s.Error.properties.error.properties.code.enum.push("new_code");
      s.Task.properties.error_code.enum.push("new_code");
    }),
  ).toEqual([]);
});
