import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gotoPlayer, PLAYER_BAR_DESC, LIVE_PLAYER_SKIP } from '../lib/player-mock.js';
import { installFixture, annotateArm, assertFixtureRoute } from '../fixtures/fixture.mjs';

// The macOS app's own transport commands (menu / media keys / Now Playing) are JS strings in
// YouTubeMusicViewModel (YouTubeMusicWebView.swift). They must click the real prev/play/next
// button of whichever bottom bar the page renders (new `ytmusic-miniplayer` or old
// `ytmusic-player-bar`). This extracts the JS the three Swift functions really evaluate, runs it
// on the fixture player page, and counts clicks on the rendered bar's real buttons.
// YTM_WEBVIEW_SWIFT overrides the source path (used once to prove the test fails on the old strings).
const SWIFT = process.env.YTM_WEBVIEW_SWIFT
  || fileURLToPath(new URL('../../youtube-music-player/YouTubeMusicWebView.swift', import.meta.url));

// Resolve what `let js = …` in `func <name>()` evaluates: either a plain string literal, or a call
// to the shared `transportClickJS(miniKind:oldSelector:)` helper whose template is substituted.
function extractJS(src, fn) {
  const m = src.match(new RegExp(`func ${fn}\\(\\)\\s*\\{\\s*let js = ([^\\n]+)`));
  if (!m) throw new Error(`could not find "let js" in func ${fn}() in ${SWIFT}`);
  const rhs = m[1].trim();
  const lit = rhs.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (lit) return lit[1].replace(/\\"/g, '"');
  const call = rhs.match(/^transportClickJS\(miniKind: "([^"]+)", oldSelector: "([^"]+)"\)$/);
  if (!call) throw new Error(`unrecognised js expression in ${fn}(): ${rhs}`);
  const h = src.match(/func transportClickJS\([^)]*\)\s*->\s*String\s*\{\s*"((?:[^"\\]|\\.)*)"\s*\}/);
  if (!h) throw new Error('could not find transportClickJS helper body');
  return h[1].replace(/\\\(miniKind\)/g, call[1]).replace(/\\\(oldSelector\)/g, call[2]);
}

test.beforeEach(async ({ page, context }) => {
  annotateArm(page, test.info());
  if (!process.env.YTM_LIVE) await installFixture(context);
});
test.afterEach(async ({ page }, info) => { await assertFixtureRoute(page, info); });

test('app transport commands (playPause/nextTrack/previousTrack) click the rendered bar once', async ({ page }) => {
  test.skip(!!LIVE_PLAYER_SKIP, LIVE_PLAYER_SKIP);
  const src = readFileSync(SWIFT, 'utf8');
  const cmds = { playPause: extractJS(src, 'playPause'), nextTrack: extractJS(src, 'nextTrack'), previousTrack: extractJS(src, 'previousTrack') };
  for (const [k, js] of Object.entries(cmds)) expect(js.length, `extracted JS for ${k}`).toBeGreaterThan(10);

  await gotoPlayer(page, 'https://music.youtube.com');
  const which = await page.evaluate(() => document.querySelector('ytmusic-miniplayer') ? 'ytmusic-miniplayer'
    : document.querySelector('ytmusic-player-bar') ? 'ytmusic-player-bar' : null);
  expect(which, `no player bar rendered (${PLAYER_BAR_DESC})`).not.toBeNull();
  const REAL = {
    'ytmusic-miniplayer': {
      playPause: 'ytmusic-miniplayer .ytmusicPlayerControlsPlayPauseButton button',
      previousTrack: 'ytmusic-miniplayer .ytmusicPlayerControlsPreviousButton button',
      nextTrack: 'ytmusic-miniplayer .ytmusicPlayerControlsNextButton button',
    },
    'ytmusic-player-bar': { playPause: '#play-pause-button', previousTrack: '.previous-button', nextTrack: '.next-button' },
  }[which];

  for (const [name, js] of Object.entries(cmds)) {
    const n = await page.evaluate(({ js, sel }) => {
      const target = document.querySelector(sel);
      if (!target) return -1;
      let c = 0;
      const on = () => { c++; };
      target.addEventListener('click', on, true);
      (0, eval)(js);   // exactly what evaluateJavaScript runs in the page
      target.removeEventListener('click', on, true);
      return c;
    }, { js, sel: REAL[name] });
    expect(n, `${which}: ${name} real button present`).not.toBe(-1);
    expect(n, `${which}: ${name}() must click the real button exactly once (JS: ${js})`).toBe(1);
  }
});
