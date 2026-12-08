import { test, expect } from '@playwright/test';
import { loadEngineScript } from '../lib/engine.js';
import { BASE } from '../screens.js';
import { installFixture, annotateArm, assertFixtureRoute } from '../fixtures/fixture.mjs';

const ENGINE = loadEngineScript();
const ARTIST = BASE + '/channel/UCRr1xG_2WIDs18a6cIiCxeA';

// The artist hero title is large text over a photo. The whole-frame 0.03 screenshot gate and
// the element contrast audit both missed it going illegible (Dec 2026: YT's taller header put
// the title where the fade is barely opaque, under a 40% black film) — the audit reads the
// CSS background, which is transparent, not the photo behind it. So measure what's actually
// painted: hide the title's glyphs, screenshot its box, and score every backdrop pixel
// against the title colour.

test.beforeEach(async ({ page, context }) => {
  annotateArm(page, test.info());
  if (!process.env.YTM_LIVE) await installFixture(context, page);
  await page.addInitScript({ content: ENGINE });
});
test.afterEach(async ({ page }, info) => { await assertFixtureRoute(page, info); });

async function openArtist(page, mode) {
  await page.goto(ARTIST, { waitUntil: 'commit' });
  await page.waitForFunction((m) => document.documentElement.getAttribute('data-ytm-mode') === m, mode, { timeout: 20_000 })
    // Dark: the engine is inert there, so (like contrast.spec's settle) the mode flag is
    // not something to fail on — under load it can land late. Light must have it.
    .catch((e) => { if (mode === 'light') throw e; });
  await page.waitForSelector('ytmusic-immersive-header-renderer h1', { state: 'attached', timeout: 20_000 });
  // Bounded: Playwright's default navigation timeout is 0, so an unbounded networkidle wait
  // could hold until the 90s test timeout under load.
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  // The film's background-color has a 0.5s transition; let it land.
  await page.waitForTimeout(1500);
}

// Worst-case WCAG contrast between the title colour and its painted backdrop.
async function titleBackdropContrast(page) {
  const h1 = page.locator('ytmusic-immersive-header-renderer h1');
  const fg = await h1.evaluate((e) => getComputedStyle(e.querySelector('.title') || e).color);
  // The text lives in a child yt-formatted-string with its own colour: hide every node.
  await h1.evaluate((e) => { for (const n of [e, ...e.querySelectorAll('*')]) n.style.setProperty('color', 'transparent', 'important'); });
  // A clipped page screenshot, not h1.screenshot(): the element form waits for the header to be
  // "stable", which it may never be under load while YT animates it.
  const box = await h1.boundingBox();
  const png = await page.screenshot({ clip: box, animations: 'disabled' });
  return page.evaluate(async ({ b64, fg }) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data;
    const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const L = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const [fr, fgc, fb] = fg.match(/\d+(\.\d+)?/g).map(Number);
    const Lf = L(fr, fgc, fb);
    let min = Infinity;
    for (let i = 0; i < d.length; i += 4) {
      const Lb = L(d[i], d[i + 1], d[i + 2]);
      min = Math.min(min, (Math.max(Lb, Lf) + 0.05) / (Math.min(Lb, Lf) + 0.05));
    }
    return { fg, min: Math.round(min * 100) / 100 };
  }, { b64: png.toString('base64'), fg });
}

test('artist hero title sits on a readable backdrop', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — YT keeps its white title on the dark film');
  await openArtist(page, 'light');
  const r = await titleBackdropContrast(page);
  // 4.5:1 (body-text AA), stricter than the 3:1 large-text floor, so a backdrop that drifts
  // toward mid-grey fails before it is actually unreadable. Before the fix: ~1.0 worst case.
  expect(r.min, `title ${r.fg}: worst-case backdrop contrast`).toBeGreaterThanOrEqual(4.5);
});

test('artist hero title stays readable with the description expanded', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await openArtist(page, 'light');
  // Click from the page: Playwright's actionability wait ("stable") can spin forever on this
  // button under load while the header animates. The expanded-attribute wait below is the
  // real proof the click landed.
  await page.locator('ytmusic-immersive-header-renderer .more-button').evaluate((b) => b.click());
  // YT darkens the film to 60% when expanded (header[is-description-expanded]).
  await page.waitForSelector('ytmusic-immersive-header-renderer[is-description-expanded]', { state: 'attached', timeout: 5_000 });
  await page.waitForTimeout(1000);
  const r = await titleBackdropContrast(page);
  expect(r.min, `title ${r.fg}: worst-case backdrop contrast (expanded)`).toBeGreaterThanOrEqual(4.5);
});

test('dark keeps YT\'s own hero film and fade', async ({ page }, info) => {
  test.skip(info.project.name !== 'dark', 'guards the dark project only');
  await openArtist(page, 'dark');
  const s = await page.evaluate(() => {
    const h = document.querySelector('ytmusic-immersive-header-renderer');
    return {
      film: getComputedStyle(h.querySelector('.content-container-wrapper')).backgroundColor,
      fade: getComputedStyle(h.querySelector('.gradient-container')).backgroundImage,
    };
  });
  expect(s.film).toBe('rgba(0, 0, 0, 0.4)');
  // YT's own fade: solid from the bottom at 8.98%, not the light-mode padding-anchored one.
  expect(s.fade).toContain('8.98%');
});
