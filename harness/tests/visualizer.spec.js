import { test, expect } from '@playwright/test';
import { loadEngineScript } from '../lib/engine.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gotoPlayer } from '../lib/player-mock.js';
import { PLAYER_BAR_DESC, LIVE_PLAYER_SKIP } from '../lib/player-mock.js';
import { installFixture, annotateArm, assertFixtureRoute } from '../fixtures/fixture.mjs';

const ENGINE = loadEngineScript();

// Gates the "overlay controls stay WHITE over video/visualizer canvas" fix in
// LightThemeEngine.swift: the icon audit's media detection must treat a large <canvas>
// (the MilkDrop visualizer) and <video> as foreground media, so their hover controls are
// whitened — while the same icon OFF the media stays dark on the light page.
//
// The live visualizer needs WebGL + real audio (not reliable headless), so this is a
// SYNTHETIC check: inject a large canvas + two identical dark overlay icons (one over it,
// one off it) into the real, fixture-served YT Music page with the engine running, then
// assert the engine repaints exactly the on-canvas one white.
test.beforeEach(async ({ page, context }) => {
  annotateArm(page, test.info());
  if (!process.env.YTM_LIVE) await installFixture(context);
  await page.addInitScript({ content: ENGINE });
});
// Fail (not skip, not pass) when fixture mode refused a request or the page booted some
// other screen than the one requested.
test.afterEach(async ({ page }, info) => { await assertFixtureRoute(page, info); });

test('visualizer canvas: overlay icon whitened over media, untouched elsewhere', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await page.goto('https://music.youtube.com/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
  // The engine commits the mode at document START, before <body> exists; the shell's blocking
  // JS (fetched cold per browser context) can hold body parsing for seconds. Wait for the DOM
  // instead of trusting the fixed settle below to cover it.
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(3000);

  await page.evaluate(() => {
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (left, id) => {
      const btn = document.createElement('button');
      btn.setAttribute('aria-label', id);
      btn.style.cssText = `position:fixed; left:${left}px; top:120px; z-index:5;`;
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '24'); svg.setAttribute('height', '24');
      svg.style.fill = 'rgb(20,20,20)';
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', 'M2 2h20v20H2z');
      svg.appendChild(path); btn.appendChild(svg);
      document.body.appendChild(btn);
      return svg;
    };
    const canvas = document.createElement('canvas');
    canvas.width = 1280; canvas.height = 720;
    canvas.style.cssText = 'position:fixed; left:100px; top:100px; width:900px; height:500px; z-index:1; background:#111;';
    document.body.appendChild(canvas);
    window.__overCanvas = mk(500, 'viz-test-over');   // centre inside the canvas box
    window.__offCanvas = mk(1150, 'viz-test-off');    // centre outside it
  });
  await page.waitForTimeout(2500);   // a few engine ticks (audit + icon pass)

  const res = await page.evaluate(() => ({
    over: getComputedStyle(window.__overCanvas).fill,
    off: getComputedStyle(window.__offCanvas).fill,
  }));
  expect(res.over, 'icon over the canvas must be whitened like dark mode').toBe('rgb(255, 255, 255)');
  expect(res.off, 'icon off the canvas must stay dark on the light page').toBe('rgb(20, 20, 20)');
});

// ---- Visualizer ↔ player bar wiring (BOTH bars) -----------------------------------------
// The visualizer's fullscreen controls proxy-click YT's real transport buttons, and in video
// fullscreen it hides/reveals YT's bar chrome on idle. Both must act on whichever bar the page
// renders: the new `ytmusic-miniplayer` or the old `ytmusic-player-bar`. Runs on the fixture's
// real player page (no mocks of the bar), so it follows the fixture arm — never hard-code which.
const VIZ = new URL('../../youtube-music-player/Resources/visualizer/', import.meta.url);
const vsrc = (n) => readFileSync(fileURLToPath(new URL(n, VIZ)), 'utf8');

async function bootViz(page) {
  await page.addInitScript({ content: `
    window.webkit = { messageHandlers: { visualizer: { postMessage: () => {} } } };
    window.__pcmWorkletSource = ${JSON.stringify(vsrc('pcm-worklet.js'))};
  ` });
  for (const f of ['fs-controls-util.js', 'butterchurn.min.js', 'butterchurnPresets.min.js', 'preset-list.js']) {
    await page.addInitScript({ content: vsrc(f) });
  }
  await gotoPlayer(page, 'https://music.youtube.com');   // also installs visualizer.js (+ support flag)
  await page.waitForFunction(() => !!window.MilkViz, null, { timeout: 15_000 });
  const which = await page.evaluate(() => document.querySelector('ytmusic-miniplayer') ? 'ytmusic-miniplayer'
    : document.querySelector('ytmusic-player-bar') ? 'ytmusic-player-bar' : null);
  expect(which, `no player bar rendered (${PLAYER_BAR_DESC})`).not.toBeNull();
  return which;
}

test('visualizer fullscreen prev/play/next proxy-click the real buttons of the rendered bar', async ({ page }) => {
  test.skip(!!LIVE_PLAYER_SKIP, LIVE_PLAYER_SKIP);
  const which = await bootViz(page);
  await page.evaluate(() => window.MilkViz.setActive(true));
  await page.evaluate(() => {
    const host = document.querySelector('#milkviz-canvas-host');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => host });
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  await page.waitForSelector('#milkviz-bar', { state: 'attached', timeout: 5000 });
  const REAL = {
    'ytmusic-miniplayer': {
      play: 'ytmusic-miniplayer .ytmusicPlayerControlsPlayPauseButton button',
      prev: 'ytmusic-miniplayer .ytmusicPlayerControlsPreviousButton button',
      next: 'ytmusic-miniplayer .ytmusicPlayerControlsNextButton button',
    },
    'ytmusic-player-bar': {
      play: 'ytmusic-player-bar #play-pause-button',
      prev: 'ytmusic-player-bar .previous-button',
      next: 'ytmusic-player-bar .next-button',
    },
  }[which];
  const res = await page.evaluate((real) => {
    const out = {};
    for (const kind of ['prev', 'play', 'next']) {
      const target = document.querySelector(real[kind]);
      let n = 0;
      if (target) target.addEventListener('click', () => { n++; }, true);
      const mine = document.querySelector('#milkviz-' + kind);
      if (mine) mine.click();
      out[kind] = { found: !!target, vizBtn: !!mine, clicks: n };
    }
    return out;
  }, REAL);
  for (const kind of ['prev', 'play', 'next']) {
    expect(res[kind], `${which}: ${kind} real button + viz control`).toMatchObject({ found: true, vizBtn: true });
    expect(res[kind].clicks, `${which}: viz ${kind} proxy-click must land exactly once on the real button`).toBe(1);
  }
});

test('video-fullscreen idle hides then reveals the rendered bar chrome', async ({ page }) => {
  test.skip(!!LIVE_PLAYER_SKIP, LIVE_PLAYER_SKIP);
  const which = await bootViz(page);
  const sel = which;
  // Video fullscreen = a fullscreen element that is not the visualizer canvas host.
  await page.evaluate(() => {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.body });
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  await page.waitForFunction((s) => document.querySelector(s).style.getPropertyValue('opacity') === '0', sel, { timeout: 6000 })
    .catch(() => { throw new Error(`idle hide never reached the rendered bar (${sel})`); });
  const hidden = await page.evaluate((s) => document.querySelector(s).style.getPropertyValue('visibility'), sel);
  expect(hidden, `${sel} hidden on idle`).toBe('hidden');
  // A real pointer-down reveals (it bypasses the controller's post-hide grace window that swallows mousemove).
  await page.mouse.move(300, 300); await page.mouse.down(); await page.mouse.up();
  await page.waitForFunction((s) => document.querySelector(s).style.getPropertyValue('opacity') !== '0', sel, { timeout: 3000 })
    .catch(() => { throw new Error(`reveal never restored the rendered bar (${sel})`); });
  const shown = await page.evaluate((s) => document.querySelector(s).style.getPropertyValue('visibility'), sel);
  expect(shown, `${sel} revealed on activity`).not.toBe('hidden');
});
