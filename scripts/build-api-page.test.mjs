import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Validator } from "@cfworker/json-schema";
import { buildPage } from "./build-api-page.mjs";

const api = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
const page = buildPage(api);
const changed = (change) => {
  const other = structuredClone(api);
  change(other);
  return () => buildPage(other);
};
const text = (html) =>
  html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const shown = text(page).replace(/\s+/g, " ");
const plain = (markdown) =>
  markdown
    .replace(/^- /gm, "")
    .replace(/`|\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
const operations = Object.values(api.paths).flatMap(({ parameters, ...methods }) =>
  Object.values(methods),
);

/** The part of the page about one request, field list or error. */
const partAbout = (id) => page.split(`<section id="${id}">`)[1]?.split("</section>")[0];

test("every request is there, with an example to copy, its answer and its errors", () => {
  assert.equal(operations.length, 9);
  for (const { operationId, responses } of operations) {
    const part = partAbout(operationId);
    assert.ok(part, operationId);
    assert.match(part, /curl .*https:\/\/relay\.example\/api\/v1\//);
    assert.match(part, /Example answer/);
    assert.doesNotMatch(text(part.match(/<pre>.*?<\/pre>/s)[0]), /[{}]\w+_id[{}]/);
    for (const response of Object.values(responses)) {
      const { description } = response.$ref
        ? api.components.responses[response.$ref.split("/").at(-1)]
        : response;
      for (const [, code] of description.matchAll(/`(\w+)`: /g)) {
        assert.ok(part.includes(`href="#error-${code}"`), `${operationId} ${code}`);
      }
    }
  }
});

test("every error code is explained, and so is every code of a failed task", () => {
  for (const code of api.components.schemas.Error.properties.error.properties.code.enum) {
    const about = page.split(`<dt id="error-${code}">`)[1]?.split("</dd>")[0];
    assert.match(about ?? "", /<span>\d{3}.*<dd><p>.{10}/s, code);
  }
  for (const code of api.components.schemas.Task.properties.error_code.enum.filter(Boolean)) {
    assert.ok(partAbout("task-fields").includes(`<li><code>${code}</code>: `), code);
  }
});

test("no description and no field is left out", () => {
  const walk = (part, place) => {
    if (typeof part !== "object" || part === null || place.endsWith("/example")) return;
    if (typeof part.description === "string") {
      // What stands before a colon or at the start can look different on the page.
      for (const each of part.description.split(/\n+|`\w+`: |(?<=\.) (?=`\w+`: )/)) {
        const words = plain(each).replace(/^[a-z]/, "");
        const inHeading = words.replace(/^[^.]+\. /, "");
        assert.ok(shown.includes(words) || shown.includes(inHeading), `${place}: ${words}`);
      }
    }
    for (const name of Object.keys(part.properties ?? {})) {
      assert.ok(page.includes(`<dt><code>${name}</code>`), `${place}.${name}`);
    }
    for (const [name, inner] of Object.entries(part)) walk(inner, `${place}/${name}`);
  };
  const { info, servers, tags, paths, components } = api;
  walk({ info, tags, paths, components, variables: servers[0].variables }, "");
});

test("the examples are what the API takes and gives", () => {
  const inlined = (part) => {
    if (Array.isArray(part)) return part.map(inlined);
    if (typeof part !== "object" || part === null) return part;
    if (part.$ref) {
      return inlined(api.components[part.$ref.split("/")[2]][part.$ref.split("/")[3]]);
    }
    const whole = Object.fromEntries(
      Object.entries(part).map(([name, each]) => [name, inlined(each)]),
    );
    return whole.properties ? { additionalProperties: false, ...whole } : whole;
  };
  let seen = 0;
  const check = (media, place) => {
    const schema = inlined(media.schema);
    const example = media.example ?? schema.example;
    const { valid, errors } = new Validator(schema, "2020-12").validate(example);
    assert.ok(valid, `${place}: ${JSON.stringify(errors)}`);
    seen++;
  };
  for (const { operationId, requestBody, responses } of operations) {
    if (requestBody) check(requestBody.content["application/json"], operationId);
    for (const [status, response] of Object.entries(responses)) {
      check(inlined(response).content["application/json"], `${operationId} ${status}`);
    }
  }
  assert.ok(seen > 50);
});

test("works without scripts, and every link on the page leads somewhere", () => {
  assert.doesNotMatch(page, /<script|\son\w+=|javascript:/i);
  const ids = [...page.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
  assert.deepEqual(ids, [...new Set(ids)]);
  for (const [, id] of page.matchAll(/href="#([^"]+)"/g)) {
    assert.ok(ids.includes(id), id);
  }
  // Nobody can skip a level of headings with a screen reader.
  const levels = [...page.matchAll(/<h([1-6])/g)].map(([, level]) => Number(level));
  assert.equal(levels.filter((level) => level === 1).length, 1);
  for (const [i, level] of levels.entries()) assert.ok(level <= (levels[i - 1] ?? 0) + 1);
});

test("text in the description can't become HTML", () => {
  const html = changed((other) => {
    other.paths["/frames"].get.description = 'A <b onclick="x">& `<i>`';
  })();
  assert.ok(html.includes("A &lt;b onclick=&quot;x&quot;&gt;&amp; <code>&lt;i&gt;</code>"));
});

test("stops at what it wouldn't show", () => {
  const list = (other) => other.paths["/frames"].get;
  for (const [change, says] of [
    [(other) => (list(other).deprecated = true), /doesn't know "deprecated"/],
    [(other) => (other.components.schemas.Task.properties.etag.pattern = "a"), /"pattern"/],
    [(other) => (other.webhooks = {}), /"webhooks"/],
    [
      (other) => delete list(other).responses[200].content["application/json"].example,
      /no example/,
    ],
    [(other) => (list(other).responses[409].description = "No maker."), /start with a code/],
    [(other) => (list(other).tags = ["Other"]), /exactly one group/],
    [(other) => (other.security = []), /each request needs a key/],
    [
      (other) =>
        (other.components.responses.Unauthorized.headers["WWW-Authenticate"].deprecated = true),
      /"deprecated"/,
    ],
    [
      (other) => (other.components.schemas.FrameList.properties.limits.items.minProperties = 1),
      /"minProperties"/,
    ],
    [
      (other) => (other.paths["/frames/{frame_id}"].patch.requestBody.required = false),
      /body is needed/,
    ],
    [
      (other) => other.components.schemas.Error.properties.error.properties.code.enum.push("new"),
      /Nothing explains the error new/,
    ],
  ]) {
    assert.throws(changed(change), says);
  }
});
