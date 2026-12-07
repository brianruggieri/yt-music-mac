import { test, expect } from '@playwright/test';
import { loadEngineScript } from '../lib/engine.js';
import { installFixture } from '../fixtures/fixture.mjs';

const ENGINE = loadEngineScript();

// Gates the cascade-level secondary-text fix in LightThemeEngine.swift (isTextToken):
// YT colours card subtitles, bylines and durations with --ytmusic-overlay-text-secondary
// (white at 0.7). Its name contains "overlay", which once classified it as a translucent
// FILM, so invert() alpha-damped it to ~8% black — invisible. The runtime text-rescue
// repaired each element a beat later, so the screenshot and contrast audits only caught
// the flash when a slow runner sampled mid-repair (live canary, 2026-12-07).
//
// Checking the emitted token directly is deterministic: no timing, no rescue race.
const TEXT_TOKENS = ['--ytmusic-overlay-text-secondary', '--yt-sys-color-baseline--overlay-text-secondary'];

test.beforeEach(async ({ page, context }) => {
  if (!process.env.YTM_LIVE) await installFixture(context);
  await page.addInitScript({ content: ENGINE });
});

test('secondary-text tokens keep their alpha (not film-damped)', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await page.goto('https://music.youtube.com/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
  // The engine builds its token block after YT's stylesheets load; wait until it has emitted
  // the tokens (the sheet element alone appears earlier, still empty).
  await page.waitForFunction((names) => {
    const own = document.getElementById('ytm-light-theme');
    return !!own && names.some((n) => own.textContent.includes(n + ':'));
  }, TEXT_TOKENS, { timeout: 20_000 }).catch(() => {});

  const values = await page.evaluate((names) => {
    const cs = getComputedStyle(document.documentElement);
    return Object.fromEntries(names.map((n) => [n, cs.getPropertyValue(n).trim()]));
  }, TEXT_TOKENS);

  let checked = 0;
  for (const [name, v] of Object.entries(values)) {
    if (!v) continue;                       // YT dropped/renamed this token — nothing to gate
    checked++;
    const m = v.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    expect(m, `${name} should be a colour, got "${v}"`).toBeTruthy();
    const alpha = m[4] === undefined ? 1 : +m[4];
    expect(alpha, `${name} = ${v}: secondary text must not be film-damped`).toBeGreaterThanOrEqual(0.5);
  }
  expect(checked, `none of ${TEXT_TOKENS.join(', ')} resolved: YT renamed the token, update this spec`).toBeGreaterThan(0);
});
