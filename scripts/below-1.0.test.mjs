import assert from "node:assert/strict";
import { test } from "node:test";
import { isBelow1 } from "./below-1.0.mjs";

test("versions below 1.0 pass", () => {
  for (const version of ["0.0.1", "0.3.2", "0.10.0", "0.99.99", "0.4.0-beta.1"]) {
    assert.equal(isBelow1(version), true, version);
  }
});

test("1.0, its prereleases, later versions and anything odd are stopped", () => {
  const stopped = ["1.0.0", "1.0.0-rc.0", "1.2.3", "2.0.0", "10.0.0", "v0.3.2", " 1.0.0", "01.0.0"];
  for (const version of [...stopped, "0.3", "0.3.2\n1.0.0", "", null, undefined, 0]) {
    assert.equal(isBelow1(version), false, String(version));
  }
});
