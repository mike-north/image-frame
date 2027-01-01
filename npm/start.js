#!/usr/bin/env node
// An older Node can't even load the relay, so this says so first.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major > 22 || (major === 22 && minor >= 19)) {
  // Node still calls its SQLite an experiment, which would only worry whoever reads the app's log.
  const { emitWarning } = process;
  process.emitWarning = (warning, ...rest) => {
    if (!String(warning).startsWith("SQLite is an experimental")) {
      emitWarning.call(process, warning, ...rest);
    }
  };
  await import("./relay.js");
} else {
  console.error(
    `image-frame needs Node 22.19 or later, and this is ${process.versions.node}. Get a newer one at https://nodejs.org .`,
  );
  process.exitCode = 1;
}
