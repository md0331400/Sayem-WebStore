// ============================================================
// api-client.js — the ONLY way the storefront and admin panel talk
// to data after the backend migration (Option B).
//
// Every read/write goes to the backend API at
// https://apiamisayem.vercel.app — the browser NEVER talks to Firebase
// Realtime Database directly. The Firebase Auth client SDK is still
// used (see app.js) only for: signing in with a backend-issued custom
// token, the password-reset email fallback, and session restore/logout.
// No RTDB REST, no firebase-database SDK, no window._* exposures.
//
// Base URL override (tests / local dev only):
//   window.SAYEM_API_BASE, or localStorage "sayem_api_base".
// ============================================================

export const API_BASE_DEFAULT = "https://apiamisayem.vercel.app";
export const AD_PLACEMENTS = ["home_top", "home_mid", "home_bottom", "games_top", "apps_top", "detail_bottom", "floating"];

export function getApiBase() {
  try {
    if (typeof window !== "undefined") {
      if (window.SAYEM_API_BASE) return String(window.SAYEM_API_BASE).replace(/\/$/, "");
      const stored = window.localStorage?.getItem("sayem_api_base");
      if (stored) return String(stored).replace(/\/$/, "");
    }
  } catch {}
  return API_BASE_DEFAULT;
}

/** A fresh idempotency key for exactly-once writes (B1, C1, C3, D1, G2b, G3f, G6b). */
export function newIdempotencyKey() {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  } catch {}
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export class ApiError extends Error {
  constructor(status, code, message, requestId) {
    super(message || code || `API error ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code || "";
    this.requestId = requestId || "";
  }
}

let userTokenProvider = null;
let adminTokenProvider = null;

// Minimal ETag cache (contract §1.7/§5): per-URL { etag, body } for
// unauthenticated GETs only. Authenticated GETs are never cached here —
// the same URL can return different data for different users/sessions.
// On a repeat GET the stored ETag is sent as If-None-Match; a 304
// response returns the cached body instead of re-parsing anything.
const etagCache = new Map();
function cloneCachedBody(body) {
  if (body === null || typeof body !== "object") return body;
  try {
    if (typeof structuredClone === "function") return structuredClone(body);
  } catch {}
  try { return JSON.parse(JSON.stringify(body)); } catch { return body; }
}
/** Test/dev helper: drop all cached ETags + bodies. */
export function clearApiCache() {
  etagCache.clear();
}

/** app.js registers a provider that returns the current Firebase ID token (or null for guests). */
export function setUserTokenProvider(fn) {
  userTokenProvider = typeof fn === "function" ? fn : null;
}
/** The admin panel registers a provider that returns the backend session token (or null). */
export function setAdminTokenProvider(fn) {
  adminTokenProvider = typeof fn === "function" ? fn : null;
}

function getAdminTokenSync() {
  try {
    if (adminTokenProvider) {
      const t = adminTokenProvider();
      if (t && typeof t.then === "function") return null; // async providers resolve in apiFetch
      return t || null;
    }
    if (typeof sessionStorage !== "undefined") return sessionStorage.getItem("admin_session_token") || null;
  } catch {}
  return null;
}

/**
 * Single fetch entry point. `auth`: null | "user" | "admin".
 * `idempotency`: true adds a fresh Idempotency-Key header (required writes).
 * Throws ApiError (envelope code/status/message/requestId) on any failure.
 * Returns parsed JSON, or null for 204 No Content.
 */
export async function apiFetch(path, { method = "GET", body = undefined, auth = null, idempotency = false } = {}) {
  const url = `${getApiBase()}${path}`;
  const headers = { Accept: "application/json" };
  // Only unauthenticated GETs participate in the ETag cache (see above).
  const cacheableGet = method === "GET" && auth === null;
  const cached = cacheableGet ? etagCache.get(url) : null;
  if (cached?.etag) headers["If-None-Match"] = cached.etag;
  let token = null;
  if (auth === "user" && userTokenProvider) {
    try { token = await userTokenProvider(); } catch {}
  } else if (auth === "admin") {
    if (adminTokenProvider) {
      try { token = await adminTokenProvider(); } catch {}
    }
    if (!token) token = getAdminTokenSync();
  }
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotency) headers["Idempotency-Key"] = typeof idempotency === "string" ? idempotency : newIdempotencyKey();

  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    throw new ApiError(0, "network-error", "Could not reach the server. Please check your connection and try again.", "");
  }
  const requestId = res.headers.get("X-Request-Id") || "";
  if (res.status === 204) return null;
  if (res.status === 304) {
    // Not modified: the server agrees our cached body is still current.
    if (cached) return cloneCachedBody(cached.body);
    throw new ApiError(304, "not-modified", "Resource not modified, but no cached body is available.", requestId);
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const err = (data && data.error) || {};
    throw new ApiError(res.status, err.code || `http-${res.status}`, err.message || `Request failed (${res.status}).`, err.requestId || requestId);
  }
  if (cacheableGet) {
    const etag = res.headers.get("ETag") || res.headers.get("Etag") || "";
    if (etag) etagCache.set(url, { etag, body: cloneCachedBody(data) });
  }
  return data;
}

// ============================================================
// Normalization boundary (§3 of the migration plan).
// The backend's public shapes are converted into the LEGACY shapes
// the existing renderers (seo-utils.js) already understand, so no
// renderer changes are needed.
// ============================================================

/** AppPublic → legacy app record (link, screenshot1–5, numeric rating, reviews {}). */
export function normalizeAppPublic(a) {
  if (!a || typeof a !== "object") return null;
  const screenshots = Array.isArray(a.screenshots) ? a.screenshots : [];
  const rating = a.rating && typeof a.rating === "object" ? a.rating : null;
  const out = {
    key: a.key,
    name: a.name || "",
    slug: a.slug || undefined,
    type: a.type,
    icon: a.icon,
    imageUrl: a.imageUrl ?? null,
    category: a.category || "",
    description: a.description || "",
    // Legacy field: the direct download URL, or null when not allowed.
    link: a.downloadAllowed && a.downloadUrl ? a.downloadUrl : null,
    downloadUrl: a.downloadAllowed && a.downloadUrl ? a.downloadUrl : null,
    downloadAllowed: a.downloadAllowed === true,
    downloadBlockReason: a.downloadBlockReason,
    downloadType: a.downloadType ?? null,
    downloads: Number(a.downloads) || 0,
    published: a.published !== false,
    featured: a.featured === true,
    developerName: a.developerName ?? null,
    fileSize: a.fileSize ?? null,
    minAndroid: a.minAndroid ?? null,
    changelog: a.changelog ?? null,
    versionName: a.versionName ?? null,
    versionCode: a.versionCode ?? null,
    packageName: a.packageName ?? null,
    // Legacy numeric rating (seo-utils honours it only when > 0).
    rating: rating && Number.isFinite(Number(rating.average)) && Number(rating.average) > 0 ? Number(rating.average) : 0,
    ratingCount: rating ? Number(rating.count) || 0 : 0,
    reviews: {},
    createdAt: Number(a.createdAt) || 0,
    updatedAt: Number(a.updatedAt) || 0,
  };
  screenshots.slice(0, 5).forEach((s, i) => { out[`screenshot${i + 1}`] = s; });
  return out;
}

/** ReviewPublic → legacy review record (id/username keys, no userId ever). */
export function normalizeReview(r) {
  if (!r || typeof r !== "object") return null;
  return {
    id: r.reviewId,
    username: r.userName || "",
    rating: Number(r.rating) || 0,
    comment: r.comment || "",
    date: Number(r.date) || 0,
    source: r.source || "review",
  };
}

/** [ReviewPublic] → legacy reviews object keyed by review id. */
export function normalizeReviewsToObject(items) {
  const out = {};
  for (const r of Array.isArray(items) ? items : []) {
    const n = normalizeReview(r);
    if (n && n.id) out[n.id] = n;
  }
  return out;
}

/** Fetch the whole public catalog (A1, limit=200 pages + cursor loop). */
export async function fetchAllApps() {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (cursor) qs.set("cursor", cursor);
    const data = await apiFetch(`/v1/apps?${qs.toString()}`);
    for (const a of data?.items || []) {
      const n = normalizeAppPublic(a);
      if (n) items.push(n);
    }
    cursor = data?.meta?.nextCursor || null;
    if (!cursor) break;
  }
  return items;
}

/** Fetch one app with its public reviews (A2 ?include=reviews). */
export async function fetchAppDetail(appKey) {
  const data = await apiFetch(`/v1/apps/${encodeURIComponent(appKey)}?include=reviews`);
  const app = normalizeAppPublic(data);
  if (app && Array.isArray(data?.reviews)) app.reviews = normalizeReviewsToObject(data.reviews);
  return app;
}

/** Fetch one app's public reviews (A7). */
export async function fetchAppReviews(appKey, limit = 100) {
  const data = await apiFetch(`/v1/apps/${encodeURIComponent(appKey)}/reviews?limit=${limit}`);
  return {
    items: (data?.items || []).map(normalizeReview).filter(Boolean),
    reviewsObject: normalizeReviewsToObject(data?.items || []),
    aggregate: data?.aggregate || null,
  };
}

// ============================================================
// Structured ads (§4 of the API contract).
// The backend returns sanitized scripts only — never raw ad HTML.
// The renderer creates real <script> elements in order; inline bodies,
// non-script markup and non-allowlisted hosts were already dropped
// server-side and never reach this code.
// ============================================================

const AD_SCRIPT_ATTRS = new Set(["async", "defer", "type", "id", "class", "charset", "crossorigin", "referrerpolicy"]);

/** Append one backend ad's scripts to `container`, in order. Resolves when all settle. */
export function renderAdScripts(container, ad) {
  if (!container || !ad || !Array.isArray(ad.scripts) || !ad.scripts.length) return Promise.resolve();
  const queue = ad.scripts.filter((s) => s && typeof s.src === "string" && s.src);
  return new Promise((resolve) => {
    let i = 0;
    const runNext = () => {
      if (i >= queue.length) { resolve(); return; }
      const spec = queue[i++];
      const script = document.createElement("script");
      script.src = spec.src;
      const attrs = spec.attrs && typeof spec.attrs === "object" ? spec.attrs : {};
      for (const [name, value] of Object.entries(attrs)) {
        if (AD_SCRIPT_ATTRS.has(name.toLowerCase())) script.setAttribute(name, value);
      }
      // Preserve execution order (required for atOptions-style banners).
      if (!("async" in attrs)) script.async = false;
      script.addEventListener("load", runNext);
      script.addEventListener("error", runNext);
      container.appendChild(script);
    };
    runNext();
  });
}

/** Fallback social-bar ad (only while the backend says ads are not initialized). */
export function defaultSocialBarAd() {
  return {
    key: "default_social_bar",
    name: "Social Bar",
    scripts: [{ src: "https://pl30953956.effectivecpmnetwork.com/6b/e0/7d/6be07d26bb1585e42fa3eafbebc5a187.js", attrs: {} }],
    placements: ["floating"],
    enabled: true,
    builtin: true,
  };
}

export const SayemApi = {
  getApiBase,
  newIdempotencyKey,
  ApiError,
  apiFetch,
  clearApiCache,
  setUserTokenProvider,
  setAdminTokenProvider,
  normalizeAppPublic,
  normalizeReview,
  normalizeReviewsToObject,
  fetchAllApps,
  fetchAppDetail,
  fetchAppReviews,
  renderAdScripts,
  defaultSocialBarAd,
  AD_PLACEMENTS,
};

if (typeof window !== "undefined") window.SayemApi = SayemApi;
