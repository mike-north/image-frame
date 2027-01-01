// Makes dist/relay.js, the file that a release holds: the bundle, then the licenses of what is in it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundledFiles, notices, packagesInside, packagesOf } from "./notices.mjs";

const files = bundledFiles(JSON.parse(readFileSync("dist/bundle-meta.json", "utf8")));
const folders = packagesOf(files);
if (folders.length === 0) throw new Error("No packages found in the bundle, which can't be right.");
const inside = new Set(files.flatMap((file) => packagesInside(readFileSync(file, "utf8"))));
// The fonts in src/fonts.ts. They aren't packages, but their license asks for the same.
const fonts = ["instrument-sans", "young-serif"];
const licenses = notices(folders, [...inside, ...fonts], join(import.meta.dirname, "licenses"));
writeFileSync("dist/relay.js", `${readFileSync("dist/index.js", "utf8")}\n${licenses}`);
