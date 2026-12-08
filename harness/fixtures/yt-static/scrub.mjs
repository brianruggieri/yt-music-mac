// Scrub a captured YT Music document shell down to what the SPA needs to boot, so nothing
// machine-, visitor- or session-specific is committed. Used by refresh.mjs on every capture,
// and runnable on its own to re-scrub the committed shells in place (same build, same
// experiment config — no re-capture):
//
//   node fixtures/yt-static/scrub.mjs fixtures/yt-static/shell-*.html
//
// KEPT on purpose (per-build / experiment config, they decide the arm and the layout):
// serializedExperimentIds, serializedExperimentFlags, serializedClientExperimentFlags,
// EXPERIMENT_FLAGS, bundle URLs, INNERTUBE_* keys/versions.

// Per-visitor / per-session string fields, blanked wherever they appear as "KEY":"value".
//  - remoteHost: the requester's IP address
//  - VISITOR_DATA / visitorData / DATASYNC_ID / datasyncId: visitor identifiers
//  - XSRF_TOKEN: session token
//  - deviceExperimentId / rolloutToken / appInstallData: per-visitor experiment/rollout IDs
//  - EVENT_ID / clickTrackingParams: per-load logging IDs
//  - SERIALIZED_CLIENT_CONFIG_DATA / SERIALIZED_COLD_HASH_DATA / SERIALIZED_HOT_HASH_DATA /
//    configData: per-load config-cache blobs (capture timestamp + hashes)
export const VISITOR_FIELDS = [
  'remoteHost', 'VISITOR_DATA', 'visitorData', 'DATASYNC_ID', 'datasyncId', 'XSRF_TOKEN',
  'deviceExperimentId', 'rolloutToken', 'appInstallData', 'EVENT_ID', 'clickTrackingParams',
  'SERIALIZED_CLIENT_CONFIG_DATA', 'SERIALIZED_COLD_HASH_DATA', 'SERIALIZED_HOT_HASH_DATA', 'configData',
];
// CSP nonces are random per response. They're rewritten to one fixed value (not blanked)
// so nonce'd tags keep matching each other.
const FIXED_NONCE = 'ytmfixture';

const fieldRe = (k) => new RegExp(`"${k}":"[^"]*"`, 'g');
// The same fields inside the JSON-in-a-string INITIAL_ENDPOINT (\"key\":\"value\").
const escFieldRe = (k) => new RegExp(`\\\\"${k}\\\\":\\\\"(?:[^"\\\\]|\\\\[^"])*\\\\"`, 'g');

export function scrub(html) {
  let out = html
    // Server-rendered initial data (YT's logged-out home + guide, ~550KB): fixture mode
    // discards it anyway.
    .replace(/try \{const initialData = \[\];[\s\S]*?ytcfg\.set\(\{'YTMUSIC_INITIAL_DATA': initialData\}\);\} catch \(e\) \{\}/,
      "try {const initialData = [];ytcfg.set({'YTMUSIC_INITIAL_DATA': initialData});} catch (e) {}")
    // Attestation token handed to the BotGuard bootstrap.
    .replace(/(window\.ytAtN\(\{'T': ')[^']*(')/g, '$1$2')
    .replace(/nonce="[^"]*"/g, `nonce="${FIXED_NONCE}"`)
    .replace(/"cspNonce":"[^"]*"/g, `"cspNonce":"${FIXED_NONCE}"`);
  for (const k of VISITOR_FIELDS) {
    out = out.replace(fieldRe(k), `"${k}":""`).replace(escFieldRe(k), `\\"${k}\\":\\"\\"`);
  }
  assertScrubbed(out);
  return out;
}

// Throws if a shell still carries anything scrub() should have removed. refresh.mjs calls it
// before writing, so a YT change that moves a token where the regexes miss it fails loudly.
export function assertScrubbed(html) {
  const ip = html.match(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/)
    || html.match(/(?<![0-9a-f:])[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){7}(?![0-9a-f:])/i);
  if (ip) throw new Error(`scrub: shell still contains an address-like string at offset ${ip.index}`);
  if (html.includes('initialData.push')) throw new Error('scrub: initial data not stripped');
  for (const k of VISITOR_FIELDS) {
    const m = html.match(new RegExp(`\\\\?"${k}\\\\?":\\\\?"([^"\\\\]+)`));
    if (m) throw new Error(`scrub: shell still carries a value for ${k}`);
  }
  if (/window\.ytAtN\(\{'T': '[^']+'/.test(html)) throw new Error('scrub: attestation token still present');
  const nonce = html.match(/nonce="([^"]*)"/g)?.find((n) => n !== `nonce="${FIXED_NONCE}"`);
  if (nonce) throw new Error(`scrub: unscrubbed CSP nonce ${nonce}`);
}

// CLI: re-scrub committed shells in place.
if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import('fs');
  for (const f of process.argv.slice(2)) {
    const before = fs.readFileSync(f, 'utf8');
    const after = scrub(before);
    fs.writeFileSync(f, after);
    console.log(`${f}: ${before.length} -> ${after.length} bytes${before === after ? ' (unchanged)' : ''}`);
  }
}
