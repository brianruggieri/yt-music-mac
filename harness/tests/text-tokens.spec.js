import { test, expect } from '@playwright/test';
import { loadEngineScript } from '../lib/engine.js';
import { installFixture, annotateArm, assertFixtureRoute } from '../fixtures/fixture.mjs';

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
  annotateArm(page, test.info());
  if (!process.env.YTM_LIVE) await installFixture(context);
  await page.addInitScript({ content: ENGINE });
});
// Fail (not skip, not pass) when fixture mode refused a request or the page booted some
// other screen than the one requested.
test.afterEach(async ({ page }, info) => { await assertFixtureRoute(page, info); });

test('secondary-text tokens keep their alpha (not film-damped)', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await page.goto('https://music.youtube.com/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
  // The engine builds its token block after YT's stylesheets load; wait until it has emitted
  // the tokens (the sheet element alone appears earlier, still empty).
  // No .catch: if the engine never emits these tokens, YT's own rgba(255,255,255,0.7) would
  // still satisfy the alpha check below — a pass that proves nothing.
  await page.waitForFunction((names) => {
    const own = document.getElementById('ytm-light-theme');
    return !!own && names.some((n) => own.textContent.includes(n + ':'));
  }, TEXT_TOKENS, { timeout: 20_000 });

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
    // Inverted, not YT's original white: the engine must have flipped it to a dark text colour.
    expect(Math.max(+m[1], +m[2], +m[3]), `${name} = ${v}: should be inverted to dark text`).toBeLessThan(128);
    expect(alpha, `${name} = ${v}: secondary text must not be film-damped`).toBeGreaterThanOrEqual(0.5);
  }
  expect(checked, `none of ${TEXT_TOKENS.join(', ')} resolved: YT renamed the token, update this spec`).toBeGreaterThan(0);
});

// Gates the scanner's hashed-variable resolution (collectHashedVars/declValue). YT A/B-serves
// a CSS bundle that compiles colour literals into hashed :root variables and uses them through
// shorthands (`background: var(--t…)`), whose longhands CSSOM reports as "". The scanner used
// to see nothing there, so on that bundle (random per page load) ~85% of selector fixes were
// lost — e.g. the Library sort pill stayed white-on-white. YT's variant choice is random, so
// this injects the same shape synthetically and asserts the engine still flips it.
test('scanner resolves hashed :root vars used through shorthands', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await page.goto('https://music.youtube.com/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(() => {
    const st = document.createElement('style');
    st.textContent = ':root{--t0123456789abcdef:rgba(255,255,255,0.1)}'
      + ' .ytm-hashed-probe{background:var(--t0123456789abcdef);border:1px solid var(--t0123456789abcdef);width:40px;height:20px}';
    document.head.appendChild(st);
    const el = document.createElement('button');
    el.className = 'ytm-hashed-probe';
    document.body.appendChild(el);
  });
  const css = (p) => page.evaluate((prop) => getComputedStyle(document.querySelector('.ytm-hashed-probe'))[prop], p);
  await expect.poll(() => css('backgroundColor'), { timeout: 10_000 }).toBe('rgba(0, 0, 0, 0.1)');
  expect(await css('borderTopColor')).toBe('rgba(0, 0, 0, 0.1)');
});

// ---- Scanner edge cases (Codex review of PR #45). Each injects one synthetic rule shaped
// like the case, then checks what the engine made of it. --probe-* vars are NOT theme or
// hashed tokens, so they stand in for "a var() the scanner must not guess through".
async function injectProbe(page, css, cls) {
  await page.goto('https://music.youtube.com/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(([c, k]) => {
    const st = document.createElement('style');
    st.textContent = c;
    document.head.appendChild(st);
    const el = document.createElement('button');
    el.className = k;
    document.body.appendChild(el);
  }, [css, cls]);
  return (prop) => page.evaluate(([k, p]) => getComputedStyle(document.querySelector('.' + k))[p], [cls, prop]);
}
const dark = (v) => { const m = v.match(/\d+/g); return !!m && Math.max(+m[0], +m[1], +m[2]) < 128; };

test('per-side border-color: a token side keeps its colour', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectProbe(page, ':root{--probe-red:#cc0000}'
    + ' .ytm-probe-sides{border-style:solid;border-width:2px;border-color:#dddddd var(--probe-red);width:40px;height:20px}', 'ytm-probe-sides');
  await expect.poll(async () => dark(await css('borderTopColor')), { timeout: 10_000 }).toBe(true);   // light side inverted
  expect(await css('borderRightColor')).toBe('rgb(204, 0, 0)');                           // token side untouched
  expect(await css('borderLeftColor')).toBe('rgb(204, 0, 0)');
});

test('background: a url() fragment is not read as the fill colour', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectProbe(page, ':root{--probe-red:#cc0000}'
    + ' .ytm-probe-url{background:url("about:blank#111"), var(--probe-red);border:1px solid #dddddd;width:40px;height:20px}', 'ytm-probe-url');
  await expect.poll(async () => dark(await css('borderTopColor')), { timeout: 10_000 }).toBe(true);   // the rule WAS scanned
  expect(await css('backgroundColor')).toBe('rgb(204, 0, 0)');
});

test('hashed var() with inner whitespace or a function fallback still resolves', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectProbe(page, ':root{--t00000000000000aa:#dddddd}'
    + ' .ytm-probe-ws{border-top:1px solid var( --t00000000000000aa );border-bottom:1px solid var(--t00000000000000aa, rgb(1,2,3));width:40px;height:20px}', 'ytm-probe-ws');
  await expect.poll(async () => dark(await css('borderTopColor')), { timeout: 10_000 }).toBe(true);
  await expect.poll(async () => dark(await css('borderBottomColor')), { timeout: 10_000 }).toBe(true);
});

test('a hashed var defined after its rule still reaches the emitted sheet', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectProbe(page,
    '.ytm-probe-late{border:1px solid #dddddd;background:var(--t00000000000000bb);width:40px;height:20px}', 'ytm-probe-late');
  await expect.poll(async () => dark(await css('borderTopColor')), { timeout: 10_000 }).toBe(true);   // selector counted
  await page.evaluate(() => {
    const st = document.createElement('style');
    st.textContent = ':root{--t00000000000000bb:#111111}';
    document.head.appendChild(st);
  });
  // #111 is an opaque dark surface → the scanner inverts it light.
  await expect.poll(async () => dark(await css('backgroundColor')), { timeout: 15_000 }).toBe(false);
});

test('a surface noun after the text role is still damped as a film', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const TOKEN = '--ytmusic-probe-overlay-text-secondary-background';
  await injectProbe(page, `:root{${TOKEN}:rgba(255,255,255,0.7)}`, 'ytm-probe-film');
  const read = () => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), TOKEN);
  await expect.poll(read, { timeout: 10_000 }).toMatch(/^rgba\(0, 0, 0,/);
  const alpha = +(await read()).match(/([\d.]+)\)$/)[1];
  expect(alpha, 'film tokens are alpha-damped').toBeLessThan(0.5);
});

// ---- Gap 3: gradients behind hashed vars (PR #45 follow-up). On the hashed bundle a gradient
// background is `background:linear-gradient(90deg,var(--t…) 0,var(--t…) 20%,…)`, so every
// longhand reads "" and the scanner used to emit no background-image at all — 11 live rules
// stayed dark (gen-AI buttons, lockup scrims). The same string-read painted all four sides of
// a hashed CSS triangle (`border-color:var(--t…) transparent transparent transparent`).
// Each case injects a hashed probe AND its literal twin (the same rule with the literal spelled
// out, which is what the literal bundle ships) and asserts the engine treats them alike. The
// twin is first checked to have been inverted, so "equal to the twin" cannot pass on a page
// the engine hasn't rebuilt yet.
async function injectTwins(page, css, classes) {
  await page.goto('https://music.youtube.com/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(([c, ks]) => {
    const st = document.createElement('style');
    st.textContent = c;
    document.head.appendChild(st);
    for (const k of ks) {
      const el = document.createElement('div');
      el.className = k;
      document.body.appendChild(el);
    }
  }, [css, classes]);
  return (cls, prop) => page.evaluate(([k, p]) => getComputedStyle(document.querySelector('.' + k))[p], [cls, prop]);
}
const BOX = 'width:40px;height:20px';
// A real, inverted gradient: 'none' (the engine or YT dropped the image) or a gradient still
// carrying its dark stops must not count, or two equal 'none's would pass the twin check.
const invertedGradient = (v) => {
  const stops = v.match(/rgba?\(\s*\d+,\s*\d+,\s*\d+/g) || [];
  return v.includes('gradient(') && stops.length > 0
    && stops.every((st) => Math.min(...st.match(/\d+/g).map(Number)) >= 128);
};

test('hashed gradient with a hashed trailing fill matches its literal twin', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectTwins(page, ':root{--t00000000000003a1:#111111}'
    + ` .ytm-g3a-hashed{background:linear-gradient(#111,#333),var(--t00000000000003a1);${BOX}}`
    + ` .ytm-g3a-literal{background:linear-gradient(#111,#333),#111111;${BOX}}`, ['ytm-g3a-hashed', 'ytm-g3a-literal']);
  await expect.poll(async () => invertedGradient(await css('ytm-g3a-literal', 'backgroundImage')), { timeout: 10_000 }).toBe(true);
  await expect.poll(async () => invertedGradient(await css('ytm-g3a-hashed', 'backgroundImage')), { timeout: 10_000 }).toBe(true);
  await expect.poll(() => css('ytm-g3a-hashed', 'backgroundImage'), { timeout: 10_000 }).toBe(await css('ytm-g3a-literal', 'backgroundImage'));
  expect(await css('ytm-g3a-hashed', 'backgroundColor')).toBe(await css('ytm-g3a-literal', 'backgroundColor'));
});

test('hashed gradient colour stops match their literal twin (the live shape)', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectTwins(page, ':root{--t00000000000003b1:#111111;--t00000000000003b2:#333333;--t00000000000003b3:#222222}'
    + ` .ytm-g3b-hashed{background:linear-gradient(90deg,var(--t00000000000003b1) 0,var(--t00000000000003b2) 20%,var(--t00000000000003b3) 100%);${BOX}}`
    + ` .ytm-g3b-literal{background:linear-gradient(90deg,#111111 0,#333333 20%,#222222 100%);${BOX}}`, ['ytm-g3b-hashed', 'ytm-g3b-literal']);
  await expect.poll(async () => invertedGradient(await css('ytm-g3b-literal', 'backgroundImage')), { timeout: 10_000 }).toBe(true);
  await expect.poll(async () => invertedGradient(await css('ytm-g3b-hashed', 'backgroundImage')), { timeout: 10_000 }).toBe(true);
  await expect.poll(() => css('ytm-g3b-hashed', 'backgroundImage'), { timeout: 10_000 }).toBe(await css('ytm-g3b-literal', 'backgroundImage'));
});

// Already right since 939c20c (per-side string read); kept so the expansion path can't regress it.
test('hashed per-side border-color triangle matches its literal twin', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectTwins(page, ':root{--t00000000000003c1:#dddddd}'
    + ` .ytm-g3c-hashed{border-style:solid;border-width:4px;border-color:var(--t00000000000003c1) transparent transparent transparent;${BOX}}`
    + ` .ytm-g3c-literal{border-style:solid;border-width:4px;border-color:#dddddd transparent transparent transparent;${BOX}}`, ['ytm-g3c-hashed', 'ytm-g3c-literal']);
  await expect.poll(async () => dark(await css('ytm-g3c-literal', 'borderTopColor')), { timeout: 10_000 }).toBe(true);
  await expect.poll(async () => dark(await css('ytm-g3c-hashed', 'borderTopColor')), { timeout: 10_000 }).toBe(true);
  for (const side of ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor']) {
    expect(await css('ytm-g3c-hashed', side), side).toBe(await css('ytm-g3c-literal', side));
  }
  expect(await css('ytm-g3c-hashed', 'borderRightColor')).toBe('rgba(0, 0, 0, 0)');
});

test('a gradient shorthand with a residual theme-token var() emits no fix', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  const css = await injectTwins(page,
    `.ytm-g3g-token{background:linear-gradient(#111,#333),var(--ytmusic-probe-does-not-exist,#222);${BOX}}`
    + ` .ytm-g3g-positive{background:linear-gradient(#111,#333);${BOX}}`, ['ytm-g3g-token', 'ytm-g3g-positive']);
  // Wait for a positive probe from the SAME injection to land in the emitted sheet, so "no rule"
  // below is a real negative, not a sheet the engine hasn't rebuilt yet.
  await expect.poll(() => page.evaluate(() => (document.getElementById('ytm-light-theme') || {}).textContent?.includes('ytm-g3g-positive') || false),
    { timeout: 10_000 }).toBe(true);
  const own = await page.evaluate(() => document.getElementById('ytm-light-theme').textContent);
  expect(own).not.toContain('ytm-g3g-token');
  expect(await css('ytm-g3g-token', 'backgroundImage')).toContain('linear-gradient(rgb(17, 17, 17), rgb(51, 51, 51))');
});
