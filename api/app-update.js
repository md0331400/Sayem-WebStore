// ============================================================
// api/app-update.js — public read-only update-check API for the
// FUTURE NATIVE ANDROID APP.
//
//   GET /api/app-update?packageName=com.example.app&versionCode=20
//
// Architecture (do not blur these lines):
//   • GitHub Raw  = APK file host (downloadUrl returned as-is, never proxied)
//   • Backend API = app catalog / source of truth (A4, via BACKEND_API_URL)
//   • Vercel      = website + this JSON API layer
//   • Android app = owns the update dialog; this repo only exposes data
//   • WEBSITE UPDATE UI = NONE (the catalog never shows update banners)
//
// The endpoint requires no login, no cookies and exposes no credentials.
// It only READS the public app catalog. Comparison rule (single source of
// truth, owned by the backend A4): latestVersionCode > installedVersionCode.
// ============================================================

const BACKEND_API_URL =
  (process.env.BACKEND_API_URL || "https://apiamisayem.vercel.app").replace(/\/$/, "");

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const MAX_PACKAGE_LEN = 100;

function json(res, status, body) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store"); // update info must never go stale
  res.setHeader("Access-Control-Allow-Origin", "*"); // public read-only API (Android)
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.status(status).send(JSON.stringify(body));
}

function toIntegerCode(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") {
    json(res, 204, {});
    return;
  }
  if (req.method !== "GET") {
    json(res, 405, { error: "method-not-allowed", message: "Use GET for update checks." });
    return;
  }

  let params;
  try {
    params = new URL(req.url, "http://internal.local").searchParams;
  } catch {
    json(res, 400, { error: "invalid-request" });
    return;
  }

  const packageName = String(params.get("packageName") || "").trim();
  const versionRaw = String(params.get("versionCode") || "").trim();

  if (!packageName || packageName.length > MAX_PACKAGE_LEN || !PACKAGE_RE.test(packageName)) {
    json(res, 400, { error: "invalid-package", message: "packageName must be an Android package id (e.g. com.example.app)." });
    return;
  }
  const installedVersionCode = toIntegerCode(versionRaw);
  if (installedVersionCode === null) {
    json(res, 400, { error: "invalid-version-code", message: "versionCode must be a non-negative integer." });
    return;
  }

  // Delegate to the backend (A4). Own validation above runs first, so the
  // backend's 400s for the same inputs are translated back to the same
  // legacy flat bodies; any other backend failure is catalog-unavailable.
  const headers = { Accept: "application/json" };
  if (process.env.SERVICE_API_TOKEN) headers["X-Service-Token"] = process.env.SERVICE_API_TOKEN;
  let payload;
  try {
    const qs = new URLSearchParams({ packageName, versionCode: String(installedVersionCode) });
    const response = await fetch(`${BACKEND_API_URL}/v1/app-update?${qs.toString()}`, { headers });
    payload = await response.json().catch(() => null);
    if (!response.ok) {
      const code = payload?.error?.code || "";
      if (response.status === 400 && (code === "invalid-package" || code === "invalid-version-code")) {
        json(res, 400, { error: code, message: payload?.error?.message || code });
        return;
      }
      throw new Error(`backend app-update failed: ${response.status}`);
    }
  } catch {
    // Never leak internals, secrets or stack traces.
    json(res, 500, { error: "catalog-unavailable" });
    return;
  }

  // A4's body already has the legacy field order and semantics:
  // found, packageName, name, latestVersionName, latestVersionCode,
  // installedVersionCode, updateAvailable, reason, downloadType, downloadUrl, appUrl.
  json(res, 200, payload);
};
