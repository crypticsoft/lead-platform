import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Guard the "no I/O" rule: kernel sources may not import node:* or reach for time/randomness.
const dir = new URL(".", import.meta.url);
const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

describe("kernel purity", () => {
  it.each(sources)("%s has no I/O imports or ambient time/randomness", (file) => {
    const text = readFileSync(new URL(file, dir), "utf8");
    expect(text).not.toMatch(/from\s+["']node:/);
    expect(text).not.toMatch(/Date\.now\(|new Date\(\)|Math\.random\(|fetch\(/);
  });
});
