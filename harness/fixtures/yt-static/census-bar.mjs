// Rendered bar census: which bottom bar does music.youtube.com render (ytmusic-miniplayer vs
// ytmusic-player-bar)? Usage: node fixtures/yt-static/census-bar.mjs [N=20]
// env: YTM_AUTH=auth.json  signed-in cohort (storageState); otherwise fresh cookieless contexts
//      CENSUS_RUN=dev|census|verify  run label written to the raw file (default dev)
//      CENSUS_RAW=path  raw JSONL (default fixtures/capture/census-bar.jsonl, gitignored)
//      miniplayer loads also store `skel` in the raw line: tag/id/class tree + attribute NAMES only
//      CENSUS_DEBUG=1  print extra player/title diagnostics
//      CENSUS_URLS=1  print the path-only script/stylesheet URLs of each load (dev aid)
// No personal data is recorded: no text, no URLs with query data, no track/user values.
import { webkit } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { armOfHtml, experimentIds } from '../fixture.mjs';

const N = Number(process.argv[2] || 20);
const auth = process.env.YTM_AUTH;
const cohort = auth ? 'signed-in' : 'cookieless';
const run = process.env.CENSUS_RUN || 'dev';
const rawPath = process.env.CENSUS_RAW || 'fixtures/capture/census-bar.jsonl';
const timeout = 25000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Selectors measured on every miniplayer load (counts only). `titleNode` defines barPopulated.
const SELECTORS = process.env.CENSUS_SELECTORS ? JSON.parse(process.env.CENSUS_SELECTORS) : {
  titleNode: 'ytmusic-miniplayer .ytmusicTrackInfoTitle',
  byline: 'ytmusic-miniplayer .ytmusicTrackInfoByline',
  bylineLinks: 'ytmusic-miniplayer .ytmusicTrackInfoByline a',
  bylineItem: 'ytmusic-miniplayer .ytmusicTrackInfoBylineItem',
  likeButton: 'ytmusic-miniplayer like-button-view-model button',
  dislikeButton: 'ytmusic-miniplayer dislike-button-view-model button',
  likeIcon: 'ytmusic-miniplayer like-button-view-model .ytSpecIconShapeHost',
  dislikeIcon: 'ytmusic-miniplayer dislike-button-view-model .ytSpecIconShapeHost',
  playPause: 'ytmusic-miniplayer .ytmusicPlayerControlsPlayPauseButton button',
  previous: 'ytmusic-miniplayer .ytmusicPlayerControlsPreviousButton button',
  next: 'ytmusic-miniplayer .ytmusicPlayerControlsNextButton button',
  chromeRoot: 'ytmusic-miniplayer',
  controls: 'ytmusic-miniplayer ytmusic-wiz-player-controls',
};

const barOf = (page) => page.evaluate(() => {
  const a = !!document.querySelector('ytmusic-miniplayer'), b = !!document.querySelector('ytmusic-player-bar');
  return a && b ? 'both' : a ? 'miniplayer' : b ? 'player-bar' : 'none';
});
const mediaTimes = (page) => page.evaluate(() => [...document.querySelectorAll('video,audio')].map((m) => ({ t: m.currentTime, paused: m.paused })));

const browser = await webkit.launch();
const result = [];
for (let i = 0; i < N; i++) {
  const row = { run, cohort, ts: new Date().toISOString(), n: i + 1, bar: 'none', barAtBoot: 'none', signedIn: null,
    playbackStarted: false, barPopulated: false, cssArm: 'unknown', jsRs: null, jsToken: null, cssRs: null, cssAm: null, expIds: [], selCounts: null, ok: false };
  let context, page;
  try {
    context = await browser.newContext(auth ? { storageState: auth } : {});
    page = await context.newPage();
    await page.goto('https://music.youtube.com', { waitUntil: 'domcontentloaded', timeout });
    await page.waitForSelector('ytmusic-app, ytmusic-app-layout', { timeout });
    await sleep(2500);
    const html = await page.content();
    row.cssArm = armOfHtml(html);
    row.expIds = experimentIds(html);
    const urls = await page.evaluate(() => ({
      js: [...document.scripts].map((s) => s.src).filter(Boolean),
      css: [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href),
    }));
    // Main app bundle = the ytmusicweb /js/ script; stylesheet = the ytmusicweb /ss/ link.
    const jsUrl = urls.js.find((u) => /\/s\/_\/ytmusicweb\/_\/js\//.test(u));
    const cssUrl = urls.css.find((u) => /\/s\/_\/ytmusicweb\/_\/ss\//.test(u));
    const grab = (u, re) => (u && u.match(re)?.[1]) || null;
    row.jsRs = grab(jsUrl, /\/rs=([^/?]+)/);
    row.jsToken = grab(jsUrl, /\/k=([^/?]+)/);
    row.cssRs = grab(cssUrl, /\/rs=([^/?]+)/);
    row.cssAm = grab(cssUrl, /\/am=([^/?]+)/);
    if (process.env.CENSUS_URLS) console.log(JSON.stringify({ js: urls.js.map((u) => u.replace(/^https:\/\/[^/]+/, '').slice(0, 220)), css: urls.css.map((u) => u.replace(/^https:\/\/[^/]+/, '').slice(0, 220)) }));
    row.signedIn = await page.evaluate(() => {
      try { const v = window.ytcfg?.get?.('LOGGED_IN'); if (typeof v === 'boolean') return v; } catch {}
      return !!document.querySelector('ytmusic-settings-button img#img, ytmusic-settings-button yt-img-shadow') && !document.querySelector('a[href*="accounts.google.com/ServiceLogin"], ytmusic-nav-bar a.sign-in-link');
    });
    row.barAtBoot = await barOf(page);
    const clicked = await page.evaluate(() => {
      const sels = ['ytmusic-play-button-renderer', 'ytmusic-two-row-item-renderer', 'ytmusic-player-card', 'button[aria-label*="Play"]'];
      for (const s of sels) {
        const e = [...document.querySelectorAll(s)].find((x) => { const r = x.getBoundingClientRect(); return r.width && r.height; });
        if (e) { e.click(); return s; }
      }
      return null;
    });
    if (!clicked) {
      const v = await page.locator('a[href*="/watch?v="]').first().getAttribute('href').catch(() => null);
      if (v) await page.goto(new URL(v, 'https://music.youtube.com').href, { waitUntil: 'domcontentloaded', timeout });
    }
    await page.waitForFunction(() => !!document.querySelector('ytmusic-miniplayer, ytmusic-player-bar'), null, { timeout }).catch(() => {});
    await sleep(1800);
    // Real playback signal: a media element's currentTime advanced across a 2.5 s window.
    const m1 = await mediaTimes(page).catch(() => []);
    await sleep(2500);
    const m2 = await mediaTimes(page).catch(() => []);
    row.playbackStarted = m2.some((m, k) => m1[k] && m.t > m1[k].t + 0.2) || false;
    if (process.env.CENSUS_DEBUG) console.log(JSON.stringify(await page.evaluate(() => ({
      url: location.pathname, mp: (() => { try { return document.querySelector('#movie_player')?.getPlayerState?.(); } catch { return 'err'; } })(),
      media: [...document.querySelectorAll('video,audio')].map((m) => ({ in: m.closest('ytmusic-player,ytmusic-player-page,#movie_player,ytmusic-player-bar,ytmusic-miniplayer')?.tagName || m.parentElement?.tagName, t: m.currentTime, paused: m.paused })),
      titles: [...document.querySelectorAll('ytmusic-player-bar .title, ytmusic-miniplayer .title')].map((e) => ({ p: e.parentElement.tagName, len: e.textContent.trim().length })),
      barKids: [...(document.querySelector('ytmusic-player-bar, ytmusic-miniplayer')?.querySelectorAll('[class*=title],[class*=Title]') || [])].slice(0, 6).map((e) => e.tagName + '.' + [...e.classList].join('.') + ':' + e.textContent.trim().length),
    }))));
    row.bar = await barOf(page);
    row.ok = row.bar !== 'none';
    {
      const r = await page.evaluate(({ sels, withSkel }) => {
        const out = { counts: {}, populated: false, skel: null };
        for (const [k, s] of Object.entries(sels)) { try { out.counts[k] = document.querySelectorAll(s).length; } catch { out.counts[k] = -1; } }
        const t = document.querySelector(sels.titleNode) || document.querySelector('ytmusic-player-bar .title');
        out.populated = !!t && (t.textContent.trim().length > 0 || (t.getAttribute('title') || '').trim().length > 0); // boolean only; text never leaves the page
        if (withSkel) {
          const walk = (n, d) => {
            let at = n.tagName.toLowerCase();
            if (n.id) at += '#' + n.id;
            if (n.classList?.length) at += '.' + [...n.classList].join('.');
            for (const a of ['aria-label', 'title', 'href', 'src']) if (n.hasAttribute?.(a)) at += ` @${a}`;
            for (const a of ['role', 'aria-pressed', 'aria-hidden', 'aria-disabled', 'hidden', 'disabled', 'icon', 'type', 'slot']) if (n.hasAttribute?.(a)) at += ` @${a}=${n.getAttribute(a)}`;
            const kids = [...n.children].filter((c) => c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE');
            return '  '.repeat(d) + at + '\n' + kids.map((c) => walk(c, d + 1)).join('');
          };
          out.skel = ['ytmusic-miniplayer', 'ytmusic-wiz-player-controls'].map((s) => { const e = document.querySelector(s); return `## ${s}\n` + (e ? walk(e, 0) : '(absent)\n'); }).join('\n');
        }
        return out;
      }, { sels: SELECTORS, withSkel: true });
      row.selCounts = (row.bar === 'miniplayer' || row.bar === 'both') ? r.counts : null;
      row.barPopulated = r.populated;
      if (row.bar === 'miniplayer' || row.bar === 'both') row.skel = r.skel;
    }
  } catch (e) { row.reason = String(e.message).slice(0, 140); }
  finally { await context?.close(); }
  result.push(row);
  fs.mkdirSync(path.dirname(rawPath), { recursive: true });
  fs.appendFileSync(rawPath, JSON.stringify(row) + '\n');
  const { selCounts, expIds, skel, ...brief } = row;
  console.log(JSON.stringify({ ...brief, expIds: expIds.length, arm: row.cssArm }));
  if (i < N - 1) await sleep(1200 + Math.random() * 800);
}
await browser.close();
const counts = Object.fromEntries(['miniplayer', 'player-bar', 'both', 'none'].map((k) => [k, result.filter((x) => x.bar === k).length]));
console.log(JSON.stringify({ summary: counts, ok: result.filter((x) => x.ok).length, signedIn: result.filter((x) => x.signedIn).length, playbackStarted: result.filter((x) => x.playbackStarted).length, barPopulated: result.filter((x) => x.barPopulated).length }));
