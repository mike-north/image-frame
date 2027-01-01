// Makes dist/relay.js, the file that a release holds: the bundle, then the licenses of what is in it.
import { readFileSync, writeFileSync } from "node:fs";
import { noticesOf } from "./notices.mjs";

const licenses = noticesOf(JSON.parse(readFileSync("dist/bundle-meta.json", "utf8")));
writeFileSync("dist/relay.js", `${readFileSync("dist/index.js", "utf8")}\n${licenses}`);
