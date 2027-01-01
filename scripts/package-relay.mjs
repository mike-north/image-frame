// Makes dist/relay.js, the file that a release holds: the bundle, then the licenses of what is in it.
import { readFileSync, writeFileSync } from "node:fs";
import { bundledPackages, notices } from "./notices.mjs";

const folders = bundledPackages(JSON.parse(readFileSync("dist/bundle-meta.json", "utf8")));
if (folders.length === 0) throw new Error("No packages found in the bundle, which can't be right.");
writeFileSync("dist/relay.js", `${readFileSync("dist/index.js", "utf8")}\n${notices(folders)}`);
