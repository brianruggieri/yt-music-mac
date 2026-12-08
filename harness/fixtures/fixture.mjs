// Runtime fixture: intercept youtubei XHR + image requests and serve the deterministic
// fake fixtures built by build-fixtures.mjs. Album art -> black SVG square (kept as a real
// <img>/background so overlay+play-button detection still fires over "media").
import fs from 'fs';
import zlib from 'zlib';

const dataFile = (n) => new URL(`./data/${n}.json`, import.meta.url);
const load = (n) => fs.readFileSync(dataFile(n));
const AVATAR = fs.readFileSync(new URL('./fake-avatar.svg', import.meta.url));
// Non-trivial intrinsic size: a 1x1 collapses YT's intrinsic-sized <img>/yt-img-shadow to
// 0x0, which breaks layout, "visible" checks (avatar trigger) and scrollIntoView (rows).
const BLACK = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#000"/></svg>');

const browseMap = {
  FEmusic_home: 'browse-home', FEmusic_explore: 'browse-explore',
  FEmusic_moods_and_genres: 'browse-moods', FEmusic_library_landing: 'browse-library',
  FEmusic_non_music_audio: 'browse-podcasts',
  // Self-channel "Personal mix" auto-mix card (a thumbnail-less musicCardShelfRenderer).
  // Exact match, so it wins over the generic `UC` artist-detail prefix below.
  UCselfMix000000000000000: 'browse-self-mix',
};
// Detail pages: browseId is per-entity, so map by PREFIX (any album/playlist/artist detail
// request gets the corresponding fake detail fixture).
function browseFile(browseId) {
  if (!browseId) return null;
  if (browseMap[browseId]) return browseMap[browseId];
  if (browseId.startsWith('MPREb_')) return 'browse-album';
  if (browseId.startsWith('VL')) return 'browse-playlist';
  if (browseId.startsWith('UC')) return 'browse-artist';
  return null;
}

function readBody(req) {
  try {
    const buf = req.postDataBuffer();
    if (!buf) return null;
    let s; try { s = zlib.gunzipSync(buf).toString(); } catch { s = buf.toString('utf8'); }
    return JSON.parse(s);
  } catch { return null; }
}
const readBrowseId = (req) => readBody(req)?.browseId || null;
// Sentinel query -> the "No results" empty-state fixture; any other query -> normal results.
const EMPTY_QUERY = 'zzqxwvkjhgp0987xyz';

// Endpoints YT gates behind an attestation check (see the `att/get` BotGuard call fired
// alongside them): under WebKit, Playwright's context.route/page.route NEVER see these
// requests at the network layer (confirmed with a wildcard page.route('**/*') — it simply
// isn't in the intercepted stream), so they fall through to the real music.youtube.com and
// 401 with no session cookie. That's a regression in YT's own gating, not this harness —
// route-based fixturing can't reach it. Patch window.fetch itself (in-page, pre-network) for
// just this one endpoint instead; see installFixture's `page` param below.
const ATTESTED_ENDPOINT = '/youtubei/v1/playlist/get_add_to_playlist';

// YouTube's live page is not a fixed input: per visitor it A/B-serves its main CSS bundle in
// two "arms" (picked by one experiment pair in the HTML's serializedExperimentIds), flips CSS
// modules via the `am=` mask (36px vs 40px buttons), and toggles ~300 other experiments, some
// of which change layout (no document scrollbar, different artist header). So fixture mode
// serves a VENDORED copy of the document shell and its stylesheets (yt-static/, see README):
//   literal (52410357): plain colour literals in every rule
//   hashed  (52410356): `:root{--t<hex>:<colour>}` + `background:var(--t<hex>)`
// The shell fixes the arm, the experiment flags and the JS bundle URL; the stylesheet routes
// fix the CSS. Only the JS (immutable, fetched by the shell's fixed URL) and fonts stay live.
export const CSS_ARMS = {
  literal: { expId: '52410357', css: 'ytmusic-literal.css', shell: 'shell-literal.html' },
  hashed: { expId: '52410356', css: 'ytmusic-hashed.css', shell: 'shell-hashed.html' },
};
export function cssArm() {
  const arm = process.env.YTM_CSS_ARM || 'literal';
  if (!CSS_ARMS[arm]) throw new Error(`YTM_CSS_ARM=${arm}: expected one of ${Object.keys(CSS_ARMS).join(', ')}`);
  return arm;
}
// The page's arm, read from its HTML: 'literal' | 'hashed' | 'unknown'. Shared with the live
// canary annotation, the census and the refresh script.
// Returns 'conflict' if a page somehow carries both arm IDs (never seen; refuse to guess).
export const experimentIds = (html) =>
  (html.match(/serializedExperimentIds\\?"\s*:\s*\\?"([0-9,]*)/) || [])[1]?.split(',').filter(Boolean) || [];
export function armOfHtml(html) {
  const ids = experimentIds(html);
  const hits = Object.entries(CSS_ARMS).filter(([, a]) => ids.includes(a.expId)).map(([name]) => name);
  return hits.length === 1 ? hits[0] : hits.length ? 'conflict' : 'unknown';
}

// The SPA boots from ytcfg INITIAL_ENDPOINT, which YT derives server-side from the URL alone
// (verified 2026-12-08 against cold live loads of every route shape below). Deriving it here
// means fixture mode never needs the live document, so no live visitor state (tracking params,
// Set-Cookie) can reach the context, and a network hiccup can't silently boot Home instead.
// Returns null for a URL shape we don't know — the document route then fails loudly.
const NAMED_BROWSE = {
  '/': 'FEmusic_home', '/explore': 'FEmusic_explore', '/moods_and_genres': 'FEmusic_moods_and_genres',
  '/library': 'FEmusic_library_landing', '/podcasts': 'FEmusic_non_music_audio',
  '/new_releases': 'FEmusic_new_releases', '/history': 'FEmusic_history',
};
const PAGE_TYPES = [['MPREb_', 'MUSIC_PAGE_TYPE_ALBUM'], ['VL', 'MUSIC_PAGE_TYPE_PLAYLIST'], ['UC', 'MUSIC_PAGE_TYPE_ARTIST']];
function browse(browseId) {
  const b = { browseId };
  const pageType = PAGE_TYPES.find(([prefix]) => browseId.startsWith(prefix))?.[1];
  if (pageType) b.browseEndpointContextSupportedConfigs = { browseEndpointContextMusicConfig: { pageType } };
  return { browseEndpoint: b };
}
export function endpointForUrl(href) {
  const u = new URL(href);
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const q = (k) => u.searchParams.get(k);
  let m;
  if (NAMED_BROWSE[path]) return browse(NAMED_BROWSE[path]);
  if ((m = path.match(/^\/browse\/([\w-]+)$/))) return browse(m[1]);
  if ((m = path.match(/^\/channel\/(UC[\w-]+)$/))) return browse(m[1]);
  if (path === '/playlist' && q('list')) return browse(`VL${q('list')}`);
  if (path === '/search' && q('q')) return { searchEndpoint: { query: q('q') } };
  // params/playerParams are YT's fixed values for a plain /watch (same on every load).
  if (path === '/watch' && q('v')) return { watchEndpoint: { videoId: q('v'), params: '8gEAmgMDCNgE-gUA', playerParams: 'igMDCNgE' } };
  if (path === '/settings') return { applicationSettingsEndpoint: { hack: true } };
  return null;
}

// Per-context record of what fixture mode served and what it refused, read by
// assertFixtureRoute() so a route problem fails the test instead of auditing the wrong page.
const STATE = new WeakMap();
const fixtureState = (context) => {
  if (!STATE.has(context)) STATE.set(context, { errors: [], navs: [] });
  return STATE.get(context);
};
const CSS_HEADERS = { 'content-type': 'text/css; charset=UTF-8' };
const INITIAL_ENDPOINT = /"INITIAL_ENDPOINT"\s*:\s*"(?:[^"\\]|\\.)*"/;
const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8' };
const ytStatic = (f) => fs.readFileSync(new URL(`./yt-static/${f}`, import.meta.url));

export async function installFixture(context, page) {
  const arm = cssArm();
  // WebKit decodes a route-fulfilled stylesheet as Latin-1 whatever charset the header names,
  // and YT's own @charset rules sit mid-file where they don't count. A UTF-8 BOM is the one
  // signal it honours, so the bundles' `content:"•"` separators don't render as "â€¢".
  const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  const MAIN_CSS = Buffer.concat([UTF8_BOM, ytStatic(CSS_ARMS[arm].css)]);
  const PLAYER_CSS = Buffer.concat([UTF8_BOM, ytStatic('www-player.css')]);
  const SHELL = ytStatic(CSS_ARMS[arm].shell).toString('utf8');
  if (!INITIAL_ENDPOINT.test(SHELL)) throw new Error(`fixture: ${CSS_ARMS[arm].shell} has no INITIAL_ENDPOINT to replace`);
  const state = fixtureState(context);
  // Every main-frame music.youtube.com navigation, whoever ends up answering it.
  context.on('request', (req) => {
    if (req.resourceType() === 'document' && req.frame().parentFrame() === null
      && /^https:\/\/music\.youtube\.com\//.test(req.url())) state.navs.push(req.url());
  });
  const refuse = (route, why) => {
    const msg = `fixture: ${why}: ${route.request().url()}`;
    state.errors.push(msg);
    console.error(msg);
    return route.fulfill({ status: 500, headers: HTML_HEADERS, body: `<!doctype html><title>fixture error</title><pre>${msg.replace(/</g, '&lt;')}</pre>` });
  };
  // Lowest-precedence catch-all (Playwright tries the most recently registered route first):
  // a YouTube document or stylesheet that none of the routes below claimed would load LIVE
  // and quietly un-pin the render, so refuse it and fail the test instead.
  await context.route(/^https:\/\/[a-z.]*youtube\.com\//, (route) => {
    const type = route.request().resourceType();
    if (type === 'stylesheet' || (type === 'document' && route.request().frame().parentFrame() === null)) {
      return refuse(route, `unpinned live ${type} (live-fallthrough)`);
    }
    return route.fallback();
  });
  // Unversioned tag manager in the shell: nothing to render, and a stall delays page load.
  await context.route(/googletagmanager\.com/, (r) => r.abort());
  // Live music.youtube.com requests that render nothing but answer with Set-Cookie
  // (VISITOR_INFO1_LIVE, YSC, __Secure-YNID, __Secure-ROLLOUT_TOKEN, ...): the web-app manifest,
  // the service worker and the establish_zw ping. Refused so no live visitor identity is
  // seeded into the context; assertFixtureRoute checks that none got in another way.
  await context.route(/^https:\/\/music\.youtube\.com\/(manifest\.webmanifest|sw\.js|establish_zw)/, (r) => r.abort());
  // Match loosely (rs=/am=/br= vary per deploy and per experiment) — ANY main bundle or
  // player stylesheet the page asks for gets the vendored copy for the selected arm.
  await context.route(/music\.youtube\.com\/s\/_\/ytmusicweb\/_\/ss\//, (r) =>
    r.fulfill({ status: 200, headers: CSS_HEADERS, body: MAIN_CSS }));
  await context.route(/(music|www)\.youtube\.com\/s\/player\/[^/]+\/www-player\.css/, (r) =>
    r.fulfill({ status: 200, headers: CSS_HEADERS, body: PLAYER_CSS }));

  // youtubei API -> fake fixtures (unknown endpoints pass through: att/get, log_event, ...)
  await context.route(/youtubei\/v1\//, async (route) => {
    const ep = new URL(route.request().url()).pathname.replace(/^\/youtubei\/v1\//, '');
    let file = null;
    if (ep === 'browse') {
      // A browseId with no fixture is refused (recorded -> assertFixtureRoute fails), never
      // answered with Home. No browseId at all (continuations) keeps the old Home fallback.
      const id = readBrowseId(route.request());
      file = id ? browseFile(id) : 'browse-home';
      if (!file) return refuse(route, `no browse fixture for browseId ${id}`);
    }
    else if (ep === 'search') file = (readBody(route.request())?.query === EMPTY_QUERY) ? 'search-empty' : 'search';
    else if (ep === 'music/get_search_suggestions') file = 'search-suggestions';
    else if (ep === 'next') file = 'next';
    else if (ep === 'player') file = 'player';
    else if (ep === 'account/account_menu') file = 'account_menu';
    else if (ep === 'guide') file = 'guide';
    else if (ep === 'playlist/get_add_to_playlist') file = 'add-to-playlist';
    else if (ep === 'share/get_share_panel') file = 'share-panel';
    else if (ep === 'account/get_setting') file = 'settings';
    if (!file || !fs.existsSync(dataFile(file))) return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: load(file) });
  });
  // per-entity generated assets: fixture.invalid/asset/<path>.png -> fixtures/assets/<path>.png
  // (album/video/playlist/artist covers + avatar). Missing asset -> black square fallback.
  await context.route(/fixture\.invalid\/asset\//, (route) => {
    // URLs are .png (from the transform); assets on disk are downscaled .jpg. Resolve by
    // stem and serve whichever exists with the right content-type. Missing -> black square.
    const stem = new URL(route.request().url()).pathname.replace(/^\/asset\//, '').replace(/\.(png|jpe?g)$/i, '');
    for (const [ext, ct] of [['jpg', 'image/jpeg'], ['png', 'image/png']]) {
      const file = new URL(`./assets/${stem}.${ext}`, import.meta.url);
      try { if (fs.existsSync(file)) return route.fulfill({ contentType: ct, body: fs.readFileSync(file) }); } catch {}
    }
    return route.fulfill({ contentType: 'image/svg+xml', body: BLACK });
  });
  await context.route(/fixture\.invalid\/art/, (r) => r.fulfill({ contentType: 'image/svg+xml', body: BLACK }));
  // safety net: any real thumbnail host -> black square (covers any art we didn't rewrite)
  await context.route(/(yt3|lh3|i)\.(googleusercontent|ytimg|ggpht)\.com|yt3\.ggpht\.com|googleusercontent\.com/, (r) =>
    r.fulfill({ contentType: 'image/svg+xml', body: BLACK }));
  // hermeticity: never let media playback escape to the real CDN during fixture runs
  // (the transform drops streamingData, but YT's player may still probe googlevideo).
  await context.route(/googlevideo\.com/, (r) => r.abort());

  // Document: the vendored shell for the selected arm (never the live one), for EVERY
  // main-frame music.youtube.com document. SSR neutralizer: home/explore/moods/guide ship inline
  // in ytcfg.set({YTMUSIC_INITIAL_DATA: initialData}) on cold load (no XHR to intercept). The
  // vendored shell has that data stripped, and the replace below empties the array regardless,
  // so the SPA re-fetches every surface via the browse/guide XHR, which the youtubei route
  // above serves as fake. The one route-specific field, INITIAL_ENDPOINT, is derived from the
  // URL (endpointForUrl); an unknown URL shape is refused rather than booted as Home.
  await context.route(/^https:\/\/music\.youtube\.com\//, async (route) => {
    const req = route.request();
    if (req.resourceType() !== 'document' || req.frame().parentFrame() !== null) return route.fallback();
    const endpoint = endpointForUrl(req.url());
    if (!endpoint) return refuse(route, 'no INITIAL_ENDPOINT mapping for this URL shape (add it to endpointForUrl)');
    const browseId = endpoint.browseEndpoint?.browseId;
    if (browseId && !browseFile(browseId)) return refuse(route, `no browse fixture for ${browseId} (the page would render Home data)`);
    const html = SHELL
      .replace(INITIAL_ENDPOINT, () => `"INITIAL_ENDPOINT":${JSON.stringify(JSON.stringify(endpoint))}`)
      .replace("'YTMUSIC_INITIAL_DATA': initialData", "'YTMUSIC_INITIAL_DATA': []")
      // Fake the logged-in flag so the chrome renders the avatar/account UI even with NO real
      // session (CI runs auth-free). Everything behind it — account_menu, guide, the avatar
      // image — is already served fake by the routes above, so the identity is Alex Rivera.
      .replace('"LOGGED_IN":false', '"LOGGED_IN":true');
    return route.fulfill({ status: 200, headers: HTML_HEADERS, body: html });
  });

  // Fetch-level fallback for the attested endpoint (see ATTESTED_ENDPOINT comment above):
  // route.mjs can't reach it, so patch window.fetch in-page instead, before any app script
  // runs. Only opted into when a `page` is passed (currently just the add-to-playlist test).
  if (page) {
    const body = load('add-to-playlist').toString('utf8');
    await page.addInitScript(([endpoint, json]) => {
      const orig = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : input?.url || '';
        if (url.includes(endpoint)) {
          return Promise.resolve(new Response(json, { status: 200, headers: { 'content-type': 'application/json' } }));
        }
        return orig.apply(this, arguments);
      };
    }, [ATTESTED_ENDPOINT, body]);
  }
}

// Per-test guard (call in afterEach): fails the test if fixture mode refused a request, or if
// the page did not boot the endpoint fixture mode served for its last document. Without it a
// route problem could leave the test auditing some other screen and still pass.
// Server-issued YouTube visitor/session cookies. Fixture mode must never hold any of them.
const VISITOR_COOKIES = ['VISITOR_INFO1_LIVE', 'VISITOR_PRIVACY_METADATA', 'YSC', '__Secure-YNID',
  '__Secure-ROLLOUT_TOKEN', '__Secure-YEC', 'LOGIN_INFO', 'SID', 'HSID', 'SSID', 'APISID', 'SAPISID'];
// A skipped test (e.g. a modal whose opener failed) is still checked for refused requests, so
// a route problem can't hide behind the skip.
export async function assertFixtureRoute(page, info) {
  if (process.env.YTM_LIVE) return;
  const state = STATE.get(page.context());
  if (!state) throw new Error('assertFixtureRoute: installFixture was not called for this context');
  if (state.errors.length) throw new Error(`fixture route errors:\n  ${state.errors.join('\n  ')}`);
  const visitor = (await page.context().cookies()).filter((c) => VISITOR_COOKIES.includes(c.name)).map((c) => c.name);
  if (visitor.length) throw new Error(`fixture: live visitor cookies reached the context: ${visitor.join(', ')}`);
  if (info?.status === 'skipped' && !state.navs.length) return;
  const url = state.navs.at(-1);
  if (!url) throw new Error('fixture: the page never loaded a music.youtube.com document');
  const expected = endpointForUrl(url);
  const booted = await page.evaluate(() => window.ytcfg?.get?.('INITIAL_ENDPOINT')).catch(() => undefined);
  const parsed = typeof booted === 'string' ? JSON.parse(booted) : booted;
  if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
    throw new Error(`fixture: page booted ${JSON.stringify(parsed)}, expected ${JSON.stringify(expected)} for ${url}`);
  }
}

// Tag the running test with the CSS arm its page loaded (`yt-css-arm` annotation in the HTML
// report), so a red live canary names its arm. Fixture runs record the vendored arm they pin.
export function annotateArm(page, info) {
  if (!process.env.YTM_LIVE) {
    info.annotations.push({ type: 'yt-css-arm', description: `${cssArm()} (vendored)` });
    return;
  }
  let tagged = false;
  page.on('response', async (r) => {
    if (tagged || r.request().resourceType() !== 'document' || r.frame() !== page.mainFrame()
      || !/^https:\/\/music\.youtube\.com\//.test(r.url())) return;
    if (r.status() >= 300 && r.status() < 400) return;   // a redirect has no body; tag the final page
    tagged = true;
    const arm = await r.text().then(armOfHtml).catch(() => 'unknown');
    info.annotations.push({ type: 'yt-css-arm', description: `${arm} (live)` });
  });
}
