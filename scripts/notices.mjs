import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The folders of the packages whose code is in the bundle, from esbuild's metafile. */
export function bundledPackages({ outputs }) {
  const folders = new Set();
  for (const { inputs } of Object.values(outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
      const folder = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0];
      if (folder && bytesInOutput > 0) folders.add(folder);
    }
  }
  return [...folders];
}

/**
 * The licenses of those packages as one comment. They ask for a copy of their license to go with
 * their code, and the bundle is the only file that reaches a person's account.
 */
export function notices(folders) {
  const parts = folders.map((folder) => {
    const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    const files = readdirSync(folder).filter((file) => /^(licen[cs]e|notice)/i.test(file));
    if (!files.some((file) => /^licen/i.test(file))) {
      throw new Error(`${name} ${version} has no license file, so its code can't be released.`);
    }
    const texts = files.sort().map((file) => readFileSync(join(folder, file), "utf8").trim());
    return `${name} ${version}\n\n${texts.join("\n\n")}`;
  });
  const text = ["This file contains code from these packages.", ...parts.sort()];
  return `/*\n${text.join("\n\n----\n\n").replaceAll("*/", "* /")}\n*/\n`;
}
