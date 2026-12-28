import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, signInWithCustomToken, sendPasswordResetEmail, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { SayemApi, apiFetch, newIdempotencyKey, defaultSocialBarAd } from "./api-client.js";
import {
  SITE_ORIGIN,
  SITE_NAME_DEFAULT,
  HOME_META,
  escapeHtml,
  truncateText,
  isGameApp,
  appTypeSegment,
  buildAppSlugIndex,
  getAppPath,
  getAverageRating,
  getReviewList,
  isSafeDownloadUrl,
  isSafeAssetUrl,
  buildAppViewModel,
  renderAppDetailInner,
  renderNotFoundInner,
  appCardHtml,
  formatCountLabel,
  homeJsonLd,
  appJsonLd,
  uiIcon,
  cleanDescriptionText,
} from "./seo-utils.js";
import { initAttribution, getSignupAcquisition, getSuggestedSignupOption } from "./attribution.js";

const firebaseConfig = {
  apiKey: "AIzaSyDo4VtvFjkHK_qPKw_8OvjWB3DF93m0_vE",
  authDomain: "samva-app-store.firebaseapp.com",
  projectId: "samva-app-store",
  storageBucket: "samva-app-store.firebasestorage.app",
  messagingSenderId: "42570449631",
  appId: "1:42570449631:web:0c81be27dc888a97db9f6a"
};

// Firebase Auth client SDK stays ONLY for: signing in with a backend-issued
// custom token (B1/B2), the password-reset email fallback (B8), and session
// restore/logout. All data goes through the backend API (api-client.js);
// the browser never talks to Realtime Database directly anymore.
const firebaseApp = initializeApp(firebaseConfig);
const auth = getAuth(firebaseApp);

// Test seam (Auth calls only — no database access): e2e stubs replace these
// via window.SayemAuth before this module evaluates.
const AuthApi = (window.SayemAuth ||= {
  signInWithEmailAndPassword,
  signInWithCustomToken,
  sendPasswordResetEmail,
  signOut,
});

let idTokenCache = null;
async function cacheIdToken(user) {
  try {
    if (user && typeof user.getIdToken === "function") idTokenCache = await user.getIdToken();
  } catch {}
}
SayemApi.setUserTokenProvider(async () => {
  if (idTokenCache) return idTokenCache;
  try {
    const u = auth.currentUser;
    if (u) {
      idTokenCache = await u.getIdToken();
      return idTokenCache;
    }
  } catch {}
  return null;
});

const DEFAULT_WEBSITE_NAME = SITE_NAME_DEFAULT; // "Sayem WebStore"
const DEFAULT_LOGO = "icons/icon-192.png";
const CACHE_KEYS = {
  apps: "samweb_cached_apps_v3",
  settings: "samweb_cached_settings_v3",
  ads: "samweb_cached_ads_v1",
  installDismissed: "samweb_install_banner_dismissed"
};

let currentUser = null;
let selectedGender = "Male";
let allApps = [];
let apiReady = false;
let currentAppId = null;
let selectedRatingValue = 0;
let deferredInstallPrompt = null;
let appsSubscribed = false;
let appsLoadFailed = false;
let currentSiteName = DEFAULT_WEBSITE_NAME;

// Router / SEO state
let slugIndex = { byKey: new Map(), bySlug: new Map() };
let pendingDetailRoute = null;
let pendingDetailTimer = null;
let detailVm = null;
// Website update UI = NONE. Installed-version context (?pkg=&vc=) was removed:
// update checking lives in the future Android app via GET /api/app-update.
let lastMetaApply = null;
let lastNonDetailPath = "/";

// Per-page category filters (home / apps / games keep their own selection)
const categoryFilter = { home: "All", apps: "All", games: "All" };

const $ = (id) => document.getElementById(id);

function toast(msg, type = "info", dur = 3000) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.className = `show ${type}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.className = "";
  }, dur);
}

function formatNum(n) {
  return formatCountLabel(n);
}

function toJsString(value) {
  return JSON.stringify(String(value ?? ""));
}

function safeJsonParse(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function getStoredJson(key, fallback) {
  try {
    return safeJsonParse(localStorage.getItem(key), fallback);
  } catch {
    return fallback;
  }
}

function setStoredJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function getCachedApps() {
  const cached = getStoredJson(CACHE_KEYS.apps, []);
  return Array.isArray(cached) ? cached : [];
}

function cacheApps(apps) {
  setStoredJson(CACHE_KEYS.apps, apps);
}

function getCachedSettings() {
  const cached = getStoredJson(CACHE_KEYS.settings, {});
  return cached && typeof cached === "object" ? cached : {};
}

function cacheSettings(settings) {
  const previous = getCachedSettings();
  setStoredJson(CACHE_KEYS.settings, { ...previous, ...settings });
}

function getSiteName() {
  return currentSiteName || DEFAULT_WEBSITE_NAME;
}

function isIOS() {
  return /iphone|ipad|ipod/i.test(window.navigator.userAgent || "");
}

function isSafariBrowser() {
  const ua = window.navigator.userAgent || "";
  return /safari/i.test(ua) && !/chrome|crios|android|edg/i.test(ua);
}

function isStandaloneMode() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}

function canShowInstallUI() {
  return !isStandaloneMode();
}

// ============================================================
// ROUTER + DYNAMIC SEO METADATA
// Public URLs: / , /apps , /games , /search , /faq , /terms ,
// /privacy , /disclaimer , /app/{slug} , /game/{slug}
// ============================================================
const ROUTE_PAGES = {
  "/": "homePage",
  "/apps": "appsPage",
  "/games": "gamesPage",
  "/search": "searchPage",
  "/faq": "faqPage",
  "/terms": "termsPage",
  "/privacy": "privacyPage",
  "/disclaimer": "disclaimerPage"
};

const PAGE_PATHS = Object.fromEntries(Object.entries(ROUTE_PAGES).map(([path, pageId]) => [pageId, path]));

let currentRoute = { kind: "page", pageId: "homePage", path: "/" };

function normalizePath(pathname) {
  let path = String(pathname || "/");
  if (path === "/index.html") path = "/";
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path;
}

function setMetaContent(selector, attr, value, createIfMissing) {
  let el = document.head.querySelector(selector);
  if (!el && createIfMissing) {
    el = document.createElement(createIfMissing);
    document.head.appendChild(el);
  }
  if (el) el.setAttribute(attr, value);
}

function setDocTitle(title) {
  document.title = title;
}

function setCanonical(url) {
  setMetaContent('link[rel="canonical"]', "href", url, 'link');
  if (document.head.querySelector('link[rel="canonical"]')) {
    document.head.querySelector('link[rel="canonical"]').setAttribute("rel", "canonical");
  }
}

function setMetaRobots(content) {
  setMetaContent('meta[name="robots"]', "content", content, "meta");
  document.head.querySelector('meta[name="robots"]')?.setAttribute("name", "robots");
}

function setMetaDescription(text) {
  setMetaContent('meta[name="description"]', "content", text, "meta");
  document.head.querySelector('meta[name="description"]')?.setAttribute("name", "description");
}

function setOg(prop, content) {
  const el = document.head.querySelector(`meta[property="og:${prop}"]`);
  if (el) el.setAttribute("content", content);
}

function setTwitter(name, content) {
  const el = document.head.querySelector(`meta[name="twitter:${name}"]`);
  if (el) el.setAttribute("content", content);
}

function setPageJsonLd(graph) {
  const el = $("pageJsonLd");
  if (el) {
    try {
      el.textContent = JSON.stringify(graph);
    } catch {}
  }
}

function defaultOgImage() {
  return `${SITE_ORIGIN}/icons/icon-512.png`;
}

/** Applies the standard meta set for a simple (non app-detail) route. */
function applyPageMeta(pageId, search = "") {
  const site = getSiteName();
  const path = PAGE_PATHS[pageId] || "/";
  const cleanUrl = `${SITE_ORIGIN}${path}`;
  const metas = {
    homePage: {
      title: `${site} — Free Apps & Games Download`,
      description: HOME_META.description,
      robots: "index, follow"
    },
    appsPage: {
      title: `Free Android Apps — Tools, Social & More | ${site}`,
      description: `Browse free Android apps on ${site}: tools, social and utility apps with real user reviews, screenshots, version details and one-tap downloads. No login needed.`,
      robots: "index, follow"
    },
    gamesPage: {
      title: `Free Android Games Download | ${site}`,
      description: `Download free Android games on ${site}. Check ratings, real player reviews and screenshots, then install in one tap — no account required.`,
      robots: "index, follow"
    },
    searchPage: {
      title: `Search Apps & Games | ${site}`,
      description: `Search the ${site} catalog for apps and games by name, category or keyword.`,
      robots: "noindex, follow"
    },
    faqPage: {
      title: `Frequently Asked Questions | ${site}`,
      description: `Answers about downloading apps and games on ${site}: guest downloads, reviews, ratings, safety and accounts.`,
      robots: "index, follow"
    },
    termsPage: {
      title: `Terms of Use | ${site}`,
      description: `The terms of use for ${site} — accounts, acceptable use, downloads and changes.`,
      robots: "index, follow"
    },
    privacyPage: {
      title: `Privacy Policy | ${site}`,
      description: `What data ${site} collects (account data, usage data, your reviews) and how it is used, stored and protected.`,
      robots: "index, follow"
    },
    disclaimerPage: {
      title: `Disclaimer | ${site}`,
      description: `${site} is an independent apps and games discovery platform, not affiliated with Google Play or any listed developer.`,
      robots: "index, follow"
    }
  };
  const meta = metas[pageId] || metas.homePage;

  lastMetaApply = () => applyPageMeta(pageId, search);
  setDocTitle(meta.title);
  setMetaDescription(meta.description);
  setMetaRobots(meta.robots);
  setCanonical(cleanUrl);
  setOg("type", "website");
  setOg("site_name", site);
  setOg("title", meta.title);
  setOg("description", meta.description);
  setOg("url", cleanUrl);
  setOg("image", defaultOgImage());
  setTwitter("card", "summary_large_image");
  setTwitter("title", meta.title);
  setTwitter("description", meta.description);
  setTwitter("image", defaultOgImage());

  if (pageId === "homePage") {
    setPageJsonLd(homeJsonLd(site));
  } else {
    setPageJsonLd({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebSite", "@id": `${SITE_ORIGIN}/#website` },
        {
          "@type": "WebPage",
          url: cleanUrl,
          name: meta.title,
          description: meta.description,
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` }
        }
      ]
    });
  }
}

/** Full dynamic metadata for an app/game detail route. */
function applyDetailMeta(vm) {
  lastMetaApply = () => applyDetailMeta(vm);
  const ogImage = vm.app.imageUrl && String(vm.app.imageUrl).startsWith("http") ? String(vm.app.imageUrl) : defaultOgImage();
  setDocTitle(vm.title);
  setMetaDescription(vm.metaDescription);
  setMetaRobots("index, follow");
  setCanonical(vm.url);
  setOg("type", "website");
  setOg("site_name", vm.siteName);
  setOg("title", `${vm.app.name || vm.typeLabel} — ${vm.typeLabel} Download | ${vm.siteName}`);
  setOg("description", vm.metaDescription);
  setOg("url", vm.url);
  setOg("image", ogImage);
  setTwitter("card", "summary_large_image");
  setTwitter("title", `${vm.app.name || vm.typeLabel} — ${vm.typeLabel} Download | ${vm.siteName}`);
  setTwitter("description", vm.metaDescription);
  setTwitter("image", ogImage);
  setPageJsonLd(appJsonLd(vm));
}

function applyNotFoundMeta(typeLabel, path) {
  const site = getSiteName();
  const title = `${typeLabel} Not Found | ${site}`;
  const description = `That ${typeLabel.toLowerCase()} does not exist on ${site}. Browse all apps and games instead.`;
  lastMetaApply = () => applyNotFoundMeta(typeLabel, path);
  setDocTitle(title);
  setMetaDescription(description);
  setMetaRobots("noindex, follow");
  setCanonical(`${SITE_ORIGIN}${path}`);
  setOg("title", title);
  setOg("description", description);
  setOg("url", `${SITE_ORIGIN}${path}`);
  setOg("image", defaultOgImage());
  setTwitter("title", title);
  setTwitter("description", description);
  setTwitter("image", defaultOgImage());
  setPageJsonLd(homeJsonLd(site));
}

function refreshRouteMeta() {
  try {
    if (lastMetaApply) lastMetaApply();
  } catch {}
}

function navigate(path, opts = {}) {
  try {
    const url = new URL(path, window.location.origin);
    const method = opts.replace ? "replaceState" : "pushState";
    window.history[method]({ sws: true }, "", `${url.pathname}${url.search}${url.hash}`);
    applyRoute(url.pathname, url.search, url.hash);
  } catch {
    // History API unavailable → fall back to full navigation
    window.location.href = path;
  }
}
window.navigateTo = navigate;

function applyRouteFromLocation() {
  applyRoute(window.location.pathname, window.location.search, window.location.hash);
}

function applyRoute(pathname, search = "", hash = "") {
  const path = normalizePath(pathname);
  let params;
  try {
    params = new URLSearchParams(search || "");
  } catch {
    params = new URLSearchParams();
  }

  const detailMatch = path.match(/^\/(app|game)\/([^/]+)$/);
  if (detailMatch) {
    resolveDetailRoute(detailMatch[2], detailMatch[1], params);
    return;
  }

  const pageId = ROUTE_PAGES[path] || "homePage";

  // Legacy /?q=… links → clean /search?q=…
  if (pageId === "homePage" && params.get("q")) {
    navigate(`/search?q=${encodeURIComponent(params.get("q"))}`, { replace: true });
    return;
  }

  currentRoute = { kind: "page", pageId, path };
  lastNonDetailPath = path + (search || "");

  if (pageId === "searchPage") {
    const input = $("searchPageInput");
    if (input) input.value = params.get("q") || "";
  }

  if (pageId === "homePage" || pageId === "appsPage" || pageId === "gamesPage") {
    const pageKey = pageId === "homePage" ? "home" : pageId === "appsPage" ? "apps" : "games";
    const cat = params.get("category");
    categoryFilter[pageKey] = cat ? String(cat) : pageKey === "home" ? categoryFilter.home : "All";
  }

  showPage(pageId);
  if (pageId === "appsPage" || pageId === "gamesPage" || pageId === "searchPage") loadApps();
  applyPageMeta(pageId, search);
  renderApps(filterForCurrentViews());
  if (pageId === "searchPage") {
    renderSearchResults();
    setTimeout(() => $("searchPageInput")?.focus(), 80);
  }
  if (hash) {
    setTimeout(() => {
      document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  }
}

function resolveDetailRoute(slug, typeHint, params) {
  const key = slugIndex.bySlug.get(slug);
  const app = key ? allApps.find((a) => a.key === key && isPublicApp(a)) : null;

  if (!allApps.length && !appsLoadFailed) {
    // Catalog not loaded yet — wait for the first snapshot (or cache) before deciding 404.
    pendingDetailRoute = { slug, typeHint, params: params.toString() };
    currentRoute = { kind: "detail-wait", path: `/${typeHint}/${slug}` };
    showDetailWaiting();
    loadApps();
    if (!pendingDetailTimer) {
      pendingDetailTimer = setTimeout(() => {
        pendingDetailTimer = null;
        if (pendingDetailRoute) {
          pendingDetailRoute = null;
          renderDetailNotFound(slug, typeHint, true);
        }
      }, 20000);
    }
    return;
  }

  if (!app) {
    renderDetailNotFound(slug, typeHint, false);
    return;
  }

  const canonicalPath = getAppPath(app, slugIndex);
  if (canonicalPath !== `/${typeHint}/${slug}`) {
    // Wrong type prefix (e.g. /app/<game-slug>) → permanent-style redirect to canonical path
    navigate(canonicalPath, { replace: true });
    return;
  }

  openAppDetail(app.key, {
    fromRoute: true,
  });
}

function showDetailWaiting() {
  const content = $("appDetailPageContent");
  if (content) {
    content.innerHTML = '<div class="detail-waiting"><div class="spinner"></div><p>Loading app details…</p></div>';
  }
  showPage("appDetailPage");
  setDocTitle(`${getSiteName()} — Loading…`);
  setMetaRobots("index, follow");
}

function renderDetailNotFound(slug, typeHint, loadTimedOut = false) {
  const typeLabel = typeHint === "game" ? "Game" : "App";
  pendingDetailRoute = null;
  currentAppId = null;
  detailVm = null;
  currentRoute = { kind: "notfound", path: `/${typeHint}/${slug}` };
  const content = $("appDetailPageContent");
  if (content) {
    content.innerHTML = renderNotFoundInner(typeLabel);
    if (loadTimedOut) {
      const note = document.createElement("p");
      note.className = "detail-note";
      note.textContent = "We could not load the catalog to verify this link. Check your connection and try again.";
      content.querySelector(".not-found-block")?.appendChild(note);
    }
  }
  showPage("appDetailPage");
  applyNotFoundMeta(typeLabel, `/${typeHint}/${slug}`);
}

function refreshPendingDetailRoute() {
  if (!pendingDetailRoute || !allApps.length) return;
  const { slug, typeHint, params } = pendingDetailRoute;
  pendingDetailRoute = null;
  if (pendingDetailTimer) {
    clearTimeout(pendingDetailTimer);
    pendingDetailTimer = null;
  }
  resolveDetailRoute(slug, typeHint, new URLSearchParams(params || ""));
}

function rebuildSlugIndex() {
  slugIndex = buildAppSlugIndex(allApps);
}

function cardHtmlFor(app) {
  return appCardHtml(app, getAppPath(app, slugIndex));
}

function applyWebsiteName(name) {
  const finalName = (name || DEFAULT_WEBSITE_NAME).trim() || DEFAULT_WEBSITE_NAME;
  currentSiteName = finalName;
  const websiteName = $("websiteName");
  const footerBrandName = $("footerBrandName");
  if (websiteName) websiteName.textContent = finalName;
  if (footerBrandName) footerBrandName.textContent = finalName;
  document.querySelectorAll(".auth-logo-title, .side-menu-logo").forEach((el) => {
    el.textContent = finalName;
  });
  refreshRouteMeta();
}

function applyLogo(url) {
  const finalUrl = url || DEFAULT_LOGO;
  const pairs = [
    ["headerLogoImg", "headerLogoEmoji"],
    ["authLogoImg", "authLogoIcon"],
    ["aboutLogoImg", "aboutLogoEmoji"]
  ];

  pairs.forEach(([imgId, fallbackId]) => {
    const img = $(imgId);
    const fallback = $(fallbackId);
    if (!img) return;

    img.onerror = () => {
      img.style.display = "none";
      if (fallback) fallback.classList.remove("hidden");
    };

    img.src = finalUrl;
    img.style.display = "block";
    if (fallback) fallback.classList.add("hidden");
  });
}

function getSavedWebsiteName() {
  try {
    return localStorage.getItem("website_name") || "";
  } catch {
    return "";
  }
}

function onAppsUpdated() {
  rebuildSlugIndex();
  refreshPendingDetailRoute();
}

function hydrateFromCache() {
  const settings = getCachedSettings();
  applyWebsiteName(getSavedWebsiteName() || settings.websiteName || DEFAULT_WEBSITE_NAME);
  applyLogo(settings.logoUrl || DEFAULT_LOGO);

  const cachedApps = getCachedApps();
  if (cachedApps.length) {
    allApps = cachedApps;
    onAppsUpdated();
    renderApps(filterForCurrentViews());
  }

  hydrateAdsFromCache();
}

function updateConnectionState() {
  const online = navigator.onLine;
  const pill = $("networkPill");
  if (pill) {
    // Only surfaced when offline: a permanent floating pill steals clicks
    // from content near the bottom-left corner (e.g. the download button).
    pill.className = `network-pill ${online ? "online hidden" : "offline"}`;
    pill.textContent = online ? "Online • synced" : "Offline • cached mode";
  }
}

function updateInstallUI() {
  const shouldShow = canShowInstallUI();
  const dismissedAt = Number(localStorage.getItem(CACHE_KEYS.installDismissed) || 0);
  const dismissed = dismissedAt > 0 && Date.now() - dismissedAt < 7 * 24 * 60 * 60 * 1000;
  const label = deferredInstallPrompt
    ? "Install App"
    : isIOS()
    ? "Add to Home Screen"
    : isSafariBrowser()
    ? "Add to Dock"
    : "Install App";

  ["installBtn", "bannerInstallBtn"].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.innerHTML = `${navIcon("download")} ${escapeHtml(label)}`;
    btn.classList.toggle("hidden", !shouldShow);
  });

  const banner = $("installBanner");
  const bannerText = $("installBannerText");
  if (bannerText) {
    if (deferredInstallPrompt) {
      bannerText.textContent = "Install for quick access and offline-ready loading.";
    } else if (isIOS()) {
      bannerText.textContent = "Tap Share → Add to Home Screen.";
    } else if (isSafariBrowser()) {
      bannerText.textContent = "In Safari, use Share and select “Add to Dock” to install the app.";
    } else {
      bannerText.textContent = "Use your browser menu to install the app.";
    }
  }

  if (banner) {
    const elapsed = Date.now() - (window.__pageLoadedAt || Date.now());
    banner.classList.add("hidden"); // popup removed: install stays in sidebar/footer
    if (shouldShow && !dismissed && elapsed < 20000 && !window.__installBannerTimer) {
      window.__installBannerTimer = setTimeout(() => updateInstallUI(), 20000 - elapsed);
    }
  }

  buildSideMenu();
}

function dismissInstallBanner() {
  localStorage.setItem(CACHE_KEYS.installDismissed, String(Date.now()));
  updateInstallUI();
}
window.dismissInstallBanner = dismissInstallBanner;

async function triggerInstallPrompt() {
  closeMenu();

  if (isStandaloneMode()) {
    toast("App is already installed on this device.", "success");
    return;
  }

  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    if (choice.outcome === "accepted") {
      toast(`Thanks for installing ${getSiteName()}!`, "success");
      localStorage.setItem(CACHE_KEYS.installDismissed, String(Date.now()));
    } else {
      toast("Installation was dismissed.", "info");
    }
    deferredInstallPrompt = null;
    updateInstallUI();
    return;
  }

  if (isIOS()) {
    toast("On iPhone/iPad: tap Share and choose “Add to Home Screen”.", "info", 4200);
    return;
  }

  if (isSafariBrowser()) {
    toast("In Safari: open Share and choose “Add to Dock”.", "info", 4200);
    return;
  }

  toast("Use your browser menu and choose “Install app”.", "info", 3600);
}
window.triggerInstallPrompt = triggerInstallPrompt;

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/service-worker.js", { scope: "/" }).catch((err) => {
    console.warn("Service worker registration failed:", err);
  });
}

let lastPageId = "homePage";

function showPage(id) {
  if (id !== "appDetailPage") lastPageId = id;
  document.querySelectorAll(".page").forEach((page) => page.classList.remove("active"));
  const page = $(id);
  if (page) page.classList.add("active");
  closeMenu();
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (id === "homePage") loadApps();
  renderAds();
}
window.showPage = showPage;

function closeAppDetailPage() {
  if (window.history.state && window.history.state.sws) {
    window.history.back();
  } else {
    navigate(lastNonDetailPath || PAGE_PATHS[lastPageId] || "/");
  }
}
window.closeAppDetailPage = closeAppDetailPage;

function goHome() {
  navigate("/");
}
window.goHome = goHome;

function openSearch() {
  navigate("/search");
}
window.openSearch = openSearch;

// ============ SEARCH PAGE ============
function renderSearchResults() {
  const input = $("searchPageInput");
  const wrap = $("searchResults");
  if (!wrap) return;

  const q = (input?.value || "").trim().toLowerCase();
  const countEl = $("searchCount");
  const clearBtn = $("searchClearBtn");
  const popularBox = $("popularBox");

  if (clearBtn) clearBtn.style.display = q ? "block" : "none";
  if (popularBox) popularBox.classList.toggle("hidden", !!q);

  if (!q) {
    if (countEl) countEl.textContent = "";
    wrap.innerHTML = "";
    renderPopularSearches();
    return;
  }

  const results = getPublicApps(allApps).filter((app) => {
    const hay = `${app.name || ""} ${app.category || ""} ${app.description || ""} ${app.developerName || ""} ${app.packageName || ""} ${app.versionName || ""}`.toLowerCase();
    return hay.includes(q);
  });

  if (countEl) countEl.textContent = results.length === 1 ? "1 result found" : `${results.length} results found`;

  wrap.innerHTML = results.length
    ? results.map(cardHtmlFor).join("")
    : `<div class="empty-state">No apps found for "${escapeHtml(q)}".</div>`;
}
window.renderSearchResults = renderSearchResults;

function renderPopularSearches() {
  const wrap = $("popularSearches");
  if (!wrap) return;
  const popular = [...getPublicApps(allApps)].sort((a, b) => (b.downloads || 0) - (a.downloads || 0)).slice(0, 8);
  wrap.innerHTML = popular.length
    ? popular
        .map((app) => `<button class="popular-chip" onclick="setSearchQuery(${toJsString(app.name)})">${escapeHtml(app.name)}</button>`)
        .join("")
    : "";
}

function setSearchQuery(query) {
  const input = $("searchPageInput");
  if (input) input.value = query;
  renderSearchResults();
}
window.setSearchQuery = setSearchQuery;

function clearSearch() {
  const input = $("searchPageInput");
  if (input) input.value = "";
  renderSearchResults();
  if (input) input.focus();
}
window.clearSearch = clearSearch;

function scrollToTop() {
  window.scrollTo({ top: 0, behavior: "smooth" });
}
window.scrollToTop = scrollToTop;

function navigateToSection(sectionId) {
  const go = () => {
    setTimeout(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  };
  if (currentRoute.kind !== "page" || currentRoute.pageId !== "homePage") {
    navigate(`/#${sectionId}`);
  } else {
    go();
  }
}
window.navigateToSection = navigateToSection;

function scrollToApps() {
  navigateToSection("appsSection");
}
window.scrollToApps = scrollToApps;

function openMenu() {
  $("sideMenu")?.classList.add("open");
  $("sideOverlay")?.classList.add("open");
  document.body.classList.add("menu-open");
}
window.openMenu = openMenu;

function closeMenu() {
  $("sideMenu")?.classList.remove("open");
  $("sideOverlay")?.classList.remove("open");
  document.body.classList.remove("menu-open");
}
window.closeMenu = closeMenu;

function sanitizeSessionUser(user) {
  if (!user || typeof user !== "object") return null;
  const clean = { ...user };
  delete clean.password;
  delete clean.authToken;
  return clean;
}

function loadSession() {
  // Do not trust localStorage as authentication. It is only an optional UI hint;
  // Firebase Auth onAuthStateChanged establishes the real session.
  try {
    const saved = localStorage.getItem("samweb_user");
    window.__savedSessionHint = saved ? sanitizeSessionUser(JSON.parse(saved)) : null;
  } catch {
    window.__savedSessionHint = null;
    try { localStorage.removeItem("samweb_user"); } catch {}
  }
  currentUser = null;
  window.currentUser = null;
  updateHeaderUser();
  buildSideMenu();
}

function saveSession(user) {
  const clean = sanitizeSessionUser(user);
  if (clean?.blocked === true) {
    currentUser = null;
    window.currentUser = null;
    try { localStorage.removeItem("samweb_user"); } catch {}
    updateHeaderUser();
    buildSideMenu();
    return;
  }
  currentUser = clean;
  window.currentUser = clean;
  if (clean) localStorage.setItem("samweb_user", JSON.stringify(clean));
  updateHeaderUser();
  buildSideMenu();
}

async function syncAuthProfile(authUser) {
  if (!authUser?.uid || !apiReady) return false;
  try {
    // B3: the backend resolves the Auth uid to the profile server-side.
    const data = await apiFetch("/v1/auth/session", { method: "POST", auth: "user" });
    const profile = data?.profile;
    if (!profile) return false;
    if (profile.blocked === true || data?.blocked === true) {
      try { await AuthApi.signOut(auth); } catch {}
      idTokenCache = null;
      clearSession();
      toast("This account has been blocked. Please contact support.", "error", 5000);
      return false;
    }
    saveSession(profile);
    return true;
  } catch (e) {
    if (e?.code === "account-blocked" || e?.status === 403) {
      try { await AuthApi.signOut(auth); } catch {}
      idTokenCache = null;
      clearSession();
      toast("This account has been blocked. Please contact support.", "error", 5000);
      return false;
    }
    if (e?.status === 404) return false; // Auth account with no backend profile
    console.warn("Auth profile sync failed:", e);
    return false;
  }
}
function clearSession() {
  window.__savedSessionHint = null;
  currentUser = null;
  window.currentUser = null;
  localStorage.removeItem("samweb_user");
  updateHeaderUser();
  buildSideMenu();
}

function updateHeaderUser() {
  const headerUser = $("headerUser");
  const authBtn = $("headerLoginBtn");

  const displayUser = currentUser || window.__savedSessionHint;
  if (displayUser) {
    if (headerUser) {
      headerUser.style.display = "block";
      headerUser.textContent = (displayUser.name || "User").split(" ")[0];
    }
    if (authBtn) authBtn.classList.add("hidden");
  } else {
    if (headerUser) headerUser.style.display = "none";
    if (authBtn) authBtn.classList.remove("hidden");
  }
}


const NAV_ICONS = {
  home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22v-8h6v8"/>',
  gamepad: '<path d="M6 12h4M8 10v4"/><path d="M15 13h.01M18 11h.01"/><path d="M17.3 5H6.7a4.7 4.7 0 0 0-4.6 5.6l.9 4.5A3 3 0 0 0 7.6 17l1.7-1.7h5.4L16.4 17a3 3 0 0 0 4.6-1.9l.9-4.5A4.7 4.7 0 0 0 17.3 5Z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  unlink: '<path d="m18.8 13.2 2-2a5 5 0 0 0-7-7l-1.2 1.2"/><path d="m5.2 10.8-2 2a5 5 0 0 0 7 7l1.2-1.2"/><path d="m2 2 20 20"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6M9 17h6"/>',
  shield: '<path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
  flag: '<path d="M4 22V4a1 1 0 0 1 1-1h13l-2.5 4L18 11H5"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/>',
  download: '<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 21h16"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  key: '<circle cx="8" cy="15" r="4.5"/><path d="m11.2 11.8 8.3-8.3"/><path d="m16 7 3 3"/>'
};
function navIcon(name) {
  const paths = NAV_ICONS[name];
  if (!paths) return "";
  return `<svg class="nav-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

function menuIconHtml(src, alt = "") {
  const rawPath = String(src || "");
  if (!rawPath) return "";
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return `<img class="nav-icon-gif" src="${escapeHtml(path)}" alt="${escapeHtml(alt)}" width="28" height="28" loading="lazy" decoding="async">`;
}

function buildSideMenu() {
  const nav = $("sideNav");
  const footer = $("sideFooter");
  if (!nav || !footer) return;

  const installLabel = deferredInstallPrompt
    ? "Install App"
    : isIOS()
    ? "Add to Home Screen"
    : isSafariBrowser()
    ? "Add to Dock"
    : "Install App";

  nav.innerHTML = "";
  footer.innerHTML = "";

  const items = [
    { label: "Home", icon: "home", path: "/" },
    { label: "Games", icon: "gamepad", path: "/games" },
    { label: "Apps", icon: "grid", path: "/apps" },
    { label: "FAQ", icon: "help", path: "/faq" },
    { label: "Disclaimer", icon: "unlink", path: "/disclaimer" },
    { label: "Terms of Use", icon: "file", path: "/terms" },
    { label: "Privacy Policy", icon: "shield", path: "/privacy" },
    { label: "Report Us", icon: "flag", action: openReport },
    { label: "About", icon: "info", action: openAbout },
    { label: getSavedTheme() === "dark" ? "Switch to Light" : "Switch to Dark", icon: getSavedTheme() === "dark" ? "sun" : "moon", action: toggleTheme }
  ];

  items.forEach((item) => {
    const btn = document.createElement("button");
    btn.className = "nav-item";
    btn.innerHTML = `<span class="nav-icon">${navIcon(item.icon)}</span>${item.label}`;
    btn.onclick = () => {
      if (item.path) navigate(item.path);
      else if (item.action) item.action();
      closeMenu();
    };
    nav.appendChild(btn);
  });

  if (canShowInstallUI()) {
    const installBtn = document.createElement("button");
    installBtn.className = "nav-item";
    installBtn.innerHTML = `<span class="nav-icon">${navIcon("download")}</span>${escapeHtml(installLabel)}`;
    installBtn.onclick = () => triggerInstallPrompt();
    nav.appendChild(installBtn);
  }

  if (currentUser) {
    footer.innerHTML = `
      <div class="side-user-info">
        <div class="side-avatar">${escapeHtml((currentUser.name || "U")[0].toUpperCase())}</div>
        <div>
          <div class="side-user-name">${escapeHtml(currentUser.name || "User")}</div>
          <div class="side-user-email">${escapeHtml(currentUser.email || currentUser.number || "")}</div>
        </div>
      </div>
      <button class="btn btn-danger btn-full btn-sm" onclick="doLogout()">Logout</button>
    `;
  } else {
    footer.innerHTML = '<button class="btn btn-primary btn-full" onclick="showPage(\'authPage\'); closeMenu();">Login / Sign Up</button>';
  }
}

function switchAuth(tab) {
  const tabs = document.querySelectorAll(".auth-tab");
  if (tabs.length >= 2) {
    tabs[0].classList.toggle("active", tab === "login");
    tabs[1].classList.toggle("active", tab === "signup");
  }
  $("loginForm")?.classList.toggle("active", tab === "login");
  $("signupForm")?.classList.toggle("active", tab === "signup");
  $("signupError")?.classList.remove("show");
  if (tab === "signup") preselectSignupSource();
}
window.switchAuth = switchAuth;

/** Preselects "How did you hear about us?" from detected attribution — user can always change it. */
function preselectSignupSource() {
  const select = $("signSource");
  if (!select) return;
  const suggested = getSuggestedSignupOption();
  if (suggested) select.value = suggested;
}

function selectGender(gender, el) {
  selectedGender = gender;
  document.querySelectorAll(".gender-opt").forEach((x) => x.classList.remove("selected"));
  el.classList.add("selected");
}
window.selectGender = selectGender;


function skeletonCards(count = 6) {
  return Array.from({ length: count }, () =>
    '<div class="skeleton-card" aria-hidden="true"><div class="skeleton-icon"></div><div class="skeleton-line medium"></div><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>'
  ).join("");
}

function setAuthLoading(buttonId, loading, loadingText) {
  const btn = $(buttonId);
  if (!btn) return;
  if (loading) {
    btn.dataset.originalText = btn.textContent;
    btn.disabled = true;
    btn.innerHTML = `${loadingText}<span class="btn-dots" aria-hidden="true"><span></span><span></span><span></span></span>`;
  } else {
    btn.disabled = false;
    if (btn.dataset.originalText) btn.textContent = btn.dataset.originalText;
  }
}

async function doLogin() {
  const identifier = $("loginEmail")?.value.trim();
  const pass = $("loginPass")?.value || "";
  if (!identifier || !pass) { toast("Please fill all fields", "error"); return; }
  if (!apiReady) { toast("Connecting to server...", "info"); return; }

  const finishLogin = async () => {
    toast(`Welcome back, ${currentUser.name || "User"}!`, "success");
    if (currentRoute.kind === "detail" || currentRoute.kind === "notfound") rerenderCurrentDetail();
    else navigate(lastNonDetailPath && lastNonDetailPath !== "/" ? lastNonDetailPath : "/");
  };

  setAuthLoading("loginSubmit", true, "Logging in...");
  try {
    if (identifier.includes("@")) {
      // Migrated account: Firebase Auth first, profile via the backend (B3).
      try {
        const cred = await AuthApi.signInWithEmailAndPassword(auth, identifier, pass);
        await cacheIdToken(cred.user);
        if (await syncAuthProfile(cred.user)) { await finishLogin(); return; }
        await AuthApi.signOut(auth);
        idTokenCache = null;
        toast("Account profile not found. Please contact support.", "error");
        return;
      } catch (authError) {
        console.warn("Firebase Auth login failed; checking legacy account:", authError?.code || "unknown");
      }
    }

    // Legacy login (phone or email): the backend verifies the legacy password
    // server-side, migrates the account and returns a custom token (B2).
    let legacy;
    try {
      legacy = await apiFetch("/v1/auth/legacy/login", {
        method: "POST",
        body: { identifier, password: pass },
      });
    } catch (e) {
      if (e?.status === 401) { toast("Invalid email/phone or password.", "error"); return; }
      if (e?.code === "account-blocked" || e?.status === 403) {
        toast("This account has been blocked. Please contact support.", "error", 5000);
        return;
      }
      if (e?.status === 503) {
        toast("This account needs an email address before it can sign in. Please contact support.", "error", 5000);
        return;
      }
      throw e;
    }
    if (legacy?.customToken) {
      const cred = await AuthApi.signInWithCustomToken(auth, legacy.customToken);
      await cacheIdToken(cred.user);
      if (legacy.migration?.performed) toast("Account security upgraded successfully.", "success", 3200);
      if (await syncAuthProfile(cred.user)) { await finishLogin(); return; }
      if (legacy.profile) { saveSession(legacy.profile); await finishLogin(); return; }
    }
    toast("Invalid email/phone or password.", "error");
  } catch (e) {
    console.error("Login error:", e);
    toast("Login failed. Please check your connection and try again.", "error");
  } finally {
    setAuthLoading("loginSubmit", false);
  }
}
window.doLogin = doLogin;

async function sendPasswordReset() {
  const identifier = $("loginEmail")?.value.trim().toLowerCase();
  if (!identifier || !identifier.includes("@")) {
    toast("Enter your registered email address first.", "info", 3600);
    $("loginEmail")?.focus();
    return;
  }
  if (!apiReady) {
    toast("Password reset is temporarily unavailable.", "error");
    return;
  }
  try {
    // B8 always answers 202 (no account enumeration). The backend sends the
    // email itself when configured; otherwise the client SDK still sends it.
    const res = await apiFetch("/v1/auth/password-reset", { method: "POST", body: { email: identifier } });
    if (res?.emailDeliveredBy === "firebase-client") {
      await AuthApi.sendPasswordResetEmail(auth, identifier);
    }
    toast("Password reset email sent. Check your inbox.", "success", 5000);
  } catch (e) {
    if (e?.status === 0) {
      // Backend unreachable: fall back to the client SDK send.
      try {
        await AuthApi.sendPasswordResetEmail(auth, identifier);
        toast("Password reset email sent. Check your inbox.", "success", 5000);
        return;
      } catch (e2) {
        const code = e2?.code || "";
        const msg = code === "auth/invalid-email"
          ? "Please enter a valid email address."
          : "If an account exists for that email, a password reset email was sent.";
        toast(msg, code === "auth/invalid-email" ? "error" : "success", 5000);
        return;
      }
    }
    toast("If an account exists for that email, a password reset email was sent.", "success", 5000);
  }
}
window.sendPasswordReset = sendPasswordReset;

async function doSignup() {
  const name = $("signName")?.value.trim();
  const email = $("signEmail")?.value.trim().toLowerCase();
  const phone = $("signPhone")?.value.trim();
  const pass = $("signPass")?.value || "";
  const errorDiv = $("signupError");
  const sourceAnswer = $("signSource")?.value || "";
  if (errorDiv) { errorDiv.textContent = ""; errorDiv.classList.remove("show"); }
  if (!name || !email || !phone || !pass) { if (errorDiv) { errorDiv.textContent = "Please fill all fields."; errorDiv.classList.add("show"); } return; }
  if (name.length > 100 || phone.length > 30) { if (errorDiv) { errorDiv.textContent = "Please keep your name and phone number within the allowed length."; errorDiv.classList.add("show"); } return; }
  if (!/^\S+@\S+\.\S+$/.test(email)) { if (errorDiv) { errorDiv.textContent = "Please enter a valid email address."; errorDiv.classList.add("show"); } return; }
  if (pass.length < 6 || pass.length > 128) { if (errorDiv) { errorDiv.textContent = "Password must be 6–128 characters."; errorDiv.classList.add("show"); } return; }
  if (!apiReady) { toast("Connecting to server...", "info"); return; }

  let acquisition = null;
  try { acquisition = getSignupAcquisition(sourceAnswer); } catch {}

  setAuthLoading("signupSubmit", true, "Creating account...");
  try {
    // B1 creates the Firebase Auth user SERVER-side (password never leaves
    // the HTTPS request to the backend) and returns a custom token + profile.
    // Duplicate email/phone is a 409; signup attribution is stored server-side.
    const idemKey = newIdempotencyKey();
    const body = {
      displayName: name, name, email, password: pass,
      phone, number: phone, gender: String(selectedGender || "").toLowerCase(),
      idempotencyKey: idemKey,
    };
    if (sourceAnswer) body.sourceAnswer = sourceAnswer;
    if (acquisition) {
      body.acquisition = acquisition;
      if (acquisition.signup?.source) body.signupSource = acquisition.signup.source;
      if (acquisition.signup?.campaign) body.signupCampaign = acquisition.signup.campaign;
    }
    let res;
    try {
      res = await apiFetch("/v1/auth/signup", { method: "POST", body, idempotency: idemKey });
    } catch (e) {
      if (e?.status === 409) {
        if (errorDiv) { errorDiv.textContent = "This email or phone number is already registered."; errorDiv.classList.add("show"); }
        return;
      }
      throw e;
    }
    if (res?.customToken) {
      const cred = await AuthApi.signInWithCustomToken(auth, res.customToken);
      await cacheIdToken(cred.user);
    }
    if (res?.profile) saveSession(res.profile);
    else if (res?.key) saveSession({ key: res.key, name, email, number: phone, gender: selectedGender });
    toast("Account created successfully!", "success");
    ["signName","signEmail","signPhone","signPass"].forEach((id) => { const el=$(id); if(el) el.value=""; });
    if (currentRoute.kind === "detail" || currentRoute.kind === "notfound") rerenderCurrentDetail(); else navigate("/");
  } catch (e) {
    console.error("Signup error:", e);
    toast("Signup failed. Please check your connection and try again.", "error");
  } finally {
    setAuthLoading("signupSubmit", false);
  }
}
window.doSignup = doSignup;

async function doLogout() {
  try { await apiFetch("/v1/auth/logout", { method: "POST", auth: "user", body: {} }); } catch {}
  try { if (auth?.currentUser) await AuthApi.signOut(auth); } catch (e) { console.warn("Firebase sign-out failed:", e); }
  idTokenCache = null;
  clearSession();
  toast("Logged out successfully", "success");
  if (currentRoute.kind === "detail" || currentRoute.kind === "notfound") {
    rerenderCurrentDetail();
  } else {
    navigate("/");
  }
}
window.doLogout = doLogout;

// Per-device visit tracking (IP, user-agent, hardware, battery, linked account)
// was removed: it collected identifying data and wrote on every visit.
// Traffic insight now comes from the anonymous aggregate beacon in
// attribution.js (sendVisitBeacon -> POST /api/visit), which sends at most one
// cookie-free, identity-free event per browser session.


async function loadWebsiteSettings() {
  const cached = getCachedSettings();
  applyWebsiteName(getSavedWebsiteName() || cached.websiteName || DEFAULT_WEBSITE_NAME);
  applyLogo(cached.logoUrl || DEFAULT_LOGO);

  if (!apiReady) {
    buildSideMenu();
    return;
  }

  try {
    const settings = await apiFetch("/v1/settings");
    const remoteName = settings?.websiteName ? String(settings.websiteName) : null;
    const logoUrl = settings?.logoUrl || null;
    const finalName = getSavedWebsiteName() || remoteName || DEFAULT_WEBSITE_NAME;

    applyWebsiteName(finalName);
    applyLogo(logoUrl || DEFAULT_LOGO);
    cacheSettings({
      websiteName: finalName,
      logoUrl: logoUrl || DEFAULT_LOGO
    });
  } catch (e) {
    console.warn("Website settings load error:", e);
  }

  buildSideMenu();
}

// ============================================================
// ADS ENGINE — ads are fully managed from Admin Panel → Ads Manager.
// Backend API only — the browser never reads/writes any database
// node directly. The storefront polls the backend (every 5 min while
// visible) and renders the structured scripts it returns:
//   GET /v1/settings                  → { websiteName, logoUrl, adsInitialized, adsMaxPerSlot }
//   GET /v1/ads?slot=<slot>           → { items: [{ key, name, scripts[], ... }] } (A6)
//   POST /v1/analytics/ad-impression → counts one impression per ad+slot per load (E2)
//   GET /v1/admin/ad-stats           → admin totals/leaders per ad, per slot and per day
// ============================================================
const AD_PLACEMENTS = ["home_top", "home_mid", "home_bottom", "games_top", "apps_top", "detail_bottom", "floating"];

// Fallback ad shown until the backend reports adsInitialized
// (keeps the previously hard-coded social bar running). Represented in the
// backend's structured shape: scripts[], never raw code.
const DEFAULT_ADS = [defaultSocialBarAd()];

let adsState = {
  initialized: false,
  maxPerSlot: 2,
  ads: [],
  slots: {}
};
let adsSubscribed = false;
let adsConfigSettled = false; // floating ads wait for this (prevents brief fallback flash)
const floatingInjected = new Set();
const adImpressionsLogged = new Set();

function normalizeAdPlacements(placements) {
  if (!placements) return [];
  const list = Array.isArray(placements) ? placements : Object.values(placements);
  return list.filter((slot) => AD_PLACEMENTS.includes(slot));
}

function getActiveAds() {
  if (!adsState.initialized && !adsState.ads.length) return DEFAULT_ADS;
  return adsState.ads.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

function getSlotAds(slotId) {
  // Per-slot lists come from A6 (?slot=…); fall back to filtering the flat list.
  const perSlot = adsState.slots && adsState.slots[slotId];
  const list = Array.isArray(perSlot)
    ? perSlot
    : getActiveAds().filter((ad) => ad && ad.enabled !== false && normalizeAdPlacements(ad.placements).includes(slotId));
  return list.slice(0, Math.max(1, adsState.maxPerSlot || 1));
}

function trackAdImpression(adKey, slotId) {
  if (!adKey) return;
  // The builtin fallback ad is not a backend ad: never report it (E2 drops
  // unknown ads silently, but there is nothing to count).
  if (adKey === "default_social_bar") return;
  const stamp = `${adKey}@${slotId}`;
  if (adImpressionsLogged.has(stamp)) return;
  adImpressionsLogged.add(stamp);
  if (!apiReady) return;
  apiFetch("/v1/analytics/ad-impression", { method: "POST", body: { adKey, slot: slotId } })
    .catch((e) => console.warn("Ad impression log failed:", e));
}


// Renders one backend ad's structured scripts[] (never raw code / innerHTML).
function injectAdScripts(container, ad) {
  if (!container || !ad) return;
  SayemApi.renderAdScripts(container, ad).catch((e) => console.warn("Ad render failed:", e));
}

function renderFloatingAds(slotEl) {
  // Floating scripts (social bar / popunder) cannot be un-injected once executed,
  // so wait until the remote ads config answered (or a short timeout on slow/offline
  // networks) before rendering them.
  if (!adsConfigSettled) return;
  getSlotAds("floating").forEach((ad) => {
    if (floatingInjected.has(ad.key)) return;
    floatingInjected.add(ad.key);
    injectAdScripts(slotEl, ad);
    trackAdImpression(ad.key, "floating");
  });
}

function renderAds() {
  document.querySelectorAll("[data-ad-slot]").forEach((slotEl) => {
    const slotId = slotEl.getAttribute("data-ad-slot");
    if (slotId === "floating") {
      renderFloatingAds(slotEl);
      return;
    }

    // Never render/count ads inside a page the user can't see
    const ownerPage = slotEl.closest(".page");
    if (ownerPage && !ownerPage.classList.contains("active")) return;

    const ads = getSlotAds(slotId);
    slotEl.innerHTML = "";
    if (!ads.length) {
      slotEl.classList.add("hidden");
      return;
    }

    slotEl.classList.remove("hidden");
    ads.forEach((ad) => {
      const unit = document.createElement("div");
      unit.className = "ad-unit";
      const tag = document.createElement("div");
      tag.className = "ad-tag";
      tag.textContent = "Advertisement";
      const body = document.createElement("div");
      body.className = "ad-body";
      unit.appendChild(tag);
      unit.appendChild(body);
      slotEl.appendChild(unit);
      injectAdScripts(body, ad);
      trackAdImpression(ad.key, slotId);
    });
  });
}

function persistAdsCache() {
  setStoredJson(CACHE_KEYS.ads, {
    initialized: adsState.initialized,
    maxPerSlot: adsState.maxPerSlot,
    ads: adsState.ads,
    slots: adsState.slots
  });
}

function hydrateAdsFromCache() {
  const cached = getStoredJson(CACHE_KEYS.ads, null);
  if (cached && typeof cached === "object") {
    adsState.initialized = cached.initialized === true;
    if (Number(cached.maxPerSlot) > 0) adsState.maxPerSlot = Math.min(Number(cached.maxPerSlot), 3);
    if (Array.isArray(cached.ads)) adsState.ads = cached.ads;
    if (cached.slots && typeof cached.slots === "object") adsState.slots = cached.slots;
  }
  renderAds();
}

let adsPollTimer = null;

async function loadAds() {
  if (!apiReady) return;
  try {
    const settings = await apiFetch("/v1/settings");
    adsState.initialized = settings?.adsInitialized === true;
    if (Number(settings?.adsMaxPerSlot) > 0) {
      adsState.maxPerSlot = Math.min(Math.max(Math.round(Number(settings.adsMaxPerSlot)), 1), 3);
    }
    const slots = {};
    const flat = [];
    await Promise.all(AD_PLACEMENTS.map(async (slot) => {
      try {
        const data = await apiFetch(`/v1/ads?slot=${slot}`);
        const items = (data?.items || []).map((a) => ({ ...a, placements: [slot] }));
        slots[slot] = items;
        flat.push(...items);
      } catch {
        slots[slot] = slots[slot] || [];
      }
    }));
    adsState.slots = slots;
    adsState.ads = flat;
    adsConfigSettled = true;
    persistAdsCache();
    renderAds();
  } catch (e) {
    adsConfigSettled = true;
    renderAds();
    console.warn("Ads load error:", e);
  }
}

function subscribeAds() {
  if (adsSubscribed || !apiReady) return;
  adsSubscribed = true;
  hydrateAdsFromCache();
  loadAds();
  // §6: storefront polls apps + ads + settings every 5 min while visible,
  // plus a refetch when the tab becomes visible again. No SSE.
  if (!adsPollTimer) {
    adsPollTimer = setInterval(() => {
      if (!document.hidden) {
        loadApps();
        loadWebsiteSettings();
        loadAds();
      }
    }, 5 * 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        loadApps();
        loadAds();
      }
    });
  }
}

function getCardIconHtml(app, shellClass = "app-icon-shell", extraAttrs = "") {
  if (isSafeAssetUrl(app.imageUrl)) {
    return `
      <div class="${shellClass}">
        <img src="${escapeHtml(app.imageUrl)}" alt="${escapeHtml(app.name || "App")} icon" ${extraAttrs} onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">
        <span class="app-icon-fallback" style="display:none">${uiIcon(isGameApp(app) ? "gamepad" : "smartphone", "ui-icon app-icon-fallback-svg")}</span>
      </div>
    `;
  }
  return `<div class="${shellClass}"><span class="app-icon-fallback">${uiIcon(isGameApp(app) ? "gamepad" : "smartphone", "ui-icon app-icon-fallback-svg")}</span></div>`;
}

function ratingLabel(app) {
  const avg = getAverageRating(app);
  return avg === null ? "New" : `${uiIcon("star", "ui-icon rating-star")} ${avg}`;
}

function getFeaturedApps(source = allApps) {
  return [...getPublicApps(source)]
    .sort((a, b) => {
      const dl = (b.downloads || 0) - (a.downloads || 0);
      if (dl !== 0) return dl;
      return (getAverageRating(b) || 0) - (getAverageRating(a) || 0);
    })
    .slice(0, 4);
}

function getLatestApps(source = allApps, limit = 6) {
  // Firebase push keys are chronological → newest records sort last.
  return [...getPublicApps(source)].sort((a, b) => String(b.key).localeCompare(String(a.key))).slice(0, limit);
}

function updateHeroMetrics(source = allApps) {
  const publicSource = getPublicApps(source);
  const totalApps = publicSource.length;
  const totalDownloads = publicSource.reduce((sum, app) => sum + (Number(app.downloads) || 0), 0);
  const rated = publicSource.map((app) => getAverageRating(app)).filter((v) => v !== null);
  const totalRatings = rated.length ? (rated.reduce((sum, v) => sum + v, 0) / rated.length).toFixed(1) : "—";

  if ($("heroAppsCount")) $("heroAppsCount").textContent = formatNum(totalApps);
  if ($("heroDownloadsCount")) $("heroDownloadsCount").textContent = formatNum(totalDownloads);
  if ($("heroRatingCount")) $("heroRatingCount").textContent = totalRatings;
}

// ============ FEATURE BANNER (auto-sliding) ============
let bannerTimer = null;
let bannerIndex = 0;

function clearBannerTimer() {
  if (bannerTimer) {
    clearInterval(bannerTimer);
    bannerTimer = null;
  }
}

function startBannerTimer() {
  clearBannerTimer();
  const slides = document.querySelectorAll("#featureBanner .banner-slide");
  if (slides.length > 1) {
    bannerTimer = setInterval(() => moveBanner(1), 4000);
  }
}

function setupBannerSwipe(banner) {
  if (!banner || banner.dataset.swipeBound === "1") return;
  banner.dataset.swipeBound = "1";

  let startX = 0;
  let startY = 0;
  let tracking = false;
  let suppressClickUntil = 0;

  banner.addEventListener("touchstart", (event) => {
    if (!event.touches || event.touches.length !== 1) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
    tracking = true;
    clearBannerTimer();
  }, { passive: true });

  banner.addEventListener("touchend", (event) => {
    if (!tracking || !event.changedTouches || !event.changedTouches.length) return;
    const endX = event.changedTouches[0].clientX;
    const endY = event.changedTouches[0].clientY;
    const dx = endX - startX;
    const dy = endY - startY;
    tracking = false;

    if (Math.abs(dx) < 45 || Math.abs(dx) <= Math.abs(dy)) {
      startBannerTimer();
      return;
    }

    suppressClickUntil = Date.now() + 350;
    moveBanner(dx < 0 ? 1 : -1);
  }, { passive: true });

  banner.addEventListener("touchcancel", () => {
    tracking = false;
    startBannerTimer();
  }, { passive: true });

  banner.addEventListener("click", (event) => {
    if (Date.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      suppressClickUntil = 0;
    }
  }, true);
}

function moveBanner(dir) {
  const slides = document.querySelectorAll("#featureBanner .banner-slide");
  if (!slides.length) return;
  slides[bannerIndex]?.classList.remove("active");
  bannerIndex = (bannerIndex + dir + slides.length) % slides.length;
  slides[bannerIndex]?.classList.add("active");
  startBannerTimer();
}
window.moveBanner = moveBanner;



function renderHeroBanner(source = allApps) {
  const banner = $("featureBanner");
  if (!banner) return;

  clearBannerTimer();
  bannerIndex = 0;

  // Top apps first → lowest apps later (auto slides through them)
  const publicSource = getPublicApps(source);
  const explicit = publicSource.filter((app) => app.featured === true);
  const fallback = publicSource.filter((app) => app.featured !== true);
  const apps = [...explicit, ...fallback]
    .sort((a, b) => {
      const featuredDiff = Number(b.featured === true) - Number(a.featured === true);
      if (featuredDiff) return featuredDiff;
      return (Number(b.downloads) || 0) - (Number(a.downloads) || 0);
    })
    .slice(0, 10);

  if (!apps.length) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  const slideHtml = (app, i) => {
    const path = getAppPath(app, slugIndex);
    const hasLink = isSafeDownloadUrl(app.link);
    return `
    <div class="banner-slide ${i === 0 ? "active" : ""}">
      <div class="banner-copy">
        <h2 class="banner-title">${escapeHtml(app.name)}</h2>
        <div class="banner-meta">
          <span>${ratingLabel(app)}</span>
          <span>${formatNum(app.downloads || 0)} download${Number(app.downloads) === 1 ? "" : "s"}</span>
          <span>${escapeHtml(app.category || "App")}</span>
        </div>
        <p class="banner-desc">${escapeHtml(truncateText(cleanDescriptionText(app.description) || "", 48))}</p>
        
      </div>
      <div class="banner-side">
        <div class="banner-icon-shell">
          ${app.imageUrl && app.imageUrl.startsWith("http")
            ? `<img src="${escapeHtml(app.imageUrl)}" alt="${escapeHtml(app.name)} icon" width="64" height="64" loading="lazy" decoding="async" onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';"><span class="app-icon-fallback" style="display:none">${uiIcon(isGameApp(app) ? "gamepad" : "smartphone", "ui-icon app-icon-fallback-svg")}</span>`
            : `<span class="app-icon-fallback">${uiIcon(isGameApp(app) ? "gamepad" : "smartphone", "ui-icon app-icon-fallback-svg")}</span>`}
        </div>
      </div>
    </div>`;
  };

  banner.classList.remove("hidden");
  banner.innerHTML = `
    <div class="banner-slides" aria-live="polite">
      ${apps.map((app, i) => slideHtml(app, i)).join("")}
    </div>
  `;

  setupBannerSwipe(banner);
  if (apps.length > 1) startBannerTimer();
}

function buildChipsHtml(containerPageKey, source) {
  const active = categoryFilter[containerPageKey] || "All";
  const categories = ["All", ...new Set(source.map((app) => app.category || "Other"))];
  return categories
    .map((category) => {
      const count = category === "All" ? source.length : source.filter((app) => (app.category || "Other") === category).length;
      return `<button class="category-chip ${active === category ? "active" : ""}" onclick='setCategoryFilter(${toJsString(containerPageKey)}, ${toJsString(category)})'>${escapeHtml(category)}</button>`;
    })
    .join("");
}

function renderCategoryFilters(source = allApps) {
  const publicSource = getPublicApps(source);
  const homeWrap = $("categoryFilters");
  if (homeWrap) homeWrap.innerHTML = buildChipsHtml("home", publicSource);

  const appsSource = publicSource.filter((a) => !isGameApp(a));
  const gamesSource = publicSource.filter(isGameApp);
  const appsWrap = $("appsCategoryFilters");
  if (appsWrap) appsWrap.innerHTML = appsSource.length ? buildChipsHtml("apps", appsSource) : "";

  const gamesWrap = $("gamesCategoryFilters");
  if (gamesWrap) gamesWrap.innerHTML = gamesSource.length ? buildChipsHtml("games", gamesSource) : "";
}

function renderFeaturedGrid(source = allApps) {
  const grid = $("featuredGrid");
  const section = $("featuredSection");
  if (!grid) return;

  // With a tiny catalog the banner, Featured, Latest and All Apps would all
  // repeat the same apps. Keep only the banner + All Apps until there are
  // enough apps for the extra rails to add something.
  const smallCatalog = getPublicApps(source).length <= 4;
  if (section) section.classList.toggle("hidden", smallCatalog);
  if (smallCatalog) {
    grid.innerHTML = "";
    return;
  }

  const featured = getFeaturedApps(source);
  if (!featured.length) {
    grid.innerHTML = '<div class="empty-block">Curated apps will appear here when available.</div>';
    return;
  }

  grid.innerHTML = featured
    .map((app) => {
      const path = getAppPath(app, slugIndex);
      return `
      <a class="featured-card" href="${escapeHtml(path)}" data-nav aria-label="${escapeHtml(app.name || "App")} — view details">
        <div class="featured-top">
          ${getCardIconHtml(app, "featured-icon", 'width="44" height="44" loading="lazy" decoding="async"')}
          <span class="chip">${escapeHtml(app.category || "App")}</span>
        </div>
        <div class="featured-copy">
          <h3>${escapeHtml(app.name)}</h3>
          <p class="featured-desc">${escapeHtml(truncateText(cleanDescriptionText(app.description) || "No description available.", 120))}</p>
        </div>
        <div class="featured-meta">
          <span>${ratingLabel(app)}</span>
          <span>${formatNum(app.downloads || 0)} download${Number(app.downloads) === 1 ? "" : "s"}</span>
        </div>
      </a>`;
    })
    .join("");
}

function renderLatestGrid(source = allApps) {
  const grid = $("latestGrid");
  const section = $("latestSection");
  if (!grid || !section) return;
  const latest = getLatestApps(source, 6);
  // Same small-catalog rule as Featured: Latest would just repeat All Apps.
  const smallCatalog = getPublicApps(source).length <= 4;
  section.classList.toggle("hidden", !latest.length || smallCatalog);
  if (smallCatalog) {
    grid.innerHTML = "";
    return;
  }
  grid.innerHTML = latest.map(cardHtmlFor).join("");
}

function matchesCategory(app, category) {
  return category === "All" || (app.category || "Other") === category;
}

function isPublicApp(app) {
  return !!app && app.published !== false;
}

function getPublicApps(source = allApps) {
  // Oldest added first, newest last (Firebase push keys are chronological).
  return (source || []).filter(isPublicApp).sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

function filterForCurrentViews() {
  return getPublicApps(allApps).filter((app) => matchesCategory(app, categoryFilter.home));
}

function renderApps(apps) {
  const grid = $("appsGrid");
  const count = $("appCount");

  updateHeroMetrics(allApps);
  renderHeroBanner(allApps);
  renderCategoryFilters(allApps);
  renderFeaturedGrid(allApps);
  renderLatestGrid(allApps);

  if (grid) {
    const publicCount = getPublicApps(allApps).length;
    if (count) {
      count.textContent = publicCount
        ? apps.length === publicCount
          ? `${apps.length} app${apps.length === 1 ? "" : "s"} available`
          : `Showing ${apps.length} of ${publicCount} apps`
        : "0 apps available";
    }

    if (!publicCount) {
      grid.innerHTML = '<div class="empty-state">No apps yet. Admin can add some anytime.</div>';
    } else if (!apps.length) {
      grid.innerHTML = '<div class="empty-state">No apps match your search or selected category.</div>';
    } else {
      grid.innerHTML = apps.map(cardHtmlFor).join("");
    }
  }

  renderGamesAppsPages();
  renderPopularSearches();
  if ($("searchPage")?.classList.contains("active")) renderSearchResults();
}

// Debounced re-render so rapid Firebase updates don't thrash the DOM.
let appsRenderScheduled = false;
function scheduleAppsRender() {
  if (appsRenderScheduled) return;
  appsRenderScheduled = true;
  setTimeout(() => {
    appsRenderScheduled = false;
    renderApps(filterForCurrentViews());
  }, 120);
}

function renderGamesAppsPages() {
  const gamesGrid = $("gamesGrid");
  if (gamesGrid) {
    const games = getPublicApps(allApps).filter(isGameApp).filter((a) => matchesCategory(a, categoryFilter.games));
    const gamesCount = $("gamesCount");
    if (gamesCount) gamesCount.textContent = games.length ? `${games.length} game${games.length === 1 ? "" : "s"} available` : "";
    gamesGrid.innerHTML = games.length
      ? games.map(cardHtmlFor).join("")
      : '<div class="empty-state">No games yet. Admin can add some anytime.</div>';
  }

  const appsPageGrid = $("appsPageGrid");
  if (appsPageGrid) {
    const apps = getPublicApps(allApps).filter((app) => !isGameApp(app)).filter((a) => matchesCategory(a, categoryFilter.apps));
    const appsPageCount = $("appsPageCount");
    if (appsPageCount) appsPageCount.textContent = apps.length ? `${apps.length} app${apps.length === 1 ? "" : "s"} available` : "";
    appsPageGrid.innerHTML = apps.length
      ? apps.map(cardHtmlFor).join("")
      : '<div class="empty-state">No apps yet. Admin can add some anytime.</div>';
  }
}

let appsFetchInFlight = null;

async function loadApps() {
  if (allApps.length) renderApps(filterForCurrentViews());

  if (!apiReady) {
    if (!allApps.length) {
      const cached = getCachedApps();
      if (cached.length) {
        allApps = cached;
        onAppsUpdated();
        renderApps(filterForCurrentViews());
      }
    }
    return;
  }

  if (appsFetchInFlight) return appsFetchInFlight;
  const grid = $("appsGrid");
  if (grid && !allApps.length && $("homePage")?.classList.contains("active")) grid.innerHTML = skeletonCards(6);

  appsFetchInFlight = (async () => {
    try {
      allApps = await SayemApi.fetchAllApps();
      appsLoadFailed = false;
      appsSubscribed = true;
      cacheApps(allApps);
      onAppsUpdated();
      scheduleAppsRender();
      // A detail route may still be waiting for the catalog (or need a re-render with live data)
      if (currentRoute.kind === "detail" && currentAppId) {
        const app = allApps.find((a) => a.key === currentAppId);
        if (app) rerenderCurrentDetail({ keepScroll: true });
        else renderDetailNotFound(currentRoute.path.split("/")[2] || "", currentRoute.path.split("/")[1] || "app");
      }
    } catch (error) {
      appsLoadFailed = true;
      console.error("Apps load error:", error);
      const cached = getCachedApps();
      if (cached.length) {
        allApps = cached;
        onAppsUpdated();
        scheduleAppsRender();
        toast("Showing cached apps while live sync is unavailable.", "info", 3600);
      } else {
        if (grid) grid.innerHTML = '<div class="empty-state">Unable to load apps right now.</div>';
        refreshPendingDetailRoute();
        if (pendingDetailRoute) {
          const { slug, typeHint } = pendingDetailRoute;
          pendingDetailRoute = null;
          renderDetailNotFound(slug, typeHint, true);
        }
      }
    } finally {
      appsFetchInFlight = null;
    }
  })();
  return appsFetchInFlight;
}

function filterApps() {
  renderApps(filterForCurrentViews());
}
window.filterApps = filterApps;

function setCategoryFilter(pageKey, category) {
  // Backward-compatible single-arg form (old inline handlers / console)
  if (category === undefined) {
    category = pageKey;
    pageKey = currentRoute.kind === "page" && currentRoute.pageId === "appsPage" ? "apps" : currentRoute.kind === "page" && currentRoute.pageId === "gamesPage" ? "games" : "home";
  }
  categoryFilter[pageKey] = category;
  renderApps(filterForCurrentViews());
  renderGamesAppsPages();
  renderCategoryFilters(allApps);
}
window.setCategoryFilter = setCategoryFilter;

// Auto-reports are a server-side side effect of C1 now — the client never
// creates `reports` records directly. (addAutoReport removed.)

// ============ APP DETAIL (shared renderer + dynamic SEO) ============

function rerenderCurrentDetail(opts = {}) {
  if (!currentAppId) return;
  const app = allApps.find((a) => a.key === currentAppId);
  if (!app) return;
  const scrollY = opts.keepScroll ? window.scrollY : null;
  openAppDetail(currentAppId, { fromRoute: true, keepScroll: opts.keepScroll });
  if (scrollY !== null) window.scrollTo({ top: scrollY });
}

function openAppDetail(key, opts = {}) {
  const app = allApps.find((item) => item.key === key);
  if (!app) {
    if (!opts.fromRoute) navigate("/apps");
    return;
  }

  currentAppId = key;
  pendingDetailRoute = null;
  if (pendingDetailTimer) {
    clearTimeout(pendingDetailTimer);
    pendingDetailTimer = null;
  }

  // Own-review identity cannot be recovered from public data (reviews never
  // carry userId): stars pre-fill works only from in-session state after the
  // user submits a review in this session (see submitReview).
  let userReview = null;
  if (currentUser && currentUser.key) {
    userReview = getReviewList(app).find((r) => r.userId === currentUser.key) || null;
  }
  selectedRatingValue = userReview
    ? Number(userReview.rating) || 0
    : (ownReviewByApp[key]?.rating || 0);

  const vm = buildAppViewModel(app, {
    allApps,
    slugIndex,
    siteName: getSiteName(),
    origin: SITE_ORIGIN,
    isLoggedIn: !!currentUser,
    userReview
  });
  detailVm = vm;

  const content = $("appDetailPageContent");
  if (!content) return;
  content.innerHTML = renderAppDetailInner(vm);
  void refreshDetailReviews(key);

  currentRoute = { kind: "detail", key, path: vm.path };
  showPage("appDetailPage");
  applyDetailMeta(vm);
}
// In-session own-review ratings (the backend never returns reviewer identity).
const ownReviewByApp = {};

/** Lazily load public reviews for a detail page (A2 ?include=reviews). */
async function refreshDetailReviews(key) {
  const app = allApps.find((a) => a.key === key);
  if (!app || app._reviewsLoaded) return;
  app._reviewsLoaded = true;
  try {
    const full = await SayemApi.fetchAppDetail(key);
    if (!full) return;
    const idx = allApps.findIndex((a) => a.key === key);
    if (idx >= 0) {
      allApps[idx] = { ...allApps[idx], reviews: full.reviews, rating: full.rating, ratingCount: full.ratingCount, _reviewsLoaded: true };
    }
    if (currentAppId === key && currentRoute.kind === "detail") rerenderCurrentDetail({ keepScroll: true });
  } catch {}
}

// Legacy entry point → routes through the public URL so links stay shareable.
window.openAppDetail = (key) => {
  const app = allApps.find((a) => a.key === key);
  if (app) navigate(getAppPath(app, slugIndex));
};

function openScreenshot(url) {
  if (!isSafeAssetUrl(url)) return;
  const lb = document.createElement("div");
  lb.className = "screenshot-lightbox";
  lb.innerHTML = `<button class="screenshot-lightbox-close" aria-label="Close screenshot" onclick="this.parentElement.remove()">${uiIcon("close")}</button><img src="${escapeHtml(url)}" alt="Enlarged screenshot">`;
  lb.onclick = (e) => {
    if (e.target === lb) lb.remove();
  };
  document.body.appendChild(lb);
}
window.openScreenshot = openScreenshot;

function setRating(rating) {
  selectedRatingValue = rating;
  document.querySelectorAll(".star").forEach((star, i) => {
    star.classList.toggle("active", i < rating);
  });
  toast(`Selected ${rating} star rating!`, "success");
}
window.setRating = setRating;

async function submitReview(appName) {
  const authUid = auth?.currentUser?.uid || "";
  if (!currentUser || !authUid || currentUser.uid !== authUid || currentUser.blocked === true) {
    toast("Please login to review — downloads stay open to everyone!", "error");
    showPage("authPage");
    return;
  }
  if (!Number.isInteger(Number(selectedRatingValue)) || Number(selectedRatingValue) < 1 || Number(selectedRatingValue) > 5) {
    toast("Please select a valid 1–5 star rating.", "error");
    return;
  }

  const comment = $("reviewText")?.value.trim() || "";
  if (comment.length > 2000) {
    toast("Review is too long. Please keep it under 2000 characters.", "error");
    return;
  }

  try {
    // C1 upserts by the caller's uid server-side (no client-side lookup of
    // existing reviews) and auto-reports server-side. Exactly-once via key.
    const idemKey = newIdempotencyKey();
    const res = await apiFetch(`/v1/apps/${encodeURIComponent(currentAppId)}/reviews`, {
      method: "POST",
      auth: "user",
      idempotency: idemKey,
      body: { rating: selectedRatingValue, comment, idempotencyKey: idemKey },
    });
    // In-session own-review state: the only way stars pre-fill after submit
    // (public reviews never carry reviewer identity).
    ownReviewByApp[currentAppId] = { rating: selectedRatingValue };
    toast(res?.updated ? "Your review has been updated!" : "Review submitted! Thanks!", "success");
    if ($("reviewText")) $("reviewText").value = "";
    // Reload the app with fresh public reviews + aggregate.
    try {
      const full = await SayemApi.fetchAppDetail(currentAppId);
      if (full) {
        const idx = allApps.findIndex((a) => a.key === currentAppId);
        if (idx >= 0) {
          allApps[idx] = { ...allApps[idx], reviews: full.reviews, rating: full.rating, ratingCount: full.ratingCount, _reviewsLoaded: true };
        }
      }
    } catch {}
    rerenderCurrentDetail({ keepScroll: true });
  } catch (e) {
    if (e?.status === 401) {
      toast("Please login to review — downloads stay open to everyone!", "error");
      showPage("authPage");
      return;
    }
    toast(`Error: ${e.message}`, "error");
  }
}
window.submitReview = submitReview;

// ============ DOWNLOADS — open to guests (no login) ============

/**
 * Download resolve (D1) — the backend owns counting (exactly once per
 * idempotency key, 60 s rapid-repeat dedup) and returns the stored URL.
 * The browser navigates ONLY when counted === true, using the returned URL.
 */
async function resolveDownload(key, turnstileToken) {
  const idemKey = newIdempotencyKey();
  return apiFetch("/v1/downloads/resolve", {
    method: "POST",
    auth: "user",
    idempotency: idemKey,
    body: { appKey: key, idempotencyKey: idemKey, turnstileToken: turnstileToken || "", deviceId: (() => { let d = localStorage.getItem("swsDeviceId"); if (!d) { d = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()); localStorage.setItem("swsDeviceId", d); } return d; })() },
  });
}

const TURNSTILE_SITE_KEY = "0x4AAAAAAHFPruW0uvQ4P9cY";
function turnstileVerify() {
  return new Promise((resolve) => {
    let overlay = document.getElementById("turnstileOverlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "turnstileOverlay";
      overlay.innerHTML = '<div class="turnstile-box"><p>One quick check</p><div id="turnstileWidget"></div></div>';
      document.body.appendChild(overlay);
    }
    overlay.classList.add("show");
    const done = (token) => { overlay.classList.remove("show"); resolve(token); };
    const render = () => {
      const el = overlay.querySelector("#turnstileWidget");
      el.innerHTML = "";
      window.turnstile.render(el, { sitekey: TURNSTILE_SITE_KEY, theme: "auto", appearance: "interaction-only", callback: done, "error-callback": () => done(null), "before-interactive-callback": () => overlay.classList.add("interactive"), "after-interactive-callback": () => overlay.classList.remove("interactive") });
    };
    if (window.turnstile) render();
    else {
      const sc = document.createElement("script");
      sc.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      sc.onload = render; sc.onerror = () => done(null);
      document.head.appendChild(sc);
    }
  });
}

/**
 * Single download hand-off core used by every Download control on the site
 * (home banner, app/game cards, detail page). Behaviour:
 *   • refuses an unsafe caller-supplied URL outright (never javascript:/data:)
 *   • resolves the download through the backend (D1) — counting is owned there
 *   • hands the browser the returned URL in the SAME tab (no target=_blank,
 *     no proxy): Chrome/Android starts the APK download from the raw URL
 *   • guests included — downloads never require login
 */
async function performDownloadHandoff(key, link, event) {
  const url = String(link || "").trim();
  if (url && !isSafeDownloadUrl(url)) {
    if (event) event.preventDefault();
    toast("This download link is not available yet.", "error");
    return false;
  }
  const modifier = event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
  if (modifier) return true; // browser-managed tab: not our download action

  if (event) event.preventDefault();
  const btn = event && event.target && event.target.closest ? event.target.closest("a[data-download-key], button") : null;
  const btnHtml = btn ? btn.innerHTML : "";
  if (btn) { btn.innerHTML = "Download starting..."; btn.style.pointerEvents = "none"; btn.style.opacity = ".75"; }
  const restoreBtn = () => { if (btn) { btn.innerHTML = btnHtml; btn.style.pointerEvents = ""; btn.style.opacity = ""; } };
  const tsToken = await turnstileVerify();
  if (!tsToken) { restoreBtn(); toast("Verification failed. Try again.", "error"); return false; }
  try {
    const res = await resolveDownload(key, tsToken);
    if (!res?.counted || !res?.url || !isSafeDownloadUrl(res.url)) {
      restoreBtn();
      toast("This download link is not available yet.", "error");
      return false;
    }
    toast("Download started!", "success");
    setTimeout(restoreBtn, 2500);
    window.location.assign(res.url);
    return true;
  } catch (e) {
    restoreBtn();
    console.warn("Download resolve failed:", e);
    toast("Download is unavailable right now. Please try again.", "error");
    return false;
  }
}

/** Delegated click handler for every [data-download-key] anchor. */
function setupDownloadDelegation() {
  document.addEventListener("click", (event) => {
    const anchor = event.target && event.target.closest ? event.target.closest("a[data-download-key]") : null;
    if (!anchor) return;
    performDownloadHandoff(anchor.getAttribute("data-download-key"), anchor.getAttribute("data-download-url"), event);
  });
}

/** Compatibility wrapper for older inline handlers/calls. */
function handleDownloadClick(event, key, link) {
  return performDownloadHandoff(key, link, event);
}
window.handleDownloadClick = handleDownloadClick;

/** Legacy programmatic download (kept for compatibility) — guests allowed. */
async function downloadApp(key, link) {
  const url = String(link || "").trim();
  if (url && !isSafeDownloadUrl(url)) {
    toast("This download link is not available yet.", "error");
    return;
  }
  try {
    const res = await resolveDownload(key);
    if (!res?.counted || !res?.url || !isSafeDownloadUrl(res.url)) {
      toast("This download link is not available yet.", "error");
      return;
    }
    toast("Download started!", "success");
    window.location.assign(res.url);
  } catch (e) {
    console.warn("Download resolve failed:", e);
    toast("Download is unavailable right now. Please try again.", "error");
  }
}
window.downloadApp = downloadApp;

function closeModal(id) {
  $(id)?.classList.add("hidden");
}
window.closeModal = closeModal;

function openReport() {
  closeMenu();
  if (!currentUser) {
    // Reports are login-gated — never submitted anonymously.
    toast("Please login to submit a report. Browsing and downloads stay open to everyone.", "info", 4200);
    showPage("authPage");
    return;
  }
  $("reportOverlay")?.classList.remove("hidden");
}
window.openReport = openReport;

function closeReportM(e) {
  if (e && e.target === $("reportOverlay")) closeModal("reportOverlay");
}
window.closeReportM = closeReportM;

async function sendReport() {
  const authUid = auth?.currentUser?.uid || "";
  if (!currentUser || !authUid || currentUser.uid !== authUid || currentUser.blocked === true) {
    closeModal("reportOverlay");
    toast("Please login to submit a report.", "error");
    showPage("authPage");
    return;
  }
  const sub = $("rSubject")?.value.trim();
  const msg = $("rMsg")?.value.trim();
  if (!sub || !msg) {
    toast("Please fill all fields!", "error");
    return;
  }
  if (sub.length > 200 || msg.length > 5000) {
    toast("Please keep the subject under 200 and message under 5000 characters.", "error");
    return;
  }
  if (!apiReady) {
    toast("Connecting...", "info");
    return;
  }

  try {
    // C3: identity comes from the verified token/profile server-side,
    // never from the request body.
    const idemKey = newIdempotencyKey();
    await apiFetch("/v1/reports", {
      method: "POST",
      auth: "user",
      idempotency: idemKey,
      body: { subject: sub, message: msg, idempotencyKey: idemKey },
    });
    toast("Report submitted!", "success");
    if ($("rSubject")) $("rSubject").value = "";
    if ($("rMsg")) $("rMsg").value = "";
    closeModal("reportOverlay");
  } catch (e) {
    toast(`Error: ${e.message}`, "error");
  }
}
window.sendReport = sendReport;

function openAbout() {
  closeMenu();
  $("aboutOverlay")?.classList.remove("hidden");
}
window.openAbout = openAbout;

function closeAboutM(e) {
  if (e && e.target === $("aboutOverlay")) closeModal("aboutOverlay");
}
window.closeAboutM = closeAboutM;

// ============ THEME (dark / light) ============
function getSavedTheme() {
  try {
    return localStorage.getItem("samweb_theme") || "light";
  } catch {
    return "light";
  }
}

function applyTheme(theme, persist = true) {
  const finalTheme = theme === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", finalTheme);
  if (persist) {
    try {
      localStorage.setItem("samweb_theme", finalTheme);
    } catch {}
  }
  const toggleBtn = $("themeToggle");
  if (toggleBtn) {
    toggleBtn.innerHTML = navIcon(finalTheme === "dark" ? "sun" : "moon");
    toggleBtn.setAttribute("aria-label", finalTheme === "dark" ? "Switch to light mode" : "Switch to dark mode");
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute("content", finalTheme === "dark" ? "#0b0d12" : "#ffffff");
  buildSideMenu();
}

function toggleTheme() {
  applyTheme(getSavedTheme() === "dark" ? "light" : "dark");
}
window.toggleTheme = toggleTheme;

// ============ UPDATE CHECKING (future Android app only) ============
// WEBSITE UPDATE UI = NONE. The catalog never renders update banners/modals.
// ANDROID APP UPDATE CHECK = GET /api/app-update?packageName=…&versionCode=…
// which delegates to the backend (A4, GET /v1/app-update) — the backend
// compares latestVersionCode > installedVersionCode and returns the
// result; the browser never reads the app catalog/database itself.
// The helper below is a thin client of that API, kept for
// tests/compatibility.

window.SayemWebStore = {
  version: "4.2.0",
  /**
   * Compatibility/test helper ONLY — the website itself never shows an update
   * banner or modal. It simply asks the public JSON API, which owns the single
   * comparison rule (latestVersionCode > installedVersionCode).
   */
  async checkAppUpdate(packageName, installedVersionCode) {
    try {
      const qs = new URLSearchParams({ packageName: String(packageName || ""), versionCode: String(installedVersionCode ?? "") });
      const res = await fetch(`/api/app-update?${qs.toString()}`, { headers: { Accept: "application/json" } });
      if (!res.ok) return { found: false, updateAvailable: false, reason: "error" };
      return await res.json();
    } catch {
      return { found: false, updateAvailable: false, reason: "error" };
    }
  }
};

function setupGlobalEvents() {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    localStorage.removeItem(CACHE_KEYS.installDismissed);
    updateInstallUI();
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    localStorage.setItem(CACHE_KEYS.installDismissed, String(Date.now()));
    updateInstallUI();
    toast(`${getSiteName()} installed successfully!`, "success");
  });

  window.addEventListener("online", () => {
    updateConnectionState();
    loadWebsiteSettings();
    loadApps();
      toast("Back online. Syncing live data...", "success");
  });

  window.addEventListener("offline", () => {
    updateConnectionState();
    toast("You are offline. Cached content is still available.", "info", 3600);
  });

  // Browser back/forward → re-apply the route
  window.addEventListener("popstate", () => {
    applyRouteFromLocation();
  });

  // Internal link handling (real <a href> for crawlers + keyboard users,
  // intercepted for SPA navigation)
  document.addEventListener("click", (event) => {
    const authAnchor = event.target.closest && event.target.closest("a[data-auth-nav]");
    if (authAnchor) {
      event.preventDefault();
      showPage("authPage");
      switchAuth("login");
      return;
    }
    const anchor = event.target.closest && event.target.closest("a[data-nav]");
    if (!anchor) return;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const href = anchor.getAttribute("href") || "";
    if (!href || /^(https?:|mailto:|tel:)/i.test(href)) return;
    event.preventDefault();
    navigate(href);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeMenu();
    closeModal("reportOverlay");
    closeModal("aboutOverlay");
    document.querySelectorAll(".screenshot-lightbox").forEach((el) => el.remove());
  });

  // Pause banner auto-slide while the user is interacting with it
  const banner = $("featureBanner");
  if (banner) {
    banner.addEventListener("pointerenter", clearBannerTimer);
    banner.addEventListener("pointerleave", startBannerTimer);
  }
}

function initShell() {
  // Attribution capture runs first: reads UTM/referrer, persists first/latest
  // touch, and strips utm_* from the visible URL (canonical hygiene).
  initAttribution();

  applyTheme(getSavedTheme(), false);
  hydrateFromCache();
  loadSession();
  updateConnectionState();
  updateInstallUI();
  registerServiceWorker();
  setupGlobalEvents();
  setupDownloadDelegation();

  // Initial route from the real URL (/app/slug, /games, /search?q=… etc.)
  applyRouteFromLocation();

  // Offline / slow-network fallback: release floating ads after a short wait
  setTimeout(() => {
    if (!adsConfigSettled) {
      adsConfigSettled = true;
      renderAds();
    }
  }, 1800);
}

function onApiReady() {
  apiReady = true;
  console.log("Backend API connected");
  loadApps();
  loadWebsiteSettings();
  subscribeAds();
  if (auth?.currentUser) void syncAuthProfile(auth.currentUser);
}

onAuthStateChanged(auth, async (authUser) => {
  if (authUser) {
    try { idTokenCache = await authUser.getIdToken(); } catch {}
    if (apiReady) await syncAuthProfile(authUser);
  } else if (currentUser?.uid || window.__savedSessionHint) {
    idTokenCache = null;
    clearSession();
  }
});

window.__pageLoadedAt = Date.now();
initShell();
onApiReady();

window.toggleMeetDeveloper = function () {
  const box = document.getElementById("meetDeveloper");
  const btn = document.getElementById("meetDevBtn");
  if (!box) return;
  const show = box.classList.toggle("hidden") === false;
  if (btn) btn.textContent = show ? "Hide Developer Info" : "Meet the Developer";
};
