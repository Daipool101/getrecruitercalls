// Tell Bing (and other IndexNow engines: Yandex, Seznam, Naver) which pages changed. They re-crawl within minutes
// instead of days. Bing also powers ChatGPT search and Microsoft Copilot.
//   npm run indexnow                      → submits only pages whose <lastmod> in the LIVE sitemap changed since the
//                                           last submission from this computer (state: tools/.indexnow-state.json)
//   npm run indexnow -- --all             → submits every URL in the sitemap (use rarely)
//   npm run indexnow -- /pricing/ /refer/ → submits only these paths
// Run it after a deploy is live (Cloudflare finishes ~1 minute after git push).
// Why "changed only": Bing asks sites to submit new/updated URLs, not the same unchanged list again and again.
import { readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SITE } from "../site/config.mjs";

const KEY = "f76646b503a9ed9de711edb3f7310e93"; // public by design: served at /<key>.txt to prove we own the site
const host = new URL(SITE.url).host;
const STATE = join(dirname(fileURLToPath(import.meta.url)), ".indexnow-state.json");

const argv = process.argv.slice(2);
const paths = argv.filter((a) => a.startsWith("/"));
const all = argv.includes("--all");

let state = {};
try { state = JSON.parse(await readFile(STATE, "utf8")); } catch {}

let urls, sitemap = [];
if (paths.length) {
  urls = paths.map((p) => SITE.url + p);
} else {
  const xml = await (await fetch(`${SITE.url}/sitemap.xml?nocache=${Date.now()}`)).text();
  sitemap = [...xml.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)].map((m) => ({ url: m[1], lastmod: m[2] }));
  urls = sitemap.filter((u) => all || state[u.url] !== u.lastmod).map((u) => u.url);
}

if (!urls.length) {
  console.log("IndexNow: nothing changed since the last submission. Use --all to resend everything.");
  process.exit(0);
}

const keyCheck = await fetch(`${SITE.url}/${KEY}.txt`);
if (!keyCheck.ok || (await keyCheck.text()).trim() !== KEY) {
  console.error(`Key file ${SITE.url}/${KEY}.txt is not live yet - deploy first.`);
  process.exit(1);
}

const res = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "Content-Type": "application/json; charset=utf-8" },
  body: JSON.stringify({ host, key: KEY, keyLocation: `${SITE.url}/${KEY}.txt`, urlList: urls }),
});
const ok = res.status === 200 || res.status === 202;
console.log(`IndexNow: submitted ${urls.length} URL(s) → HTTP ${res.status} ${ok ? "(accepted)" : await res.text()}`);
for (const u of urls) console.log("  " + u);
if (ok && sitemap.length) {
  for (const u of sitemap) if (urls.includes(u.url)) state[u.url] = u.lastmod;
  await writeFile(STATE, JSON.stringify(state, null, 2) + "\n", "utf8");
}
process.exit(ok ? 0 : 1);
