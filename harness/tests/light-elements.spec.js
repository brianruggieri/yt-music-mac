import { test, expect } from '@playwright/test';
import { loadEngineScript } from '../lib/engine.js';
import { BASE, SCREENS } from '../screens.js';
import { installFixture, annotateArm, assertFixtureRoute } from '../fixtures/fixture.mjs';

const ENGINE = loadEngineScript();
const path = (name) => BASE + SCREENS.find((s) => s.name === name).path;

// Per-element checks for light-mode details too small for the whole-frame 0.03 screenshot
// gate (a 6px stripe on every Explore tile vanished and the gate still passed). Each test
// reads the computed style of the element itself, so it fails on the first broken element.

test.beforeEach(async ({ page, context }) => {
  annotateArm(page, test.info());
  if (!process.env.YTM_LIVE) await installFixture(context, page);
  await page.addInitScript({ content: ENGINE });
});
test.afterEach(async ({ page }, info) => { await assertFixtureRoute(page, info); });

async function open(page, name, mode, selector) {
  await page.goto(path(name), { waitUntil: 'commit' });
  await page.waitForFunction((m) => document.documentElement.getAttribute('data-ytm-mode') === m, mode, { timeout: 20_000 })
    // Dark: the engine is inert there, so (like contrast.spec's settle) the mode flag is
    // not something to fail on — under load it can land late. Light must have it.
    .catch((e) => { if (mode === 'light') throw e; });
  await page.waitForSelector(selector, { state: 'attached', timeout: 20_000 });
  // Bounded: Playwright's default navigation timeout is 0, so an unbounded networkidle wait
  // could hold until the 90s test timeout under load.
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

// YT sets each mood/genre tile's colour INLINE as --ytmusic-navigation-button-left-stripe-color;
// the stylesheet only holds a #212121 fallback. The scanner's !important inversion of that
// fallback used to override every inline colour, turning all stripes the same light grey.
test('mood/genre tiles keep their own stripe colour', async ({ page }, info) => {
  const mode = info.project.name;
  await open(page, 'explore-moods', mode, 'ytmusic-navigation-button-renderer button');
  const tiles = await page.evaluate(() => [...document.querySelectorAll('ytmusic-navigation-button-renderer')]
    .filter((e) => (e.getAttribute('style') || '').includes('left-stripe-color'))
    .map((e) => {
      const probe = document.createElement('span');
      probe.style.color = e.style.getPropertyValue('--ytmusic-navigation-button-left-stripe-color');
      document.body.appendChild(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { label: e.textContent.trim(), want, got: getComputedStyle(e.querySelector('button')).borderLeftColor };
    }));
  expect(tiles.length, 'tiles with an inline stripe colour').toBeGreaterThan(10);
  const wrong = tiles.filter((t) => t.want !== t.got);
  expect(wrong, 'tiles whose stripe lost its inline colour').toEqual([]);
});

test('the stripe fallback is lightened without overriding inline colours', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await open(page, 'explore-moods', 'light', 'ytmusic-navigation-button-renderer button');
  // A tile with no inline colour of its own must get a light fallback, not YT's #212121 bar.
  const fallback = await page.evaluate(() => {
    const host = document.createElement('ytmusic-navigation-button-renderer');
    document.body.appendChild(host);
    const v = getComputedStyle(host).getPropertyValue('--ytmusic-navigation-button-left-stripe-color').trim();
    host.remove();
    const probe = document.createElement('span');
    probe.style.color = v;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    return rgb;
  });
  const [r, g, b] = fallback.match(/\d+/g).map(Number);
  expect(Math.min(r, g, b), `fallback ${fallback} should be light`).toBeGreaterThan(160);
});

// YT's two-panel top-result card (Dec 2026): in dark the hero panel lifts on white .1 and the
// track list on white .05 (::before layers). Inverted literally they stacked on the engine's
// card fill into a heavy grey slab on the light page. Light keeps the hierarchy, at light
// strength; dark keeps YT's own values.
for (const screen of ['search', 'self-mix']) {
  test(`${screen}: card-shelf panels stay a light-surface tint`, async ({ page }, info) => {
    const mode = info.project.name;
    await open(page, screen, mode, 'ytmusic-card-shelf-renderer .card-content-container');
    const [hero, list] = await page.evaluate(() => ['card-content-container', 'undercards-container']
      .map((c) => getComputedStyle(document.querySelector('ytmusic-card-shelf-renderer .' + c), '::before').backgroundColor));
    const rgba = (s) => { const n = s.match(/[\d.]+/g).map(Number); return { rgb: n.slice(0, 3), a: n.length > 3 ? n[3] : 1 }; };
    const h = rgba(hero), l = rgba(list);
    if (mode === 'light') {
      expect(h.rgb, 'hero panel tint is black-based').toEqual([0, 0, 0]);
      expect(h.a, `hero panel ${hero} too heavy`).toBeLessThanOrEqual(0.05);
      expect(l.a, `track-list panel ${list} too heavy`).toBeLessThanOrEqual(0.05);
      expect(h.a, 'hero panel a step deeper than the list (YT hierarchy)').toBeGreaterThan(l.a);
    } else {
      expect(hero).toBe('rgba(255, 255, 255, 0.1)');
    }
  });
}
