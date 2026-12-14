// Curated, deterministic light-theme screenshots of the YT Music macOS app,
// served entirely from the fake-user fixture layer (Alex Rivera / Nova Sonder — no real PII).
// Idempotent: overwrites fixtures/screenshots/*.png each run. Run: node fixtures/screenshots.mjs
import { webkit } from '@playwright/test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEngineScript } from '../lib/engine.js';
import { installFixture } from './fixture.mjs';
import { gotoPlayer, injectPlayerMedia, PLAYER_STATES, PLAYER_BAR_SELECTOR, PLAYER_TITLE_SELECTOR, PLAYER_BAR_DESC, PLAYER_TITLE_DESC } from '../lib/player-mock.js';

const OUT = new URL('./screenshots/', import.meta.url);
const BASE = 'https://music.youtube.com';
const ENGINE = loadEngineScript();
fs.mkdirSync(OUT, { recursive: true });

const notes = [];   // shots skipped / issues
const shots = [];   // { file, bytes }

// Settle: engine has committed the surface to `mode`, then a short beat for layout.
// (Dark is YT's native theme — the engine stays inert and just stamps data-ytm-mode=dark.)
async function settle(p, mode = 'light') {
  try {
    await p.waitForFunction(
      (m) => document.documentElement.getAttribute('data-ytm-mode') === m,
      mode,
      { timeout: 8000 },
    );
  } catch { notes.push(`engine did not report data-ytm-mode=${mode} within 8s (continuing)`); }
  await p.waitForTimeout(700);
  // Suppress the engine's :focus-visible ring. The shots that open a menu (account, track ⋮)
  // do it programmatically, which leaves a keyboard-focus ring a mouse user never sees — it
  // just uglifies the marketing image. Persistent style tag, so it also covers menus opened
  // after this call. Same high-specificity reset the test harness uses (out-specifies the
  // engine's scoped `html[data-ytm-mode="light"] [tabindex]:focus-visible`).
  await p.addStyleTag({
    content: 'html[data-ytm-mode][data-ytm-mode][data-ytm-mode] *:focus-visible,' +
             'html[data-ytm-mode][data-ytm-mode][data-ytm-mode] *:focus { outline: none !important; }',
  }).catch(() => {});
}

async function goHome(p) {
  await p.goto(BASE + '/', { waitUntil: 'commit' });
  await p.waitForSelector(PLAYER_BAR_SELECTOR, { state: 'attached', timeout: 10000 }).catch((e) => {
    throw new Error(`goHome: no player bar (${PLAYER_BAR_DESC}): ${e.message.split('\n')[0]}`);
  });
  await p.waitForTimeout(6500);
  await settle(p);
}

// Seed a now-playing track. A cold home load never populates the player bar (the fake rows
// don't start playback and media is blocked), so navigate to a watch URL — the SPA fetches
// next+player from the fixtures, filling the bar and rendering the full player page. Mirrors
// screens.js openPlayerPage. Also hides the "media blocked" error toast (a harness-only
// artifact — real playback never errors) so the marketing shots stay clean.
async function seedPlayback(p) {
  await p.goto(BASE + '/watch?v=dQw4w9WgXcQ', { waitUntil: 'commit' });
  await p.waitForFunction((sel) => {
    const t = document.querySelector(sel);
    return t && t.textContent.trim().length > 0;
  }, PLAYER_TITLE_SELECTOR, { timeout: 15000 }).catch((e) => {
    throw new Error(`seedPlayback: no populated now-playing title (${PLAYER_TITLE_DESC}): ${e.message.split('\n')[0]}`);
  });
  await p.addStyleTag({ content: 'tp-yt-paper-toast, ytmusic-notification-action-renderer, yt-notification-action-renderer { display: none !important; }' }).catch(() => {});
  await settle(p);
}

// Click the first selector match that is actually visible (YTM ships hidden duplicate
// controls for its fullscreen mode; `.first()` alone often grabs a 0-box ghost).
async function clickFirstVisible(p, selector, opts = {}) {
  const loc = p.locator(selector);
  const n = await loc.count();
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    if (await el.isVisible().catch(() => false)) {
      await el.click({ timeout: 4000, ...opts });
      return true;
    }
  }
  return false;
}

function record(name) {
  const path = fileURLToPath(name);
  const bytes = fs.existsSync(path) ? fs.statSync(path).size : 0;
  shots.push({ file: path.split('/').pop(), bytes });
  if (bytes <= 5120) notes.push(`${path.split('/').pop()} is ${bytes}B (<=5KB) — likely blank/failed`);
  return bytes;
}
const file = (n) => fileURLToPath(new URL(n, OUT));

const b = await webkit.launch();
const ctx = await b.newContext({
  storageState: process.env.YTM_AUTH || undefined,   // fixtures fake all content — no real login needed
  colorScheme: 'light',
  viewport: { width: 1280, height: 800 },
});
await installFixture(ctx);
await ctx.addInitScript({ content: ENGINE });
const p = await ctx.newPage();

try {
  // 1-4: route-reachable full-window surfaces.
  for (const [name, path] of [
    ['01-home', '/'],
    ['02-explore', '/explore'],
    ['03-library', '/library'],
    ['04-search', '/search?q=daft%20punk'],
  ]) {
    await p.goto(BASE + path, { waitUntil: 'commit' });
    await p.waitForTimeout(6500);
    await settle(p);
    await p.screenshot({ path: file(`${name}.png`) });
    record(new URL(`${name}.png`, OUT));
  }

  // 5: tight crop of just the now-playing bar. Seed playback first (a cold home load
  // never populates it — see seedPlayback).
  await seedPlayback(p);
  {
    const bar = p.locator(PLAYER_BAR_SELECTOR).locator('visible=true').first();
    await bar.waitFor({ state: 'visible', timeout: 8000 }).catch((e) => {
      throw new Error(`05: no visible player bar (${PLAYER_BAR_DESC}): ${e.message.split('\n')[0]}`);
    });
    await bar.screenshot({ path: file('05-now-playing-bar.png') });
    record(new URL('05-now-playing-bar.png', OUT));
  }

  // (No expanded-player marketing shot: under the hermetic fixture the player page's main
  // media region is a blocked <video> that renders as a blank box in light — not
  // marketing-quality. Shot 05 (now-playing bar crop) covers "playback" for the showcase,
  // and regression covers the player page functionally via modal:player-page. Restore this
  // if the fixture is ever taught to render album art in Song mode.)

  // 7: account menu (should render "Alex Rivera").
  await goHome(p);
  {
    try {
      const opened = await clickFirstVisible(
        p,
        'button[aria-label="Open avatar menu" i], button[aria-label*="Account" i], ytmusic-nav-bar img.yt-img-shadow, #avatar-btn',
      );
      if (!opened) throw new Error('no visible avatar trigger');
      await p.locator('ytmusic-multi-page-menu-renderer, tp-yt-iron-dropdown, ytmusic-menu-popup-renderer')
        .first().waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(500);
      await p.screenshot({ path: file('07-account-menu.png') });
      record(new URL('07-account-menu.png', OUT));
    } catch (e) { notes.push('07: account menu did not open — skipped (' + e.message.split('\n')[0] + ')'); }
  }

  // 8: track action (⋮) context menu on a Quick-picks row. Scope to shelf content so we
  // grab a real on-screen row, not a hidden queue/miniplayer item.
  await goHome(p);
  {
    try {
      const item = p.locator('ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer, #contents ytmusic-responsive-list-item-renderer')
        .filter({ has: p.locator('button[aria-label="Action menu" i]') }).first();
      await item.scrollIntoViewIfNeeded({ timeout: 5000 });
      await item.hover({ timeout: 5000 });
      await p.waitForTimeout(300);
      await item.locator('button[aria-label="Action menu" i]').click({ force: true, timeout: 5000 });
      await p.locator('ytmusic-menu-popup-renderer').first().waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(400);
      await p.screenshot({ path: file('08-track-menu.png') });
      record(new URL('08-track-menu.png', OUT));
    } catch { notes.push('08: track action menu did not open — skipped'); }
  }

  // Committed README/marketing images (repo-root screenshots/): crisp 2x captures the README
  // embeds, generator-emitted (not hand-captured) so `npm run screenshots` keeps them in sync
  // with fixture identity (Alex Rivera — no real data). Emitted in BOTH themes as
  // `<name>-light.png` / `<name>-dark.png` so the README can show the app in light AND dark
  // (dark is YT's native theme; light is this app's engine). Set covers: home hero, explore,
  // library, and the three now-playing states (Song / Video / Visualizer) with the real 3-way
  // toggle. `visualizer.png` (below) is theme-neutral (fullscreen viz on black) so it's single.
  {
    const ROOT = new URL('../../screenshots/', import.meta.url);
    for (const mode of ['light', 'dark']) {
      try {
        const hctx = await b.newContext({
          storageState: process.env.YTM_AUTH || undefined,
          colorScheme: mode,
          viewport: { width: 1312, height: 912 },
          deviceScaleFactor: 2,
        });
        await installFixture(hctx);
        await hctx.addInitScript({ content: ENGINE });
        const hp = await hctx.newPage();
        for (const [name, path] of [
          ['youtube-app', '/'],       // README hero (home)
          ['explore', '/explore'],
          ['library', '/library'],
        ]) {
          try {
            await hp.goto(BASE + path, { waitUntil: 'commit' });
            await hp.waitForTimeout(6500);
            await settle(hp, mode);
            await hp.screenshot({ path: fileURLToPath(new URL(`${name}-${mode}.png`, ROOT)) });
            record(new URL(`${name}-${mode}.png`, ROOT));
          } catch (e) { notes.push(`README ${name}-${mode}.png not captured — ${e.message.split('\n')[0]}`); }
        }
        // Now-playing states (album art / video / visualizer) — inject mock media into the real
        // player page (see lib/player-mock.js), which also shows the real 3-way toggle.
        try {
          await gotoPlayer(hp, BASE);
          for (const state of PLAYER_STATES) {
            await injectPlayerMedia(hp, state);
            await hp.screenshot({ path: fileURLToPath(new URL(`${state}-${mode}.png`, ROOT)) });
            record(new URL(`${state}-${mode}.png`, ROOT));
          }
        } catch (e) { notes.push(`player-state ${mode} shots not captured — ${e.message.split('\n')[0]}`); }
        await hctx.close();
      } catch (e) { notes.push(`README ${mode} images not refreshed — ${e.message.split('\n')[0]}`); }
    }
  }

  // Visualizer marketing shot (screenshots/visualizer.png): render the app's vendored
  // Butterchurn + a preset headlessly. Headless WebKit has no AudioWorklet (the app's native
  // PCM path), so drive Butterchurn directly with a synthetic noise source — same engine and
  // preset pack the app ships, so the visual is what users see fullscreen. The bloom is
  // non-deterministic (fine for a marketing image); the preset is one that reads well.
  {
    const VIZ = new URL('../../youtube-music-player/Resources/visualizer/', import.meta.url);
    const vf = (n) => fileURLToPath(new URL(n, VIZ));
    try {
      const vctx = await b.newContext({ viewport: { width: 1312, height: 912 }, deviceScaleFactor: 2 });
      const vp = await vctx.newPage();
      await vp.goto('data:text/html,<html><body style="margin:0;background:%23000"></body></html>');
      await vp.addScriptTag({ path: vf('butterchurn.min.js') });
      await vp.addScriptTag({ path: vf('butterchurnPresets.min.js') });
      await vp.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.style.cssText = 'display:block;width:100vw;height:100vh;';
        canvas.width = 2624; canvas.height = 1824;
        document.body.appendChild(canvas);
        const bc = window.butterchurn.default || window.butterchurn;
        const bp = window.butterchurnPresets.default || window.butterchurnPresets;
        const actx = new (window.AudioContext || window.webkitAudioContext)();
        try { await actx.resume(); } catch {}
        const buf = actx.createBuffer(1, actx.sampleRate * 2, actx.sampleRate);
        const d = buf.getChannelData(0);
        for (let j = 0; j < d.length; j++) d[j] = (Math.random() * 2 - 1) * 0.28;
        const srcN = actx.createBufferSource(); srcN.buffer = buf; srcN.loop = true;
        const gain = actx.createGain(); gain.gain.value = 0.5; srcN.connect(gain);
        const viz = bc.createVisualizer(actx, canvas, { width: 2624, height: 1824, pixelRatio: 1 });
        viz.connectAudio(gain); srcN.start();
        const presets = bp.getPresets();
        const name = presets['Flexi - infused with the spiral'] ? 'Flexi - infused with the spiral' : Object.keys(presets)[0];
        viz.loadPreset(presets[name], 0);
        window.__viz = viz;
        let n = 0; (function loop() { if (n++ > 100000) return; window.__viz.render(); requestAnimationFrame(loop); })();
      });
      await vp.waitForTimeout(3500);
      await vp.screenshot({ path: fileURLToPath(new URL('../../screenshots/visualizer.png', import.meta.url)) });
      record(new URL('../../screenshots/visualizer.png', import.meta.url));
      await vctx.close();
    } catch (e) { notes.push('visualizer.png not captured — ' + e.message.split('\n')[0]); }
  }

  // Content / PII check: on home the page text should carry the fake identity, never a real name.
  await goHome(p);
  const text = await p.evaluate(() => document.body.innerText);
  const hasFake = /Alex Rivera|Nova Sonder|Coastline Signal/.test(text);
  const leak = /Brian/i.test(text);
  if (!hasFake) notes.push('CONTENT CHECK: home text missing expected fake content (Alex Rivera / Nova Sonder)');
  if (leak) notes.push('!!! REAL-NAME LEAK: "Brian" found in rendered page text');

  console.log('\n=== screenshots ===');
  for (const s of shots) console.log(`  ${s.file}  ${(s.bytes / 1024).toFixed(1)}KB`);
  console.log('\nfake content present on home:', hasFake, '| "Brian" leak:', leak);
  if (notes.length) { console.log('\nnotes:'); for (const n of notes) console.log('  -', n); }
  else console.log('\nnotes: none — all shots captured cleanly');
} finally {
  await b.close();
}
