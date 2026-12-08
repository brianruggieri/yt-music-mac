import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { scrub, assertScrubbed, KEY_PLACEHOLDER } from '../fixtures/yt-static/scrub.mjs';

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
