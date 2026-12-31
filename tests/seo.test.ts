// SEO launch basics: one canonical, one set of social tags, valid
// JSON-LD, robots + sitemap pointing at the canonical root, and a
// real 1200x630 preview image. Hash routes are views, not separate
// indexable URLs, so the sitemap lists the root only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const html = read("index.html");
const count = (needle: string) => html.split(needle).length - 1;

describe("seo head", () => {
  test("single canonical, title and description on the apex domain", () => {
    expect(count('rel="canonical"')).toBe(1);
    expect(html).toContain('<link rel="canonical" href="https://inksentinel.xyz/" />');
    expect(count("<title>")).toBe(1);
    expect(count('name="description"')).toBe(1);
    expect(html).toContain('name="robots" content="index,follow');
    expect(html).not.toContain("www.inksentinel.xyz");
  });

  test("single OG and Twitter set with absolute preview image", () => {
    for (const tag of [
      'property="og:title"', 'property="og:description"',
      'property="og:image"', 'property="og:url"',
      'name="twitter:card"', 'name="twitter:title"',
      'name="twitter:description"', 'name="twitter:image"',
    ]) {
      expect(count(tag)).toBe(1);
    }
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('property="og:image" content="https://inksentinel.xyz/og.png"');
    expect(count('property="og:image:secure_url"')).toBe(1);
    expect(html).toContain('property="og:image:secure_url" content="https://inksentinel.xyz/og.png"');
    expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />');
    expect(html).toContain('property="og:image:width" content="1200"');
    expect(html).toContain('property="og:image:height" content="630"');
    expect(html).toContain('name="twitter:site" content="@InkSentinel_"');
    expect(html).not.toContain('content="data:image/svg+xml');
  });

  test("JSON-LD parses and describes the real site only", () => {
    const match = html.match(
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
    );
    expect(match).not.toBeNull();
    const data = JSON.parse(match![1]!);
    const types = data["@graph"].map((node: { "@type": string }) => node["@type"]);
    expect(types).toEqual(["WebSite", "WebApplication"]);
    expect(JSON.stringify(data)).toContain("https://inksentinel.xyz/");
    expect(JSON.stringify(data)).not.toMatch(/aggregateRating|reviewCount|price/);
  });

  test("static landing copy inside root for non-JS crawlers, one h1", () => {
    const rootStart = html.indexOf("data-generated-space-root");
    const noscript = html.indexOf("<noscript>");
    const shell = html.slice(rootStart, noscript);
    expect(shell).toContain("<h1>Look inside a Hookit launch.</h1>");
    expect(shell).toContain("One ticker can hide several contracts.");
    expect(shell).toContain("published weights");
    expect(shell).toContain("No paid scores");
    expect(shell).toContain('href="/#scanner"');
    expect(shell).toContain('href="/#token"');
    expect(count("<h1>")).toBe(1);
    expect(html).toContain("<noscript>");
    expect(html).toContain("JavaScript is required to run the InkSentinel scanner.");
  });
});

describe("seo files", () => {
  test("robots allows crawling, blocks the API, names the sitemap", () => {
    const robots = read("public/robots.txt");
    expect(robots).toContain("User-agent: *");
    expect(robots).toContain("Allow: /");
    expect(robots).toContain("Disallow: /actions");
    expect(robots).toContain("Sitemap: https://inksentinel.xyz/sitemap.xml");
  });

  test("sitemap lists crawlable pages only, no hash views", () => {
    const sitemap = read("public/sitemap.xml");
    expect(sitemap).toContain("<loc>https://inksentinel.xyz/</loc>");
    expect(sitemap).not.toContain("#");
    expect(sitemap.split("<url>").length - 1).toBe(3);
    expect(sitemap).toContain("<loc>https://inksentinel.xyz/spectra</loc>");
    expect(sitemap).toContain("<loc>https://inksentinel.xyz/status</loc>");
  });

  test("manifest parses and points at a shipped icon", () => {
    const manifest = JSON.parse(read("public/site.webmanifest"));
    expect(manifest.name).toBe("InkSentinel");
    expect(manifest.start_url).toBe("/");
    expect(manifest.icons[0].src).toBe("/icon.svg");
    expect(read("public/icon.svg")).toContain("<svg");
  });

  test("apple-touch-icon is a real 180x180 PNG, in manifest and headers", () => {
    // Emitted at build time from base64 in vite.config.ts (push path is
    // UTF-8 only); decode it here and check the PNG header.
    const config = read("vite.config.ts");
    const b64 = [...config.matchAll(/'([A-Za-z0-9+/=]{40,})',/g)]
      .map((m) => m[1])
      .join("");
    const png = Buffer.from(b64, "base64");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(180);
    expect(png.readUInt32BE(20)).toBe(180);
    const manifest = JSON.parse(read("public/site.webmanifest"));
    expect(manifest.icons.map((i: { src: string }) => i.src)).toContain("/apple-touch-icon.png");
    expect(read("public/_headers")).toContain("/apple-touch-icon.png");
  });

  test("og.png is a real 1200x630 PNG", () => {
    const png = readFileSync(join(root, "public/og.png"));
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  });

  test("static SEO files get cache headers, assets stay immutable", () => {
    const headers = read("public/_headers");
    expect(headers).toContain("/robots.txt");
    expect(headers).toContain("/sitemap.xml");
    expect(headers).toContain("/og.png");
    expect(headers).toContain("max-age=31536000, immutable");
  });
});
