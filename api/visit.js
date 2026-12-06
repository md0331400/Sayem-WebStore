// POST/GET /api/visit — privacy-light anonymous traffic-source aggregation.
//
// Counts ONE visit per browser session (the client gates this with a
// sessionStorage flag). The website function normalizes the payload and
// forwards it to the backend analytics beacon (E1), which stores only
// aggregate daily counters. No IPs, no cookies, no device identifiers,
// no raw query strings, no identity. Values are normalized here;
// unknown/garbage input falls back to "Unknown". Always 204, best-effort.

const BACKEND_API_URL =
  (process.env.BACKEND_API_URL || "https://apiamisayem.vercel.app").replace(/\/$/, "");

const SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._'&-]{0,39}$/;
const CAMPAIGN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
const TYPES = new Set(["Search", "Social", "Messaging", "Referral", "Direct", "Other", "Unknown"]);

/** Keep only safe, public landing-path shapes; drop queries and exotic paths. */
function normalizeLanding(raw) {
  let p = String(raw || "");
  if (!p.startsWith("/")) return "";
  p = p.split("?")[0].split("#")[0];
  if (p.length > 80) return "";
  if (/^\/(app|game)\/[a-z0-9-]{1,80}$/.test(p)) return p;
  const first = p.split("/")[1] || "";
  if (/^[a-z-]{0,20}$/.test(first)) return first ? `/${first}` : "/";
  return "";
}

const CANON = {
  facebook: "Facebook", google: "Google", instagram: "Instagram", tiktok: "TikTok",
  youtube: "YouTube", twitter: "Twitter", x: "X", whatsapp: "WhatsApp",
  messenger: "Messenger", reddit: "Reddit", linkedin: "LinkedIn", pinterest: "Pinterest",
  snapchat: "Snapchat", telegram: "Telegram", direct: "Direct", bing: "Bing", duckduckgo: "DuckDuckGo",
};

/** Canonical display key so aggregate counters join with signup source names. */
function sourceKey(source) {
  const s = String(source || "").trim();
  if (!SOURCE_RE.test(s)) return "Unknown";
  const low = s.toLowerCase();
  if (CANON[low]) return CANON[low];
  return s.replace(/[.'&]/g, "").replace(/\s+/g, "_").slice(0, 40) || "Unknown";
}

async function forwardVisit(payload) {
  try {
    await fetch(`${BACKEND_API_URL}/v1/analytics/visit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // aggregation is best-effort; never fail the visitor's request
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST" && req.method !== "GET") {
    res.status(405).send("");
    return;
  }
  // NOTE: GET is kept intentionally alongside POST (contract E1 is
  // POST-only). The GET path is pre-existing website-function legacy:
  // older analytics beacons / image-pixel style calls send the visit as
  // query parameters. Both methods normalize to the same payload and
  // forward it to the backend E1 endpoint via POST.

  let payload = {};
  try {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 2048) break;
      }
      payload = JSON.parse(body || "{}");
    } else {
      const q = new URL(req.url, "http://internal.local").searchParams;
      payload = { source: q.get("source"), sourceType: q.get("type"), campaign: q.get("campaign"), landing: q.get("landing") };
    }
  } catch {
    payload = {};
  }

  const source = SOURCE_RE.test(String(payload.source || "").trim()) ? String(payload.source).trim() : "Unknown";
  const sourceType = TYPES.has(payload.sourceType) ? payload.sourceType : "Unknown";
  const campaign = CAMPAIGN_RE.test(String(payload.campaign || "").trim()) ? String(payload.campaign).trim() : "";
  const landing = normalizeLanding(payload.landing);
  const sKey = sourceKey(source);

  // E1 body: only the normalized, non-empty fields (closed schema).
  const forward = { source: sKey, sourceType };
  if (campaign) forward.campaign = campaign;
  if (landing) forward.landing = landing;
  await forwardVisit(forward);

  res.status(204).send("");
};
