// Writes the page of the REST API from openapi.json. With --check, it only says whether the page still matches.
// It stops at anything in openapi.json that it doesn't know, so that the page never leaves something out.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const METHODS = ["get", "put", "post", "patch", "delete"];
const JSON_TYPE = "application/json";
const SOURCE = "https://github.com/mike-north/image-frame";

// ---- Text

const escaped = (text) =>
  String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** One line of Markdown, of which the descriptions use only `code` and **bold**. */
const line = (text) =>
  text
    .split(/(`[^`]+`)/)
    .map((part, i) =>
      i % 2
        ? `<code>${escaped(part.slice(1, -1))}</code>`
        : escaped(part).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>"),
    )
    .join("");

/** Paragraphs and lists. A paragraph that starts with `**Words.**` gets them as a heading of that level. */
function prose(text, level) {
  const blocks = text.split("\n").reduce((found, each) => {
    const kind = each.startsWith("- ") ? "ul" : "p";
    if (each === "") found.push({ kind: "" });
    else if (found.at(-1)?.kind === kind) found.at(-1).lines.push(each);
    else found.push({ kind, lines: [each] });
    return found;
  }, []);
  return blocks
    .filter(({ kind }) => kind)
    .map(({ kind, lines }) => {
      if (kind === "ul") {
        return `<ul>\n${lines.map((each) => `<li>${line(each.slice(2))}</li>`).join("\n")}\n</ul>`;
      }
      const whole = lines.join(" ");
      const [, title, rest] = (level && /^\*\*([^*]+)\.\*\* (.+)$/.exec(whole)) || [];
      return title
        ? `<h${level} id="about-${idOf(title)}">${line(title)}</h${level}>\n<p>${line(rest)}</p>`
        : `<p>${line(whole)}</p>`;
    })
    .join("\n");
}

const idOf = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const list = (words, last = "or") =>
  words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")}${words.length > 2 ? "," : ""} ${last} ${words.at(-1)}`;
const sentence = (text) => text[0].toUpperCase() + text.slice(1);
const number = (value) => value.toLocaleString("en-US");
const pretty = (value) => JSON.stringify(value, null, 2);
const block = (text, label) =>
  `<figure>\n<figcaption>${label}</figcaption>\n<pre><code>${escaped(text)}</code></pre>\n</figure>`;

// ---- The page

/** Throws if a part of the description has something that the page wouldn't show. */
function known(part, place, names) {
  for (const name of Object.keys(part)) {
    if (!names.split(" ").includes(name)) {
      throw new Error(
        `The page of the API doesn't know "${name}" in ${place}. Teach it in ${SELF}.`,
      );
    }
  }
}
/** The page takes this for granted, so it can't say anything else. */
function mustBe(value, expected, what) {
  if (JSON.stringify(value) !== JSON.stringify(expected)) {
    throw new Error(
      `The page says that ${what}, which openapi.json no longer does. Teach it in ${SELF}.`,
    );
  }
}
const SELF = "scripts/build-api-page.mjs";

export function buildPage(api) {
  known(api, "openapi.json", "openapi info servers security tags paths components");
  known(api.info, "info", "title version summary description");
  known(api.components, "components", "securitySchemes parameters responses schemas");
  const follow = (part) =>
    part.$ref
      ? part.$ref
          .slice(2)
          .split("/")
          .reduce((at, name) => at[name], api)
      : part;
  const nameOf = (schema) => schema.$ref?.split("/").at(-1);

  const shown = new Set();
  const linkTo = (name) => {
    shown.add(name);
    return `<a href="#${idOf(name)}-fields">${name}</a>`;
  };

  /** What a value can be, in a few words. */
  function typeOf(schema, place) {
    if (schema.$ref) return linkTo(nameOf(schema));
    known(
      schema,
      place,
      "type anyOf items format enum minimum maximum minLength maxLength default description example properties required additionalProperties",
    );
    if (schema.additionalProperties !== undefined) {
      mustBe(schema.additionalProperties, true, `${place} can hold anything`);
    }
    if (schema.anyOf) return list(schema.anyOf.map((each) => typeOf(each, place)));
    const types = [schema.type ?? "anything"].flat();
    const words = types.map((type) => {
      if (type === "string" && schema.format) {
        const word = { "date-time": "time", uri: "link" }[schema.format];
        if (!word)
          throw new Error(`The page doesn't know the format ${schema.format}, in ${place}.`);
        return word;
      }
      if (type === "array")
        return `list of ${schema.items.properties ? "objects" : typeOf(schema.items, place)}`;
      return type === "integer" ? "whole number" : type === "boolean" ? "true or false" : type;
    });
    const some = schema.enum?.filter((value) => value !== null) ?? [];
    // Most descriptions explain each value. The others need the list.
    const unsaid = some.filter((value) => !schema.description?.includes(`\`${value}\``));
    const limits = [
      unsaid.length > 0 &&
        `one of ${some.map((each) => `<code>${escaped(each)}</code>`).join(", ")}`,
      range(schema.minLength, schema.maxLength, " characters"),
      range(schema.minimum, schema.maximum, ""),
      schema.default !== undefined && `${escaped(JSON.stringify(schema.default))} if left out`,
    ].filter(Boolean);
    return [list(words), ...limits].join(", ");
  }
  const range = (least, most, unit) =>
    least !== undefined && most !== undefined
      ? `${number(least)} to ${number(most)}${unit}`
      : least !== undefined
        ? `at least ${number(least)}${unit}`
        : most !== undefined && `at most ${number(most)}${unit}`;

  const item = (name, about, description, inside = "") =>
    `<div>\n<dt><code>${escaped(name)}</code>${about && ` <span>${about}</span>`}</dt>\n<dd>${description ? prose(description) : ""}${inside}</dd>\n</div>`;

  /** Every field of an object. In a request, it matters which ones are needed. */
  function fields(schema, place, asked) {
    const items = Object.entries(schema.properties).map(([name, part]) => {
      const needed = schema.required?.includes(name);
      const type = typeOf(part, `${place}.${name}`);
      const others = (schema.oneOf ?? [])
        .filter((choice) => !choice.required.includes(name))
        .flatMap(({ required }) => required.map((each) => `<code>${each}</code>`));
      const isChoice = schema.oneOf?.some(({ required }) => required.includes(name));
      const need = isChoice ? `needed, or ${list(others)} instead` : needed ? "needed" : "optional";
      const about = asked ? `${type}, ${need}` : type;
      if (!asked && !needed)
        throw new Error(`${place}.${name} can be missing, and the page doesn't say so.`);
      const inner = part.type === "array" ? part.items : part;
      // A list's own fields are shown below it, so nothing looks at what else its items say.
      if (inner !== part && inner.properties)
        known(inner, `${place}.${name}`, "type required properties");
      const inside = inner.properties ? fields(inner, `${place}.${name}`, asked) : "";
      return item(name, about, part.description, inside);
    });
    return `<dl>\n${items.join("\n")}\n</dl>`;
  }

  // ---- Requests

  const errors = new Map(
    follow(
      follow({ $ref: "#/components/schemas/Error" }).properties.error,
    ).properties.code.enum.map((code) => [
      code,
      { statuses: new Set(), meanings: new Map(), headers: new Set() },
    ]),
  );

  /** The codes in an answer's description, as `code`: what it means. */
  function codesOf(description, place) {
    const parts = description.split(/`(\w+)`: /);
    if (parts[0] !== "" || parts.length < 3) {
      throw new Error(`${place} doesn't start with a code: ${description}`);
    }
    return parts.flatMap((code, i) => (i % 2 ? [[code, sentence(parts[i + 1].trim())]] : []));
  }

  // What every request can answer is explained once, at the end of the page.
  const operations = Object.values(api.paths).flatMap((entry) =>
    METHODS.flatMap((method) => entry[method] ?? []),
  );
  const isShared = (status, response) =>
    operations.every(({ responses }) => responses[status]?.$ref === (response.$ref ?? "none"));
  const common = Object.entries(operations[0].responses)
    .filter(([status, each]) => isShared(status, each))
    .flatMap(([status, each]) => codesOf(follow(each).description, status))
    .map(([code]) => `<a href="#error-${code}"><code>${code}</code></a>`);

  const [server] = api.servers;
  const base = server.url.replace(/\{(\w+)\}/g, (_, name) => server.variables[name].default);

  function request(path, method, operation, shared) {
    const id = operation.operationId;
    known(operation, id, "operationId tags summary description parameters requestBody responses");
    const parameters = [...shared, ...(operation.parameters ?? [])].map(follow);
    let address = path;
    const query = [];
    for (const each of parameters) {
      known(each, `${id} ${each.name}`, "name in required description schema example");
      const example = each.example;
      if (example === undefined) throw new Error(`${id} has no example for ${each.name}.`);
      if (each.in === "path") address = address.replace(`{${each.name}}`, example);
      else if (each.in === "query") query.push(`${each.name}=${encodeURIComponent(example)}`);
      else
        throw new Error(`${id} takes ${each.name} in the ${each.in}, which the page doesn't know.`);
    }
    const url = `${base}${address}${query.length ? `?${query.join("&")}` : ""}`;
    const body = operation.requestBody;
    let asked = "";
    let sent = "";
    if (body) {
      known(body, `${id}'s body`, "required content");
      mustBe(body.required, true, `${id}'s body is needed`);
      const { schema, example } = content(body, `${id}'s body`);
      const whole = follow(schema);
      known(whole, `${id}'s body`, "type description properties required oneOf");
      asked = `<h4>Send as JSON</h4>\n${whole.description ? prose(whole.description) : ""}\n${fields(whole, nameOf(schema), true)}`;
      sent = pretty(example);
    }
    const curl = [
      `curl${method === "get" || (method === "post" && body) ? "" : ` -X ${method.toUpperCase()}`} "${url}"`,
      `-H "Authorization: Bearer $RELAY_KEY"`,
      ...(body ? [`-d '${sent.replaceAll("'", "'\\''")}'`] : []),
    ].join(" \\\n  ");

    const answers = [];
    const refusals = [];
    for (const [status, each] of Object.entries(operation.responses)) {
      const response = follow(each);
      const place = `${id}'s answer ${status}`;
      known(response, place, "description content headers");
      const { schema, example } = content(response, place);
      const headers = Object.entries(response.headers ?? {}).map(([name, header]) => {
        known(header, `${place}'s ${name}`, "required description schema");
        mustBe(header.required, true, `${place}'s ${name} is always there`);
        return item(name, `header, ${typeOf(header.schema, place)}`, header.description);
      });
      if (status.startsWith("2")) {
        answers.push(
          `<h4>Answer</h4>\n<p><strong>${status}</strong> ${line(response.description)} Its fields: ${typeOf(schema, place)}.</p>`,
          headers.length > 0 ? `<dl>\n${headers.join("\n")}\n</dl>` : "",
          block(pretty(example), "Example answer"),
        );
      } else {
        if (nameOf(schema) !== "Error") throw new Error(`${place} isn't an Error.`);
        for (const [code, meaning] of codesOf(response.description, place)) {
          const found = errors.get(code);
          if (!found) throw new Error(`${place} names ${code}, which isn't in Error.`);
          found.statuses.add(status);
          for (const header of headers) found.headers.add(header);
          found.meanings.set(meaning, [...(found.meanings.get(meaning) ?? []), operation]);
          if (isShared(status, each)) continue;
          refusals.push(
            `<div>\n<dt><a href="#error-${code}"><code>${code}</code></a> <span>${status}</span></dt>\n<dd><p>${line(meaning)}</p></dd>\n</div>`,
          );
        }
      }
    }
    const takes = parameters.map((each) =>
      item(
        each.name,
        `${each.in === "query" ? "after the question mark, " : ""}${typeOf(each.schema, id)}, ${each.required ? "needed" : "optional"}`,
        each.description,
      ),
    );
    return [
      `<section id="${id}">`,
      `<h3>${line(operation.summary)}</h3>`,
      `<p class="address"><code><b>${method.toUpperCase()}</b> ${escaped(path)}</code></p>`,
      operation.description ? prose(operation.description) : "",
      block(curl, "Example request"),
      takes.length > 0 ? `<h4>In the address</h4>\n<dl>\n${takes.join("\n")}\n</dl>` : "",
      asked,
      ...answers,
      "<h4>Errors</h4>",
      refusals.length > 0 ? `<dl class="short">\n${refusals.join("\n")}\n</dl>` : "",
      `<p>${refusals.length > 0 ? "And" : "Only"} those that any request can give: ${list(common, "and")}.</p>`,
      "</section>",
    ]
      .filter(Boolean)
      .join("\n");
  }

  function content(part, place) {
    known(part.content, place, JSON_TYPE);
    const media = part.content[JSON_TYPE];
    known(media, place, "schema example");
    const example = media.example ?? follow(media.schema).example;
    if (example === undefined) throw new Error(`${place} has no example.`);
    return { schema: media.schema, example };
  }

  const all = Object.entries(api.paths).flatMap(([path, entry]) => {
    known(entry, path, `parameters ${METHODS.join(" ")}`);
    return METHODS.filter((method) => entry[method]).map((method) => {
      const operation = entry[method];
      if (
        operation.tags?.length !== 1 ||
        !api.tags.some(({ name }) => name === operation.tags[0])
      ) {
        throw new Error(`${operation.operationId} isn't in exactly one group of "tags".`);
      }
      return { operation, html: request(path, method, operation, entry.parameters ?? []) };
    });
  });
  const groups = api.tags.map((tag) => {
    known(tag, "tags", "name description");
    return { ...tag, all: all.filter(({ operation }) => operation.tags[0] === tag.name) };
  });

  // ---- What the answers hold

  const objects = [];
  // Going through the fields of one can show another.
  for (const name of shown) {
    const schema = api.components.schemas[name];
    known(schema, name, "type description required properties example");
    objects.push(
      `<section id="${idOf(name)}-fields">\n<h3>${name}</h3>\n${schema.description ? prose(schema.description) : ""}\n${fields(schema, name)}\n</section>`,
    );
  }

  // ---- Errors

  const error = api.components.schemas.Error;
  known(error, "Error", "type required properties example");
  const sentences = api.info.description.split(/\n+|(?<=\.) (?=[A-Z])/);
  const refusals = [...errors].map(([code, { statuses, meanings, headers }]) => {
    const everywhere = [...meanings.values()].flat().length === all.length;
    const means = [...meanings].map(([meaning, from]) => {
      const links = from.map(
        ({ operationId, summary }) => `<a href="#${operationId}">${line(summary)}</a>`,
      );
      return `<p>${line(meaning)}</p>\n<p class="from">${everywhere && meanings.size === 1 ? "Any request" : links.join("; ")}</p>`;
    });
    // A code that no request gives is explained in the introduction.
    const said = meanings.size > 0 ? [] : sentences.filter((each) => each.includes(`\`${code}\``));
    for (const each of said) {
      const [, status] = new RegExp(`(\\d{3}) with (?:the code )?\`${code}\``).exec(each) ?? [];
      if (status) statuses.add(status);
    }
    if (statuses.size === 0) throw new Error(`Nothing explains the error ${code}.`);
    return `<div>\n<dt id="error-${code}"><code>${code}</code> <span>${[...statuses].join(", ")}</span></dt>\n<dd>${[...means, ...said.map((each) => `<p>${line(each)}</p>`)].join("\n")}${headers.size > 0 ? `\n<dl>\n${[...headers].join("\n")}\n</dl>` : ""}</dd>\n</div>`;
  });

  // ---- The address and the key

  known(server, "servers", "url description variables");
  const schemes = Object.values(api.components.securitySchemes);
  if (api.servers.length !== 1 || schemes.length !== 1 || schemes[0].scheme !== "bearer") {
    throw new Error("The page knows only one address and one kind of key.");
  }
  mustBe(
    api.security,
    [{ [Object.keys(api.components.securitySchemes)[0]]: [] }],
    "each request needs a key",
  );
  mustBe(schemes[0].type, "http", "the key is sent in a header");
  known(schemes[0], "securitySchemes", "type scheme description");
  const variables = Object.entries(server.variables).map(([name, { description }]) =>
    item(`{${name}}`, "", description),
  );

  const intro = prose(api.info.description, 3);
  const topics = [...intro.matchAll(/<h3 id="([^"]+)">(.*?)<\/h3>/g)];
  const entry = (id, text, inside = "") => `<li><a href="#${id}">${text}</a>${inside}</li>`;
  const entries = (items) => `\n<ul>\n${items.join("\n")}\n</ul>\n`;
  const contents = [
    entry("about", "How it works", entries(topics.map(([, id, title]) => entry(id, title)))),
    entry("address", "Address and key"),
    ...groups.map(({ name, all }) =>
      entry(
        idOf(name),
        escaped(name),
        entries(all.map(({ operation }) => entry(operation.operationId, line(operation.summary)))),
      ),
    ),
    entry("answers", "Fields of the answers"),
    entry("errors", "Every error"),
  ];

  return `<!doctype html>
<!-- Made from openapi.json by ${SELF}. Change those, not this. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(api.info.title)}: the REST API</title>
<meta name="description" content="Every request, answer and error of the REST API, with examples.">
<meta name="theme-color" content="#dfa994">
<style>${STYLE}</style>
</head>
<body>
<a class="skip" href="#main">Skip to the content</a>
<header>
<p><a href="/">Image Frame</a></p>
<h1>The REST API</h1>
<p>${line(api.info.summary)} This page has every request, answer and error. For tools, there is <a href="${SOURCE}/blob/main/openapi.json">openapi.json</a>, from which it is made.</p>
</header>
<div class="page">
<nav aria-label="On this page">
<ul>
${contents.join("\n")}
</ul>
</nav>
<main id="main" tabindex="-1">
<section id="about">
<h2>How it works</h2>
${intro}
</section>
<section id="address">
<h2>Address and key</h2>
<p>${line(server.description)}: <code>${escaped(server.url)}</code></p>
<p>Relays on Cloudflare and in Docker have this API. One that runs with npx has none.</p>
<dl>
${variables.join("\n")}
</dl>
<p>Send the key with each request, as <code>Authorization: Bearer</code> and then the key.</p>
${prose(schemes[0].description)}
</section>
${groups
  .map(
    ({ name, description, all }) =>
      `<section id="${idOf(name)}">\n<h2>${escaped(name)}</h2>\n${description ? prose(description) : ""}${all.map(({ html }) => html).join("\n")}\n</section>`,
  )
  .join("\n")}
<section id="answers">
<h2>Fields of the answers</h2>
<p>Every field is always there. Times are text, as in the examples.</p>
${objects.join("\n")}
</section>
<section id="errors">
<h2>Every error</h2>
${fields(error, "Error")}
${block(pretty(error.example), "Example error")}
<h3 id="codes">Codes</h3>
<dl>
${refusals.join("\n")}
</dl>
</section>
</main>
</div>
<footer><p><a href="/">Image Frame</a> <a href="${SOURCE}">The code</a></p></footer>
</body>
</html>
`;
}

const STYLE = `
@font-face{font-family:'Young Serif';src:url(/young-serif.woff2) format('woff2');font-display:swap}
@font-face{font-family:'Instrument Sans';src:url(/instrument-sans-400.woff2) format('woff2');font-weight:400;font-display:swap}
@font-face{font-family:'Instrument Sans';src:url(/instrument-sans-600.woff2) format('woff2');font-weight:600;font-display:swap}
*{box-sizing:border-box}
html{scroll-padding-top:1.5rem}
body{margin:0;background:#fff;color:#2c1530;font:400 1.0625rem/1.55 'Instrument Sans',system-ui,sans-serif;overflow-wrap:break-word}
a{color:inherit}a:hover{text-decoration-thickness:2px}
:focus-visible{outline:3px solid #2c1530;outline-offset:3px}
main:focus{outline:none}
h1,h2{font-family:'Young Serif',Georgia,serif;font-weight:400;line-height:1.1}
h1{margin:0 0 .75rem;font-size:clamp(2.1rem,4.5vw,3.4rem)}
h2{margin:4.5rem 0 1.25rem;font-size:clamp(1.8rem,3.2vw,2.5rem)}
h3{margin:3rem 0 .5rem;font-size:1.3rem;line-height:1.25}
h4{margin:2rem 0 .5rem;font-size:1rem}
strong,b,h3,h4{font-weight:600}
p,ul,dl{margin:0 0 1rem}
ul{padding-left:1.25rem}
code{border-radius:1px;background:#f8efe9;box-shadow:0 0 0 .18em #f8efe9;font:.9em/1.5 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.skip{position:absolute;left:1rem;top:1rem;z-index:1;padding:.75rem 1rem;background:#fff}
.skip:not(:focus){clip-path:inset(50%)}
header{padding:1.5rem max(1.5rem,calc((100% - 70rem)/2)) 2.5rem;background:#dfa994}
header p{max-width:38rem;margin:0}
header p:first-child{margin-bottom:2.5rem;font:400 1.3rem 'Young Serif',Georgia,serif}
header p:first-child a{display:inline-block;padding:.5rem 0;text-decoration:none}
.page{max-width:73rem;margin:0 auto;padding:2rem 1.5rem 4rem}
nav ul{margin:0;padding:0;list-style:none}
nav ul ul{padding-left:1rem;border-left:1px solid #d9c7d3}
nav a{display:block;padding:.35rem 0;text-decoration:none}
nav>ul>li>a{font-weight:600}
nav a:hover{text-decoration:underline}
main{min-width:0;max-width:44rem}
main>section:first-child>h2{margin-top:2.5rem}
.address code{font-size:1rem}
figure{margin:1.25rem 0}
figcaption{margin-bottom:.35rem;font-size:.95rem;color:#6a5870}
pre{margin:0;padding:1rem;border-radius:8px;background:#f8efe9;white-space:pre-wrap}
pre code{background:none;box-shadow:none;font-size:.85rem}
dl>div{padding:.75rem 0;border-top:1px solid #d9c7d3}
dt code{font-weight:600}
dt span code{font-weight:400}
dt span,.from{color:#6a5870;font-size:.95rem}
dd{margin:.25rem 0 0}
dd p,dd ul{margin:0 0 .5rem}
dd dl{margin:.5rem 0 0 .25rem;padding-left:1rem;border-left:3px solid #eec5b2}
.short>div{padding:.5rem 0}
footer{padding:1.5rem max(1.5rem,calc((100% - 70rem)/2));border-top:1px solid #d9c7d3}
footer a{display:inline-block;margin-right:1.5rem;padding:.5rem 0}
@media (min-width:62rem){.page{display:grid;grid-template-columns:16rem minmax(0,1fr);gap:4rem}nav{position:sticky;top:0;align-self:start;max-height:100vh;padding:1.5rem 0;overflow-y:auto;font-size:.95rem}}
@media print{nav,.skip{display:none}}
`;

// ---- Run as a program

const PAGE = new URL("../home/drafts/api.html", import.meta.url);
const read = (url) => readFileSync(url, "utf8").replaceAll("\r\n", "\n");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = buildPage(JSON.parse(read(new URL("../openapi.json", import.meta.url))));
  if (!process.argv.includes("--check")) writeFileSync(PAGE, page);
  else if (read(PAGE) !== page) {
    console.error("home/drafts/api.html doesn't match openapi.json. Run `pnpm build:api-page`.");
    process.exit(1);
  }
}
