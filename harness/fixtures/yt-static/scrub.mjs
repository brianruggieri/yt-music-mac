// Scrub a captured YT Music document shell down to what the SPA needs to boot, so nothing
// machine-, visitor- or session-specific is committed. Used by refresh.mjs on every capture,
// and runnable on its own to re-scrub the committed shells in place (same build, same
// experiment config — no re-capture):
//
//   node fixtures/yt-static/scrub.mjs fixtures/yt-static/shell-*.html
//
// KEPT on purpose (per-build / experiment config, they decide the arm and the layout):
// serializedExperimentIds, serializedExperimentFlags, serializedClientExperimentFlags,
// EXPERIMENT_FLAGS, bundle URLs, INNERTUBE_* versions. tests/scrub.spec.js feeds both
// functions adversarial inputs.

// Per-visitor / per-session / account string fields, blanked wherever they appear as
// "KEY":"value" (any whitespace around the colon, plain or JSON-in-a-string escaped).
//  - remoteHost: the requester's IP address
//  - VISITOR_DATA / visitorData / DATASYNC_ID / datasyncId: visitor identifiers
//  - XSRF_TOKEN / ID_TOKEN / SESSION_INDEX / DELEGATED_SESSION_ID: session tokens
//  - deviceExperimentId / rolloutToken / appInstallData: per-visitor experiment/rollout IDs
//  - EVENT_ID / clickTrackingParams: per-load logging IDs
//  - SERIALIZED_CLIENT_CONFIG_DATA / SERIALIZED_COLD_HASH_DATA / SERIALIZED_HOT_HASH_DATA /
//    configData: per-load config-cache blobs (capture timestamp + hashes)
//  - email / accountName / channelId / CHANNEL_ID / LOGGED_IN_USER: account identity (the
//    captures are logged out, so these should never carry a value; belt and braces)
export const VISITOR_FIELDS = [
  'remoteHost', 'VISITOR_DATA', 'visitorData', 'DATASYNC_ID', 'datasyncId', 'XSRF_TOKEN',
  'ID_TOKEN', 'SESSION_INDEX', 'DELEGATED_SESSION_ID',
  'deviceExperimentId', 'rolloutToken', 'appInstallData', 'EVENT_ID', 'clickTrackingParams',
  'SERIALIZED_CLIENT_CONFIG_DATA', 'SERIALIZED_COLD_HASH_DATA', 'SERIALIZED_HOT_HASH_DATA', 'configData',
  'email', 'accountName', 'channelId', 'CHANNEL_ID', 'LOGGED_IN_USER',
];
// CSP nonces are random per response. They're rewritten to one fixed value (not blanked)
// so nonce'd tags keep matching each other.
const FIXED_NONCE = 'ytmfixture';
// YouTube's public web-client API key (INNERTUBE_API_KEY / innertubeApiKey) is served to every
// visitor, but it has the shape of a Google API key and must not be committed. The fixture
// serves every youtubei response it needs locally, so the placeholder never reaches Google.
// The placeholder deliberately does NOT match the key pattern.
const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{35}/g;
export const KEY_PLACEHOLDER = 'FIXTURE_INNERTUBE_KEY';

const Q = '\\\\?"';          // a quote, optionally backslash-escaped (JSON inside a JS string)
const fieldRe = (k, flags = 'g') =>
  new RegExp(`(${Q}${k}${Q}\\s*:\\s*${Q})((?:[^"\\\\]|\\\\[^"])*)(${Q})`, flags);
// Attestation token handed to the BotGuard bootstrap: window.ytAtN({'T': '…'}) in any quoting.
const ATTEST = /(ytAtN\(\s*\{\s*['"]?T['"]?\s*:\s*)(['"])([^'"]*)\2/g;
// Server-rendered initial data, in either form YT has used: a pushed array or an inline literal.
const INITIAL_PUSH = /initialData\.push\(/;
const INITIAL_INLINE = /(['"]?YTMUSIC_INITIAL_DATA['"]?\s*:\s*)\[[^\]]/;

export function scrub(html) {
  let out = html
    // Server-rendered initial data (YT's logged-out home + guide, ~550KB): fixture mode
    // discards it anyway.
    .replace(/try \{const initialData = \[\];[\s\S]*?ytcfg\.set\(\{'YTMUSIC_INITIAL_DATA': initialData\}\);\} catch \(e\) \{\}/,
      "try {const initialData = [];ytcfg.set({'YTMUSIC_INITIAL_DATA': initialData});} catch (e) {}")
    .replace(ATTEST, '$1$2$2')
    .replace(/nonce\s*=\s*"[^"]*"/g, `nonce="${FIXED_NONCE}"`)
    .replace(/("cspNonce"\s*:\s*")[^"]*"/g, `$1${FIXED_NONCE}"`)
    .replace(GOOGLE_KEY, KEY_PLACEHOLDER);
  for (const k of VISITOR_FIELDS) out = out.replace(fieldRe(k), '$1$3');
  assertScrubbed(out);
  return out;
}

const IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/;
// Full (8 groups) or compressed (with ::) IPv6. Hex-only groups and a word boundary keep CSS
// `a::before` and JS ternaries out.
const IPV6 = /(?<![0-9a-f:.\w])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}(?::[0-9a-f]{1,4}){1,6}|(?:[0-9a-f]{1,4}:){1,7}:|::(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})(?![0-9a-f:\w])/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
// Cheap guards for other common secret shapes.
const SECRETS = [
  [/AIza[0-9A-Za-z_-]{35}/, 'Google API key'],
  [/ya29\.[0-9A-Za-z_-]{20,}/, 'Google OAuth access token'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key'],
  [/-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-----/, 'PEM block'],
];

// Throws if a shell still carries anything scrub() should have removed. refresh.mjs calls it
// before writing, so a YT change that moves a token where the regexes miss it fails loudly.
export function assertScrubbed(html) {
  const fail = (what, m) => { throw new Error(`scrub: shell still contains ${what}${m ? ` at offset ${m.index}` : ''}`); };
  let m;
  if ((m = html.match(IPV4))) fail('an IPv4-like address', m);
  if ((m = html.match(IPV6))) fail('an IPv6-like address', m);
  if ((m = html.match(EMAIL))) fail('an email-like string', m);
  for (const [re, what] of SECRETS) if ((m = html.match(re))) fail(`a ${what}`, m);
  if (INITIAL_PUSH.test(html) || INITIAL_INLINE.test(html)) fail('server-rendered initial data');
  for (const k of VISITOR_FIELDS) {
    for (const f of html.matchAll(fieldRe(k))) if (f[2] !== '') fail(`a value for ${k}`, f);
  }
  for (const a of html.matchAll(ATTEST)) if (a[3] !== '') fail('an attestation token', a);
  const nonce = [...html.matchAll(/nonce\s*=\s*"([^"]*)"/g)].find((n) => n[1] !== FIXED_NONCE);
  if (nonce) fail(`an unscrubbed CSP nonce ${nonce[0]}`, nonce);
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
