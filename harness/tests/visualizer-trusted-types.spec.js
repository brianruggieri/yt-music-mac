import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// YT Music serves `require-trusted-types-for 'script'`, and the WKWebView in macOS 27 now
// ENFORCES it: assigning a plain string to innerHTML throws "This assignment requires a
// TrustedHTML". visualizer.js built its fullscreen button that way, so MilkViz.setActive(true)
// threw halfway — the canvas mounted, but modeOn never reached native, the audio tap never
// started, macOS never asked for audio-capture permission, and the visualizer sat on its
// silent idle frame with "Song" still highlighted.
//
// This serves a page with YT's exact Trusted Types directive and runs the app's real
// visualizer scripts (same document-start injection order as YouTubeMusicWebView.swift).
// No YT page needed, so it is a fixture-only spec (skipped in live canary runs).

const VIZ = new URL('../../youtube-music-player/Resources/visualizer/', import.meta.url);
const src = (n) => readFileSync(fileURLToPath(new URL(n, VIZ)), 'utf8');
const URL_ = 'https://music.youtube.com/__tt_probe';

test.beforeEach(async ({ page, context }) => {
  await context.route(URL_, (route) => route.fulfill({
    status: 200,
    contentType: 'text/html',
    headers: { 'content-security-policy': "require-trusted-types-for 'script'" },
    body: '<!doctype html><html><head></head><body><div id="stage" style="width:800px;height:500px"></div></body></html>',
  }));
  await context.route('**/*', (route) => (route.request().url() === URL_ ? route.fallback() : route.abort()));
  // The native bridge: record every action the page posts to the `visualizer` handler.
  await page.addInitScript({ content: `
    window.__posts = [];
    window.webkit = { messageHandlers: { visualizer: { postMessage: (m) => window.__posts.push(m.action) } } };
    window.__ytmVizSupported = true;
    window.__pcmWorkletSource = ${JSON.stringify(src('pcm-worklet.js'))};
  ` });
  for (const f of ['fs-controls-util.js', 'butterchurn.min.js', 'butterchurnPresets.min.js', 'preset-list.js', 'visualizer.js']) {
    await page.addInitScript({ content: src(f) });
  }
});

test('the page really enforces Trusted Types (guards the premise)', async ({ page }) => {
  await page.goto(URL_);
  const err = await page.evaluate(() => { try { document.createElement('div').innerHTML = '<b>x</b>'; return null; } catch (e) { return String(e); } });
  expect(err, 'a raw innerHTML string must be rejected here, or this spec tests nothing').toMatch(/TrustedHTML/);
});

test('activating the visualizer reaches native (modeOn) under Trusted Types', async ({ page }) => {
  await page.goto(URL_);
  const r = await page.evaluate(() => {
    let threw = null;
    try { window.MilkViz.setActive(true); } catch (e) { threw = String(e); }
    const fs = document.querySelector('#milkviz-fs-btn');
    return { threw, posts: window.__posts, fsIcon: !!(fs && fs.querySelector('svg')) };
  });
  expect(r.threw).toBeNull();
  expect(r.posts).toContain('modeOn');
  expect(r.fsIcon, 'fullscreen button keeps its icon').toBe(true);
});

test('the fullscreen control bar builds under Trusted Types', async ({ page }) => {
  await page.goto(URL_);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.evaluate(() => window.MilkViz.setActive(true));
  // Headless WebKit refuses real element fullscreen, so report the canvas host as the
  // fullscreen element and fire the change event the visualizer builds its bar from.
  await page.evaluate(() => {
    const host = document.querySelector('#milkviz-canvas-host');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => host });
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  await page.waitForTimeout(300);
  const bar = await page.evaluate(() => ({
    bar: !!document.querySelector('#milkviz-bar'),
    knob: !!document.querySelector('#milkviz-seek-knob'),
    icons: document.querySelectorAll('#milkviz-bar button svg').length,
  }));
  expect(errors.filter((e) => /Trusted/.test(e))).toEqual([]);
  expect(bar.bar).toBe(true);
  expect(bar.knob).toBe(true);
  expect(bar.icons).toBeGreaterThan(2);
});
