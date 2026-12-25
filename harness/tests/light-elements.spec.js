import { test, expect } from '@playwright/test';
import { loadEngineScript } from '../lib/engine.js';
import { BASE, SCREENS, liveSkip } from '../screens.js';
import { PLAYER_BAR_SELECTOR, PLAYER_BAR_DESC, LIVE_PLAYER_SKIP, gotoPlayer } from '../lib/player-mock.js';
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
    const s = SCREENS.find((x) => x.name === screen);
    test.skip(!!liveSkip(s), liveSkip(s));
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

// The page-header Play button is the engine's brand-red CTA with a white triangle. Live YT
// (Dec 2026) now gives some playlist headers 4 action buttons, which pulls Play into YT's
// `[num-header-buttons="4"] .action-buttons > *` translucent-white film rule. The scanner inverts
// that film to a dark alpha and re-emits it at YT's (0,7,2)-ish specificity, which beat the red
// rule: a white triangle on a light-grey disc (1.1:1). The fixture's header has 3 buttons, so
// force the 4-button layout here to put Play under that rule.
test('playlist header Play keeps its brand-red disc when YT lays out 4 header buttons', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await open(page, 'playlist-detail', 'light', 'ytmusic-responsive-header-renderer ytmusic-play-button-renderer');
  await page.evaluate(() => {
    document.querySelector('ytmusic-responsive-header-renderer').setAttribute('num-header-buttons', '4');
  });
  await page.waitForTimeout(500);
  const r = await page.evaluate(() => {
    const pb = document.querySelector('ytmusic-responsive-header-renderer ytmusic-play-button-renderer');
    return { bg: getComputedStyle(pb).backgroundColor, fill: getComputedStyle(pb.querySelector('svg')).fill };
  });
  expect(r.bg, 'header Play disc is brand red').toBe('rgb(255, 0, 51)');
  expect(r.fill, 'header Play triangle is white').toBe('rgb(255, 255, 255)');
});

// Player bar on the open player page (Dec 2026): YT used to restyle the bar to the page colour
// there; it now keeps the raised #212121 bar (brand-background-solid) on every screen in dark.
// Light mirrors that as the same #dedede band it shows everywhere else, a deliberate choice
// (re-pinning the page colour only here left a mismatched strip and broke consistency). Lock
// that in, and gate what matters on that band: every transport/action icon stays ≥ 3:1
// (WCAG 1.4.11 non-text contrast).
for (const name of ['player-video', 'player-visualizer']) {
  test(`${name}: player bar keeps the app-wide bar surface and readable controls`, async ({ page }, info) => {
    test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
    test.skip(!!LIVE_PLAYER_SKIP, LIVE_PLAYER_SKIP);
    const { INTERACTIONS } = await import('../screens.js');
    const ix = INTERACTIONS.find((i) => i.name === name);
    await page.goto(BASE + ix.path, { waitUntil: 'commit' });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
    await page.waitForSelector(PLAYER_BAR_SELECTOR, { state: 'attached', timeout: 20_000 })
      .catch((e) => { throw new Error(`no player bar (${PLAYER_BAR_DESC}): ${e.message.split('\n')[0]}`); });
    await ix.open(page);
    await page.waitForTimeout(1500);
    const r = await page.evaluate((barSel) => {
      const bar = document.querySelector(barSel);
      const probe = document.createElement('span');
      probe.style.color = 'var(--ytmusic-brand-background-solid)';
      document.body.appendChild(probe);
      const surface = getComputedStyle(probe).color;
      probe.remove();
      const bg = getComputedStyle(bar).backgroundColor;
      const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const L = (s) => { const [r, g, b] = s.match(/[\d.]+/g).map(Number); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
      const cr = (a, b) => { const x = L(a), y = L(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      // Every visible icon glyph in the bar (transport, like/dislike, menu, volume, repeat, …).
      const icons = [...bar.querySelectorAll('svg')]
        .filter((e) => { const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return b.width >= 12 && b.height >= 12 && b.width <= 48 && cs.visibility !== 'hidden' && cs.display !== 'none' && e.closest('[hidden]') === null; })
        .map((e) => {
          const f = getComputedStyle(e.querySelector('path') || e).fill;
          const col = f && f.startsWith('rgb') ? f : getComputedStyle(e).color;
          const btn = e.closest('[aria-label], [title], [id]');
          return { label: btn ? (btn.getAttribute('aria-label') || btn.getAttribute('title') || btn.id) : '?', col, ratio: Math.round(cr(col, bg) * 100) / 100 };
        });
      return { bar: bar.localName, bg, surface, icons };
    }, PLAYER_BAR_SELECTOR);
    expect(r.bg, `player bar surface (${r.bar})`).toBe(r.surface);
    expect(r.icons.length, `player bar controls found: ${JSON.stringify(r.icons)}`).toBeGreaterThan(5);
    expect(r.icons.filter((i) => i.ratio < 3), 'player bar controls below 3:1').toEqual([]);
  });
}

// Now-playing bar look (title red, byline/links damped grey, thumbs near-black) on WHICHEVER bar
// the page renders: the new `ytmusic-miniplayer` or the old `ytmusic-player-bar`. Both are
// asserted so neither can regress; if neither exists the test fails (never a silent skip).
// Computed style of the element that actually paints: the new bar's title text lives in a child
// `span.ytAttributedStringHost`, the thumbs paint via the button colour + svg/path fill.
for (const name of ['player-video', 'player-visualizer']) {
  test(`${name}: now-playing bar title, byline, links and thumbs carry the light-theme colours`, async ({ page }, info) => {
    test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
    test.skip(!!process.env.YTM_LIVE, 'fixture-only: needs the fixture\'s populated bar (byline links, thumbs); a live cookieless bar has none and the inline audit timing varies');
    const { INTERACTIONS } = await import('../screens.js');
    const ix = INTERACTIONS.find((i) => i.name === name);
    await page.goto(BASE + ix.path, { waitUntil: 'commit' });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20_000 });
    await page.waitForSelector(PLAYER_BAR_SELECTOR, { state: 'attached', timeout: 20_000 })
      .catch((e) => { throw new Error(`no player bar (${PLAYER_BAR_DESC}): ${e.message.split('\n')[0]}`); });
    await ix.open(page);
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => {
      const mini = document.querySelector('ytmusic-miniplayer');
      const bar = mini || document.querySelector('ytmusic-player-bar');
      const kind = mini ? 'ytmusic-miniplayer' : 'ytmusic-player-bar';
      const bg = getComputedStyle(bar).backgroundColor;
      const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const L = (s) => { const [r, g, b] = s.match(/[\d.]+/g).map(Number); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
      const cr = (a, b) => { const x = L(a), y = L(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };
      const txt = (el) => { const c = getComputedStyle(el).color; return { color: c, ratio: cr(c, bg) }; };
      const all = (sel) => [...bar.querySelectorAll(sel)];
      const sels = mini
        ? { title: '.ytmusicTrackInfoTitle', titleText: '.ytmusicTrackInfoTitle .ytAttributedStringHost', byline: '.ytmusicTrackInfoByline', links: '.ytmusicTrackInfoByline a', thumbs: 'like-button-view-model, dislike-button-view-model' }
        : { title: '.content-info-wrapper .title', titleText: null, byline: 'yt-formatted-string.byline', links: 'yt-formatted-string.byline a', thumbs: 'ytmusic-like-button-renderer' };
      const thumbs = all(sels.thumbs).flatMap((host) => {
        // The glyph is painted by the svg path's `fill` (the button's own `color` is YT's text token
        // and does not paint it), so that is the value asserted on both bars.
        return [...host.querySelectorAll('svg path')].map((e) => ({ host: host.localName, el: e.localName, color: getComputedStyle(e).fill }));
      });
      return {
        kind, bg,
        title: all(sels.title).map(txt),
        titleText: sels.titleText ? all(sels.titleText).map(txt) : [],
        byline: all(sels.byline).map(txt),
        links: all(sels.links).map(txt),
        thumbs,
        thumbHosts: [...new Set(thumbs.map((t) => t.host))],
      };
    });
    const note = JSON.stringify(r);
    const RED = 'rgb(183, 0, 36)', GREY = 'rgb(82, 82, 82)', INK = 'rgb(20, 20, 20)';
    expect(r.title.length, `${r.kind}: title found ${note}`).toBeGreaterThan(0);
    expect(r.byline.length, `${r.kind}: byline found ${note}`).toBeGreaterThan(0);
    expect(r.links.length, `${r.kind}: at least one byline link ${note}`).toBeGreaterThan(0);
    expect(r.thumbs.length, `${r.kind}: thumbs found ${note}`).toBeGreaterThan(0);
    if (r.kind === 'ytmusic-miniplayer') {
      expect(r.titleText.length, `title text span found ${note}`).toBeGreaterThan(0);
      expect(r.thumbHosts.sort(), `both like and dislike present ${note}`).toEqual(['dislike-button-view-model', 'like-button-view-model']);
    }
    // Title colour. The title uses Bar Red Ink #b70024, tuned for the #dedede bar: 5.1:1, so the
    // inline contrast audit leaves it alone and the PAINTED text is exactly the designed colour on
    // both bars. (Red Ink #cc0029 was 4.34:1 there; the audit rewrote it to a 7:1 maroon,
    // rgb(145, 0, 29).) On the new bar the container is asserted too, which proves the rule beats
    // the engine's black inversion by specificity.
    if (r.kind === 'ytmusic-miniplayer') for (const t of r.title) expect(t.color, `${r.kind} title container ${note}`).toBe(RED);
    for (const t of (r.titleText.length ? r.titleText : r.title)) expect(t.color, `${r.kind} painted title is Bar Red Ink, not audit-darkened ${note}`).toBe(RED);
    for (const t of [...r.byline, ...r.links]) expect(t.color, `${r.kind} byline/link ${note}`).toBe(GREY);
    for (const t of r.thumbs) expect(t.color, `${r.kind} thumb ${t.host} ${t.el} ${note}`).toBe(INK);
    for (const t of [...(r.titleText.length ? r.titleText : r.title), ...r.byline, ...r.links]) expect(t.ratio, `${r.kind} text contrast ${note}`).toBeGreaterThanOrEqual(4.5);
  });
}

// Artist header (Dec 2026): light mode mirrors dark's emphasis by ROLE, not colour-by-colour.
// Shuffle/Mix are dark's solid white pills; flipped literally they vanished on the light page.
// They take the tonal role (translucent black fill, no outline), Subscribe is the one filled red
// call to action, and titles use the real primary-text token (the scanner once took a sidebar
// drag-and-drop rule's #aaa as the page-wide value, so every title read #555).
test('artist header: tonal Shuffle/Mix, filled red Subscribe, near-black title', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await open(page, 'artist-detail', 'light', 'ytmusic-subscribe-button-renderer button');
  const read = () => page.evaluate(() => {
    const h = document.querySelector('ytmusic-immersive-header-renderer');
    const st = (e) => getComputedStyle(e);
    const pills = [...h.querySelectorAll('button.ytSpecButtonShapeNextFilled.ytSpecButtonShapeNextMono')]
      .map((b) => ({ label: b.getAttribute('aria-label'), bg: st(b).backgroundColor, shadow: st(b).boxShadow,
        border: parseFloat(st(b).borderTopWidth) ? st(b).borderTopColor : 'none' }));
    const sub = h.querySelector('ytmusic-subscribe-button-renderer');
    const btn = sub.querySelector('button');
    return {
      title: st(h.querySelector('.title')).color,
      pills,
      sub: { bg: st(btn).backgroundColor, border: parseFloat(st(btn).borderTopWidth) ? st(btn).borderTopColor : 'none',
        label: st(sub.querySelector('.ytSpecButtonShapeNextButtonTextContent span, .ytSpecButtonShapeNextButtonTextContent')).color,
        shapeShadow: st(sub.querySelector('yt-button-shape')).boxShadow },
    };
  });
  const got = await read();
  const [r, g, b] = got.title.match(/\d+/g).map(Number);
  expect(Math.max(r, g, b), `title ${got.title} should be near-black`).toBeLessThan(40);
  expect(got.pills.map((p) => p.label)).toEqual(['Shuffle', 'Mix']);
  for (const p of got.pills) {
    expect(p.bg, `${p.label} fill`).toBe('rgba(0, 0, 0, 0.08)');
    expect(p.shadow, `${p.label} ring`).toBe('none');
    expect(p.border === 'none' || p.border === 'rgba(0, 0, 0, 0)', `${p.label} border ${p.border}`).toBe(true);
  }
  expect(got.sub.bg).toBe('rgb(204, 0, 41)');
  expect(got.sub.label).toBe('rgb(255, 255, 255)');
  expect(got.sub.border === 'none' || got.sub.border === 'rgba(0, 0, 0, 0)', `subscribe border ${got.sub.border}`).toBe(true);
  expect(got.sub.shapeShadow, 'no second, square outline on the wrapper').toBe('none');

  // Subscribed state: not in the fixture, so set YT's attribute synthetically. It steps down to tonal.
  await page.evaluate(() => document.querySelector('ytmusic-immersive-header-renderer ytmusic-subscribe-button-renderer').setAttribute('is-subscribed', ''));
  const subbed = (await read()).sub;
  expect(subbed.bg).toBe('rgba(0, 0, 0, 0.08)');
  expect(subbed.label).toBe('rgb(82, 82, 82)');
});

// Tonal buttons (New playlist, the player bar's play/pause, mute, ⋮): dark draws them as a white
// lift with no outline. Light mirrors that — a translucent black fill, still no outline ring.
test('tonal buttons are a ring-free translucent fill', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await open(page, 'artist-detail', 'light', 'button.ytSpecButtonShapeNextTonal');
  const tonal = await page.evaluate(() => [...document.querySelectorAll('button.ytSpecButtonShapeNextTonal')]
    .filter((b) => b.getBoundingClientRect().width > 0 && !b.closest('ytmusic-av-toggle, #milkviz-canvas-host'))
    .map((b) => ({ label: b.getAttribute('aria-label') || b.textContent.trim(), bg: getComputedStyle(b).backgroundColor, shadow: getComputedStyle(b).boxShadow })));
  expect(tonal.length, 'visible tonal buttons').toBeGreaterThan(2);
  const wrong = tonal.filter((t) => t.bg !== 'rgba(0, 0, 0, 0.08)' || t.shadow !== 'none');
  expect(wrong, 'tonal buttons with a different fill or a ring').toEqual([]);
});

// Responsiveness (Dec 2026): the full stylesheet scan (~13k rules, ~100ms) used to run on every
// tick through a page change's mutation burst — 28-47 scans over 6 clicks — though the CSS had
// not changed. The scan now waits for a CSS fingerprint change. A page change that reuses loaded
// CSS should trigger almost no scans, and the deferred audits must still run once it lands.
test('SPA navigation does not rescan unchanged CSS, and still audits the new page', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'audits only run in light');
  await open(page, 'home', 'light', 'ytmusic-guide-entry-renderer');
  await page.waitForTimeout(3000);
  const before = await page.evaluate(() => window.__ytmReport());
  for (const label of ['Explore', 'Home', 'Explore', 'Home']) {
    await page.locator('ytmusic-guide-entry-renderer', { hasText: label }).first().click();
    await page.waitForTimeout(2500);
  }
  const after = await page.evaluate(() => window.__ytmReport());
  // Scans fire only when CSS is added or swapped; returning to already-visited pages adds little.
  // Before the fix this was one scan per tick (~25+ for these four clicks).
  expect(after.scans - before.scans, 'stylesheet scans across 4 page changes').toBeLessThan(10);
  expect(after.auditRuns, 'audits still run after page changes').toBeGreaterThan(before.auditRuns);
  expect(after.coverage, 'contrast coverage after navigating').toBeGreaterThan(0.9);
});

// Collapsed search (Dec 2026). Below ~936px YT shows search as a bare icon (`[is-mobile-view]`)
// until it is opened. Light used to paint the expanded pill's grey fill onto that icon (a grey
// square), and auditSurfaces() stamped an inline hairline on the wide pill that survived a resize
// down to the icon. Load WIDE first, then shrink, so a leftover stamp would show.
test('collapsed search icon is bare; the expanded pill keeps its fill', async ({ page }, info) => {
  test.skip(info.project.name !== 'light', 'the engine is inert in dark — nothing to gate');
  await open(page, 'home', 'light', 'ytmusic-search-box .search-box');
  const box = () => page.evaluate(() => {
    const sb = document.querySelector('ytmusic-search-box');
    const s = getComputedStyle(sb.querySelector('.search-box'));
    return { mobile: sb.hasAttribute('is-mobile-view'), opened: sb.hasAttribute('opened'), bg: s.backgroundColor, border: s.borderTopWidth + ' ' + s.borderTopColor };
  });
  const wide = await box();
  expect(wide.mobile, 'search is expanded at 1280px').toBe(false);
  expect(wide.bg, 'expanded pill fill').toBe('rgb(233, 233, 233)');
  await page.setViewportSize({ width: 760, height: 800 });
  await page.waitForFunction(() => document.querySelector('ytmusic-search-box').hasAttribute('is-mobile-view'), null, { timeout: 10_000 });
  await page.waitForTimeout(2500);   // let a few audit ticks run at the narrow width
  const narrow = await box();
  expect(narrow.bg, 'collapsed icon has no fill').toBe('rgba(0, 0, 0, 0)');
  expect(narrow.border, 'collapsed icon has no hairline').toMatch(/^0px |rgba\(0, 0, 0, 0\)$/);
  await page.locator('ytmusic-search-box').click();
  await page.waitForFunction(() => document.querySelector('ytmusic-search-box').hasAttribute('opened'), null, { timeout: 10_000 });
  expect((await box()).bg, 'opened (narrow) pill gets its fill back').toBe('rgb(233, 233, 233)');
  // A query keeps the field expanded after the suggestions close ([has-query] without [opened]);
  // YT's own CSS treats that as expanded too, so the fill must stay.
  await page.keyboard.type('nova', { delay: 30 });
  await page.mouse.click(5, 400);   // blur: closes the suggestions, keeps the query
  await page.waitForFunction(() => { const sb = document.querySelector('ytmusic-search-box'); return sb.hasAttribute('has-query') && !sb.hasAttribute('opened'); }, null, { timeout: 10_000 });
  expect((await box()).bg, 'narrow field holding a query keeps its fill').toBe('rgb(233, 233, 233)');
});

// Player-bar tonal buttons use YT's "Overlay" variant, whose glyph carries a 1px black
// drop-shadow meant for white icons over art. On light it made the black mute / ⋮ / play glyphs
// read double-bold (too small a change for the 0.03 screenshot gate).
test('player-bar tonal glyphs carry no dark halo in light', async ({ page }, info) => {
  test.skip(!!LIVE_PLAYER_SKIP, LIVE_PLAYER_SKIP);
  await gotoPlayer(page, BASE);
  const icons = await page.evaluate((sel) => [...document.querySelectorAll(sel)].flatMap((bar) =>
    [...bar.querySelectorAll('.ytSpecButtonShapeNextTonal .ytSpecButtonShapeNextIcon')].map((i) => ({
      label: i.closest('button').getAttribute('aria-label'), filter: getComputedStyle(i).filter }))), PLAYER_BAR_SELECTOR);
  expect(icons.length, `tonal icon buttons in ${PLAYER_BAR_DESC}`).toBeGreaterThan(1);
  if (info.project.name === 'light') {
    expect(icons.filter((i) => i.filter !== 'none'), 'glyphs still haloed').toEqual([]);
  } else {
    // Dark is YT's own look: the halo stays (proves the fix is light-scoped).
    expect(icons.some((i) => i.filter.includes('drop-shadow')), 'dark keeps YT\'s halo').toBe(true);
  }
});

// Volume popup (opens on hover). Its track and thumb live on ::-webkit-slider-* pseudo-elements
// the scanner can't re-theme, so light showed a white thumb on a white track. Computed style on
// those pseudos isn't readable, so sample pixels: the thumb (top of a 100% slider) must be dark
// on light, and the popup must sit on the menu surface.
test('volume popup reads in light: dark thumb and track on the menu surface', async ({ page }, info) => {
  test.skip(!!LIVE_PLAYER_SKIP, LIVE_PLAYER_SKIP);
  test.skip(info.project.name !== 'light', 'dark is YT\'s own popup');
  await gotoPlayer(page, BASE);
  const wrap = page.locator('ytmusic-miniplayer .ytMusicMiniPlayerVolumeWrapper').first();
  test.skip(!(await wrap.count()), 'this bar has no hover volume popup');
  await wrap.hover();
  const popup = page.locator('ytmusic-miniplayer .ytMusicMiniPlayerVolumePopup').first();
  await popup.waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(400);
  expect(await popup.evaluate((p) => getComputedStyle(p).backgroundColor), 'popup surface').toBe('rgb(250, 250, 250)');
  // Pin the slider to 50% so the thumb sits mid-track. The filled track runs below it (the slider
  // is vertical, filled from the bottom) and the unfilled track runs above. Sample each one on its own.
  await page.locator('ytmusic-miniplayer .ytMusicMiniPlayerVolumePopup input#slider').evaluate((el) => {
    el.value = 50; el.style.setProperty('--yt-slider-shape-gradient-percent', '50%');
  });
  await page.waitForTimeout(200);
  const geo = await page.locator('ytmusic-miniplayer .ytMusicMiniPlayerVolumePopup input#slider').evaluate((el) => {
    const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, top: r.top, bottom: r.bottom };
  });
  const b = await popup.boundingBox();
  const png = (await page.screenshot({ clip: b })).toString('base64');
  const lum = await page.evaluate(async ({ data, geo, b }) => {
    const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob());
    const sx = img.width / b.width;   // screenshot px per CSS px
    const c = new OffscreenCanvas(img.width, img.height); const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const px = (x, y) => { const d = g.getImageData(Math.round((x - b.x) * sx), Math.round((y - b.y) * sx), 1, 1).data; return (d[0] + d[1] + d[2]) / 3; };
    // Darkest pixel across a small horizontal span, so a 2px line is found despite antialiasing.
    const minAcross = (y) => { let m = 255; for (let dx = -3; dx <= 3; dx += 0.5) m = Math.min(m, px(geo.x + dx, y)); return m; };
    // Thumb: average over a 6x6 box at the middle (a 20px disc), not a single pixel.
    const mid = (geo.top + geo.bottom) / 2; let sum = 0, n = 0;
    for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) { sum += px(geo.x + dx, mid + dy); n++; }
    const span = geo.bottom - geo.top;
    return { thumb: sum / n, filled: minAcross(geo.top + span * 0.82), unfilled: minAcross(geo.top + span * 0.18), surface: px(b.x + 6, b.y + b.height / 2) };
  }, { data: png, geo, b });
  const note = JSON.stringify(lum);
  expect(lum.surface, `popup surface is light ${note}`).toBeGreaterThan(230);
  expect(lum.thumb, `thumb is dark ink ${note}`).toBeLessThan(60);
  expect(lum.filled, `filled track is dark ink ${note}`).toBeLessThan(80);
  expect(lum.unfilled, `unfilled track is visible but lighter than the filled track ${note}`).toBeGreaterThan(lum.filled + 30);
  expect(lum.unfilled, `unfilled track still shows on the surface ${note}`).toBeLessThan(lum.surface - 20);
});

// Album track rows swap the number for a play button on hover. YT colours its glyph INLINE white
// (it's built to sit over a thumbnail), and album rows have no thumbnail, so on light it was a
// white triangle on a near-white row.
test('album row hover play button is dark ink on light', async ({ page }, info) => {
  await open(page, 'album-detail', info.project.name, 'ytmusic-responsive-list-item-renderer[is-album-detail-page]');
  const row = page.locator('ytmusic-responsive-list-item-renderer[is-album-detail-page]').nth(1);
  await row.scrollIntoViewIfNeeded();
  const bb = await row.boundingBox();
  await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
  await page.waitForTimeout(600);
  // The PAINTED path, not a wrapper: an earlier version read the yt-icon wrapper, which was dark
  // while the svg inside stayed white.
  const fill = await row.evaluate((r) => { const p = r.querySelector('ytmusic-play-button-renderer svg path'); return p && getComputedStyle(p).fill; });
  expect(fill, 'play glyph path found').toBeTruthy();
  expect(fill, 'painted play glyph colour').toBe(info.project.name === 'light' ? 'rgb(3, 3, 3)' : 'rgb(255, 255, 255)');
});
