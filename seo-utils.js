// ============================================================
// seo-utils.js — shared SEO helpers (browser storefront + Vercel serverless functions)
//
// This module is imported by:
//   • app.js            (client router / metadata / detail rendering)
//   • api/app-page.js   (crawler-facing pre-rendered app pages)
//   • api/sitemap.js    (dynamic sitemap built from real backend app records)
//
// It must stay dependency-free and side-effect-free so it can run
// unchanged in the browser (ESM) and in Node (via dynamic import).
// ============================================================

export const SITE_ORIGIN = "https://sayemwebstore.vercel.app";
export const SITE_NAME_DEFAULT = "Sayem WebStore";

export const HOME_META = {
  title: `${SITE_NAME_DEFAULT} — Free Apps & Games Download`,
  description:
    "Sayem WebStore is a free platform to discover, review and download apps and games for Android. Browse the catalog, read real user reviews and download in one tap — no login needed.",
};

// ---------- small helpers ----------

export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function truncateText(text, max = 155) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 60 ? cut.slice(0, lastSpace) : cut).replace(/[,.;:!?\-]+$/, "")}…`;
}

/** Plain-text version of a Markdown description for meta tags and snippets. */
export function cleanDescriptionText(text) {
  return String(text || "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "")
    .replace(/^#{1,4}\s+.*$/gm, "")
    .replace(/\*\*/g, "")
    .replace(/^[-*•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatDateLabel(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  try {
    return new Date(n).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return "";
  }
}

// ---------- app type / slugs ----------

export function isGameApp(app) {
  return String((app && app.category) || "").toLowerCase().includes("game");
}

/** "/app" for regular apps, "/game" for games — based on the real category. */
export function appTypeSegment(app) {
  return isGameApp(app) ? "game" : "app";
}

/** Stable, URL-safe slug from an app name. Falls back to the record key for non-Latin names. */
export function slugify(name, fallbackKey = "") {
  const base = String(name || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip accent marks
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  if (base) return base;
  const keyTail = String(fallbackKey || "").replace(/[^a-zA-Z0-9]/g, "").slice(-6).toLowerCase();
  return keyTail ? `app-${keyTail}` : "app";
}

/**
 * Builds slug indexes for the whole catalog.
 * Duplicate names are disambiguated deterministically with a key suffix so the
 * same slug is produced on the client and in serverless functions, regardless
 * of record ordering.
 *
 * @param {Array<{key:string, name?:string}>} apps
 * @returns {{ byKey: Map<string,string>, bySlug: Map<string,string> }} slug → app key
 */
export function buildAppSlugIndex(apps) {
  const list = Array.isArray(apps) ? apps.filter((a) => a && a.key) : [];
  const groups = new Map(); // base slug → [app]
  for (const app of list) {
    const base = slugify(app.name, app.key);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(app);
  }

  const byKey = new Map();
  const bySlug = new Map();
  for (const [base, members] of groups) {
    if (members.length === 1) {
      byKey.set(members[0].key, base);
      bySlug.set(base, members[0].key);
    } else {
      for (const app of members) {
        const suffix = String(app.key).replace(/[^a-zA-Z0-9]/g, "").slice(-5).toLowerCase() || String(members.indexOf(app));
        const unique = `${base}-${suffix}`;
        byKey.set(app.key, unique);
        if (!bySlug.has(unique)) bySlug.set(unique, app.key);
      }
    }
  }
  return { byKey, bySlug };
}

/** Public path for an app: /app/{slug} or /game/{slug}. */
export function getAppPath(app, slugIndex) {
  if (!app || !slugIndex) return "/";
  const slug = slugIndex.byKey.get(app.key);
  if (!slug) return "/";
  return `/${appTypeSegment(app)}/${slug}`;
}

// ---------- ratings (honest — never fabricated) ----------

/**
 * Average rating from real reviews. Returns null when there are no reviews
 * (a legacy numeric `rating` field is honoured only when it is > 0).
 */
export function getAverageRating(app) {
  if (!app) return null;
  const reviews = app.reviews && typeof app.reviews === "object" ? app.reviews : {};
  const values = Object.values(reviews)
    .map((r) => Number(r && r.rating))
    .filter((n) => Number.isFinite(n) && n > 0 && n <= 5);
  if (values.length) {
    return Number((values.reduce((s, n) => s + n, 0) / values.length).toFixed(1));
  }
  const legacy = Number(app.rating);
  if (Number.isFinite(legacy) && legacy > 0 && legacy <= 5) return Number(legacy.toFixed(1));
  return null;
}

export function getReviewCount(app) {
  const reviews = (app && app.reviews) || {};
  return Object.values(reviews).filter((r) => r && Number(r.rating) > 0).length;
}

export function getReviewList(app) {
  const reviews = (app && app.reviews) || {};
  return Object.entries(reviews)
    .map(([id, r]) => ({ id, ...(r || {}) }))
    .filter((r) => r && Number(r.rating) > 0)
    .sort((a, b) => (Number(b.date) || 0) - (Number(a.date) || 0));
}

// ---------- download URL safety ----------

/**
 * One validation rule for every download hand-off (client renderer, click
 * handler and admin form all follow the same shape):
 * trimmed http/https URLs only — never javascript:/data:/vbscript:, never
 * control characters. GitHub Raw APK URLs are the expected production value.
 */
export function isSafeDownloadUrl(url) {
  const u = String(url === undefined || url === null ? "" : url).trim();
  if (!u || u.length > 2048) return false;
  if (/[\u0000-\u0020\u007f]/.test(u)) return false;
  return /^https?:\/\//i.test(u);
}

export function isSafeAssetUrl(url) {
  const u = String(url === undefined || url === null ? "" : url).trim();
  if (!u || u.length > 2048) return false;
  if (/[\u0000-\u0020\u007f]/.test(u)) return false;
  try {
    const parsed = new URL(u);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname;
  } catch {
    return false;
  }
}
// ---------- update checking (versionCode compare) ----------
// NOTE: this pure rule is the SINGLE comparison implementation. The public
// JSON API (api/app-update.js) imports it; the WEBSITE UI never renders an
// update banner/modal from it (website update UI = NONE by design).

/**
 * Pure comparison used by the update checker.
 * @returns {{updateAvailable:boolean, reason:'update'|'up-to-date'|'newer-installed'|'missing'}}
 */
export function resolveUpdateStatus(installedVersionCode, latestVersionCode) {
  const installed = Number(installedVersionCode);
  const latest = Number(latestVersionCode);
  if (!Number.isFinite(installed) || !Number.isFinite(latest) || latest <= 0) {
    return { updateAvailable: false, reason: "missing" };
  }
  if (latest > installed) return { updateAvailable: true, reason: "update" };
  if (latest === installed) return { updateAvailable: false, reason: "up-to-date" };
  return { updateAvailable: false, reason: "newer-installed" };
}

// ---------- app detail view-model (shared by client + SSR) ----------

function pickRelated(app, allApps, slugIndex, limit = 6) {
  const pool = (allApps || []).filter((a) => a && a.key !== app.key);
  const sameCategory = pool.filter((a) => (a.category || "Other") === (app.category || "Other"));
  const sameType = pool.filter((a) => appTypeSegment(a) === appTypeSegment(app) && !sameCategory.includes(a));
  const rest = pool.filter((a) => !sameCategory.includes(a) && !sameType.includes(a));
  const byDownloads = (arr) => [...arr].sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0));
  return [...byDownloads(sameCategory), ...byDownloads(sameType), ...byDownloads(rest)]
    .slice(0, limit)
    .map((a) => ({ app: a, path: getAppPath(a, slugIndex) }))
    .filter((r) => r.path !== "/");
}

/**
 * Builds everything needed to render an app/game detail page — identical
 * inputs on the client and in the crawler-facing serverless function keep
 * server-rendered and client-rendered content equivalent.
 */
export function buildAppViewModel(app, opts = {}) {
  const {
    allApps = [],
    slugIndex = buildAppSlugIndex(allApps.length ? allApps : [app]),
    siteName = SITE_NAME_DEFAULT,
    origin = SITE_ORIGIN,
    isLoggedIn = false,
    userReview = null,
    installedVersionCode = null,
  } = opts;

  const slug = slugIndex.byKey.get(app.key) || slugify(app.name, app.key);
  const typeSegment = appTypeSegment(app);
  const path = `/${typeSegment}/${slug}`;
  const url = `${origin}${path}`;
  const typeLabel = typeSegment === "game" ? "Game" : "App";
  const listPath = typeSegment === "game" ? "/games" : "/apps";
  const listLabel = typeSegment === "game" ? "Games" : "Apps";
  const category = app.category || "Other";

  const avgRating = getAverageRating(app);
  const reviewList = getReviewList(app);

  const infoRows = [];
  if (app.developerName) infoRows.push({ label: "Developer", value: String(app.developerName) });
  if (app.versionName) infoRows.push({ label: "Version", value: String(app.versionName) });
  if (app.versionCode !== undefined && app.versionCode !== null && app.versionCode !== "") {
    infoRows.push({ label: "Version Code", value: String(app.versionCode) });
  }
  if (app.packageName) infoRows.push({ label: "Package Name", value: String(app.packageName) });
  if (app.fileSize) infoRows.push({ label: "File Size", value: String(app.fileSize) });
  if (app.minAndroid) infoRows.push({ label: "Minimum Android", value: String(app.minAndroid) });
  infoRows.push({ label: "Category", value: category });
  const updatedTs = Number(app.updatedAt) || Number(app.createdAt) || 0;
  const updatedLabel = formatDateLabel(updatedTs);
  if (updatedLabel) infoRows.push({ label: "Last Updated", value: updatedLabel });

  // Website update UI = NONE. Installed-version comparison belongs to the
  // future Android app (via /api/app-update); the catalog page never shows
  // update banners, so no updateInfo is computed here.

  const description = String(app.description || "").trim();
  const metaDescription = description
    ? truncateText(cleanDescriptionText(description), 158)
    : `Download ${app.name || "this " + typeLabel.toLowerCase()} (${category}) free on ${siteName}. Ratings, screenshots and one-tap download — no login required.`;

  return {
    app,
    slug,
    typeSegment,
    typeLabel,
    listPath,
    listLabel,
    category,
    path,
    url,
    siteName,
    origin,
    isLoggedIn,
    userReview,
    avgRating,
    reviewCount: reviewList.length,
    reviews: reviewList.slice(0, 20),
    downloads: Number(app.downloads) || 0,
    infoRows,
    updatedTs,
    updatedLabel,
    related: pickRelated(app, allApps, slugIndex),
    screenshots: [app.screenshot1, app.screenshot2, app.screenshot3, app.screenshot4, app.screenshot5].filter(
      (u) => isSafeAssetUrl(u)
    ),
    title: `${app.name || typeLabel} — Free ${typeLabel} Download | ${siteName}`,
    metaDescription,
    breadcrumb: [
      { name: "Home", href: "/" },
      { name: listLabel, href: listPath },
      // Skip the category level when it duplicates the list level (e.g. category "Games" on /games)
      ...(category && category !== listLabel
        ? [{ name: category, href: `${listPath}?category=${encodeURIComponent(category)}` }]
        : []),
      { name: app.name || typeLabel, href: path },
    ],
  };
}

// ---------- shared HTML renderers ----------

// One consistent SVG line-icon set for the whole customer site. Emoji are
// never used as UI icons: they render differently on every device and clash
// with the dark/light themes.
const UI_ICON_PATHS = {
  download: '<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 21h16"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  shield: '<path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
  star: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21 7 14.2 2 9.3l6.9-1z"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  key: '<circle cx="8" cy="15" r="4.5"/><path d="m11.2 11.8 8.3-8.3"/><path d="m16 7 3 3"/>',
  flag: '<path d="M4 22V4a1 1 0 0 1 1-1h13l-2.5 4L18 11H5"/>',
  smartphone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M12 18h.01"/>',
  gamepad:
    '<path d="M6 12h4M8 10v4"/><path d="M15 13h.01M18 11h.01"/><path d="M17.3 5H6.7a4.7 4.7 0 0 0-4.6 5.6l.9 4.5A3 3 0 0 0 7.6 17l1.7-1.7h5.4L16.4 17a3 3 0 0 0 4.6-1.9l.9-4.5A4.7 4.7 0 0 0 17.3 5Z"/>',
  home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22v-8h6v8"/>',
  compass: '<circle cx="12" cy="12" r="10"/><path d="m16.2 7.8-2.1 6.3-6.3 2.1 2.1-6.3z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  bag: '<path d="M6 7h15l-1.5 9h-12z"/><path d="M6 7 5 3H2"/><circle cx="9" cy="20" r="1.6"/><circle cx="17" cy="20" r="1.6"/>',
};

export function uiIcon(name, className = "ui-icon") {
  const paths = UI_ICON_PATHS[name] || UI_ICON_PATHS.info;
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

function iconHtml(app, shellClass, extraAttrs = "") {
  const name = escapeHtml(app.name || "App");
  const fallback = `<span class="app-icon-fallback">${uiIcon(isGameApp(app) ? "gamepad" : "smartphone", "ui-icon app-icon-fallback-svg")}</span>`;
  if (isSafeAssetUrl(app.imageUrl)) {
    return `
      <div class="${shellClass}">
        <img src="${escapeHtml(app.imageUrl)}" alt="${name} icon" width="64" height="64" ${extraAttrs} onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">
        <span class="app-icon-fallback" style="display:none">${uiIcon(isGameApp(app) ? "gamepad" : "smartphone", "ui-icon app-icon-fallback-svg")}</span>
      </div>`;
  }
  return `<div class="${shellClass}">${fallback}</div>`;
}

// Descriptions are stored as Markdown with emoji. Rendering them raw showed
// "#", "**" and emoji as plain text, which looked broken. This small safe
// renderer escapes everything first, then turns headings, bold and bullet
// lists into clean markup with SVG check icons instead of emoji.
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu;

function cleanInline(text) {
  return escapeHtml(String(text || "").replace(EMOJI_RE, "").replace(/\s+/g, " ").trim()).replace(
    /\*\*([^*]+)\*\*/g,
    "<strong>$1</strong>"
  );
}

export function renderDescriptionHtml(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let list = null;
  let firstHeading = true;
  const flushList = () => {
    if (list && list.length) {
      out.push(
        `<ul class="desc-feature-list">${list
          .map((item) => `<li>${uiIcon("check", "ui-icon desc-check")}<span>${item}</span></li>`)
          .join("")}</ul>`
      );
    }
    list = null;
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flushList();
      // The leading H1 repeats the app name already shown in the hero.
      if (firstHeading && heading[1].length === 1) {
        firstHeading = false;
        continue;
      }
      firstHeading = false;
      out.push(`<h3 class="desc-heading">${cleanInline(heading[2])}</h3>`);
      continue;
    }
    firstHeading = false;
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      if (!list) list = [];
      const item = cleanInline(bullet[1]);
      if (item) list.push(item);
      continue;
    }
    flushList();
    const para = cleanInline(line);
    if (para) out.push(`<p>${para}</p>`);
  }
  flushList();
  return out.join("");
}

/** Premium store card: artwork, icon, tagline, rating and Install. */
export function appCardHtml(app, path) {
  const avg = getAverageRating(app);
  const ratingLabel =
    avg === null ? "New" : `${uiIcon("star", "ui-icon rating-star")} ${avg}`;
  const tagline = truncateText(cleanDescriptionText(app.description) || app.category || "Free app download", 42);
  const seed = String(app.name || app.category || "app").split("").reduce((n, c) => n + c.charCodeAt(0), 0);
  const hue = seed % 360;
  const shot = Array.isArray(app.screenshots) ? app.screenshots.find((u) => isSafeAssetUrl(u)) : "";
  const badge = app.featured ? "Featured" : avg === null ? "New" : "";
  const install = isSafeDownloadUrl(app.link)
    ? `<a class="store-install" href="${escapeHtml(app.link)}" data-download-key="${escapeHtml(String(app.key))}" data-download-url="${escapeHtml(app.link)}">${uiIcon("download", "ui-icon install-icon")} Install</a>`
    : `<a class="store-install" href="${escapeHtml(path)}" data-nav>${uiIcon("download", "ui-icon install-icon")} Install</a>`;
  return `
    <article class="app-card store-card" style="--card-hue:${hue}">
      ${shot ? `<img class="store-card-art" src="${escapeHtml(shot)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : ""}
      <div class="store-card-shade"></div>
      ${badge ? `<span class="store-badge">${badge}</span>` : ""}
      <a class="store-card-main" href="${escapeHtml(path)}" data-nav aria-label="${escapeHtml(app.name || "App")} — view details">
        ${iconHtml(app, "app-icon-shell store-card-icon", 'width="72" height="72" loading="lazy" decoding="async"')}
        <h3 class="app-name">${escapeHtml(app.name)}</h3>
        <p class="store-tagline">${escapeHtml(tagline)}</p>
      </a>
      <div class="store-card-foot">
        <span class="store-rating">${ratingLabel}</span>
        <span class="store-downloads">${uiIcon("download", "ui-icon stat-icon")} ${formatCountLabel(app.downloads)}${Number(app.downloads) >= 1000 ? "+" : ""}</span>
        ${install}
      </div>
    </article>`;
}

export function formatCountLabel(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return String(num);
}

function starsHtml(rating) {
  const r = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
  return Array.from({ length: 5 }, (_, i) =>
    uiIcon("star", `ui-icon review-star${i < r ? " is-filled" : ""}`)
  ).join("");
}

/**
 * Full inner markup for #appDetailPageContent — used by the client router AND
 * the crawler-facing SSR function so both render identical content.
 */
export function renderAppDetailInner(vm) {
  const app = vm.app;
  const name = escapeHtml(app.name || "App");
  const hasLink = isSafeDownloadUrl(app.link);

  const breadcrumbHtml = `
    <nav class="breadcrumbs" aria-label="Breadcrumb">
      <ol>
        ${vm.breadcrumb
          .map((crumb, i) => {
            const last = i === vm.breadcrumb.length - 1;
            return last
              ? `<li aria-current="page"><span>${escapeHtml(crumb.name)}</span></li>`
              : `<li><a href="${escapeHtml(crumb.href)}" data-nav>${escapeHtml(crumb.name)}</a></li>`;
          })
          .join("")}
      </ol>
    </nav>`;

  const ratingStat =
    vm.avgRating === null
      ? "New"
      : `${uiIcon("star", "ui-icon rating-star")} ${vm.avgRating}`;

  const infoHtml = vm.infoRows.length
    ? `
    <section class="detail-section">
      <h2 class="section-block-title">${uiIcon("info")} App information</h2>
      <dl class="app-info-table">
        ${vm.infoRows.map((row) => `<div class="app-info-row"><dt>${escapeHtml(row.label)}</dt><dd>${escapeHtml(row.value)}</dd></div>`).join("")}
      </dl>
    </section>`
    : "";

  const screenshotsHtml = vm.screenshots.length
    ? `
    <section class="detail-section screenshots-section">
      <h2 class="section-block-title">${uiIcon("image")} Screenshots</h2>
      <div class="screenshots-scroll">
        ${vm.screenshots
          .map(
            (url, i) =>
              `<img src="${escapeHtml(url)}" class="screenshot-thumb" width="140" height="248" loading="${i < 2 ? "eager" : "lazy"}" decoding="async" alt="${name} — screenshot ${i + 1}" onclick='openScreenshot(${JSON.stringify(String(url))})' onerror="this.style.display='none'">`
          )
          .join("")}
      </div>
    </section>`
    : "";

  const reviewFormHtml = vm.isLoggedIn
    ? `
    <section class="detail-section rating-section">
      <h2 class="section-block-title">${uiIcon("star")} Rate this ${escapeHtml(vm.typeLabel)}</h2>
      <div class="stars" role="radiogroup" aria-label="Select a star rating">
        ${[1, 2, 3, 4, 5]
          .map(
            (v) =>
              `<button type="button" class="star ${(vm.userReview && Number(vm.userReview.rating) >= v) || (!vm.userReview && false) ? "active" : ""}" aria-label="${v} star${v > 1 ? "s" : ""}" onclick='setRating(${v})'>${uiIcon("star", "ui-icon star-svg")}</button>`
          )
          .join("")}
      </div>
      <div class="input-group" style="margin-top:12px;">
        <label for="reviewText">Write a Review</label>
        <textarea id="reviewText" rows="3" placeholder="Share your experience...">${
          vm.userReview ? escapeHtml(vm.userReview.comment || "") : ""
        }</textarea>
      </div>
      <button class="btn btn-outline btn-sm" onclick='submitReview(${JSON.stringify(String(app.name || "App"))})'>${uiIcon("message")} Submit Review</button>
    </section>`
    : `
    <section class="detail-section rating-section">
      <h2 class="section-block-title">${uiIcon("star")} Rate this ${escapeHtml(vm.typeLabel)}</h2>
      <div class="login-gate-card">
        <p>Downloads are open to everyone — <strong>no login needed</strong>. To rate or review ${name}, please log in or create a free account.</p>
        <div class="login-gate-actions">
          <a class="btn btn-primary btn-sm" href="/login" data-auth-nav>${uiIcon("key")} Login / Sign Up</a>
          <span class="login-gate-hint">Reviews keep the store honest — yours helps others decide.</span>
        </div>
      </div>
    </section>`;

  const reviewsHtml = vm.reviews.length
    ? vm.reviews
        .map(
          (r) => `
        <div class="review-item">
          <div class="review-head">
            <span class="review-avatar" aria-hidden="true">${escapeHtml(String(r.username || "A").trim().charAt(0).toUpperCase() || "A")}</span>
            <div>
              <div class="review-user">${escapeHtml(r.username || "Anonymous")}</div>
              <div class="review-rating" aria-label="${Number(r.rating) || 0} out of 5 stars">${starsHtml(r.rating)}</div>
            </div>
            <div class="review-date">${escapeHtml(formatDateLabel(r.date) || "")}</div>
          </div>
          <div class="review-text">${escapeHtml(r.comment || "")}</div>
        </div>`
        )
        .join("")
    : `<div class="empty-state detail-empty">${uiIcon("message", "ui-icon detail-empty-icon")}<p>No reviews yet. Be the first to review!</p></div>`;

  const relatedHtml = vm.related.length
    ? `
    <section class="detail-section related-section">
      <h2 class="section-block-title">Related ${escapeHtml(vm.listLabel)}</h2>
      <div class="apps-grid">
        ${vm.related.map((r) => appCardHtml(r.app, r.path)).join("")}
      </div>
    </section>`
    : "";

  // Direct hand-off anchor: same-tab navigation to the stored direct URL
  // (GitHub Raw APK). No target="_blank", no proxy, no inline JS — the click
  // is handled by one delegated listener keyed on data-download-key.
  const downloadHtml = hasLink
    ? `<a class="btn btn-primary btn-download" href="${escapeHtml(app.link)}" data-download-key="${escapeHtml(String(app.key))}" data-download-url="${escapeHtml(app.link)}">${uiIcon("download")} Download Now</a>`
    : `<button class="btn btn-primary btn-download" disabled title="Download link not available yet">${uiIcon("download")} Download unavailable</button>`;

  const descriptionHtml = renderDescriptionHtml(app.description || "") ||
    "<p>No description available.</p>";
  const changelogHtml = app.changelog
    ? `<section class="detail-section changelog-block"><h2 class="section-block-title">${uiIcon("info")} What’s New</h2><div class="app-desc">${renderDescriptionHtml(app.changelog)}</div></section>`
    : "";

  return `
    ${breadcrumbHtml}
    <div class="app-detail-layout">
      <div class="app-detail-hero">
        ${iconHtml(app, "detail-icon-shell")}
        <div class="app-detail-heading">
          <div class="detail-chip-row">
            <span class="chip">${escapeHtml(vm.category)}</span>
            <span class="chip chip-free">Free</span>
          </div>
          <h1 class="app-detail-name">${name}</h1>
          ${app.developerName ? `<p class="app-detail-developer">by ${escapeHtml(app.developerName)}</p>` : ""}
          <p class="app-detail-subline">Free ${escapeHtml(vm.typeLabel.toLowerCase())} download — browse, review and install without an account.</p>
        </div>
        <div class="detail-hero-main">
          <div class="app-stats">
            <div class="app-stat"><span class="app-stat-value">${ratingStat}</span><span class="app-stat-label">Average Rating</span></div>
            <div class="app-stat"><span class="app-stat-value">${uiIcon("download", "ui-icon stat-icon")} ${formatCountLabel(vm.downloads)}</span><span class="app-stat-label">Downloads</span></div>
            <div class="app-stat"><span class="app-stat-value">${uiIcon("message", "ui-icon stat-icon")} ${vm.reviewCount}</span><span class="app-stat-label">Reviews</span></div>
          </div>
          <div class="detail-actions">
            ${downloadHtml}
            <button class="btn btn-ghost" onclick="openReport()">${uiIcon("flag")} Need help?</button>
          </div>
          <p class="detail-note">${uiIcon("shield", "ui-icon detail-note-icon")} No login needed to download. Login is only required to submit reviews, ratings and reports.</p>
        </div>
      </div>

      ${screenshotsHtml}

      <section class="detail-section">
        <h2 class="section-block-title">About this ${escapeHtml(vm.typeLabel.toLowerCase())}</h2>
        <div class="app-desc">${descriptionHtml}</div>
      </section>

      ${changelogHtml}

      ${infoHtml}

      ${reviewFormHtml}

      <section class="detail-section reviews-block">
        <h2 class="section-block-title">${uiIcon("message")} User Reviews (${vm.reviewCount})</h2>
        <div class="reviews-list">${reviewsHtml}</div>
      </section>

      ${relatedHtml}

      <div class="ad-slot hidden" data-ad-slot="detail_bottom"></div>
    </div>`;
}

/** Shown for /app/… and /game/… slugs that do not match any real record. */
export function renderNotFoundInner(typeLabel = "App") {
  return `
    <div class="not-found-block empty-state">
      <div class="not-found-icon">${uiIcon("compass", "ui-icon not-found-svg")}</div>
      <h1 class="not-found-title">${escapeHtml(typeLabel)} not found</h1>
      <p>The ${escapeHtml(typeLabel.toLowerCase())} you are looking for does not exist (or was removed). Nothing to index here.</p>
      <div class="not-found-actions">
        <a class="btn btn-primary" href="/apps" data-nav>${uiIcon("smartphone")} Browse Apps</a>
        <a class="btn btn-ghost" href="/games" data-nav>${uiIcon("gamepad")} Browse Games</a>
        <a class="btn btn-ghost" href="/" data-nav>${uiIcon("home")} Home</a>
      </div>
    </div>`;
}

// ---------- JSON-LD builders (real data only) ----------

export function homeJsonLd(siteName = SITE_NAME_DEFAULT) {
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${SITE_ORIGIN}/#website`,
        name: siteName,
        url: `${SITE_ORIGIN}/`,
        description: HOME_META.description,
        inLanguage: "en",
        publisher: { "@id": `${SITE_ORIGIN}/#organization` },
        potentialAction: {
          "@type": "SearchAction",
          target: { "@type": "EntryPoint", urlTemplate: `${SITE_ORIGIN}/search?q={search_term_string}` },
          "query-input": "required name=search_term_string",
        },
      },
      {
        "@type": "Organization",
        "@id": `${SITE_ORIGIN}/#organization`,
        name: siteName,
        url: `${SITE_ORIGIN}/`,
        logo: `${SITE_ORIGIN}/icons/icon-512.png`,
        email: "abusayem0866@gmail.com",
        address: { "@type": "PostalAddress", addressCountry: "BD" },
        founder: { "@type": "Person", name: "Md. Abu Sayem" },
      },
    ],
  };
}

export function appJsonLd(vm) {
  const app = vm.app;
  const softwareApplication = {
    "@type": "SoftwareApplication",
    name: app.name || vm.typeLabel,
    url: vm.url,
    description: vm.metaDescription,
    isAccessibleForFree: true,
    applicationCategory: vm.category,
    operatingSystem: /apk|android/i.test(String(app.link || "")) || /android/i.test(String(app.description || "")) ? "Android" : undefined,
  };

  const images = [];
  if (isSafeAssetUrl(app.imageUrl)) images.push(String(app.imageUrl));
  vm.screenshots.forEach((s) => images.push(s));
  if (images.length) softwareApplication.image = images;

  if (app.versionName) softwareApplication.softwareVersion = String(app.versionName);
  if (app.packageName) {
    softwareApplication.identifier = { "@type": "PropertyValue", name: "package", value: String(app.packageName) };
  }
  if (typeof app.link === "string" && /^https?:\/\//i.test(app.link)) softwareApplication.downloadUrl = String(app.link);
  if (vm.updatedTs) softwareApplication.dateModified = new Date(vm.updatedTs).toISOString();

  // Aggregate rating ONLY from real reviews — never fabricated.
  if (vm.reviewCount > 0 && vm.avgRating !== null) {
    softwareApplication.aggregateRating = {
      "@type": "AggregateRating",
      ratingValue: vm.avgRating,
      reviewCount: vm.reviewCount,
      bestRating: 5,
      worstRating: 1,
    };
    softwareApplication.review = vm.reviews.slice(0, 5).map((r) => ({
      "@type": "Review",
      author: { "@type": "Person", name: String(r.username || "Anonymous") },
      reviewRating: { "@type": "Rating", ratingValue: Number(r.rating) || 0, bestRating: 5, worstRating: 1 },
      reviewBody: String(r.comment || "").slice(0, 500) || undefined,
      datePublished: Number(r.date) ? new Date(Number(r.date)).toISOString().slice(0, 10) : undefined,
    }));
  }

  // Strip undefined values so JSON stays clean
  const clean = (obj) => JSON.parse(JSON.stringify(obj, (_k, v) => (v === undefined ? null : v)), (_k, v) => (v === null ? undefined : v));

  return {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "@id": `${SITE_ORIGIN}/#website` },
      clean(softwareApplication),
      {
        "@type": "WebPage",
        url: vm.url,
        name: vm.title,
        description: vm.metaDescription,
        isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        breadcrumb: {
          "@type": "BreadcrumbList",
          itemListElement: vm.breadcrumb.map((c, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: c.name,
            item: i === vm.breadcrumb.length - 1 ? undefined : `${SITE_ORIGIN}${c.href}`,
          })),
        },
      },
    ],
  };
}

// ---------- sitemap ----------

/**
 * Builds sitemap XML from real app records. lastmod is emitted ONLY when the
 * record carries a real timestamp (updatedAt/createdAt) — never invented.
 */
export function buildSitemapXml(apps, staticUrls = null) {
  const slugIndex = buildAppSlugIndex(apps || []);
  const pages = Array.isArray(staticUrls) && staticUrls.length
    ? staticUrls
    : [
        { loc: "/", priority: "1.0", changefreq: "daily" },
        { loc: "/apps", priority: "0.9", changefreq: "daily" },
        { loc: "/games", priority: "0.9", changefreq: "daily" },
        { loc: "/search", priority: "0.4", changefreq: "weekly" },
        { loc: "/faq", priority: "0.3", changefreq: "monthly" },
        { loc: "/terms", priority: "0.3", changefreq: "monthly" },
        { loc: "/privacy", priority: "0.3", changefreq: "monthly" },
        { loc: "/disclaimer", priority: "0.3", changefreq: "monthly" },
      ];

  const urls = pages.map((p) => {
    const lastmod = p.lastmod ? `\n    <lastmod>${p.lastmod}</lastmod>` : "";
    return `  <url>\n    <loc>${escapeHtml(SITE_ORIGIN + p.loc)}</loc>${lastmod}\n    <changefreq>${p.changefreq || "weekly"}</changefreq>\n    <priority>${p.priority || "0.5"}</priority>\n  </url>`;
  });

  for (const app of apps || []) {
    if (app && app.published === false) continue;
    const path = getAppPath(app, slugIndex);
    if (path === "/") continue;
    const ts = Number(app.updatedAt) || Number(app.createdAt) || 0;
    const lastmod = ts ? `\n    <lastmod>${new Date(ts).toISOString().slice(0, 10)}</lastmod>` : "";
    urls.push(
      `  <url>\n    <loc>${escapeHtml(SITE_ORIGIN + path)}</loc>${lastmod}\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`
    );
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}
