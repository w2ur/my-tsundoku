import { describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/entry", () => ({ enterApp: vi.fn(async () => undefined) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import LandingPage from "./LandingPage";
import Footer from "./Footer";
import { PreferencesProvider } from "@/lib/preferences";
import { LANDING, CODE_URL } from "@/lib/landing";
import { STAGES } from "@/lib/constants";
import { PRIVACY_PATHS } from "@/lib/privacy/routes";

function page(locale: "fr" | "en"): { html: string; doc: Document } {
  const html = renderToStaticMarkup(
    <PreferencesProvider>
      <LandingPage locale={locale} />
    </PreferencesProvider>,
  );
  return { html, doc: new DOMParser().parseFromString(html, "text/html") };
}

describe.each(["fr", "en"] as const)("LandingPage (%s)", (locale) => {
  const content = LANDING[locale];
  // French assets keep their historical names; English ones are -en.
  const suffix = locale === "en" ? "-en" : "";

  // Regression: x-live-performance-tsundoku-lcp-no-fetchpriority — the light mobile
  // screenshot is the LCP element and was requested at Medium priority, 1.09 s late.
  it("hints the light screenshot (LCP) as high priority, and only that one", () => {
    const { doc } = page(locale);
    const light = doc.querySelector(`img[src$="pile-a_acheter-light${suffix}.webp"]`);
    const dark = doc.querySelector(`img[src$="pile-a_acheter-dark${suffix}.webp"]`);
    expect(light?.getAttribute("fetchpriority")).toBe("high");
    expect(dark?.hasAttribute("fetchpriority")).toBe(false);
  });

  it("has one h1 and one filled CTA to /add, with the reassurance line", () => {
    const { doc } = page(locale);
    const h1s = doc.querySelectorAll("h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0].textContent).toBe(content.heroTitle);
    const cta = doc.querySelectorAll('a[href="/add"]');
    expect(cta).toHaveLength(1);
    expect(cta[0].textContent).toBe(content.ctaLabel);
    expect(doc.body.textContent).toContain(content.reassurance);
  });

  it("serves the hero board as a light/dark picture pair", () => {
    const { doc } = page(locale);
    const figure = doc.querySelector("main > figure")!;
    const light = figure.querySelector("picture.theme-light-only")!;
    expect(light.querySelector("source")!.getAttribute("media")).toBe("(min-width: 768px)");
    expect(light.querySelector("source")!.getAttribute("srcset")).toBe(`/landing/board-1440-light${suffix}.webp`);
    const lightImg = light.querySelector("img")!;
    expect(lightImg.getAttribute("src")).toBe(`/landing/pile-a_acheter-light${suffix}.webp`);
    expect(lightImg.getAttribute("loading")).toBeNull();
    expect(lightImg.getAttribute("alt")).toBe(content.screenshotAlt);
    const dark = figure.querySelector("picture.theme-dark-only")!;
    expect(dark.querySelector("source")!.getAttribute("srcset")).toBe(`/landing/board-1440-dark${suffix}.webp`);
    expect(dark.querySelector("img")!.getAttribute("src")).toBe(`/landing/pile-a_acheter-dark${suffix}.webp`);
    expect(dark.querySelector("img")!.getAttribute("loading")).toBe("lazy");
  });

  it("only references landing assets that exist on disk", () => {
    const { doc } = page(locale);
    const srcs = [...doc.querySelectorAll("figure img, figure source")].map(
      (el) => el.getAttribute("src") ?? el.getAttribute("srcset")!,
    );
    expect(srcs.length).toBeGreaterThan(0);
    for (const src of srcs) expect(existsSync(`public${src}`), src).toBe(true);
  });

  it("lists the four piles in STAGES order, amber only on the money piles", () => {
    const { doc } = page(locale);
    const items = [...doc.querySelectorAll("ol > li")];
    expect(items).toHaveLength(4);
    STAGES.forEach((stage, i) => {
      expect(items[i].querySelector("h3")!.textContent).toBe(content.piles[i].name);
      expect(items[i].querySelector("img")!.getAttribute("src")).toContain(`pile-${stage}-light${suffix}.webp`);
      const amber = items[i].querySelector("svg")!.getAttribute("class")!.includes("amber");
      expect(amber).toBe(stage === "a_acheter" || stage === "revendre");
    });
  });

  it("links the source code and renders every FAQ answer in the markup", () => {
    const { doc, html } = page(locale);
    expect(doc.querySelector(`a[href="${CODE_URL}"]`)).toBeTruthy();
    for (const item of content.faq) {
      expect(doc.body.textContent).toContain(item.answer);
    }
    expect(html).toContain("application/ld+json");
    expect(html).not.toMatch(/text-(ink|forest)\/\d+/);
  });

  it("links the privacy card to the notice in the page language", () => {
    const { doc } = page(locale);
    const link = doc.querySelector(`a[href="${PRIVACY_PATHS[locale]}"]`);
    expect(link?.textContent).toBe(content.privacy.noticeLinkLabel);
  });

  it("embeds parseable SoftwareApplication JSON-LD that cannot close its script tag", () => {
    const { doc } = page(locale);
    const script = doc.querySelector('script[type="application/ld+json"]');
    expect(script).toBeTruthy();
    const payload = script!.textContent ?? "";
    const data = JSON.parse(payload);
    expect(data["@type"]).toBe("SoftwareApplication");
    expect(data.name).toBe("My Tsundoku");
    expect(data.offers.price).toBe("0");
    expect(payload).not.toMatch(/<\/script/i);
  });

  // Both landings describe one app: a shared @id is what lets a reader merge them.
  it("carries the one app @id in its language", () => {
    const { doc } = page(locale);
    const data = JSON.parse(doc.querySelector('script[type="application/ld+json"]')!.textContent ?? "");
    expect(data["@id"]).toBe("https://www.my-tsundoku.app/#app");
    expect(data.inLanguage).toBe(locale);
    expect(data.description).toBe(content.metaDescription);
    expect(data.isAccessibleForFree).toBe(true);
  });
});

// Before public/llms.txt, /llms.txt answered 404 with the app's HTML. The file
// quotes the English landing; a copy edit there must reach it too.
describe("public/llms.txt", () => {
  const llms = readFileSync(join(process.cwd(), "public/llms.txt"), "utf-8");
  it("is markdown that quotes the English landing", () => {
    expect(llms.startsWith("# My Tsundoku\n")).toBe(true);
    for (const sentence of [
      LANDING.en.metaDescription,
      LANDING.en.heroSubtitle,
      LANDING.en.reassurance,
      LANDING.en.scan.body,
      LANDING.en.privacy.body,
    ]) {
      expect(llms).toContain(sentence);
    }
  });
  it("links the privacy notice and the code where they live", () => {
    expect(llms).toContain(`(https://www.my-tsundoku.app${PRIVACY_PATHS.en})`);
    expect(llms).toContain(`(${CODE_URL})`);
  });
});

describe("Footer locale override", () => {
  it("renders English on /en regardless of the stored preference", () => {
    const html = renderToStaticMarkup(
      <PreferencesProvider>
        <Footer locale="en" />
      </PreferencesProvider>,
    );
    expect(html).toContain("Made with care by");
    expect(html).toContain("Source code");
    expect(html).toContain(CODE_URL);
    expect(html).toContain(`href="${PRIVACY_PATHS.en}"`);
    expect(html).toContain(">Privacy</a>");
  });
});
