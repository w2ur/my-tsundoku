// The analytics tag sends the page's path only. The shared privacy notice
// (src/lib/privacy/privacy.common.json, vendored) lists "the page viewed" among
// what is recorded; without data-exclude-search and data-exclude-hash the tracker
// sends the full address, and the server stores query strings and fragments.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const layout = readFileSync(join(__dirname, "layout.tsx"), "utf8");
const tags = [...layout.matchAll(/<Script\b[^>]*\/>/g)].map((m) => m[0]).filter((t) => t.includes("s.revah.paris/u.js"));

describe("the analytics tag", () => {
  it("is loaded once by the root layout", () => {
    expect(tags).toHaveLength(1);
  });
  it("excludes the query string and the fragment", () => {
    expect(tags[0]).toContain('data-exclude-search="true"');
    expect(tags[0]).toContain('data-exclude-hash="true"');
  });
});
