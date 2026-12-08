// Re-capture the vendored YouTube statics that fixture mode serves in place of live ones:
//   shell-<arm>.html      the SPA document (scrubbed), one per CSS arm
//   ytmusic-<arm>.css     the main CSS bundle the shell links to
//   www-player.css        the player stylesheet
//
//   node fixtures/yt-static/refresh.mjs            # both arms
//   node fixtures/yt-static/refresh.mjs hashed     # one arm
//
// For each arm it makes cold, cookieless loads of music.youtube.com until it gets one that
// (a) is in that arm, (b) links the arm's base CSS build (the `am=` in known-arms.json, i.e.
// the 36px-button build), and (c) carries none of AVOID_EXPERIMENTS. Then it scrubs the
// shell and downloads the CSS it links to. Review `git diff --stat`, run the gate on both
// arms, and eyeball any screenshot diffs before re-baselining (see README.md).
import fs from 'fs';
import { CSS_ARMS, armOfHtml, experimentIds } from '../fixture.mjs';
import { scrub } from './scrub.mjs';   // also refuses to return a shell with tokens left

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const here = (f) => new URL(`./${f}`, import.meta.url);
const known = JSON.parse(fs.readFileSync(here('known-arms.json')));

// Experiments seen (2026-12-07) to flip the page into a layout the baselines don't show
// (no document scrollbar, wider content, different header/description layout). Captured
// shells must not carry them. Extend this list if the gate shows a new layout variant.
const AVOID_EXPERIMENTS = ['52231202', '52298201', '52391037'];

async function get(url, wantType) {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      const type = r.headers.get('content-type') || '';
      if (r.status === 200 && (!wantType || type.startsWith(wantType))) return await r.text();
      last = `${r.status} ${type}`;
    } catch (e) { last = e.name; }
  }
  throw new Error(`refresh: no 200${wantType ? ` ${wantType}` : ''} from ${url} (last: ${last})`);
}

// A stylesheet that is really a challenge/error page must never be vendored.
function validateCss(name, css, { minBytes, selector }) {
  if (css.length < minBytes) throw new Error(`refresh: ${name} is only ${css.length} bytes (expected >= ${minBytes})`);
  if (!css.includes(selector)) throw new Error(`refresh: ${name} lacks the expected selector ${selector}`);
  if (/<html|<!doctype/i.test(css.slice(0, 2000))) throw new Error(`refresh: ${name} looks like an HTML page`);
}
// Write every file of one arm, or none: stage to temp files, then rename (atomic per file,
// and nothing is renamed until all downloads and checks have passed).
function writeAll(files) {
  const staged = Object.entries(files).map(([name, body]) => {
    const tmp = here(`.${name}.tmp`);
    fs.writeFileSync(tmp, body);
    return [tmp, here(name)];
  });
  for (const [tmp, dest] of staged) fs.renameSync(tmp, dest);
}
const cssUrl = (html) => (html.match(/https:\/\/music\.youtube\.com\/s\/_\/ytmusicweb\/_\/ss\/[^"']+/) || [])[0];

const arms = process.argv[2] ? [process.argv[2]] : Object.keys(CSS_ARMS);
for (const arm of arms) {
  const base = known.builds.find((b) => b.arm === arm && b.vendored);
  let html;
  for (let i = 0; i < 60 && !html; i++) {
    const h = await get('https://music.youtube.com/');
    const am = cssUrl(h)?.match(/\/am=([^/]+)/)?.[1];
    if (armOfHtml(h) === arm && am === base.am && !experimentIds(h).some((id) => AVOID_EXPERIMENTS.includes(id))) html = h;
  }
  if (!html) throw new Error(`refresh: no clean '${arm}' load with am=${base.am} in 60 tries — update known-arms.json`);
  // Download and check everything BEFORE writing anything, so a failed CSS fetch can't leave
  // a new shell next to the old stylesheet.
  const css = cssUrl(html);
  const files = { [`shell-${arm}.html`]: scrub(html) };   // scrub() throws if tokens remain
  files[CSS_ARMS[arm].css] = await get(css, 'text/css');
  validateCss(CSS_ARMS[arm].css, files[CSS_ARMS[arm].css], { minBytes: 500_000, selector: 'ytmusic-' });
  const player = html.match(/\/s\/player\/[0-9a-f]+\/www-player\.css/)?.[0];
  if (player) {
    files['www-player.css'] = await get(`https://music.youtube.com${player}`, 'text/css');
    validateCss('www-player.css', files['www-player.css'], { minBytes: 100_000, selector: '.ytp-' });
  }
  writeAll(files);
  console.log(`${arm}: ${Object.keys(files).join(' + ')} <- ${css}${player ? ` + ${player}` : ''}`);
}
