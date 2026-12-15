import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { scrub, assertScrubbed, KEY_PLACEHOLDER, REMOVE_KEYS } from '../fixtures/yt-static/scrub.mjs';

// Pure Node checks (no browser) for the shell scrubber and its guard. Each adversarial input
// is a format YouTube could plausibly switch to; scrub() must neutralise it, and
// assertScrubbed() must refuse it un-scrubbed. Synthetic values only.
const KEY = 'AIza' + 'SyA0123456789abcdefghijklmnopqrstuv';   // split so this file never matches the pattern

const LEAKS = [
  ['spaced key', '{"VISITOR_DATA": "SYNTHETIC123"}'],
  ['tab + newline', '{"VISITOR_DATA"\t:\n"SYNTHETIC123"}'],
  ['escaped JSON-in-string', '"{\\"visitorData\\":\\"SYNTHETIC123\\"}"'],
  ['escaped + spaced', '"{\\"visitorData\\" : \\"SYNTHETIC123\\"}"'],
  ['account email field', '{"email":"someone@example.com"}'],
  ['attestation, single quotes', "window.ytAtN({'T': 'abcDEF123'})"],
  ['attestation, double quotes', 'window.ytAtN({"T":"abcDEF123"})'],
  ['attestation, unquoted key', "window.ytAtN({ T : 'abcDEF123' })"],
  ['nonce with spaces', '<script nonce = "rAnDoM123">x</script>'],
  ['Google API key', `{"INNERTUBE_API_KEY":"${KEY}","innertubeApiKey":"${KEY}"}`],
];
const GUARD_ONLY = [
  ['IPv4', 'host 203.0.113.7 here'],
  ['full IPv6', 'host 2001:0db8:0000:0000:0000:ff00:0042:8329 here'],
  ['compressed IPv6', 'host 2001:db8::8a2e:370:7334 here'],
  ['loopback-style IPv6', 'host ::1 here'],
  ['bare email', 'contact someone@example.com'],
  ['inline initial data', "ytcfg.set({'YTMUSIC_INITIAL_DATA': [{\"path\":\"/browse\"}]})"],
  ['pushed initial data', 'initialData.push({path: "/guide"})'],
  ['OAuth token', 'Bearer ya29.a0AfH6SMBabcdefghijklmnopqrstuvwxyz'],
  ['AWS key', 'AKIAABCDEFGHIJKLMNOP'],
  ['PEM block', '-----BEGIN PRIVATE KEY-----'],
];
// Look-alikes that must NOT trip the guard (CSS pseudo-elements, ternaries, versions, @rules).
const BENIGN = [
  'a::before{content:"x"}', 'x?a:b', 'version 1.20261206.14.00', '@media (min-width:600px){}',
  '{"VISITOR_DATA":""}', '"{\\"visitorData\\":\\"\\"}"', "window.ytAtN({'T': ''})",
  `{"INNERTUBE_API_KEY":"${KEY_PLACEHOLDER}"}`, '<script nonce="ytmfixture"></script>',
];

for (const [name, input] of LEAKS) {
  test(`scrub neutralises + guard refuses: ${name}`, () => {
    expect(() => assertScrubbed(input), 'guard must refuse the raw input').toThrow(/scrub:/);
    const out = scrub(input);
    expect(out).not.toMatch(/SYNTHETIC123|abcDEF123|rAnDoM123|someone@example\.com|AIza[0-9A-Za-z_-]{35}/);
    expect(() => assertScrubbed(out)).not.toThrow();
  });
}
for (const [name, input] of GUARD_ONLY) {
  test(`guard refuses: ${name}`, () => {
    expect(() => assertScrubbed(input)).toThrow(/scrub:/);
  });
}
// Keys that exist only (or are populated only) in a SIGNED-IN document (refresh.mjs YTM_AUTH
// mode). A cookieless shell has none of them, so scrub must blank them and the guard must
// refuse a shell where one still has a value. Fake values only, one shared marker.
const SIGNED_IN_ONLY = {
  USER_SESSION_ID: '0000000000000000FAKE1',
  LOGIN_INFO: 'FAKE_LOGIN_INFO_SYNTHETIC123:FAKEBLOB',
  encryptedTokenJarContents: 'FAKE_TOKEN_JAR_SYNTHETIC123',
  termsOfServiceConsent: 'fake-consent-SYNTHETIC123',
  ID_TOKEN: 'FAKE_ID_TOKEN_SYNTHETIC123',
  SESSION_INDEX: 'FAKE_SESSION_INDEX_SYNTHETIC123',
  XSRF_TOKEN: 'FAKE_XSRF_SYNTHETIC123',
  DATASYNC_ID: 'FAKE_DATASYNC_SYNTHETIC123||',
  datasyncId: 'FAKE_DATASYNC_SYNTHETIC123||',
  DELEGATED_SESSION_ID: 'FAKE_DELEGATED_SYNTHETIC123',
};
for (const [key, value] of Object.entries(SIGNED_IN_ONLY)) {
  for (const [form, wrap] of [['plain', (k, v) => `{"${k}":"${v}"}`], ['escaped', (k, v) => `"{\\"${k}\\":\\"${v}\\"}"`]]) {
    test(`signed-in-only key ${key} (${form}): scrub removes it, guard refuses it`, () => {
      const input = wrap(key, value);
      expect(() => assertScrubbed(input)).toThrow(new RegExp(`scrub: shell still contains (a value for|the signed-in-only key) ${key}`));
      const out = scrub(input);
      expect(out).not.toContain(value);
      expect(() => assertScrubbed(out)).not.toThrow();
    });
  }
}
test('a synthetic signed-in shell is fully neutralised and keeps the experiment config', () => {
  const html = '<script nonce="rAnDoM123">ytcfg.set({"LOGGED_IN":true,"authorizedUserIndex":0,'
    + Object.entries(SIGNED_IN_ONLY).map(([k, v]) => `"${k}":"${v}"`).join(',')
    + ',"serializedExperimentIds":"52391037,52410357","serializedExperimentFlags":"a=true&b=1"});</script>';
  expect(() => assertScrubbed(html)).toThrow(/scrub:/);
  const out = scrub(html);
  expect(out).not.toMatch(/SYNTHETIC123|0000000000000000FAKE1/);
  expect(() => assertScrubbed(out)).not.toThrow();
  // experiment ids/flags and the behaviour switches are deliberately left alone
  expect(out).toContain('"serializedExperimentIds":"52391037,52410357"');
  expect(out).toContain('"serializedExperimentFlags":"a=true&b=1"');
  expect(out).toContain('"LOGGED_IN":false');   // normalised to the cookieless value (fixture.mjs flips it itself)
  for (const k of ['authorizedUserIndex', 'USER_SESSION_ID', 'LOGIN_INFO', 'ID_TOKEN']) expect(out).not.toContain(`"${k}"`);
});
// R1: other spellings of a sensitive field. Each must be blanked/removed by scrub() and a
// populated one must make assertScrubbed throw.
const SPELLINGS = [
  ['single-quoted key and value', (k, v) => `{'${k}':'${v}'}`],
  ['unquoted key, double-quoted value', (k, v) => `{${k}:"${v}"}`],
  ['unquoted key, single-quoted value', (k, v) => `{${k}: '${v}'}`],
  ['setter call, single quotes', (k, v) => `ytcfg.set('${k}', '${v}');`],
  ['setter call, double quotes', (k, v) => `ytcfg.set("${k}","${v}");`],
  ['single quotes with spaces', (k, v) => `{ '${k}' : '${v}' }`],
];
for (const key of ['ID_TOKEN', 'LOGIN_INFO', 'USER_SESSION_ID', 'VISITOR_DATA', 'XSRF_TOKEN', 'onBehalfOfUser']) {
  for (const [form, wrap] of SPELLINGS) {
    test(`${key} as ${form}: scrub removes it, guard refuses it`, () => {
      const input = wrap(key, 'SYNTHETIC123');
      expect(() => assertScrubbed(input)).toThrow(/scrub:/);
      const out = scrub(input);
      expect(out).not.toContain('SYNTHETIC123');
      expect(() => assertScrubbed(out)).not.toThrow();
    });
  }
}
test('spaced attestation call is blanked', () => {
  const out = scrub("window.ytAtN ({'T': 'abcDEF123'})");
  expect(out).not.toContain('abcDEF123');
  expect(() => assertScrubbed("window.ytAtN  ( {'T': 'abcDEF123'})")).toThrow(/attestation/);
});
test('identifier look-alikes are not treated as the key', () => {
  for (const s of ['{"MY_ID_TOKEN":"keep"}', '{"ID_TOKEN2":"keep"}', 'obj.ID_TOKEN = "keep"', '{"xVISITOR_DATA":"keep"}']) {
    expect(scrub(s), s).toBe(s);
  }
});

// R2: identity-shaped values are refused whatever key holds them.
const SHAPE_CASES = [
  ['avatar host (ggpht)', '{"someNewKey":"https://yt3.ggpht.com/abc=s88"}', /avatar\/image host/],
  ['avatar host (googleusercontent)', '{"photo":"https://lh3.googleusercontent.com/a/xyz"}', /avatar\/image host/],
  ['channel id', '{"owner":"UC' + 'a'.repeat(22) + '"}', /channel id/],
  ['21-digit account id', '{"someId":"' + '1'.repeat(21) + '"}', /numeric account id/],
  ['SAPISIDHASH', '{"authorization":"SAPISIDHASH 1234_abcd"}', /SAPISIDHASH/],
  ['populated onBehalfOfUser', '{"user":{"onBehalfOfUser":"SYNTHETIC123"}}', /onBehalfOfUser/],
  ['populated display name', '{"displayName":"Synthetic Person"}', /displayName/],
  ['populated USER_DISPLAY_NAME', "{USER_DISPLAY_NAME:'Synthetic Person'}", /USER_DISPLAY_NAME/],
];
for (const [name, input, re] of SHAPE_CASES) {
  test(`guard refuses by value shape: ${name}`, () => { expect(() => assertScrubbed(input)).toThrow(re); });
}
test('shape guards accept look-alikes (short digits, 21-char non-UC ids, empty fields)', () => {
  for (const s of ['{"fb":"364181942380876"}', '{"ms":1797219594697}', '{"id":"UB' + 'a'.repeat(22) + '"}', '{"onBehalfOfUser":""}', '{"displayName":""}', 'x UC' + 'a'.repeat(30)]) {
    expect(() => assertScrubbed(s), s).not.toThrow();
  }
});

// R3: account state is normalised to what the cookieless shell has.
test('signed-in account state is removed/normalised, structure stays valid', () => {
  const html = 'ytcfg.set({"A":1,"ACTIVE_ACCOUNT_CAN_UPLOAD":true,"LOGGED_IN":true,"USER_HAS_UPLOADS":false,'
    + '"LOG_STICKINESS":false,"UPLOADS_TOS_DIALOG":{"title":{"runs":[{"text":"a, \\"b\\" }"}]},"x":[1,{"y":2}]},'
    + '"UPLOADS_TOS_CONSENT":false,"authorizedUserIndex":0,"request":{"useSsl":true,"consistencyTokenJars":[{"encryptedTokenJarContents":"SYNTHETIC123"}]},"Z":"z"});';
  expect(() => assertScrubbed(html)).toThrow(/scrub:/);
  const out = scrub(html);
  for (const k of REMOVE_KEYS) expect(out, k).not.toContain(k);
  expect(out).toContain('"ACTIVE_ACCOUNT_CAN_UPLOAD":false');
  expect(out).toContain('"LOGGED_IN":false');
  const obj = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
  expect(obj).toEqual({ A: 1, ACTIVE_ACCOUNT_CAN_UPLOAD: false, LOGGED_IN: false, request: { useSsl: true }, Z: 'z' });
});
test('guard refuses each account-state key and a true LOGGED_IN / ACTIVE_ACCOUNT_CAN_UPLOAD', () => {
  for (const k of REMOVE_KEYS) expect(() => assertScrubbed(`{"${k}":false}`), k).toThrow(/signed-in-only key/);
  expect(() => assertScrubbed('{"LOGGED_IN":true}')).toThrow(/LOGGED_IN=true/);
  expect(() => assertScrubbed('{"ACTIVE_ACCOUNT_CAN_UPLOAD":true}')).toThrow(/ACTIVE_ACCOUNT_CAN_UPLOAD=true/);
  expect(() => assertScrubbed('{"LOGGED_IN":false,"ACTIVE_ACCOUNT_CAN_UPLOAD":false}')).not.toThrow();
});
test('guard accepts benign look-alikes', () => {
  for (const s of BENIGN) expect(() => assertScrubbed(s), s).not.toThrow();
});
test('committed shells pass the guard and are scrub-idempotent', () => {
  for (const f of ['shell-literal.html', 'shell-hashed.html']) {
    const html = readFileSync(new URL(`../fixtures/yt-static/${f}`, import.meta.url), 'utf8');
    expect(() => assertScrubbed(html), f).not.toThrow();
    expect(scrub(html) === html, `${f} changes when re-scrubbed`).toBe(true);
  }
});
