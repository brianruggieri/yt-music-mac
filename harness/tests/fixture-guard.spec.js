import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { SCREENS, BASE } from '../screens.js';
import { installFixture, assertFixtureRoute, endpointForUrl, armOfHtml, cssArm } from '../fixtures/fixture.mjs';

// Fixture mode must never quietly audit a different screen than the one requested. These
// checks prove the guard (assertFixtureRoute, run after every fixture test) FAILS in each way
// the old live-lift could go wrong, instead of passing on a Home render.

const browse = (browseId, pageType) => ({ browseEndpoint: pageType
  ? { browseId, browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType } } }
  : { browseId } });
// INITIAL_ENDPOINT as live music.youtube.com served it on cold loads, 2026-12-08
// (clickTrackingParams dropped: per-load, and fixture mode no longer carries it).
const LIVE = {
  '/': browse('FEmusic_home'),
  '/explore': browse('FEmusic_explore'),
  '/moods_and_genres': browse('FEmusic_moods_and_genres'),
  '/library': browse('FEmusic_library_landing'),
  '/podcasts': browse('FEmusic_non_music_audio'),
  '/search?q=daft%20punk': { searchEndpoint: { query: 'daft punk' } },
  '/search?q=zzqxwvkjhgp0987xyz': { searchEndpoint: { query: 'zzqxwvkjhgp0987xyz' } },
  '/browse/MPREb_DYSzDJvUSDu': browse('MPREb_DYSzDJvUSDu', 'MUSIC_PAGE_TYPE_ALBUM'),
  '/playlist?list=PLL-QUKxvck0fMtxQ2aXuU_872TdKnEcLm': browse('VLPLL-QUKxvck0fMtxQ2aXuU_872TdKnEcLm', 'MUSIC_PAGE_TYPE_PLAYLIST'),
  '/channel/UCRr1xG_2WIDs18a6cIiCxeA': browse('UCRr1xG_2WIDs18a6cIiCxeA', 'MUSIC_PAGE_TYPE_ARTIST'),
  '/channel/UCselfMix000000000000000': browse('UCselfMix000000000000000', 'MUSIC_PAGE_TYPE_ARTIST'),
  '/settings': { applicationSettingsEndpoint: { hack: true } },
  '/watch?v=dQw4w9WgXcQ': { watchEndpoint: { videoId: 'dQw4w9WgXcQ', params: '8gEAmgMDCNgE-gUA', playerParams: 'igMDCNgE' } },
};

test.describe('pure', () => {
  test('endpointForUrl matches live INITIAL_ENDPOINT for every route the suites load', () => {
    for (const [path, ep] of Object.entries(LIVE)) expect(endpointForUrl(BASE + path), path).toEqual(ep);
    for (const s of SCREENS) expect(endpointForUrl(BASE + s.path), `${s.name} has no mapping`).not.toBeNull();
  });
  test('unknown URL shapes get no endpoint (never a Home fallback)', () => {
    for (const p of ['/playlist', '/account', '/channel/notAnId', '/search', '/watch', '/some/new/route']) {
      expect(endpointForUrl(BASE + p), p).toBeNull();
    }
  });
  test('armOfHtml refuses a document carrying both arm IDs', () => {
    expect(armOfHtml('"serializedExperimentIds":"1,52410357,2"')).toBe('literal');
    expect(armOfHtml('"serializedExperimentIds" : "52410356"')).toBe('hashed');
    expect(armOfHtml('"serializedExperimentIds":"52410356,52410357"')).toBe('conflict');
    expect(armOfHtml('"serializedExperimentIds":"1,2"')).toBe('unknown');
  });
});

const knownBuild = (arm) => JSON.parse(readFileSync(new URL('../fixtures/yt-static/known-arms.json', import.meta.url), 'utf8')).builds.find((b) => b.arm === arm && b.vendored);

test.describe('browser', () => {
  test.skip(!!process.env.YTM_LIVE, 'fixture-mode guard');
  test.beforeEach(({}, info) => test.skip(info.project.name !== 'light', 'one browser pass is enough'));

  async function boot(context, page, path) {
    await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.ytcfg?.get, null, { timeout: 15_000 }).catch(() => {});
  }

  test('a supported route boots its own endpoint and passes the guard', async ({ context, page }) => {
    await installFixture(context);
    await boot(context, page, '/explore');
    await assertFixtureRoute(page);
  });

  test('an unmapped route is refused and FAILS the guard', async ({ context, page }) => {
    await installFixture(context);
    await boot(context, page, '/some/new/route');
    await expect(assertFixtureRoute(page)).rejects.toThrow(/no INITIAL_ENDPOINT mapping/);
  });

  test('a route with no browse fixture (/history) FAILS instead of serving Home', async ({ context, page }) => {
    await installFixture(context);
    await boot(context, page, '/history');
    await expect(assertFixtureRoute(page)).rejects.toThrow(/no browse fixture for FEmusic_history/);
  });

  test('a silent Home substitution FAILS the guard', async ({ context, page }) => {
    await installFixture(context);
    // Reproduce the old failure: /explore answered with the vendored shell untouched, i.e. its
    // default Home endpoint (what a failed live lift used to serve, with HTTP 200).
    const homeShell = readFileSync(new URL('../fixtures/yt-static/shell-literal.html', import.meta.url), 'utf8');
    await page.route(/music\.youtube\.com\/explore/, (route) => route.request().resourceType() === 'document'
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: homeShell })
      : route.fallback());
    await boot(context, page, '/explore');
    await expect(assertFixtureRoute(page)).rejects.toThrow(/booted .*FEmusic_home.*expected .*FEmusic_explore/);
  });

  test('a live visitor cookie in the context FAILS the guard', async ({ context, page }) => {
    await installFixture(context);
    await boot(context, page, '/explore');
    await assertFixtureRoute(page);
    await context.addCookies([{ name: 'VISITOR_INFO1_LIVE', value: 'synthetic', domain: '.youtube.com', path: '/' }]);
    await expect(assertFixtureRoute(page)).rejects.toThrow(/visitor cookies/);
  });

  // The bar tests elsewhere accept EITHER bottom bar, so a shell that regressed to the old bar
  // would leave them green. known-arms.json records which bar each vendored build boots; pin it.
  test('the vendored shell of the current arm boots the bar known-arms.json records', async ({ context, page }) => {
    const arm = cssArm();
    const row = knownBuild(arm);
    expect(row?.bar, `known-arms.json has no vendored ${arm} build with a "bar"`).toMatch(/^(miniplayer|player-bar)$/);
    const tag = { miniplayer: 'ytmusic-miniplayer', 'player-bar': 'ytmusic-player-bar' };
    await installFixture(context);
    await page.goto(BASE + '/watch?v=dQw4w9WgXcQ', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('ytmusic-miniplayer, ytmusic-player-bar', { state: 'attached', timeout: 20_000 });
    const counts = await page.evaluate(() => ({
      'ytmusic-miniplayer': document.querySelectorAll('ytmusic-miniplayer').length,
      'ytmusic-player-bar': document.querySelectorAll('ytmusic-player-bar').length,
    }));
    const want = tag[row.bar], other = Object.values(tag).find((t) => t !== want);
    expect(counts, `${arm} arm should boot exactly one ${want} and no ${other}`).toEqual({ [want]: 1, [other]: 0 });
  });

  // The vendored shell decides the layout frame: which element scrolls and whether the
  // document has a scrollbar gutter. A frame change moves every screenshot (12 px of content
  // width is ~1.6% on fluid tiles), so pin it here and fail with ONE test that says so.
  // known-arms.json records the facts per vendored build under `layout`.
  const measureFrame = () => {
    const desc = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : el.classList[0] ? `.${el.classList[0]}` : ''}`;
    const de = document.documentElement;
    const out = { contentWidth: de.clientWidth, documentGutter: window.innerWidth - de.clientWidth, htmlOverflowY: getComputedStyle(de).overflowY, scroller: null, scrollerGutter: null };
    const found = [...document.querySelectorAll('*')].filter((el) => {
      if (el.matches('div#items.scroller') || el.clientHeight < 300 || el.scrollHeight <= el.clientHeight + 1) return false;
      return /^(auto|scroll)$/.test(getComputedStyle(el).overflowY);
    }).sort((a, b) => b.clientHeight - a.clientHeight)[0];
    if (found) { out.scroller = desc(found); out.scrollerGutter = found.offsetWidth - found.clientWidth; }
    else if (out.htmlOverflowY !== 'hidden' && document.scrollingElement.scrollHeight > window.innerHeight + 1) { out.scroller = 'document'; out.scrollerGutter = out.documentGutter; }
    return out;
  };
  test('the vendored shell of the current arm keeps the layout frame known-arms.json records', async ({ context, page }) => {
    const arm = cssArm();
    const row = knownBuild(arm);
    const want = row?.layout;
    expect(want, `known-arms.json has no "layout" for the vendored ${arm} build`).toBeTruthy();
    await installFixture(context);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('ytmusic-carousel-shelf-renderer', { state: 'attached', timeout: 20_000 });
    let got;
    for (let i = 0; i < 40; i++) {
      got = await page.evaluate(measureFrame);
      if (got.scroller) break;
      await page.waitForTimeout(250);
    }
    expect(got.scroller, 'no scrolling content element found on Home (nothing is taller than its viewport after render)').toBeTruthy();
    const facts = [
      ['content width', 'contentWidth', 'px'], ['document scrollbar gutter', 'documentGutter', 'px'],
      ['html overflow-y', 'htmlOverflowY', ''], ['scrolling element', 'scroller', ''], ['scroller gutter', 'scrollerGutter', 'px'],
    ];
    const diffs = facts.filter(([, k]) => got[k] !== want[k]);
    const message = `layout frame changed for the ${arm} arm: ${diffs.map(([name, k, u]) => `${name} recorded ${want[k]}${u && ` ${u}`}, measured ${got[k]}${u && ` ${u}`}`).join('; ')}; expect every screenshot baseline to move (update "layout" in known-arms.json only if the new frame is intended)`;
    expect(diffs.length, message).toBe(0);
  });
});
