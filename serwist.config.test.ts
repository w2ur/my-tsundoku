import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import path from "node:path";
import config from "./serwist.config.js";

// Regression: my-tsundoku-sw-precache-404-never-installs — @serwist/next strips
// ".html" from a public/ file's manifest URL ("public/og-image.html" becomes
// "/public/og-image"), which answers 404. Serwist's install throws
// bad-precaching-response on it, so the service worker never activated.
describe("serwist.config precache globs", () => {
  it("ignores every .html file in public/", async () => {
    const { globIgnores } = await config;
    const htmlFiles = readdirSync(path.join(__dirname, "public")).filter((f) =>
      f.endsWith(".html"),
    );
    expect(htmlFiles.length).toBeGreaterThan(0);
    for (const file of htmlFiles) {
      expect(globIgnores).toContain(`public/${file}`);
    }
  });
});
