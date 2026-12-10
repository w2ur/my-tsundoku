import { serwist } from "@serwist/next/config";

export default serwist({
  swSrc: "src/app/sw.ts",
  swDest: "public/sw.js",
  // Landing images are for online first visits, not the offline app shell.
  // public/og-image.html is a screenshot source: @serwist/next maps it to the
  // URL /public/og-image (404), and one 404 aborts the whole precache install.
  globIgnores: ["public/landing/**", "public/og-image.html"],
});
