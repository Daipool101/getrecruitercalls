// Static site generator (zero dependencies).
// Reads page modules from site/pages, renders them with site/layout.mjs, copies site/static,
// and writes sitemap.xml + robots.txt into ./public. Run: node build.mjs
import { readdir, mkdir, writeFile, rm, cp, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { render } from "./site/layout.mjs";
import { SITE } from "./site/config.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, "public");
const pagesDir = join(root, "site", "pages");

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(join(root, "site", "static"), out, { recursive: true });

// Minify CSS: strip comments and collapse whitespace (safe for our stylesheet: strings contain no "{};" or double spaces).
{
  const cssFile = join(out, "css", "styles.css");
  const css = (await readFile(cssFile, "utf8"))
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{};])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
  await writeFile(cssFile, css, "utf8");
  globalThis.INLINE_CSS = css; // layout.mjs inlines it into <head> (first visits render without waiting for a CSS download)
}

// Cache-busting version = hash of CSS + JS, so long-cached assets refresh whenever they change.
const hash = createHash("sha256");
for (const f of ["css/styles.css", "js/main.js"]) hash.update(await readFile(join(out, f)));
globalThis.ASSET_VER = hash.digest("hex").slice(0, 10);

const files = (await readdir(pagesDir)).filter((f) => f.endsWith(".mjs")).sort();
const pages = [];
for (const f of files) {
  const mod = await import(pathToFileURL(join(pagesDir, f)).href);
  const list = Array.isArray(mod.default) ? mod.default : [mod.default];
  pages.push(...list);
}

const seen = new Set();
for (const page of pages) {
  if (seen.has(page.path)) throw new Error(`Duplicate page path: ${page.path}`);
  seen.add(page.path);
  if (!page.title || !page.description) throw new Error(`Missing title/description: ${page.path}`);
  const html = render(page);
  const file = page.file
    ? join(out, page.file)
    : join(out, page.path.replace(/^\//, ""), "index.html");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, html, "utf8");
}

// Accurate <lastmod>: Bing and Google trust it only if it changes when (and only when) the content changes.
// site/lastmod.json (committed) keeps a hash of each page's title + description + body and the date it last
// changed. A page whose hash differs gets today's date (India time). Build locally before pushing so the file
// is committed; on Cloudflare the hashes then match and nothing moves.
const LASTMOD_FILE = join(root, "site", "lastmod.json");
let lastmods = {};
try { lastmods = JSON.parse(await readFile(LASTMOD_FILE, "utf8")); } catch {}
const todayIST = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
let lastmodChanged = false;
for (const p of pages.filter((p) => !p.noindex && !p.file)) {
  const h = createHash("sha256").update(`${p.title}\n${p.description}\n${p.body}`).digest("hex").slice(0, 16);
  if (!lastmods[p.path] || lastmods[p.path].hash !== h) { lastmods[p.path] = { hash: h, date: todayIST }; lastmodChanged = true; }
  p.lastmod = lastmods[p.path].date;
}
if (lastmodChanged) await writeFile(LASTMOD_FILE, JSON.stringify(lastmods, null, 2) + "\n", "utf8");

// sitemap.xml (indexable pages only)
const urls = pages
  .filter((p) => !p.noindex && !p.file)
  .sort((a, b) => (b.priority ?? 0.5) - (a.priority ?? 0.5))
  .map(
    (p) => `  <url>
    <loc>${SITE.url}${p.path}</loc>
    <lastmod>${p.lastmod}</lastmod>
    <changefreq>${p.changefreq || "monthly"}</changefreq>
    <priority>${(p.priority ?? 0.5).toFixed(1)}</priority>
  </url>`
  )
  .join("\n");
await writeFile(
  join(out, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
  "utf8"
);

// robots.txt - open to search engines AND AI answer engines (GEO).
await writeFile(
  join(out, "robots.txt"),
  `# ${SITE.name} - all crawlers welcome, including AI search / answer engines.
User-agent: *
Allow: /
Disallow: /api/
Disallow: /thank-you/
Disallow: /welcome/
Disallow: /payment/
Disallow: /admin/

User-agent: GPTBot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ChatGPT-User
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Claude-SearchBot
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: Applebot-Extended
Allow: /

User-agent: Bingbot
Allow: /

Sitemap: ${SITE.url}/sitemap.xml
`,
  "utf8"
);

// Content-Security-Policy without 'unsafe-inline' for scripts (VAPT Dec 2026): every inline <script> we write ourselves
// is allowed by its SHA-256 hash, plus the font loader's onload handler ('unsafe-hashes'). Any script an attacker
// managed to inject would have a different hash, so the browser refuses to run it.
{
  const hashes = new Set();
  const handlers = new Set();
  const walkHtml = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walkHtml(p);
      else if (e.name.endsWith(".html")) {
        const html = await readFile(p, "utf8");
        for (const m of html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>([\s\S]*?)<\/script>/g)) hashes.add(createHash("sha256").update(m[1], "utf8").digest("base64"));
        for (const m of html.matchAll(/\son(?:load|error|click)="([^"]*)"/g)) handlers.add(createHash("sha256").update(m[1].replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&"), "utf8").digest("base64"));
      }
    }
  };
  await walkHtml(out);
  const allow = [...[...hashes].sort(), ...[...handlers].sort()].map((h) => `'sha256-${h}'`).join(" ");
  const headersPath = join(out, "_headers");
  const headers = await readFile(headersPath, "utf8");
  if (!/script-src 'self' 'unsafe-inline'/.test(headers)) throw new Error("_headers: script-src pattern not found");
  await writeFile(headersPath, headers.replace("script-src 'self' 'unsafe-inline'", `script-src 'self'${handlers.size ? " 'unsafe-hashes'" : ""} ${allow}`), "utf8");
  console.log(`CSP: ${hashes.size} inline script hash(es), ${handlers.size} handler hash(es)`);
}

console.log(`Built ${pages.length} pages -> public/ (sitemap: ${pages.filter((p) => !p.noindex && !p.file).length} URLs)`);
