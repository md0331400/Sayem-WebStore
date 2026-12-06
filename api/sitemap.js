// ============================================================
// api/sitemap.js — dynamic sitemap built from REAL backend app records.
// Served at /sitemap.xml via vercel.json rewrite.
//
// • Only genuine public URLs (home, list pages, info pages, app/game pages).
// • No admin/login/UTM URLs, ever.
// • lastmod is emitted only when a record carries a real timestamp.
// ============================================================

const BACKEND_API_URL =
  (process.env.BACKEND_API_URL || "https://apiamisayem.vercel.app").replace(/\/$/, "");

const FALLBACK_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://sayemwebstore.vercel.app/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>
  <url><loc>https://sayemwebstore.vercel.app/apps</loc><changefreq>daily</changefreq><priority>0.9</priority></url>
  <url><loc>https://sayemwebstore.vercel.app/games</loc><changefreq>daily</changefreq><priority>0.9</priority></url>
</urlset>
`;

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Backend catalog (A1, limit=200 pages) normalized to the legacy app shape. */
async function fetchCatalog(normalizeAppPublic) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (cursor) qs.set("cursor", cursor);
    const data = await fetchJson(`${BACKEND_API_URL}/v1/apps?${qs.toString()}`);
    if (!data || !Array.isArray(data.items)) return null;
    for (const a of data.items) {
      const n = normalizeAppPublic(a);
      if (n) items.push(n);
    }
    cursor = data.meta?.nextCursor || null;
    if (!cursor) break;
  }
  return items;
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/xml; charset=utf-8");

  let apps = null;
  try {
    const { normalizeAppPublic } = await import("../api-client.js");
    apps = await fetchCatalog(normalizeAppPublic);
  } catch {
    apps = null;
  }

  let xml;
  let usedFallback = true;
  try {
    const { buildSitemapXml } = await import("../seo-utils.js");
    xml = buildSitemapXml(apps || []);
    usedFallback = false;
  } catch {
    xml = FALLBACK_XML;
  }

  // Edge-cache the generated sitemap; serve stale while revalidating.
  if (!usedFallback && apps && apps.length) {
    res.setHeader("Cache-Control", "s-maxage=1800, stale-while-revalidate=86400");
  } else {
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=600");
  }
  res.status(200).send(xml);
};
