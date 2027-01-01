import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

// package.json has no comments, so each forced version is explained in the doc.
describe("npm overrides", () => {
  it("has a row with a reason and removal condition in docs/test/security-scans.md for every override", () => {
    const { overrides } = JSON.parse(read("package.json")) as { overrides: Record<string, Record<string, string>> };
    const rows = read("docs/test/security-scans.md")
      .split("\n")
      .map((line) => line.split("|").map((cell) => cell.trim()));
    for (const [parent, packages] of Object.entries(overrides)) {
      for (const name of Object.keys(packages)) {
        // | parent | package | forced | replaces | reason | remove when |
        const row = rows.find((cells) => cells[1] === `\`${parent}\`` && cells[2] === `\`${name}\``);
        assert.ok(row?.[5] && row[6], `no complete override row for ${parent} > ${name}`);
      }
    }
  });
});
