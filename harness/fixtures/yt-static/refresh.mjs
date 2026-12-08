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
import { CSS_ARMS, armOfHtml } from '../fixture.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const here = (f) => new URL(`./${f}`, import.meta.url);
const known = JSON.parse(fs.readFileSync(here('known-arms.json')));

// Experiments seen (2026-12-07) to flip the page into a layout the baselines don't show
// (no document scrollbar, wider content, different header/description layout). Captured
// shells must not carry them. Extend this list if the gate shows a new layout variant.
const AVOID_EXPERIMENTS = ['52231202', '52298201', '52391037'];

async function get(url) {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      if (r.status === 200) return await r.text();
      last = r.status;
    } catch (e) { last = e.name; }
  }
  throw new Error(`refresh: no 200 from ${url} (last: ${last})`);
}

const expIds = (html) => (html.match(/serializedExperimentIds":"([0-9,]*)/) || [])[1]?.split(',') || [];
const cssUrl = (html) => (html.match(/https:\/\/music\.youtube\.com\/s\/_\/ytmusicweb\/_\/ss\/[^"']+/) || [])[0];

// Scrub the shell down to what the SPA needs to boot. Nothing account- or machine-specific
// may be committed: the request's IP (remoteHost), visitor identifiers, and the XSRF token
// are blanked, and the server-rendered initial data (YT's logged-out home + guide, ~550KB,
// which fixture mode discards anyway) is dropped.
function scrub(html) {
  const out = html
    .replace(/try \{const initialData = \[\];[\s\S]*?ytcfg\.set\(\{'YTMUSIC_INITIAL_DATA': initialData\}\);\} catch \(e\) \{\}/,
      "try {const initialData = [];ytcfg.set({'YTMUSIC_INITIAL_DATA': initialData});} catch (e) {}")
    .replace(/"remoteHost":"[^"]*"/g, '"remoteHost":""')
    .replace(/"(VISITOR_DATA|visitorData|DATASYNC_ID|XSRF_TOKEN)":"[^"]*"/g, '"$1":""')
    .replace(/\\x22(visitorData|remoteHost)\\x22:\\x22[^\\]*\\x22/g, '\\x22$1\\x22:\\x22\\x22');
  // Hard check: no IPv4/IPv6 address may survive.
  const ip = out.match(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/)
    || out.match(/(?<![0-9a-f:])[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){7}(?![0-9a-f:])/i);
  if (ip) throw new Error(`refresh: scrubbed shell still contains an address-like string at offset ${ip.index}`);
  if (out.includes('initialData.push')) throw new Error('refresh: initial data not stripped');
  return out;
}

const arms = process.argv[2] ? [process.argv[2]] : Object.keys(CSS_ARMS);
for (const arm of arms) {
  const base = known.builds.find((b) => b.arm === arm && b.vendored);
  let html;
  for (let i = 0; i < 60 && !html; i++) {
    const h = await get('https://music.youtube.com/');
    const am = cssUrl(h)?.match(/\/am=([^/]+)/)?.[1];
    if (armOfHtml(h) === arm && am === base.am && !expIds(h).some((id) => AVOID_EXPERIMENTS.includes(id))) html = h;
  }
  if (!html) throw new Error(`refresh: no clean '${arm}' load with am=${base.am} in 60 tries — update known-arms.json`);
  const css = cssUrl(html);
  fs.writeFileSync(here(`shell-${arm}.html`), scrub(html));
  fs.writeFileSync(here(CSS_ARMS[arm].css), await get(css));
  console.log(`${arm}: shell + ${CSS_ARMS[arm].css} <- ${css}`);
  const player = html.match(/\/s\/player\/[0-9a-f]+\/www-player\.css/)?.[0];
  if (player) {
    fs.writeFileSync(here('www-player.css'), await get(`https://music.youtube.com${player}`));
    console.log(`player: www-player.css <- ${player}`);
  }
}
