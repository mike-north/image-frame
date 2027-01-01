import { expect, it } from "vitest";
import spec from "../SPEC.md?raw";

const tests = import.meta.glob("./**/*.{test,cases}.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

it("every line of SPEC.md has a test", () => {
  const lines = [...spec.matchAll(/\*\*(S\d+)\.\*\*/g)].map(([, id]) => id);
  const names = Object.values(tests).join("\n");
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter((id) => !names.includes(`"${id}: `))).toEqual([]);
});
