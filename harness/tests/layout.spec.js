import { test, expect } from '@playwright/test';
import { loadEngineScript, loadAppCssScript } from '../lib/engine.js';
import { BASE } from '../screens.js';
import { installFixture, annotateArm, assertFixtureRoute } from '../fixtures/fixture.mjs';

// Full-bleed rows (YouTubeMusicWebView.swift app CSS, both themes). YT bled carousels only below
// 936px and never bled the mood chip row, so chips clipped 56px short of the carousels on narrow
// windows and the row edges changed from width to width. Every row now reaches the window edge at
// every width, with its first item on the content column. These specs inject the app CSS the way
// the app's document-start WKUserScript does.
const ENGINE = loadEngineScript();
const APP_CSS = loadAppCssScript();
test.beforeEach(async ({ page, context }) => {
  annotateArm(page, test.info());
  if (!process.env.YTM_LIVE) await installFixture(context, page);
  await page.addInitScript({ content: ENGINE });
  await page.addInitScript({ content: APP_CSS });
});
test.afterEach(async ({ page }, info) => { await assertFixtureRoute(page, info); });

async function home(page) {
  await page.goto(BASE + '/', { waitUntil: 'commit' });
  await page.waitForSelector('ytmusic-carousel-shelf-renderer #items > *', { state: 'attached', timeout: 20_000 });
  await page.waitForSelector('ytmusic-chip-cloud-chip-renderer', { state: 'attached', timeout: 20_000 });
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => !!document.getElementById('ytm-app-css')), 'app CSS injected').toBe(true);
}

const measure = (page) => page.evaluate(() => {
  // The page scrolls inside div#content (not the root), so its scrollbar comes off THAT box's width.
  const sc = document.querySelector('ytmusic-app #content') || document.documentElement;
  const vw = Math.round(sc.getBoundingClientRect().left + sc.clientWidth);
  const shelf = [...document.querySelectorAll('ytmusic-carousel-shelf-renderer')].find((s) => s.querySelector('#items > *'));
  const items = shelf.querySelector('#items');
  const card = [...items.children].find((c) => c.getBoundingClientRect().width > 0);
  const chips = document.querySelector('iron-selector#chips');
  const chip = chips.querySelector('ytmusic-chip-cloud-chip-renderer');
  // The content column, measured independently of the rows under test: the shelf header stays on it.
  const header = shelf.querySelector('ytmusic-carousel-shelf-basic-header-renderer');
  const R = (e) => e.getBoundingClientRect();
  return { vw, itemsRight: Math.round(R(items).right), chipsRight: Math.round(R(chips).right), cardLeft: Math.round(R(card).left), chipLeft: Math.round(R(chip).left), colLeft: Math.round(R(header).left) };
});

for (const width of [900, 1280, 1800]) {
  test(`chip row and carousels share edges at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await home(page);
    const m = await measure(page);
    const note = JSON.stringify(m);
    expect(Math.abs(m.itemsRight - m.vw), `carousel reaches the window edge (inside the scrollbar) ${note}`).toBeLessThanOrEqual(1);
    expect(Math.abs(m.chipsRight - m.vw), `chip row reaches the window edge (inside the scrollbar) ${note}`).toBeLessThanOrEqual(1);
    expect(Math.abs(m.cardLeft - m.colLeft), `first card starts on the content column ${note}`).toBeLessThanOrEqual(1);
    expect(Math.abs(m.chipLeft - m.colLeft), `first chip starts on the content column ${note}`).toBeLessThanOrEqual(1);
  });
}

test('carousel arrow paging still lands the first card on the column', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await home(page);
  const shelf = page.locator('ytmusic-carousel-shelf-renderer').filter({ has: page.locator('#next-items-button') }).first();
  test.skip(!(await shelf.count()), 'no pageable carousel on this page');
  // The column comes from the shelf header, not from the padding under test.
  const col = await shelf.evaluate((s) => Math.round(s.querySelector('ytmusic-carousel-shelf-basic-header-renderer').getBoundingClientRect().left));
  await shelf.locator('#next-items-button').first().click({ force: true });
  await page.waitForTimeout(1200);
  const r = await shelf.evaluate((s) => {
    const i = s.querySelector('#items');
    return { scrollLeft: i.scrollLeft, lefts: [...i.children].map((c) => Math.round(c.getBoundingClientRect().left)) };
  });
  expect(r.scrollLeft, 'the arrow scrolled the row').toBeGreaterThan(0);
  const nearest = r.lefts.reduce((best, x) => (Math.abs(x - col) < Math.abs(best - col) ? x : best), Infinity);
  expect(Math.abs(nearest - col), `a card starts on the column (${col}) after paging: ${JSON.stringify(r.lefts)}`).toBeLessThanOrEqual(1);
});

// The light engine must not treat the app's own CSS as YT input: its --ytm-sb-* scrollbar variables
// start with "--yt", and the scanner used to invert the light thumb to near-white.
test('scrollbar thumb keeps the app CSS tint in each theme', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await home(page);
  await page.waitForTimeout(1500);   // let a scan run after the app CSS is in
  const thumb = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ytm-sb-thumb').trim().replace(/\s+/g, ''));
  expect(thumb).toBe(info.project.name === 'light' ? 'rgba(0,0,0,0.32)' : 'rgba(255,255,255,0.15)');
});
