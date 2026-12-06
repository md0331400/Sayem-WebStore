// Shared mock backend API for tests (functions / e2e / responsive).
// Implements the API-CONTRACT surface the frontend uses, backed by the
// deterministic fixtures — no Firebase, no network, no production data.
//
// Differences from the real backend (documented, test-only):
//   • A1/A2/A4 pass the stored download URL through as-is (fixtures use
//     example.test hosts; the real backend allowlists GitHub hosts only).
//   • Auth is stubbed: any Bearer "mock-id-token" maps to the most recently
//     signed-up / legacy-logged-in profile; the admin session token is the
//     fixed string "mock-admin-session"; TOTP code "123456" always verifies.
//   • Masking replicates backend lib/mask.js exactly (full-name masking:
//     "Ayesha Khatun" -> "A***n", "Direct Dana" -> "D***a").
//   • GET 200s carry a content-based ETag; a repeat GET whose
//     If-None-Match matches it gets 304 with no body (contract §1.7).
//   • POST /__mock__/reset restores fixture state and clears recorded requests.
//
// Run: import { createMockBackend } from "./mock-backend.mjs";
//      const mock = createMockBackend(); await mock.listen(port, "127.0.0.1");
import http from "node:http";
import { FIXTURE_APPS, FIXTURE_USERS, FIXTURE_ADMINS, FIXTURE_ANALYTICS } from "./fixtures.mjs";
import { buildAppSlugIndex, getAppPath, resolveUpdateStatus } from "../seo-utils.js";

export const MOCK_ADMIN_SESSION = "mock-admin-session";
export const MOCK_TOTP_CODE = "123456";
export const SITE_ORIGIN = "https://sayemwebstore.vercel.app";

const DAY = 86400000;

export function maskEmail(email) {
  const value = String(email || "").trim();
  if (!value || !value.includes("@")) return value ? "***" : "";
  const [local, domain] = value.split("@");
  const tld = domain.includes(".") ? domain.slice(domain.lastIndexOf(".") + 1) : "";
  return `${local.slice(0, 1) || "r"}***@***${tld ? `.${tld}` : ""}`;
}
export function maskPhone(phone) {
  const value = String(phone || "").trim();
  if (value.length < 6) return value ? "***" : "";
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}
export function maskName(name) {
  const value = String(name || "").trim();
  if (!value) return "";
  if (value.length <= 2) return `${value.slice(0, 1)}***`;
  return `${value.slice(0, 1)}***${value.slice(-1)}`;
}

const clone = (v) => JSON.parse(JSON.stringify(v));

function reviewList(app) {
  const reviews = app?.reviews && typeof app.reviews === "object" ? app.reviews : {};
  return Object.entries(reviews).map(([id, r]) => ({ id, ...(r || {}) }));
}
function averageRating(app) {
  const vals = reviewList(app).map((r) => Number(r.rating)).filter((n) => Number.isFinite(n) && n > 0 && n <= 5);
  if (vals.length) return Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1));
  const legacy = Number(app.rating);
  return Number.isFinite(legacy) && legacy > 0 && legacy <= 5 ? legacy : null;
}
function screenshotsOf(app) {
  return [1, 2, 3, 4, 5].map((i) => app[`screenshot${i}`]).filter((s) => typeof s === "string" && s);
}

function projectAppPublic(key, app, slugIndex) {
  const link = typeof app.link === "string" ? app.link.trim() : "";
  const allowed = /^https?:\/\//i.test(link);
  const avg = averageRating(app);
  const count = reviewList(app).filter((r) => Number(r.rating) > 0).length;
  return {
    key,
    name: app.name || "",
    slug: slugIndex?.byKey.get(key) || undefined,
    type: app.category === "Games" ? "game" : "app",
    icon: app.icon,
    imageUrl: app.imageUrl ?? null,
    category: app.category || "",
    description: app.description || "",
    downloadUrl: allowed ? link : undefined,
    downloadAllowed: allowed,
    downloadBlockReason: allowed ? undefined : "no-download-url",
    downloadType: allowed ? "direct" : null,
    downloads: Number(app.downloads) || 0,
    published: app.published !== false,
    featured: Boolean(app.featured),
    developerName: app.developerName ?? null,
    fileSize: app.fileSize ?? null,
    minAndroid: app.minAndroid ?? null,
    changelog: app.changelog ?? null,
    versionName: app.versionName ?? null,
    versionCode: app.versionCode ?? null,
    packageName: app.packageName ?? null,
    screenshots: screenshotsOf(app),
    rating: { average: avg, count },
    createdAt: Number(app.createdAt) || 0,
    updatedAt: Number(app.updatedAt) || 0,
  };
}

function projectReviewPublic(id, r) {
  return {
    reviewId: id,
    rating: Number(r.rating) || 0,
    comment: typeof r.comment === "string" ? r.comment : "",
    userName: typeof r.username === "string" ? r.username : "",
    date: Number(r.date) || 0,
    source: typeof r.source === "string" ? r.source : "review",
  };
}

function projectUserAdmin(key, record, mask = true) {
  const { password, ...base } = { ...(record || {}), key };
  if (!mask) return base;
  return {
    ...base,
    email: base.email ? maskEmail(base.email) : base.email,
    number: base.number ? maskPhone(base.number) : base.number,
    name: base.name ? maskName(base.name) : base.name,
  };
}

function getRangeBounds(range, fromStr, toStr) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  switch (range) {
    case "today": return [startOfToday, Infinity];
    case "yesterday": return [startOfToday - DAY, startOfToday];
    case "7d": return [startOfToday - 6 * DAY, Infinity];
    case "30d": return [startOfToday - 29 * DAY, Infinity];
    case "month": return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), Infinity];
    case "custom": {
      const f = fromStr ? new Date(fromStr + "T00:00:00").getTime() : 0;
      const t = toStr ? new Date(toStr + "T00:00:00").getTime() + DAY : Infinity;
      return [Number.isFinite(f) ? f : 0, Number.isFinite(t) ? t : Infinity];
    }
    default: return [0, Infinity];
  }
}

function signupTs(u) {
  const sg = u?.acquisition?.signup;
  const ts = Number(sg?.signupAt) || Number(u.createdAt) || 0;
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}
function signupSource(u) {
  return u?.acquisition?.signup?.source || u.signupSource || "";
}
function signupType(u) {
  return u?.acquisition?.signup?.sourceType || "";
}
function signupCampaign(u) {
  return u?.acquisition?.signup?.campaign || u.signupCampaign || "";
}
function signupAnswer(u) {
  return u?.acquisition?.userSelectedSource || "";
}

export function createMockBackend() {
  let apps = {};
  let users = {};
  let admins = {};
  let reports = {};
  let ads = [];
  let adStats = { total: 7, perAd: {}, perSlot: {}, daily: {} };
  let settings = { websiteName: "Sayem WebStore", logoUrl: null, adsInitialized: true, adsMaxPerSlot: 2 };
  let analytics = {};
  let requests = [];
  let lastAuthKey = null;
  let idemSeen = new Map();
  let appSeq = 100;
  let userSeq = 100;
  let reportSeq = 100;

  function resetState() {
    apps = clone(FIXTURE_APPS);
    users = clone(FIXTURE_USERS);
    admins = clone(FIXTURE_ADMINS);
    analytics = clone(FIXTURE_ANALYTICS);
    reports = {
      "-Rep1": { username: "Rahim", email: "rahim@example.test", subject: "Broken link", message: "Download 404s", timestamp: Date.now() - 3600000, type: "report_us", source: "report_us" },
    };
    ads = [{
      key: "-Ad000000000000000001",
      name: "Social Bar (effectivecpmnetwork)",
      code: '<script src="https://pl30953956.effectivecpmnetwork.com/6b/e0/7d/6be07d26bb1585e42fa3eafbebc5a187.js"></script>',
      placements: ["floating"],
      enabled: true,
      createdAt: Date.now() - 10 * DAY,
      updatedAt: Date.now() - 10 * DAY,
    }];
    adStats = { total: 7, perAd: { "-Ad000000000000000001": 7 }, perSlot: { floating: 7 }, daily: {} };
    settings = { websiteName: "Sayem WebStore", logoUrl: null, adsInitialized: true, adsMaxPerSlot: 2 };
    requests = [];
    lastAuthKey = null;
    idemSeen = new Map();
    appSeq = 100;
    userSeq = 100;
    reportSeq = 100;
  }
  resetState();

  const slugIndex = () => buildAppSlugIndex(Object.entries(apps).map(([key, v]) => ({ key, ...v })));
  const appsArray = () => Object.entries(apps).map(([key, v]) => ({ key, ...v }));

  function traffic(range, fromStr, toStr) {
    const [from, to] = getRangeBounds(range, fromStr, toStr);
    const inRange = Object.values(users).filter((u) => { const ts = signupTs(u); return ts >= from && ts < to; });
    const bySource = {}, byType = {}, byCampaign = {}, byAnswer = {};
    let attributed = 0, legacy = 0;
    for (const u of inRange) {
      const s = signupSource(u);
      if (!s) { legacy++; continue; }
      attributed++;
      bySource[s] = (bySource[s] || 0) + 1;
      const t = signupType(u);
      if (t) byType[t] = (byType[t] || 0) + 1;
      const c = signupCampaign(u);
      if (c) byCampaign[c] = (byCampaign[c] || 0) + 1;
      const a = signupAnswer(u);
      if (a) byAnswer[a] = (byAnswer[a] || 0) + 1;
    }
    const dayFrom = new Date(Math.min(from, Date.now())).toISOString().slice(0, 10);
    // `to` is exclusive (end of the range); the last included day is to-1ms.
    const dayTo = new Date(Math.min(to === Infinity ? Date.now() : to - 1, Date.now())).toISOString().slice(0, 10);
    const visitsBySource = {}, byLanding = {};
    let totalVisits = 0;
    for (const [day, d] of Object.entries(analytics.daily || {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < dayFrom || day > dayTo) continue;
      totalVisits += Number(d.visits) || 0;
      for (const [s, v] of Object.entries(d.sources || {})) visitsBySource[s] = (visitsBySource[s] || 0) + (Number(v.visits) || 0);
      for (const [lp, v] of Object.entries(d.landing || {})) {
        const path = lp === "~" ? "/" : "/" + lp.split("~").filter(Boolean).join("/");
        byLanding[path] = (byLanding[path] || 0) + (Number(v.visits) || 0);
      }
    }
    const conversion = [...new Set([...Object.keys(visitsBySource), ...Object.keys(bySource)])]
      .map((s) => {
        const visits = visitsBySource[s] || 0;
        const signups = bySource[s] || 0;
        return { source: s, visits, signups, rate: visits > 0 ? ((signups / visits) * 100).toFixed(1) + "%" : "—" };
      })
      .sort((a, b) => b.visits - a.visits);
    return {
      range: range || "all",
      label: range || "all",
      from: from || null,
      to: to === Infinity ? null : to,
      signups: { inRangeCount: inRange.length, attributed, legacy, bySource, byType, byCampaign, byAnswer },
      visits: { total: totalVisits, bySource: visitsBySource, byLanding, downloads: 0, downloadsBySource: {} },
      conversion,
    };
  }

  // Request currently being handled (lets send() answer If-None-Match).
  let activeReq = null;
  /** Content-based ETag for a JSON payload (see send()). */
  function etagFor(payload) {
    const stable = String(payload).replace(/,"generatedAt":"[^"]*"/g, "");
    let h = 5381;
    for (let i = 0; i < stable.length; i++) h = ((h << 5) + h + stable.charCodeAt(i)) >>> 0;
    return `"mock-${h.toString(16)}"`;
  }

  function send(res, status, body, extraHeaders = {}) {
    const payload = body === null ? "" : JSON.stringify(body);
    const headers = {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, content-type, idempotency-key, if-none-match",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      "X-Request-Id": `req_mock_${Date.now()}`,
      ...extraHeaders,
    };
    // ETag/304 (contract §1.7): GET 200s carry a content-based ETag; a
    // repeat GET whose If-None-Match matches gets 304 with no body.
    // `generatedAt` is per-response metadata, not data — it is excluded
    // from the hash so an unchanged catalog keeps a stable ETag.
    if (activeReq?.method === "GET" && status === 200 && body !== null) {
      const etag = etagFor(payload);
      headers.ETag = etag;
      if (activeReq.headers["if-none-match"] === etag) {
        res.writeHead(304, headers);
        res.end("");
        return;
      }
    }
    res.writeHead(status, headers);
    res.end(payload);
  }
  function err(res, status, code, message = code) {
    send(res, status, { error: { code, message, requestId: `req_mock_${Date.now()}` } });
  }
  function page(items, query) {
    const limit = Math.min(Math.max(Number(query.get("limit")) || 200, 1), 200);
    const cursor = Number(query.get("cursor") || "0") || 0;
    const slice = items.slice(cursor, cursor + limit);
    return {
      items: slice,
      meta: { count: slice.length, total: items.length, limit, nextCursor: cursor + limit < items.length ? String(cursor + limit) : null },
    };
  }
  function adminAuth(req) {
    const h = req.headers.authorization || "";
    return h === `Bearer ${MOCK_ADMIN_SESSION}`;
  }
  function userAuth(req) {
    const h = req.headers.authorization || "";
    if (h !== "Bearer mock-id-token") return null;
    return lastAuthKey ? users[lastAuthKey] || null : null;
  }

  const server = http.createServer(async (req, res) => {
    activeReq = req;
    const url = new URL(req.url, "http://mock");
    const path = url.pathname;
    const query = url.searchParams;
    let body = {};
    try {
      const raw = await new Promise((resolve) => {
        let b = "";
        req.on("data", (c) => (b += c));
        req.on("end", () => resolve(b));
      });
      body = raw ? JSON.parse(raw) : {};
    } catch { body = {}; }
    requests.push({ method: req.method, path, query: Object.fromEntries(query.entries()), body: clone(body), ifNoneMatch: req.headers["if-none-match"] || null, at: Date.now() });

    // CORS preflight (the real backend allows the frontend origin).
    if (req.method === "OPTIONS") return send(res, 204, null);

    // ---- test-only introspection ----
    if (path === "/__mock__/requests" && req.method === "GET") return send(res, 200, { requests });
    if (path === "/__mock__/reset" && req.method === "POST") { resetState(); return send(res, 200, { reset: true }); }

    const idemKey = req.headers["idempotency-key"] || body.idempotencyKey || null;

    // ---- A1 list apps ----
    if (path === "/v1/apps" && req.method === "GET") {
      let items = appsArray().filter((a) => a.published !== false);
      const idx = slugIndex();
      const sort = query.get("sort") || "newest";
      if (sort === "downloads") items.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
      else if (sort === "name") items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      else if (sort === "rating") items.sort((a, b) => (averageRating(b) || 0) - (averageRating(a) || 0));
      else if (sort === "oldest") items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      else items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(b.key).localeCompare(String(a.key)));
      const out = page(items.map((a) => projectAppPublic(a.key, a, idx)), query);
      out.meta.generatedAt = new Date().toISOString();
      return send(res, 200, out);
    }

    // ---- A4 app-update ----
    if (path === "/v1/app-update" && req.method === "GET") {
      const pkg = String(query.get("packageName") || "");
      const installed = Number(query.get("versionCode"));
      if (!pkg || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(pkg)) return err(res, 400, "invalid-package");
      if (!Number.isInteger(installed) || installed < 0) return err(res, 400, "invalid-version-code");
      const matches = appsArray().filter((a) => a.published !== false && String(a.packageName || "") === pkg)
        .sort((a, b) => Number(b.versionCode) - Number(a.versionCode));
      if (!matches.length) return send(res, 200, { found: false, updateAvailable: false, reason: "not-listed", packageName: pkg });
      const app = matches[0];
      const latest = Number(app.versionCode);
      const status = Number.isFinite(latest) && latest > 0 ? resolveUpdateStatus(installed, latest) : { updateAvailable: false, reason: "version-unavailable" };
      const link = typeof app.link === "string" && /^https?:\/\//i.test(app.link.trim()) ? app.link.trim() : null;
      const idx = slugIndex();
      return send(res, 200, {
        found: true, packageName: pkg, name: app.name || "",
        latestVersionName: app.versionName || null, latestVersionCode: Number.isFinite(latest) ? latest : null,
        installedVersionCode: installed, updateAvailable: Boolean(status.updateAvailable), reason: status.reason,
        downloadType: link ? "direct" : null, downloadUrl: link,
        appUrl: `${SITE_ORIGIN}${getAppPath(app, idx)}`,
      });
    }

    // ---- A5 settings ----
    if (path === "/v1/settings" && req.method === "GET") {
      return send(res, 200, { websiteName: settings.websiteName, logoUrl: settings.logoUrl, adsInitialized: settings.adsInitialized, adsMaxPerSlot: settings.adsMaxPerSlot });
    }

    // ---- A6 ads (structured) ----
    if (path === "/v1/ads" && req.method === "GET") {
      const slot = query.get("slot");
      const items = ads.filter((a) => a.enabled !== false && (!slot || (a.placements || []).includes(slot)))
        .slice(0, settings.adsMaxPerSlot)
        .map((a) => {
          const scripts = [...String(a.code || "").matchAll(/<script[^>]*src=["']([^"']+)["'][^>]*>/gi)].map((m) => ({ src: m[1], attrs: {} }));
          return { key: a.key, name: a.name, scripts, droppedReasons: [], droppedCount: 0, length: String(a.code || "").length };
        });
      return send(res, 200, { slot, adsMaxPerSlot: settings.adsMaxPerSlot, adsInitialized: settings.adsInitialized, items });
    }

    // ---- A2 / A7 app + reviews ----
    const appKeyMatch = path.match(/^\/v1\/apps\/([^/]+)$/);
    if (appKeyMatch && req.method === "GET") {
      const key = decodeURIComponent(appKeyMatch[1]);
      const app = apps[key];
      if (!app) return err(res, 404, "app-not-found");
      if (app.published === false) return err(res, 410, "app-unpublished");
      const out = projectAppPublic(key, app, slugIndex());
      if (query.get("include") === "reviews") out.reviews = reviewList(app).map((r) => projectReviewPublic(r.id, r));
      return send(res, 200, out);
    }
    const reviewsMatch = path.match(/^\/v1\/apps\/([^/]+)\/reviews$/);
    if (reviewsMatch && req.method === "GET") {
      const key = decodeURIComponent(reviewsMatch[1]);
      const app = apps[key];
      if (!app) return err(res, 404, "app-not-found");
      const items = reviewList(app).map((r) => projectReviewPublic(r.id, r));
      const avg = averageRating(app);
      const out = page(items, query);
      out.aggregate = { average: avg, count: items.length };
      return send(res, 200, out);
    }
    if (reviewsMatch && req.method === "POST") {
      const key = decodeURIComponent(reviewsMatch[1]);
      const profile = userAuth(req);
      if (!profile) return err(res, 401, "unauthorized");
      const app = apps[key];
      if (!app) return err(res, 404, "app-not-found");
      if (!idemKey) return err(res, 400, "idempotency-key-required");
      if (idemSeen.has(idemKey)) return send(res, 201, idemSeen.get(idemKey), { "Idempotency-Replayed": "true" });
      const rating = Number(body.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return err(res, 422, "invalid-rating");
      if (typeof body.comment === "string" && body.comment.length > 2000) return err(res, 422, "comment-too-long");
      const uid = profile.uid || lastAuthKey;
      const existing = reviewList(app).find((r) => r.userId === uid);
      let reviewId, updated = false;
      if (existing) {
        reviewId = existing.id; updated = true;
        app.reviews[reviewId] = { ...app.reviews[reviewId], rating, comment: body.comment || "", date: Date.now(), source: "review" };
      } else {
        reviewId = `-MockRev${Date.now()}`;
        app.reviews = app.reviews || {};
        app.reviews[reviewId] = { userId: uid, username: profile.name, rating, comment: body.comment || "", date: Date.now(), source: "review" };
      }
      const reportKey = `-MockRep${reportSeq++}`;
      reports[reportKey] = { username: profile.name, email: profile.email || "", subject: app.name, message: `${profile.name} gave ${rating} stars and commented: "${body.comment || "No comment"}"`, timestamp: Date.now(), userId: uid, type: "auto_review", source: "review_section" };
      const avg = averageRating(app);
      const result = { reviewId, updated, autoReportKey: reportKey, aggregate: { average: avg, count: reviewList(app).length } };
      idemSeen.set(idemKey, result);
      return send(res, 201, result);
    }

    // ---- B1 signup ----
    if (path === "/v1/auth/signup" && req.method === "POST") {
      if (!body.email || !body.password) return err(res, 422, "missing-fields");
      if (!idemKey) return err(res, 400, "idempotency-key-required");
      const email = String(body.email).toLowerCase();
      const dup = Object.values(users).some((u) => String(u.email || "").toLowerCase() === email || (body.phone && String(u.number || "") === String(body.phone)));
      if (dup) return err(res, 409, "duplicate-account");
      const key = `-UserMock${userSeq++}`;
      const now = Date.now();
      const profile = {
        key, name: body.displayName || body.name || "", email, number: body.phone || body.number || "",
        gender: body.gender || "", status: "active", blocked: false, createdAt: now,
        uid: "-MockAuthUid", authProvider: "password",
        acquisition: body.acquisition || null,
        signupSource: body.signupSource || body.acquisition?.signup?.source || "",
        signupCampaign: body.signupCampaign || body.acquisition?.signup?.campaign || "",
      };
      users[key] = { ...profile };
      lastAuthKey = key;
      return send(res, 201, {
        key, profile, migration: { performed: false, alreadyMigrated: false },
        tokenType: "firebase-custom", customToken: `mock-custom-token-${key}`, expiresIn: 3600, authCreated: true,
      });
    }

    // ---- B2 legacy login ----
    if (path === "/v1/auth/legacy/login" && req.method === "POST") {
      const ident = String(body.identifier || "");
      const found = Object.entries(users).find(([, u]) =>
        String(u.email || "").toLowerCase() === ident.toLowerCase() || String(u.number || "") === ident);
      if (!found || found[1].password !== body.password) return err(res, 401, "invalid-credentials");
      const [key, u] = found;
      if (u.blocked === true) return err(res, 403, "account-blocked");
      if (!u.email) return err(res, 503, "account-not-representable-in-firebase-auth");
      const profile = { ...u, key };
      delete profile.password;
      lastAuthKey = key;
      return send(res, 200, {
        tokenType: "firebase-custom", customToken: `mock-custom-token-${key}`, sessionToken: null, expiresIn: 3600,
        profile, migration: { performed: true, authUid: "-MockAuthUid", authCreated: true, passwordFieldCleared: true },
      });
    }

    // ---- B3 session / B4 me / B7 logout / B8 password-reset ----
    if (path === "/v1/auth/session" && req.method === "POST") {
      const profile = userAuth(req);
      if (!profile) return err(res, 401, "unauthorized");
      if (profile.blocked === true) return err(res, 403, "account-blocked");
      const { password, ...clean } = profile;
      return send(res, 200, { profile: clean, blocked: false, legacy: false });
    }
    if (path === "/v1/me" && req.method === "GET") {
      const profile = userAuth(req);
      if (!profile) return err(res, 401, "unauthorized");
      const { password, ...clean } = profile;
      return send(res, 200, { profile: clean });
    }
    if (path === "/v1/auth/logout" && req.method === "POST") {
      if (!userAuth(req)) return err(res, 401, "unauthorized");
      return send(res, 200, { revokedAllDevices: false });
    }
    if (path === "/v1/auth/password-reset" && req.method === "POST") {
      return send(res, 202, { accepted: true, emailDeliveredBy: "firebase-server" });
    }

    // ---- C3 reports ----
    if (path === "/v1/reports" && req.method === "POST") {
      const profile = userAuth(req);
      if (!profile) return err(res, 401, "unauthorized");
      if (!idemKey) return err(res, 400, "idempotency-key-required");
      const key = `-MockRep${reportSeq++}`;
      reports[key] = { username: profile.name, email: profile.email || "", subject: body.subject, message: body.message, timestamp: Date.now(), userId: profile.uid || lastAuthKey, type: "report_us", source: "report_us", appKey: body.appKey || null };
      return send(res, 201, { key });
    }

    // ---- D1 download resolve ----
    if (path === "/v1/downloads/resolve" && req.method === "POST") {
      if (!idemKey) return err(res, 400, "idempotency-key-required");
      const app = apps[body.appKey];
      if (!app) return err(res, 404, "app-not-found");
      if (app.published === false) return err(res, 410, "app-unpublished");
      const link = typeof app.link === "string" ? app.link.trim() : "";
      if (!/^https?:\/\//i.test(link)) return err(res, 422, "download-url-not-allowed");
      if (idemSeen.has(`dl:${idemKey}`)) {
        return send(res, 200, { url: link, counted: true, countedNow: false, appKey: body.appKey }, { "Idempotency-Replayed": "true" });
      }
      idemSeen.set(`dl:${idemKey}`, true);
      app.downloads = (Number(app.downloads) || 0) + 1;
      return send(res, 200, { url: link, counted: true, countedNow: true, appKey: body.appKey });
    }

    // ---- E1/E2 beacons ----
    if (path === "/v1/analytics/visit" && req.method === "POST") return send(res, 204, null);
    if (path === "/v1/analytics/ad-impression" && req.method === "POST") return send(res, 204, null);

    // ---- F1/F2/F3/F4 admin auth ----
    if (path === "/v1/admin/auth/login" && req.method === "POST") {
      const found = Object.values(admins).find((a) =>
        a.username === body.identifier || String(a.email || "").toLowerCase() === String(body.identifier || "").toLowerCase());
      if (!found || found.password !== body.password) return err(res, 401, "invalid-credentials");
      return send(res, 200, { challengeToken: "mock-challenge", expiresIn: 300, totpRequired: true, totpEnrolled: true });
    }
    if (path === "/v1/admin/auth/totp" && req.method === "POST") {
      if (body.challengeToken !== "mock-challenge") return err(res, 401, "invalid-challenge");
      const ok = (body.code && body.code === MOCK_TOTP_CODE) || (body.recoveryCode && body.recoveryCode === "RECOVERY1");
      if (!ok) return err(res, 401, "invalid-totp");
      return send(res, 200, {
        tokenType: "admin-session", sessionToken: MOCK_ADMIN_SESSION, expiresIn: 3600, adminKey: "-Admin001",
        capabilities: ["analytics:read", "apps:read", "apps:write", "apps:delete", "users:read", "users:write", "users:delete", "reports:read", "reports:write", "reports:delete", "ads:read", "ads:write", "ads:delete", "settings:read", "settings:write", "analytics:write", "audit:read", "audit:write", "export:read"],
        ...(body.recoveryCode ? { reEnrollmentRequired: true } : {}),
      });
    }
    if (path === "/v1/admin/auth/session" && req.method === "GET") {
      if (!adminAuth(req)) return err(res, 401, "unauthorized");
      return send(res, 200, {
        adminKey: "-Admin001", email: maskEmail("admin@example.test"), username: "testadmin", uid: "-MockAdminUid",
        tokenType: "admin-session",
        capabilities: ["analytics:read", "apps:read", "apps:write", "apps:delete", "users:read", "users:write", "users:delete", "reports:read", "reports:write", "reports:delete", "ads:read", "ads:write", "ads:delete", "settings:read", "settings:write", "analytics:write", "audit:read", "audit:write", "export:read"],
        totp: { enrolled: true, status: "active", lastVerifiedAt: Date.now() },
        issuedAt: Date.now(), sessionExpiresAt: Date.now() + 3600000,
      });
    }
    if (path === "/v1/admin/auth/logout" && req.method === "POST") {
      if (!adminAuth(req)) return err(res, 401, "unauthorized");
      return send(res, 204, null);
    }

    // ---- Admin-only below ----
    if (path.startsWith("/v1/admin/") && !adminAuth(req)) return err(res, 401, "unauthorized");

    if (path === "/v1/admin/dashboard" && req.method === "GET") {
      const counts = {
        users: Object.keys(users).length,
        apps: Object.keys(apps).length,
        publishedApps: appsArray().filter((a) => a.published !== false).length,
        blockedUsers: Object.values(users).filter((u) => u.blocked === true).length,
        reports: Object.keys(reports).length,
        visitors: 0,
        downloads: appsArray().reduce((s, a) => s + (Number(a.downloads) || 0), 0),
        reviews: appsArray().reduce((s, a) => s + reviewList(a).length, 0),
      };
      return send(res, 200, {
        counts,
        ads: { total: adStats.total, perAd: adStats.perAd, perSlot: adStats.perSlot, daily: adStats.daily, maxPerSlot: settings.adsMaxPerSlot },
        today: { day: new Date().toISOString().slice(0, 10), visits: 0, signups: 0, downloads: 0 },
        traffic: { range: query.get("range") || "30d", label: "", attributed: 0, legacy: 0, inRangeCount: 0 },
      });
    }

    if (path === "/v1/admin/apps" && req.method === "GET") {
      const out = page(appsArray().map((a) => ({ ...a, key: a.key })), query);
      return send(res, 200, out);
    }
    if (path === "/v1/admin/apps" && req.method === "POST") {
      if (!idemKey) return err(res, 400, "idempotency-key-required");
      for (const f of ["downloads", "reviews", "createdAt"]) {
        if (body[f] !== undefined) return err(res, 422, "unexpected-field");
      }
      const key = `-AppMock${appSeq++}`;
      const now = Date.now();
      apps[key] = { ...body, downloads: 0, createdAt: now, updatedAt: now };
      delete apps[key].idempotencyKey;
      return send(res, 201, { key, ...apps[key] });
    }
    const adminAppMatch = path.match(/^\/v1\/admin\/apps\/([^/]+)$/);
    if (adminAppMatch && req.method === "GET") {
      const app = apps[decodeURIComponent(adminAppMatch[1])];
      if (!app) return err(res, 404, "app-not-found");
      return send(res, 200, { ...app, key: decodeURIComponent(adminAppMatch[1]) });
    }
    if (adminAppMatch && req.method === "PATCH") {
      const key = decodeURIComponent(adminAppMatch[1]);
      const app = apps[key];
      if (!app) return err(res, 404, "app-not-found");
      for (const f of ["downloads", "reviews", "createdAt"]) {
        if (body[f] !== undefined) return err(res, 422, "unexpected-field");
      }
      apps[key] = { ...app, ...body, updatedAt: Date.now() };
      delete apps[key].idempotencyKey;
      return send(res, 200, { ...apps[key], key });
    }
    if (adminAppMatch && req.method === "DELETE") {
      const key = decodeURIComponent(adminAppMatch[1]);
      if (!apps[key]) return err(res, 404, "app-not-found");
      delete apps[key];
      return send(res, 200, { deleted: true, key });
    }
    const appVerbMatch = path.match(/^\/v1\/admin\/apps\/([^/]+)\/(publish|unpublish|feature|unfeature)$/);
    if (appVerbMatch && req.method === "POST") {
      const key = decodeURIComponent(appVerbMatch[1]);
      const app = apps[key];
      if (!app) return err(res, 404, "app-not-found");
      const verb = appVerbMatch[2];
      if (verb === "publish") app.published = true;
      if (verb === "unpublish") app.published = false;
      if (verb === "feature") app.featured = true;
      if (verb === "unfeature") app.featured = false;
      return send(res, 200, { changed: true, published: app.published !== false, featured: app.featured === true });
    }

    if (path === "/v1/admin/users" && req.method === "GET") {
      const items = Object.entries(users).map(([key, u]) => projectUserAdmin(key, u, true));
      const out = page(items, query);
      out.meta.masked = true;
      return send(res, 200, out);
    }
    const adminUserMatch = path.match(/^\/v1\/admin\/users\/([^/]+)$/);
    if (adminUserMatch && req.method === "GET") {
      const key = decodeURIComponent(adminUserMatch[1]);
      const u = users[key];
      if (!u) return err(res, 404, "user-not-found");
      return send(res, 200, projectUserAdmin(key, u, false));
    }
    if (adminUserMatch && req.method === "PATCH") {
      const key = decodeURIComponent(adminUserMatch[1]);
      const u = users[key];
      if (!u) return err(res, 404, "user-not-found");
      u.blocked = body.blocked === true;
      u.status = u.blocked ? "blocked" : "active";
      u.updatedAt = Date.now();
      return send(res, 200, { key, blocked: u.blocked, status: u.status });
    }
    if (adminUserMatch && req.method === "DELETE") {
      const key = decodeURIComponent(adminUserMatch[1]);
      if (!users[key]) return err(res, 404, "user-not-found");
      delete users[key];
      return send(res, 200, { deleted: true, key, authDeleted: false, deleteAuthUserRequested: false });
    }

    if (path === "/v1/admin/reports" && req.method === "GET") {
      const items = Object.entries(reports).map(([key, r]) => ({ key, ...r }));
      return send(res, 200, page(items, query));
    }
    const adminReportMatch = path.match(/^\/v1\/admin\/reports\/([^/]+)$/);
    if (adminReportMatch && req.method === "DELETE") {
      delete reports[decodeURIComponent(adminReportMatch[1])];
      return send(res, 204, null);
    }

    if (path === "/v1/admin/ads" && req.method === "GET") {
      return send(res, 200, page(ads.map((a) => ({ ...a })), query));
    }
    if (path === "/v1/admin/ads" && req.method === "POST") {
      if (!idemKey) return err(res, 400, "idempotency-key-required");
      const key = `-AdMock${appSeq++}`;
      const now = Date.now();
      const ad = { key, name: body.name, code: body.code, placements: body.placements, enabled: true, createdAt: now, updatedAt: now };
      ads.push(ad);
      settings.adsInitialized = true;
      return send(res, 201, ad);
    }
    const adminAdMatch = path.match(/^\/v1\/admin\/ads\/([^/]+)$/);
    if (adminAdMatch && req.method === "PATCH") {
      const ad = ads.find((a) => a.key === decodeURIComponent(adminAdMatch[1]));
      if (!ad) return err(res, 404, "ad-not-found");
      Object.assign(ad, body, { updatedAt: Date.now() });
      return send(res, 200, ad);
    }
    if (adminAdMatch && req.method === "DELETE") {
      const key = decodeURIComponent(adminAdMatch[1]);
      ads = ads.filter((a) => a.key !== key);
      return send(res, 204, null);
    }
    const adToggleMatch = path.match(/^\/v1\/admin\/ads\/([^/]+)\/toggle$/);
    if (adToggleMatch && req.method === "POST") {
      const ad = ads.find((a) => a.key === decodeURIComponent(adToggleMatch[1]));
      if (!ad) return err(res, 404, "ad-not-found");
      ad.enabled = body.enabled === true;
      return send(res, 200, ad);
    }
    if (path === "/v1/admin/settings/ads-max-per-slot" && req.method === "PUT") {
      if (!Number.isInteger(body.value) || body.value < 1 || body.value > 3) return err(res, 422, "invalid-value");
      settings.adsMaxPerSlot = body.value;
      return send(res, 200, { adsMaxPerSlot: body.value });
    }
    if (path === "/v1/admin/ad-stats" && req.method === "GET") {
      const leaders = Object.entries(adStats.perAd).map(([adKey, impressions]) => ({
        adKey, name: ads.find((a) => a.key === adKey)?.name || "Deleted ad", impressions,
      })).sort((a, b) => b.impressions - a.impressions);
      return send(res, 200, {
        total: adStats.total,
        leaders,
        perSlot: Object.entries(adStats.perSlot).map(([slot, impressions]) => ({ slot, impressions })),
        daily: Object.entries(adStats.daily).map(([day, impressions]) => ({ day, impressions })),
        range: query.get("range") || "30d",
      });
    }

    if (path === "/v1/admin/settings" && req.method === "GET") {
      return send(res, 200, { websiteName: settings.websiteName, logoUrl: settings.logoUrl, adsInitialized: settings.adsInitialized, adsMaxPerSlot: settings.adsMaxPerSlot });
    }
    if (path === "/v1/admin/settings" && req.method === "PATCH") {
      if (body.websiteName !== undefined) settings.websiteName = body.websiteName;
      if (body.logoUrl !== undefined) settings.logoUrl = body.logoUrl || null;
      return send(res, 200, { changed: true, settings: { websiteName: settings.websiteName, logoUrl: settings.logoUrl, adsInitialized: settings.adsInitialized, adsMaxPerSlot: settings.adsMaxPerSlot } });
    }
    if (path === "/v1/admin/settings/cleanup-legacy-apk-link" && req.method === "POST") {
      return send(res, 200, { removed: false, existed: false });
    }

    if (path === "/v1/admin/visitors" && req.method === "GET") {
      return send(res, 200, { items: [], meta: { count: 0, total: 0, limit: 200, nextCursor: null, unmasked: false } });
    }
    if (path === "/v1/admin/visitors" && req.method === "DELETE") {
      if (query.get("confirm") !== "all") return err(res, 400, "confirm-required");
      return send(res, 200, { deleted: 0 });
    }
    const visitorMatch = path.match(/^\/v1\/admin\/visitors\/([^/]+)$/);
    if (visitorMatch && req.method === "GET") return err(res, 404, "visitor-not-found");
    if (visitorMatch && req.method === "DELETE") return send(res, 204, null);
    const visitorHistMatch = path.match(/^\/v1\/admin\/visitors\/([^/]+)\/history$/);
    if (visitorHistMatch && req.method === "DELETE") return send(res, 204, null);

    if (path === "/v1/admin/audit" && req.method === "GET") {
      return send(res, 200, { items: [], meta: { count: 0, total: 0, limit: 200, nextCursor: null } });
    }
    if (path === "/v1/admin/audit" && req.method === "DELETE") {
      if (query.get("confirm") !== "all") return err(res, 400, "confirm-required");
      return send(res, 200, { deleted: 0, auditLogCleared: false });
    }

    if (path === "/v1/admin/analytics/traffic" && req.method === "GET") {
      const range = query.get("range") || "";
      return send(res, 200, traffic(range, query.get("from") || "", query.get("to") || ""));
    }

    if (path === "/v1/admin/export" && req.method === "GET") {
      const usersOut = Object.entries(users).map(([key, u]) => { const { password, ...rest } = u; return { key, ...rest }; });
      return send(res, 200, {
        exportedAt: new Date().toISOString(), schemaVersion: 3, unmasked: false,
        excludedNodes: ["credentials", "adminTotp", "adminSessions", "adminChallenges", "rateLimits", "idempotency", "downloadIdempotency"],
        nodes: {
          apps, users: usersOut, settings, ads, reports, analytics, adStats,
          appStats: {}, visitors: {},
          admins: Object.entries(admins).map(([key, a]) => { const { password, ...rest } = a; return { key, ...rest }; }),
          adminActivity: {}, auditLog: {},
        },
      });
    }

    if (path === "/v1/admin/credentials" && req.method === "PATCH") {
      const admin = admins["-Admin001"];
      if (body.newPassword) {
        if (body.currentPassword !== admin.password) return err(res, 401, "invalid-current-password");
        if (body.code !== MOCK_TOTP_CODE) return err(res, 401, "invalid-totp");
        admin.password = body.newPassword;
      }
      if (body.username) admin.username = body.username;
      if (body.email !== undefined) return err(res, 501, "field-not-supported");
      return send(res, 200, {
        usernameChanged: Boolean(body.username), passwordChanged: Boolean(body.newPassword),
        sessionsRevoked: Boolean(body.newPassword), envVerifierRevoked: Boolean(body.newPassword),
        envUpdateRequired: false, envVariableName: body.newPassword ? "ADMIN_PASSWORD_VERIFIER" : null,
      });
    }

    return err(res, 404, "not-found", `unknown route ${req.method} ${path}`);
  });

  return {
    server,
    get requests() { return requests; },
    reset: resetState,
    listen: (port, host = "127.0.0.1") => new Promise((resolve) => server.listen(port, host, resolve)),
    close: () => new Promise((resolve) => server.close(resolve)),
    base: (port) => `http://127.0.0.1:${port}`,
  };
}
