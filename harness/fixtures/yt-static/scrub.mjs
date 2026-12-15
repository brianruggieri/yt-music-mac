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
//    cookieless captures never carry a value; belt and braces)
//  - onBehalfOfUser, displayName / USER_DISPLAY_NAME / userName / givenName / fullName,
//    gaiaId / obfuscatedGaiaId / GAIA_ID / channelHandle: further identity keys a signed-in
//    document could carry (none are in today's shells); a populated one is blanked and refused.
//  - Signed-in-only keys (USER_SESSION_ID, LOGIN_INFO, encryptedTokenJarContents,
//    termsOfServiceConsent, ID_TOKEN, SESSION_INDEX) are in the list as a blanking fallback,
//    but see REMOVE_KEYS below: they are REMOVED, because a cookieless shell has no such key.
// Key syntax: every field is matched as "k":"v", 'k':'v', k:"v" / k:'v' (unquoted key), the
// setter call ytcfg.set('k','v'), and the backslash-escaped JSON-in-a-string form.
export const VISITOR_FIELDS = [
  'remoteHost', 'VISITOR_DATA', 'visitorData', 'DATASYNC_ID', 'datasyncId', 'XSRF_TOKEN',
  'ID_TOKEN', 'SESSION_INDEX', 'DELEGATED_SESSION_ID',
  'deviceExperimentId', 'rolloutToken', 'appInstallData', 'EVENT_ID', 'clickTrackingParams',
  'SERIALIZED_CLIENT_CONFIG_DATA', 'SERIALIZED_COLD_HASH_DATA', 'SERIALIZED_HOT_HASH_DATA', 'configData',
  'email', 'accountName', 'channelId', 'CHANNEL_ID', 'LOGGED_IN_USER',
  'USER_SESSION_ID', 'LOGIN_INFO', 'encryptedTokenJarContents', 'termsOfServiceConsent',
  'onBehalfOfUser', 'displayName', 'USER_DISPLAY_NAME', 'userName', 'givenName', 'fullName',
  'gaiaId', 'obfuscatedGaiaId', 'GAIA_ID', 'channelHandle',
];
// ACCOUNT STATE. A signed-in document carries keys that say what the owner's account can do.
// They are facts about an account (public repo) and make the two arms differ for reasons that
// have nothing to do with CSS, so the shell is normalised to what the cookieless shell has:
//  - REMOVE_KEYS: keys the cookieless shell does not have at all are removed, value and all
//    (scalars, and objects/arrays such as UPLOADS_TOS_DIALOG / consistencyTokenJars);
//  - NORMALISE_BOOLEANS: keys it has with a fixed value are set to that value. LOGGED_IN is
//    false in a cookieless shell and fixture.mjs flips it to true itself, identically per arm.
// assertScrubbed refuses the signed-in-only state (a REMOVE_KEYS key present at all, or a
// NORMALISE_BOOLEANS key holding anything else).
// NOT touched: experiment ids and flags (the signed-in cohort's experiment list stays as
// captured; it is what boots the miniplayer).
export const REMOVE_KEYS = [
  'ID_TOKEN', 'SESSION_INDEX', 'LOGIN_INFO', 'USER_SESSION_ID', 'authorizedUserIndex',
  'USER_HAS_UPLOADS', 'LOG_STICKINESS', 'UPLOADS_TOS_CONSENT', 'UPLOADS_TOS_DIALOG',
  'termsOfServiceConsent', 'consistencyTokenJars', 'encryptedTokenJarContents',
];
export const NORMALISE_BOOLEANS = { LOGGED_IN: 'false', ACTIVE_ACCOUNT_CAN_UPLOAD: 'false' };
// CSP nonces are random per response. They're rewritten to one fixed value (not blanked)
// so nonce'd tags keep matching each other.
const FIXED_NONCE = 'ytmfixture';
// YouTube's public web-client API key (INNERTUBE_API_KEY / innertubeApiKey) is served to every
// visitor, but it has the shape of a Google API key and must not be committed. The fixture
// serves every youtubei response it needs locally, so the placeholder never reaches Google.
// The placeholder deliberately does NOT match the key pattern.
const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{35}/g;
export const KEY_PLACEHOLDER = 'FIXTURE_INNERTUBE_KEY';

const QK = '\\\\?["\']';   // a quote (single or double), optionally backslash-escaped (JSON inside a JS string)
const KEY_PRE = '(?<![\\w$.])';   // not the tail of a longer identifier / property path
const KEY_POST = '(?![\\w$])';
// All spellings of "key then string value". Groups: 1 = everything up to and including the
// opening quote, 3 = the value, 4 = the closing quote (same quote as the opening one).
const VALUE = '((?:[^"\'\\\\]|\\\\[^"\'])*)(\\2)';
const fieldRes = (k, flags = 'g') => [
  // "k":"v"  'k':'v'  k:"v"  \"k\":\"v\"   (quotes around the key optional)
  new RegExp(`(${KEY_PRE}(?:${QK})?${k}${KEY_POST}(?:${QK})?\\s*:\\s*(${QK}))${VALUE}`, flags),
  // ytcfg.set('k', 'v')   (key must be quoted here)
  new RegExp(`(${KEY_PRE}${QK}${k}${QK}\\s*,\\s*(${QK}))${VALUE}`, flags),
];
// A key present at all, with any value, in any of those spellings.
const keyPresentRes = (k) => [
  new RegExp(`${KEY_PRE}(?:${QK})?${k}${KEY_POST}(?:${QK})?\\s*:`),
  new RegExp(`${KEY_PRE}${QK}${k}${QK}\\s*,`),
];
const boolRes = (k, flags = 'g') => [new RegExp(`(${KEY_PRE}(?:${QK})?${k}${KEY_POST}(?:${QK})?\\s*:\\s*)(true|false)(?![\\w$])`, flags)];

// End offset of the JSON-ish value starting at i (string, number/literal, {..} or [..]), or -1.
function valueEnd(h, i) {
  const c = h[i];
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < h.length; j++) { if (h[j] === '\\') j++; else if (h[j] === c) return j + 1; }
    return -1;
  }
  if (c === '\\' && (h[i + 1] === '"' || h[i + 1] === "'")) {   // escaped string: ends at the next escaped quote
    const j = h.indexOf(`\\${h[i + 1]}`, i + 2);
    return j < 0 ? -1 : j + 2;
  }
  if (c === '{' || c === '[') {
    let depth = 0;
    for (let j = i; j < h.length; j++) {
      const d = h[j];
      if (d === '"' || d === "'") { const e = valueEnd(h, j); if (e < 0) return -1; j = e - 1; }
      else if (d === '{' || d === '[') depth++;
      else if (d === '}' || d === ']') { if (--depth === 0) return j + 1; }
    }
    return -1;
  }
  const m = /^[-\w.]+/.exec(h.slice(i, i + 40));
  return m ? i + m[0].length : -1;
}
// Remove `key: value` (and one adjacent comma) wherever the key appears as a property.
function removeKey(html, k) {
  const re = new RegExp(`${KEY_PRE}(?:${QK})?${k}${KEY_POST}(?:${QK})?\\s*:\\s*`, 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(html))) {
    let a = m.index, b = valueEnd(html, a + m[0].length);
    if (b < 0) continue;                       // unparseable: left in place, assertScrubbed refuses it
    const tail = /^\s*,/.exec(html.slice(b, b + 40));
    if (tail) b += tail[0].length;
    else { const lead = /,\s*$/.exec(html.slice(Math.max(0, a - 40), a)); if (lead) a -= lead[0].length; }
    out += html.slice(last, a); last = b; re.lastIndex = b;
  }
  out += html.slice(last);
  // Setter spelling: ytcfg.set('k', value);  -> the whole call goes.
  const setter = new RegExp(`(?<![\\w$])(?:[\\w$]+\\.)*set\\(\\s*${QK}${k}${QK}\\s*,\\s*`, 'g');
  let res = '', at = 0;
  while ((m = setter.exec(out))) {
    const b = valueEnd(out, m.index + m[0].length);
    const close = b < 0 ? null : /^\s*\)\s*;?/.exec(out.slice(b, b + 40));
    if (!close) continue;
    res += out.slice(at, m.index); at = b + close[0].length; setter.lastIndex = at;
  }
  return res + out.slice(at);
}
// Attestation token handed to the BotGuard bootstrap: window.ytAtN({'T': '…'}) in any quoting.
const ATTEST = /(ytAtN\s*\(\s*\{\s*['"]?T['"]?\s*:\s*)(['"])([^'"]*)\2/g;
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
  for (const k of REMOVE_KEYS) out = removeKey(out, k);
  for (const [k, v] of Object.entries(NORMALISE_BOOLEANS)) for (const re of boolRes(k)) out = out.replace(re, `$1${v}`);
  for (const k of VISITOR_FIELDS) for (const re of fieldRes(k)) out = out.replace(re, '$1$4');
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

// Identity-shaped values, refused whatever key holds them. Neither vendored shell has a match.
const SHAPES = [
  [/(?:googleusercontent|ggpht)\.com/, 'an avatar/image host (googleusercontent.com / ggpht.com)'],
  [/(?<![\w-])UC[\w-]{22}(?![\w-])/, 'a channel id (UC + 22 url-safe characters)'],
  [/(?<![\w.-])\d{19,}(?![\w.-])/, 'a long numeric account id'],
  [/SAPISIDHASH/, 'a SAPISIDHASH authorisation value'],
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
    for (const re of fieldRes(k)) for (const f of html.matchAll(re)) if (f[3] !== '') fail(`a value for ${k}`, f);
  }
  // Signed-in-only account state (see REMOVE_KEYS / NORMALISE_BOOLEANS).
  for (const k of REMOVE_KEYS) for (const re of keyPresentRes(k)) if ((m = html.match(re))) fail(`the signed-in-only key ${k}`, m);
  for (const [k, v] of Object.entries(NORMALISE_BOOLEANS)) {
    for (const re of boolRes(k)) for (const f of html.matchAll(re)) if (f[2] !== v) fail(`${k}=${f[2]} (cookieless value is ${v})`, f);
  }
  // Value shapes, independent of the key they sit under.
  for (const [re, what] of SHAPES) if ((m = html.match(re))) fail(what, m);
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
