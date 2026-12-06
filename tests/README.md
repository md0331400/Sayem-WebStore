# Tests — Sayem WebStore

Four deterministic suites. They never touch production: the browser tests
launch Chromium with `--host-resolver-rules` that dead-end the real backend
API host (`apiamisayem.vercel.app`), the IP-lookup host and the ad-network
host at `127.0.0.1`, and all data comes from a local mock backend API
(`tests/mock-backend.mjs`) seeded from `tests/fixtures.mjs` (5 apps incl.
duplicate names, 4 users with different acquisition histories, 1 admin).
The frontend never talks to Firebase RTDB directly — the only Firebase code
left in the storefront is the Auth client SDK, whose calls are replaced by
in-page stubs (`window.SayemAuth`) that return a mock ID token. The admin
panel has no Firebase SDK at all.

## Requirements

- Node.js ≥ 20 (uses ESM, global `fetch`, module syntax detection for the CJS/ESM mix)
- Puppeteer (browser suites only): `npm i puppeteer` in any directory, then set
  `PUPPETEER_PATH` or install it next to the repo. The suites resolve puppeteer via
  `createRequire("/tmp/e2e/package.json")` in this sandbox; change that path in
  `tests/e2e.test.mjs` / `tests/responsive.test.mjs` to wherever you installed puppeteer.
- Chromium system libraries (Debian/Ubuntu): `libnss3 libnspr4 libatk1.0-0
  libatk-bridge2.0-0 libatspi2.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2
  libgbm1 libxkbcommon0 libpango-1.0-0 libcairo2 libasound2 libcups2 libdrm2`

## Run

```bash
node tests/unit.test.mjs        # pure logic: slugs, ratings, update checker,
                                # attribution state machine, sitemap, JSON-LD, renderers,
                                # api-client normalization
node tests/functions.test.mjs   # real HTTP vs tools/dev-server.mjs + mock backend API:
                                # routing matrix, crawler SSR pages, sitemap, headers,
                                # visit beacon (E1), app-update (A4)
node tests/e2e.test.mjs         # Puppeteer: storefront UX, guest downloads (D1),
                                # attribution scenarios A–F, signup (B1), login (B2+B3),
                                # review gating, responsive, admin panel (F1/F2 TOTP login)
node tests/responsive.test.mjs  # Puppeteer, mobile emulation: viewport matrix,
                                # font-scale stress, SPA consistency, deep links,
                                # PWA install card, SW deploy transition, admin matrix,
                                # screenshot archive
```

Each suite exits non-zero on failure. Screenshots from the e2e run land in
`/tmp/shots/`; the responsive archive lands in `/tmp/rshots/`.

`tools/dev-server.mjs` mirrors `vercel.json` locally (crawler-UA conditional rewrites,
`/sitemap.xml` → `api/sitemap.js`, SPA fallbacks, 404 page) so the serverless behaviour
can be tested without deploying. It accepts `BACKEND_API_URL` and
`SHELL_BASE_URL` env overrides, which the tests use to point at the mock backend API.

## Test harness notes

- **Mock backend** (`tests/mock-backend.mjs`): implements the backend API the
  frontend uses (catalog A1/A2/A4/A5/A6, auth B1–B4/B7/B8, reviews C1/C3,
  downloads D1, analytics E1/E2, admin F1–F4, G1–G12). Recorded requests are
  readable via `GET /__mock__/requests`; `POST /__mock__/reset` restores
  fixture state. Mock differences from the real backend: fixture download
  URLs pass through as-is (real backend allowlists GitHub hosts only); any
  Bearer `mock-id-token` maps to the most recently signed-up / legacy-logged-in
  profile; admin session token is fixed; TOTP code `123456` always verifies.
- **Element waits**: `waitForSel(page, sel)` waits via `page.waitForFunction`
  (main realm). Plain `page.waitForSelector` (isolated realm) flakes in this
  sandbox — it timed out while the element was continuously present in the
  live DOM — so all suite waits go through `waitForSel`.
- **Download hand-off**: after a download click, wait for the hand-off
  navigation to *commit* before `page.goBack()` — the request fires before
  the (failing, proxied) APK navigation commits, and `goBack` issued too
  early lands on `about:blank` instead of the detail page.
- **Chrome launch**: stock Puppeteer Chrome with `--disable-features=
  LocalNetworkAccessChecks` (Chrome 158 blocks loopback fetches otherwise)
  plus the Hatch WebGL domain-policy flags (the sandboxed Muse Browser build
  needs them). The pinned Firebase SDK builds (10.12.0) are served locally
  via request interception — the browser cannot reach the gstatic CDN here.
- **Masked data**: the admin users list shows masked names/emails/phones
  (`A***n`, `a***@***.test`, `+88***001` — first+last char masking). The
  old 5-star own-review pre-fill is gone by design: public reviews never
  carry reviewer identity; only an in-session C1 submit pre-fills stars,
  and submitting needs a real Auth session, so e2e only asserts 0 stars
  on load.

## What is covered

- **Unit (79):** slug collisions are deterministic and order-independent; ratings are
  `null` without real reviews; the update-checker matrix (older/equal/newer/missing);
  source detection for every UTM/referrer family incl. subdomain variants; first-touch
  immutability; internal navigation never overwrites; 90-day expiry; corrupted state;
  signup attribution always carries both detected + user-selected source; sitemap
  contains every real record exactly once, no utm/admin URLs; JSON-LD honesty
  (aggregateRating only with real reviews); guest vs logged-in renderer output;
  api-client normalization (apps, reviews, ad scripts); TOTP/admin wiring
  assertions; no Firebase RTDB / `window._*` references in the storefront.
- **Integration (25):** routing parity with vercel.json; Googlebot/Facebookbot get
  fully rendered unique pages (title/canonical/OG/JSON-LD/content/breadcrumbs);
  humans get the fast shell; unknown slug = real 404; wrong type prefix = 301;
  dynamic sitemap XML + cache headers; security headers; PWA assets (incl.
  `/api-client.js`); visit beacon forwards to E1; app-update delegates to A4.
- **E2E (42):** branding + production SEO head; client routing incl. deep links, back
  button, categories, search; guest download resolves exactly once via D1 with no
  login redirect and a same-tab hand-off; review form gated behind login (B2+B3)
  with no 5-star pre-fill on load; report gating; update banner removed;
  attribution scenarios A–F end-to-end including the B1 signup payload;
  referrer normalization; corrupted-storage fallback; responsive 360/768/1280
  without horizontal overflow; service worker registration + reload; admin login
  (F1 → TOTP step → F2), users table with masked names + source/campaign filters,
  user detail acquisition view, traffic dashboard ranges, source-row → filtered
  users drill-down, campaign link generator validation, and version fields in
  Add/Edit App (G2b body has exactly the 19 writable fields).
- **Responsive:** viewport matrix 240–1440px (portrait + landscape) across all
  public routes with offending selectors named; font-scale stress 20/24/28px;
  mobile nav state (§30); SPA router consistency; cold deep links; PWA install
  card compactness; screenshot-rail containment; service worker deploy transition
  (old cache names dropped, new CSS served, admin never cached); admin panel
  matrix at 320/360/390/768/1280px; screenshot archive (≥50 shots).
