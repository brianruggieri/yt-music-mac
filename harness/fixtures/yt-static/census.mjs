// Live CSS-arm census: sample N cold loads of music.youtube.com (no cookies, so each load
// rolls its experiments fresh), record which colour arm and CSS build each one got, and
// compare against known-arms.json. Emits GitHub `::warning` annotations (when run in
// Actions) for: a build signature not in the known list, a load in neither arm, or one arm
// at 100% (experiment ended/graduated -> the other vendored copy is now dead weight, or the
// fixture's arm pin will start failing). Always exits 0: it's a heads-up, not a gate.
//
//   node fixtures/yt-static/census.mjs [samples=20]
import fs from 'fs';
import { armOfHtml } from '../fixture.mjs';

const N = Number(process.argv[2] || 20);

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const known = JSON.parse(fs.readFileSync(new URL('./known-arms.json', import.meta.url)));
const GH = !!process.env.GITHUB_ACTIONS;
const warn = (title, msg) => console.log(GH ? `::warning title=${title}::${msg}` : `WARNING ${title}: ${msg}`);

// No cookie jar, so redirects are NOT followed: YT occasionally answers a cookieless load with
// a cookie-setting redirect that would loop forever. Such a load is just re-rolled.
async function get(url) {
  let last;
  for (let i = 0; i < 5; i++) {
    if (i) await new Promise((res) => setTimeout(res, 1000 * i));
    // YT occasionally stalls a response body mid-stream; the timeout covers the body read too.
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      if (r.status === 200) return await r.text();
      last = `${r.status} ${r.headers.get('location') || ''}`;
    } catch (e) {
      last = e.name;
    }
  }
  throw new Error(`census: no 200 from ${url} in 5 tries (last: ${last})`);
}

// Structural signature of a main bundle: hashed-variable colours or literals, and the
// medium button height (the independent `am=` module bit that flips 36px <-> 40px).
function signature(css) {
  const hashedVars = (css.match(/var\(--t[0-9a-f]{16}/g) || []).length > 100;
  const buttonPx = Number((css.match(/\.ytSpecButtonShapeNextSizeM\{height:(\d+)px/) || [])[1]) || null;
  return { hashedVars, buttonPx };
}

const samples = [];
const sigCache = new Map();
let failed = 0;
for (let i = 0; i < N; i++) {
  // A load YT won't serve (persistent non-200 / stalls) is counted and skipped, never thrown:
  // the census is a heads-up, and a crash would turn the canary job red for a network blip.
  try {
    const html = await get('https://music.youtube.com/');
    const css = (html.match(/https:\/\/music\.youtube\.com\/s\/_\/ytmusicweb\/_\/ss\/[^"']+/) || [])[0] || null;
    const am = css?.match(/\/am=([^/]+)/)?.[1] || null;
    const rs = css?.match(/rs=([^&"']+)/)?.[1] || null;
    const player = html.match(/\/s\/player\/([0-9a-f]+)\//)?.[1] || null;
    if (css && !sigCache.has(css)) sigCache.set(css, signature(await get(css)));
    samples.push({ arm: armOfHtml(html), am, rs, player, ...(css ? sigCache.get(css) : {}) });
  } catch (e) {
    failed++;
    console.error(`\n${e.message}`);
  }
  process.stderr.write('.');
}
if (failed) warn('Census incomplete', `${failed}/${N} live loads failed to fetch; shares below are over ${samples.length} loads.`);
if (!samples.length) process.exit(0);
const M = samples.length;

const isKnown = (s) => known.builds.some((b) => b.arm === s.arm && b.hashedVars === s.hashedVars && b.buttonPx === s.buttonPx);
const share = (pred) => samples.filter(pred).length;

console.log(`CSS arm census: ${M} cold loads of music.youtube.com (${new Date().toISOString()})`);
for (const arm of ['literal', 'hashed', 'unknown']) {
  const n = share((s) => s.arm === arm);
  const id = arm === 'unknown' ? '' : ` (${known.builds.find((b) => b.arm === arm).expId})`;
  console.log(`  ${arm.padEnd(8)}${id.padEnd(11)} ${String(n).padStart(3)}/${M}  ${Math.round((100 * n) / M)}%`);
}
console.log('  builds:');
const groups = new Map();
for (const s of samples) {
  const k = `${s.arm} hashedVars=${s.hashedVars} buttonPx=${s.buttonPx} am=${s.am} rs=${s.rs}`;
  groups.set(k, (groups.get(k) || 0) + 1);
}
for (const [k, n] of groups) console.log(`    ${String(n).padStart(3)}x ${k}`);
console.log(`  player css hashes: ${[...new Set(samples.map((s) => s.player))].join(', ')}`);

const unknownBuilds = samples.filter((s) => s.arm !== 'unknown' && !isKnown(s));
for (const k of new Set(unknownBuilds.map((s) => `${s.arm}/hashedVars=${s.hashedVars}/buttonPx=${s.buttonPx}/am=${s.am}`)))
  warn('New YT CSS build', `Live load served a CSS build not in harness/fixtures/yt-static/known-arms.json: ${k}. Check the light theme against it, then add it (and vendor it if it changes theming).`);
const neither = share((s) => s.arm === 'unknown');
if (neither) warn('New YT CSS arm', `${neither}/${M} loads carried neither experiment 52410356 nor 52410357 — YT may have started a new CSS experiment. See harness/fixtures/yt-static/README.md.`);
for (const arm of ['literal', 'hashed'])
  if (share((s) => s.arm === arm) === M)
    warn('YT CSS arm at 100%', `All ${M} loads got the '${arm}' arm — the experiment may have ended. If it holds, retire the other vendored copy and its gate runs.`);
