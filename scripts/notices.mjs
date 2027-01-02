import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PACKAGE = /^.*node_modules\/((?:@[^/]+\/)?[^/]+)/;

/** The files whose code is in the bundle, from esbuild's metafile. */
export const bundledFiles = ({ outputs }) =>
  Object.values(outputs).flatMap(({ inputs }) =>
    Object.keys(inputs).filter((file) => inputs[file].bytesInOutput > 0),
  );

/** The folders of the packages that those files belong to. */
export const packagesOf = (files) => [
  ...new Set(files.map((file) => PACKAGE.exec(file)?.[0]).filter(Boolean)),
];

/** Some packages come with the code of others already in their files, each under a "#region" line. */
export function packagesInside(text) {
  const paths = [...text.matchAll(/^\/\/#region (.*node_modules\/.*)$/gm)];
  return [...new Set(paths.map(([, path]) => PACKAGE.exec(path)[1]))];
}

/**
 * The licenses of those packages as one comment. They ask for a copy of their license to go with
 * their code, and the bundle is the only file that reaches a person's account. `inside` names the
 * packages that aren't installed themselves. Their licenses are kept in the folder `kept`.
 */
export function notices(folders, inside, kept) {
  const installed = folders.map((folder) => {
    const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    const files = readdirSync(folder).filter((file) => /^(licen[cs]e|notice)/i.test(file));
    if (!files.some((file) => /^licen/i.test(file))) throw missing(name, "in its package");
    return section(
      `${name} ${version}`,
      files.sort().map((file) => join(folder, file)),
    );
  });
  const others = inside.map((name) => {
    const file = join(kept, `${name.replace("/", "+")}.txt`);
    if (!existsSync(file)) throw missing(name, `at ${file}`);
    return section(name, [file]);
  });
  const text = [
    "This file contains code from these packages.",
    ...[...installed, ...others].sort(),
  ];
  return `/*\n${text.join("\n\n----\n\n").replaceAll("*/", "* /")}\n*/\n`;
}

const section = (title, files) =>
  [title, ...files.map((file) => readFileSync(file, "utf8").trim())].join("\n\n");

const missing = (name, where) =>
  new Error(`There is no license ${where} for ${name}, so its code can't be released.`);

/** The same for a whole bundle, from esbuild's metafile. */
export function noticesOf(metafile) {
  const files = bundledFiles(metafile);
  const folders = packagesOf(files);
  if (folders.length === 0)
    throw new Error("No packages found in the bundle, which can't be right.");
  const inside = new Set(files.flatMap((file) => packagesInside(readFileSync(file, "utf8"))));
  // The fonts aren't packages, but their license asks for the same.
  const fonts = files.includes("src/fonts.ts") ? ["instrument-sans", "young-serif"] : [];
  return notices(folders, [...inside, ...fonts], join(import.meta.dirname, "licenses"));
}
