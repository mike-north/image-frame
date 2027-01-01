import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

/** A folder that doesn't exist yet, and is deleted after the test. */
export function tempFolder(): string {
  const parent = mkdtempSync(join(tmpdir(), "image-frame-"));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, "data");
}
