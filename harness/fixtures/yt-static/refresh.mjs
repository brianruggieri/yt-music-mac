// Re-capture the vendored YouTube statics that fixture mode serves in place of live ones:
//   shell-<arm>.html      the SPA document (scrubbed), one per CSS arm
//   ytmusic-<arm>.css     the main CSS bundle the shell links to
//   www-player.css        the player stylesheet
//
//   node fixtures/yt-static/refresh.mjs                     # both arms, cookieless
//   node fixtures/yt-static/refresh.mjs hashed              # one arm, cookieless
//   ... --dry-run    fetch, scrub and render-check, publish nothing
//   ... --from-raw=<file>   use an already captured raw document (e.g. a signed-in one kept in
//                           fixtures/capture/) as the only candidate: no document fetch, only
//                           the CSS downloads
//   YTM_AUTH=auth.json node fixtures/yt-static/refresh.mjs literal   # signed-in document (opt-in)
//
// For each arm it fetches the music.youtube.com document until it gets one that
// (a) is in that arm, (b) links the arm's base CSS build (the `am=` in known-arms.json, i.e.
// the 36px-button build), (c) carries none of AVOID_EXPERIMENTS and (d) carries
// MINIPLAYER_EXPERIMENT, the flag that boots the new bottom bar (<ytmusic-miniplayer>
// instead of <ytmusic-player-bar>). Then it scrubs the shell, downloads the CSS it links to,
// and RENDER-CHECKS the candidate (render-check.mjs serves it from memory) before it writes
// anything. If the candidate does not render the miniplayer nothing is published and the next
// fetch is tried.
//
// Cookieless (default): the document is requested with no cookies. Hit rate for the miniplayer
// was ~10% (hashed) and 0 of 15 (literal) on 2026-12-13, so expect to exhaust the budget on
// some runs; it then fails for that arm, it never falls back to an old-bar shell.
// Signed-in (YTM_AUTH=<Playwright storage-state file>, opt-in, one explicit arm required): the
// DOCUMENT request carries that session's youtube.com cookies (nothing else does: CSS downloads
// stay cookieless). The raw response goes only to fixtures/capture/ (gitignored); what is
// vendored is the scrubbed copy, and scrub() REFUSES a shell that still holds identity or
// session material. Budget in this mode: SIGNED_IN_MAX_FETCHES documents.
//
// Request budget: every real network request (shell or CSS, retries included) is counted and
// paced PAUSE_MS apart. A run of consecutive 302s (a throttle/consent redirect) stops that arm
// early and prints the Location header. One arm failing does not stop the other: per-arm
// outcomes are printed and the process exits 1 if any arm failed.
// Review `git diff --stat`, run the gate on both arms, and eyeball any screenshot diffs
// before re-baselining (see README.md).
import fs from 'fs';
import { CSS_ARMS, armOfHtml, experimentIds } from '../fixture.mjs';
import { scrub } from './scrub.mjs';   // scrub() refuses to return a shell with tokens left (assertScrubbed)
import { renderBar } from './render-check.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const here = (f) => new URL(`./${f}`, import.meta.url);
const known = JSON.parse(fs.readFileSync(here('known-arms.json')));

// Experiments seen (2026-12-07) to flip the page into a layout the baselines don't show
// (no document scrollbar, wider content, different header/description layout). Captured
// shells must not carry them. Extend this list if the gate shows a new layout variant.
// 52391037 used to be listed here too; it was removed 2026-12-13 because it is the flag
// that boots the new miniplayer bar (in 5/5 miniplayer loads, 0/18 old-bar loads), so a
// shell without it renders the old bar. The other two stay avoided.
const AVOID_EXPERIMENTS = ['52231202', '52298201'];
const MINIPLAYER_EXPERIMENT = '52391037';
const MAX_FETCHES = 80;            // cookieless document fetches per arm
const SIGNED_IN_MAX_FETCHES = 3;   // signed-in document fetches per arm
const MAX_CSS_REQUESTS = 6;        // stylesheet requests per arm (2 files, a few retries)
const MAX_RENDERS = 3;             // candidates render-checked per arm
const MAX_302_RUN = 3;             // consecutive 302s before giving up
const PAUSE_MS = 1000;
const STAMP = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const DRY = process.argv.includes('--dry-run');   // do everything except publish
const FROM_RAW = process.argv.find((a) => a.startsWith('--from-raw='))?.slice(11);
const RAW_DIR = new URL('../capture/', import.meta.url);

// ---- paced, counted requests --------------------------------------------------------------
let lastRequestAt = 0;
const totals = { requests: 0 };
async function paced(url, headers) {
  const wait = lastRequestAt + PAUSE_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
  totals.requests++;
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, ...headers }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    return { status: r.status, type: r.headers.get('content-type') || '', location: r.headers.get('location'), text: r.status === 200 ? await r.text() : '' };
  } catch (e) { return { status: 0, type: '', location: null, text: '', error: e.name }; }
}

// Cookie header from a Playwright storage-state file: youtube.com cookies only, unexpired.
function cookieHeader(file) {
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const now = Date.now() / 1000;
  const jar = (state.cookies || []).filter((c) => /(^|\.)youtube\.com$/.test(c.domain.replace(/^\./, '')) && (c.expires === -1 || c.expires > now));
  if (!jar.length) throw new Error(`refresh: ${file} holds no unexpired youtube.com cookies`);
  return jar.map((c) => `${c.name}=${c.value}`).join('; ');
}

// A stylesheet that is really a challenge/error page must never be vendored.
function validateCss(name, css, { minBytes, selector }) {
  if (css.length < minBytes) throw new Error(`refresh: ${name} is only ${css.length} bytes (expected >= ${minBytes})`);
  if (!css.includes(selector)) throw new Error(`refresh: ${name} lacks the expected selector ${selector}`);
  if (/<html|<!doctype/i.test(css.slice(0, 2000))) throw new Error(`refresh: ${name} looks like an HTML page`);
}
async function getCss(url, budget) {
  let last;
  while (budget.css < MAX_CSS_REQUESTS) {
    budget.css++;
    const r = await paced(url, {});
    if (r.status === 200 && r.type.startsWith('text/css')) return r.text;
    last = `${r.status || r.error} ${r.type}`;
  }
  throw new Error(`refresh: no 200 text/css from ${url} within ${MAX_CSS_REQUESTS} requests (last: ${last})`);
}
// Write every file of one arm, or none: stage to temp files, then rename (atomic per file,
// and nothing is renamed until all downloads, checks and the render check have passed).
function writeAll(files) {
  const staged = Object.entries(files).map(([name, body]) => {
    const tmp = here(`.${name}.tmp`);
    fs.writeFileSync(tmp, body);
    return [tmp, here(name)];
  });
  for (const [tmp, dest] of staged) fs.renameSync(tmp, dest);
}
const cssUrl = (html) => (html.match(/https:\/\/music\.youtube\.com\/s\/_\/ytmusicweb\/_\/ss\/[^"']+/) || [])[0];

async function refreshArm(arm, { cookie }) {
  const base = known.builds.find((b) => b.arm === arm && b.vendored);
  const maxFetches = cookie ? SIGNED_IN_MAX_FETCHES : MAX_FETCHES;
  const seen = { loads: 0, arm: 0, baseAm: 0, miniplayerFlag: 0, candidates: 0, redirects: 0, failures: 0 };
  const budget = { css: 0 };
  let run302 = 0, renders = 0, renderFail = '';
  for (let i = 0; i < (FROM_RAW ? 1 : maxFetches); i++) {
    const r = FROM_RAW
      ? { status: 200, type: 'text/html', text: fs.readFileSync(FROM_RAW, 'utf8') }
      : await paced('https://music.youtube.com/', cookie ? { cookie } : {});
    seen.loads++;
    if (r.status === 302) {
      seen.redirects++;
      if (++run302 >= MAX_302_RUN) throw new Error(`refresh: ${run302} consecutive 302s, stopping (Location: ${r.location}). ${JSON.stringify(seen)}`);
      continue;
    }
    run302 = 0;
    if (r.status !== 200 || !r.type.startsWith('text/html')) { seen.failures++; continue; }
    const h = r.text;
    if (cookie && !FROM_RAW) fs.writeFileSync(new URL(`shell-signed-in-${arm}-${STAMP}-${i + 1}.html`, RAW_DIR), h);   // raw signed-in body: gitignored capture/ only
    const ids = experimentIds(h);
    const am = cssUrl(h)?.match(/\/am=([^/]+)/)?.[1];
    if (armOfHtml(h) !== arm) continue;
    seen.arm++;
    if (am !== base.am) continue;
    seen.baseAm++;
    if (ids.includes(MINIPLAYER_EXPERIMENT)) seen.miniplayerFlag++;
    if (!ids.includes(MINIPLAYER_EXPERIMENT) || ids.some((id) => AVOID_EXPERIMENTS.includes(id))) continue;
    seen.candidates++;
    if (renders >= MAX_RENDERS) break;
    // Download and check everything BEFORE writing anything, so a failed CSS fetch can't leave
    // a new shell next to the old stylesheet.
    const css = cssUrl(h);
    const files = { [`shell-${arm}.html`]: scrub(h) };   // scrub() throws if identity/session material remains
    files[CSS_ARMS[arm].css] = await getCss(css, budget);
    validateCss(CSS_ARMS[arm].css, files[CSS_ARMS[arm].css], { minBytes: 500_000, selector: 'ytmusic-' });
    const player = h.match(/\/s\/player\/[0-9a-f]+\/www-player\.css/)?.[0];
    if (player) {
      files['www-player.css'] = await getCss(`https://music.youtube.com${player}`, budget);
      validateCss('www-player.css', files['www-player.css'], { minBytes: 100_000, selector: '.ytp-' });
    }
    // Render-check the CANDIDATE (served from memory) before publishing anything.
    renders++;
    const bar = await renderBar(arm, { shell: files[`shell-${arm}.html`], css: files[CSS_ARMS[arm].css], player: files['www-player.css'] });
    if (!bar.miniplayer) { renderFail = JSON.stringify(bar); console.error(`${arm}: candidate ${i + 1} renders no <ytmusic-miniplayer> (${renderFail}); nothing published`); continue; }
    if (DRY) { fs.writeFileSync(new URL(`candidate-${arm}.html`, RAW_DIR), files[`shell-${arm}.html`]); return `DRY RUN, nothing published (scrubbed candidate in capture/candidate-${arm}.html); render check ok ${JSON.stringify(bar)}; ${JSON.stringify(seen)}`; }
    writeAll(files);
    return `${Object.keys(files).join(' + ')} <- ${css}${player ? ` + ${player}` : ''}; render check ok ${JSON.stringify(bar)}; ${JSON.stringify(seen)}`;
  }
  throw new Error(`refresh: no usable '${arm}' load with am=${base.am} and experiment ${MINIPLAYER_EXPERIMENT} that renders the miniplayer in ${seen.loads} fetches (${JSON.stringify(seen)}${renderFail ? `, last render ${renderFail}` : ''}). Nothing published; not vendoring an old-bar or edited shell.`);
}

const argArms = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const auth = process.env.YTM_AUTH;
for (const a of argArms) if (!CSS_ARMS[a]) { console.error(`usage: [YTM_AUTH=state.json] refresh.mjs [${Object.keys(CSS_ARMS).join('|')}]...`); process.exit(2); }
if ((auth || FROM_RAW) && argArms.length !== 1) { console.error('refresh: signed-in / --from-raw mode needs exactly one explicit arm'); process.exit(2); }
const cookie = auth ? cookieHeader(auth) : null;
const arms = argArms.length ? argArms : Object.keys(CSS_ARMS);
fs.mkdirSync(RAW_DIR, { recursive: true });
const outcomes = [];
for (const arm of arms) {
  try { outcomes.push([arm, true, await refreshArm(arm, { cookie })]); }
  catch (e) { outcomes.push([arm, false, e.message]); }
}
for (const [arm, ok, msg] of outcomes) console.log(`${ok ? 'OK  ' : 'FAIL'} ${arm}${cookie ? ' (signed-in)' : ''}: ${msg}`);
console.log(`network requests this run: ${totals.requests}`);
process.exit(outcomes.every(([, ok]) => ok) ? 0 : 1);
