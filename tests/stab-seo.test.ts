// Phase 5 SEO stabilization (2026-12-31): a dedicated crawlable
// Spectra URL beside the hash routes. Hash views stay views; / and
// /spectra are the indexable URLs. Copy must stay truthful: official
// contract, ignore-CA-in-replies/DMs warning, no return promises, no
// fake ratings or prices in structured data.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const CA = "0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88";
const spectra = read("public/spectra.html");
const countIn = (haystack: string, needle: string) =>
  haystack.split(needle).length - 1;

describe("spectra crawlable page", () => {
  test("single canonical, title, description, OG and Twitter set on /spectra", () => {
    expect(countIn(spectra, 'rel="canonical"')).toBe(1);
    expect(spectra).toContain(
      '<link rel="canonical" href="https://inksentinel.xyz/spectra" />',
    );
    expect(spectra).toContain(
      '<meta property="og:url" content="https://inksentinel.xyz/spectra" />',
    );
    expect(countIn(spectra, "<title>")).toBe(1);
    expect(countIn(spectra, 'name="description"')).toBe(1);
    for (const tag of [
      'property="og:title"', 'property="og:description"',
      'property="og:image"', 'name="twitter:card"',
      'name="twitter:title"', 'name="twitter:description"',
      'name="twitter:image"',
    ]) {
      expect(countIn(spectra, tag)).toBe(1);
    }
    expect(spectra).toContain(
      'property="og:image" content="https://inksentinel.xyz/og.png"',
    );
    expect(spectra).toContain('name="twitter:site" content="@InkSentinel_"');
    expect(spectra).toContain('name="robots" content="index,follow');
    expect(spectra).not.toContain("www.inksentinel.xyz");
  });

  test("official contract and ignore-CA warning are in the static copy", () => {
    expect(spectra).toContain(CA);
    expect(spectra).toContain("Ignore any contract address in replies or DMs");
    expect(spectra).toContain("Spectra ($ISPEC)");
    expect(countIn(spectra, "<h1>")).toBe(1);
    // Links onward to the live app views and the Hookit listing.
    expect(spectra).toContain('href="/#token"');
    expect(spectra).toContain(
      `href="https://www.hookit.fun/token/${CA}"`,
    );
  });

  test("no return promises, fake ratings or prices anywhere on the page", () => {
    expect(spectra).not.toMatch(
      /guaranteed|will (?:rise|moon|pump)|price target|aggregateRating|reviewCount|ratingValue/i,
    );
    expect(spectra).toContain(
      "Nothing on this page is financial advice or a promise of return",
    );
    const match = spectra.match(
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
    );
    expect(match).not.toBeNull();
    const data = JSON.parse(match![1]!);
    expect(data["@type"]).toBe("WebPage");
    expect(data.url).toBe("https://inksentinel.xyz/spectra");
    expect(JSON.stringify(data)).toContain(CA);
    expect(JSON.stringify(data)).not.toMatch(/aggregateRating|"price"|offers/);
  });

  test("page needs no inline script, so the production CSP allows it", () => {
    // script-src is 'self' without 'unsafe-inline'; allowed scripts
    // are the JSON-LD data block and the same-origin theme init
    // (reaudit13, so /spectra follows the saved theme like /status).
    const scripts = spectra.match(/<script[^>]*>/g) ?? [];
    expect(scripts).toEqual([
      '<script src="/theme-init.js">',
      '<script type="application/ld+json">',
    ]);
  });
});

describe("discovery files", () => {
  test("sitemap lists root, /status and /spectra only, no hash views", () => {
    const sitemap = read("public/sitemap.xml");
    expect(sitemap).toContain("<loc>https://inksentinel.xyz/</loc>");
    expect(sitemap).toContain("<loc>https://inksentinel.xyz/spectra</loc>");
    expect(sitemap).not.toContain("#");
    expect(sitemap).toContain("<loc>https://inksentinel.xyz/status</loc>");
    expect(sitemap.split("<url>").length - 1).toBe(3);
  });

  test("robots still allows crawling, blocks the API, names the sitemap", () => {
    const robots = read("public/robots.txt");
    expect(robots).toContain("User-agent: *");
    expect(robots).toContain("Allow: /");
    expect(robots).toContain("Disallow: /actions");
    expect(robots).toContain("Sitemap: https://inksentinel.xyz/sitemap.xml");
  });

  test("existing redirects preserved, spectra aliases added", () => {
    const redirects = read("public/_redirects");
    expect(redirects).toContain(
      "https://www.inksentinel.xyz/* https://inksentinel.xyz/:splat 301",
    );
    for (const line of [
      "/scanner /#scanner 302", "/monitor /#monitor 302",
      "/radar /#radar 302", "/alerts /#alerts 302",
      "/methodology /#methodology 302", "/token /#token 302",
      "/privacy /#privacy 302", "/terms /#terms 302",
    ]) {
      expect(redirects).toContain(line);
    }
    expect(redirects).toContain("/ispec /spectra 301");
    expect(redirects).toContain("/spectra/ /spectra 301");
    // No rule may shadow the static page itself.
    expect(redirects).not.toMatch(/^\/spectra\s/m);
  });

  test("spectra page revalidates like the shell, assets stay immutable", () => {
    const headers = read("public/_headers");
    expect(headers).toContain("/spectra\n  Cache-Control: no-cache");
    expect(headers).toContain("/index.html\n  Cache-Control: no-cache");
    expect(headers).toContain("max-age=31536000, immutable");
  });

  test("homepage static copy links the spectra page with contract and warning", () => {
    const html = read("index.html");
    expect(html).toContain('href="/spectra"');
    expect(html).toContain(CA);
    expect(html).toContain("Ignore any contract address in replies or DMs");
    // Hash token view link stays for existing navigation.
    expect(html).toContain('href="/#token"');
    expect(countIn(html, 'rel="canonical"')).toBe(1);
    expect(html).toContain(
      '<link rel="canonical" href="https://inksentinel.xyz/" />',
    );
  });
});
