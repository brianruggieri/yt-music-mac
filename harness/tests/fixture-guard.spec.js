import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { SCREENS, BASE } from '../screens.js';
import { installFixture, assertFixtureRoute, endpointForUrl, armOfHtml } from '../fixtures/fixture.mjs';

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
});
