// Dead-CSS audit for every selector the app injects (engine arrays, engine inline audits,
// WKWebView CSS/JS, visualizer.js). CONSERVATIVE by design: a wrong "dead" deletes a working
// rule, so anything doubtful is `suspect`. Run from harness/.
//
//   node audit-dead-css.mjs --arm literal --dry     inventory only (no browser)
//   node audit-dead-css.mjs --arm literal|hashed    fixture pass, light mode, all screens
//   node audit-dead-css.mjs --live                  signed-in live pass (YTM_AUTH, default auth.json)
//   node audit-dead-css.mjs --bundles               fetch live JS/CSS bundles + token check
//   node audit-dead-css.mjs --report <out.md>       merge all four intermediates into a table
//   extra: --only a,b (smoke subset; marks the pass PARTIAL so --report refuses it), --refresh
//
// Does NOT use the Playwright test runner (library only), so it can't disturb `npm test`.
// Matching: document + every OPEN shadow root (per-root querySelectorAll). A selector whose
// compounds span a shadow boundary can't match by this method; any shadow match = live.
//
// Verdict `dead` needs ALL of: 0 matches (light + shadow) on both fixture arms AND live;
// every pass complete (all route screens booted); the state the rule targets was exercised
// (STATE_TABLE below; hover/focus/etc. pseudo => never); at least one checkable tag/class token
// and EVERY such token absent from the fetched bundles; not exempt by the bar census.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const APP = path.join(REPO, 'youtube-music-player');
const F_ENGINE = path.join(APP, 'LightThemeEngine.swift');
const F_WEBVIEW = path.join(APP, 'YouTubeMusicWebView.swift');
const F_VIZ = path.join(APP, 'Resources', 'visualizer', 'visualizer.js');
const CENSUS = path.join(REPO, '.codex', 'miniplayer-selectors-review', 'census.md');
const CACHE = path.join(os.tmpdir(), 'ytm-dead-css-audit');
const rel = (f) => path.relative(REPO, f);

// ───────────────────────── small helpers ─────────────────────────
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
function lineIndex(text) { const a = [0]; for (let i = 0; i < text.length; i++) if (text[i] === '\n') a.push(i + 1); return a; }
function lineAt(idx, off) { let lo = 0, hi = idx.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (idx[m] <= off) lo = m; else hi = m - 1; } return lo + 1; }
const evalLit = (src) => vm.runInNewContext(src, Object.create(null), { timeout: 200 });

// Comment/string/regex-aware masker for JS text. Comments are blanked (newlines kept), strings
// are located (start -> {end,q}) so bracket scans can hop over them.
function maskJs(text) {
  const out = text.split(''), strings = new Map(), n = text.length;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0, prev = '';
  while (i < n) {
    const c = text[i], d = text[i + 1];
    if (c === '/' && d === '/') { let j = text.indexOf('\n', i); if (j < 0) j = n; blank(i, j); i = j; continue; }
    if (c === '/' && d === '*') { let j = text.indexOf('*/', i + 2); j = j < 0 ? n : j + 2; blank(i, j); i = j; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== c) { if (text[j] === '\\') j++; j++; }
      strings.set(i, { end: j + 1, q: c }); i = j + 1; prev = c; continue;
    }
    if (c === '/' && (prev === '' || '(,=:[!&|?{};'.includes(prev))) {
      let j = i + 1, cls = false, ok = false;
      while (j < n && text[j] !== '\n') {
        const ch = text[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') cls = true; else if (ch === ']') cls = false;
        else if (ch === '/' && !cls) { ok = true; break; }
        j++;
      }
      if (ok) { j++; while (/[a-z]/i.test(text[j] || '')) j++; i = j; prev = ')'; continue; }
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return { masked: out.join(''), strings };
}
function matchClose(masked, strings, open) {
  const oc = masked[open], cc = { '[': ']', '{': '}', '(': ')' }[oc];
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const s = strings.get(i); if (s) { i = s.end - 1; continue; }
    if (masked[i] === oc) depth++; else if (masked[i] === cc && --depth === 0) return i;
  }
  throw new Error(`unbalanced ${oc} at offset ${open}`);
}
function strValue(masked, strings, start) {
  const s = strings.get(start); if (!s) return null;
  const src = masked.slice(start, s.end);
  if (s.q === '`' && src.includes('${')) return null;
  return { value: evalLit(src), end: s.end };
}
// 'a' + 'b' + ... starting at `i` (after whitespace). Returns {value,end,partial} or null.
function strConcat(masked, strings, i) {
  const first = strValue(masked, strings, i); if (!first) return null;
  let value = first.value, end = first.end;
  for (;;) {
    const m = /^\s*\+\s*/.exec(masked.slice(end, end + 40)); if (!m) break;
    const nx = strValue(masked, strings, end + m[0].length);
    if (!nx) return { value, end, partial: true };
    value += nx.value; end = nx.end;
  }
  return { value, end, partial: false };
}
// Split on a separator at paren/bracket/quote depth 0.
function splitTop(s, sep = ',') {
  const parts = []; let d = 0, q = '', cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === '\\') cur += s[++i] || ''; else if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '(' || ch === '[') d++;
    else if (ch === ')' || ch === ']') d--;
    if (d === 0 && ch === sep) { if (cur.trim()) parts.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// ───────────────────────── CSS rule extraction ─────────────────────────
// text: CSS source; lineOf(offset) -> file line. Recurses into @media/@supports/@layer,
// skips @keyframes/@font-face bodies. Returns [{selector, line}].
function parseCssRules(text, lineOf) {
  const out = [];
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  (function walk(from, to) {
    let i = from;
    while (i < to) {
      while (i < to && /\s/.test(clean[i])) i++;
      if (i >= to) break;
      let j = i, q = '', d = 0;
      for (; j < to; j++) {
        const ch = clean[j];
        if (q) { if (ch === '\\') j++; else if (ch === q) q = ''; continue; }
        if (ch === '"' || ch === "'") q = ch; else if (ch === '(') d++; else if (ch === ')') d--;
        else if (d === 0 && (ch === '{' || ch === ';')) break;
      }
      const prelude = clean.slice(i, j).trim();
      if (clean[j] === ';' || j >= to) { i = j + 1; continue; }
      let depth = 0, k = j;
      for (; k < to; k++) { if (clean[k] === '{') depth++; else if (clean[k] === '}' && --depth === 0) break; }
      if (prelude.startsWith('@')) { if (/^@(media|supports|layer|container)\b/.test(prelude)) walk(j + 1, k); }
      else if (prelude) out.push({ selector: prelude, line: lineOf(i) });
      i = k + 1;
    }
  })(0, clean.length);
  return out;
}

// ───────────────────────── inventory ─────────────────────────
// A "rule" = one selector list at one source location; a "branch" = one comma part of it.
const CALL_RE = /\b(querySelectorAll|querySelector|matches|closest|getElementById)\(\s*/g;

function addRule(inv, { file, line, source, selector, kind }) {
  const branches = splitTop(selector, ',');
  const ruleId = `${file}:${line}`;
  branches.forEach((b, bi) => inv.branches.push({ id: `${source}|${ruleId}|${bi}|${b}`, file, line, source, kind, rule: selector, branch: b }));
  inv.rules.push({ source, file, line, branches: branches.length });
}

// Scan masked JS for selector call sites. lineOf(offset) maps to file lines.
function scanCallSites(inv, { file, source, masked, strings, lineOf, skip = () => false }) {
  let m; CALL_RE.lastIndex = 0;
  while ((m = CALL_RE.exec(masked))) {
    const argAt = m.index + m[0].length, line = lineOf(m.index);
    if (skip(m.index)) continue;
    const fn = m[1];
    let sels = null;
    const lit = strConcat(masked, strings, argAt);
    if (lit && !lit.partial) sels = [lit.value];
    else if (!lit) {
      // identifier argument (`sel`, `sels[i]`, `map[kind]`): resolve to the string literals in the
      // array/object it was defined from, if that definition is findable in the same file.
      const idm = /^([A-Za-z_$][\w$]*)/.exec(masked.slice(argAt, argAt + 60));
      if (idm) {
        const head = masked.slice(0, argAt); let best = null, dm;
        const nameRe = new RegExp(`(?:\\b(?:const|let|var)\\s+${idm[1]}\\s*=\\s*|\\(\\s*(?:const|let|var)\\s+${idm[1]}\\s+of\\s*)([\\[{])`, 'g');
        while ((dm = nameRe.exec(head))) best = dm;
        if (best) {
          const open = best.index + best[0].length - 1;
          try {
            const close = matchClose(masked, strings, open); sels = [];
            for (const [st] of strings) if (st > open && st < close) {
              const v = strValue(masked, strings, st);
              if (v) sels.push(v.value);
            }
            // object maps: keys are bare identifiers, only quoted values are collected above
          } catch { sels = null; }
        }
      }
    }
    if (!sels) { inv.unresolved.push({ file, line, call: `${fn}(${masked.slice(argAt, argAt + 40).split('\n')[0].trim()}…` }); continue; }
    for (const s of sels) {
      if (!s.trim()) continue;
      addRule(inv, { file, line, source, kind: 'js', selector: fn === 'getElementById' ? `#${s}` : s });
    }
  }
}

function buildInventory() {
  const inv = { branches: [], rules: [], unresolved: [], notes: [] };

  // ---- engine ----
  const swift = fs.readFileSync(F_ENGINE, 'utf8');
  const open = swift.indexOf('#"""'), close = swift.lastIndexOf('"""#');
  if (open < 0 || close <= open) throw new Error('engine script delimiters not found in LightThemeEngine.swift');
  const base = open + 4, script = swift.slice(base, close), sIdx = lineIndex(swift);
  const eLine = (off) => lineAt(sIdx, base + off);
  const { masked: em, strings: es } = maskJs(script);
  const arrayRanges = [];
  for (const name of ['SURFACE_FIXES', 'ENHANCE', 'RED', 'FOCUS']) {
    const re = new RegExp(`\\bconst\\s+${name}\\s*=\\s*\\[`, 'g'); const hits = [...em.matchAll(re)];
    if (hits.length !== 1) throw new Error(`engine array ${name}: expected exactly 1 definition, found ${hits.length}`);
    const o = hits[0].index + hits[0][0].length - 1, c = matchClose(em, es, o);
    arrayRanges.push([o, c]);
    let n = 0;
    for (let i = o + 1; i < c; i++) {
      const s = es.get(i); if (s) { i = s.end - 1; continue; }
      if (em[i] !== '[') continue;
      const e = matchClose(em, es, i);
      let first = -1; for (const [st] of es) if (st > i && st < e && (first < 0 || st < first)) first = st;
      let entry; try { entry = evalLit(em.slice(i, e + 1)); } catch (err) { throw new Error(`${name} entry at line ${eLine(i)} did not evaluate: ${err.message}`); }
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') throw new Error(`${name} entry at line ${eLine(i)}: not [selector, decls]`);
      addRule(inv, { file: rel(F_ENGINE), line: eLine(first), source: `LightThemeEngine.swift ${name}`, kind: 'css', selector: entry[0] });
      n++; i = e;
    }
    inv.notes.push(`${name}: ${n} entries`);
  }
  // other static CSS text in the engine script: any string literal holding a complete `x{a:b}` rule
  let otherCss = 0;
  for (const [st, s] of es) {
    if (arrayRanges.some(([a, b]) => st > a && st < b)) continue;
    const v = strValue(em, es, st); if (!v || !/[^{}]+\{[^{}]*:[^{}]*\}/.test(v.value)) continue;
    for (const r of parseCssRules(v.value, () => eLine(st))) { addRule(inv, { file: rel(F_ENGINE), line: r.line, source: 'LightThemeEngine.swift other-css', kind: 'css', selector: r.selector }); otherCss++; }
  }
  inv.notes.push(`engine other static CSS rules: ${otherCss} (scope()/token CSS is generated from the arrays above)`);
  scanCallSites(inv, {
    file: rel(F_ENGINE), source: 'LightThemeEngine.swift inline-audit', masked: em, strings: es, lineOf: eLine,
    skip: (off) => arrayRanges.some(([a, b]) => off > a && off < b),
  });

  // ---- WKWebView ----
  const wv = fs.readFileSync(F_WEBVIEW, 'utf8'), wIdx = lineIndex(wv);
  const cm = /let css = """\n/.exec(wv);
  if (!cm) throw new Error('YouTubeMusicWebView.swift: `let css = """` block not found');
  const cStart = cm.index + cm[0].length, cEnd = wv.indexOf('"""', cStart);
  for (const r of parseCssRules(wv.slice(cStart, cEnd), (o) => lineAt(wIdx, cStart + o))) {
    addRule(inv, { file: rel(F_WEBVIEW), line: r.line, source: 'YouTubeMusicWebView.swift css', kind: 'css', selector: r.selector });
  }
  // JS call sites: raw JS blocks + inline JS strings. Swift text isn't JS, so blank only full-line // comments.
  const wvJs = wv.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? ' '.repeat(l.length) : l)).join('\n');
  scanCallSitesSwift(inv, wvJs, wIdx);

  // ---- visualizer ----
  const viz = fs.readFileSync(F_VIZ, 'utf8'), vIdx = lineIndex(viz), { masked: vm_, strings: vs } = maskJs(viz);
  const vLine = (o) => lineAt(vIdx, o);
  for (const m of vm_.matchAll(/\b(\w+)\.textContent\s*=\s*/g)) {
    // a <style> body: preceded (within 200 chars) by `<x>.id = 'milkviz-…-css'`
    const idm = [...viz.slice(Math.max(0, m.index - 200), m.index).matchAll(/\.id\s*=\s*['"]([\w-]+-css)['"]/g)].pop();
    if (!idm) continue;
    const styleId = idm[1];
    // collect fragments until the statement-ending `;` at depth 0
    const frags = []; let depth = 0, i = m.index + m[0].length;
    for (; i < vm_.length; i++) {
      const s = vs.get(i); if (s) { const v = strValue(vm_, vs, i); if (v && v.value !== '') frags.push({ at: i, text: v.value }); i = s.end - 1; continue; }
      const ch = vm_[i]; if ('[({'.includes(ch)) depth++; else if ('])}'.includes(ch)) depth--; else if (ch === ';' && depth <= 0) break;
    }
    let text = ''; const starts = [];
    for (const f of frags) { starts.push({ off: text.length, line: vLine(f.at) }); text += f.text; }
    const lineOf = (o) => { let l = starts[0]?.line || 1; for (const s of starts) if (s.off <= o) l = s.line; else break; return l; };
    for (const r of parseCssRules(text, lineOf)) addRule(inv, { file: rel(F_VIZ), line: r.line, source: `visualizer.js css(${styleId})`, kind: 'css', selector: r.selector });
  }
  scanCallSites(inv, { file: rel(F_VIZ), source: 'visualizer.js dom-selectors', masked: vm_, strings: vs, lineOf: vLine });

  inv.hash = sha(inv.branches.map((b) => b.id).join('\n'));
  return inv;
}

// Swift file: line-based scan (no JS string map). Literal args and `for…of [..]`/`const x = [..|{..}]`.
function scanCallSitesSwift(inv, text, idx) {
  const file = rel(F_WEBVIEW), source = 'YouTubeMusicWebView.swift js-selectors';
  let m; CALL_RE.lastIndex = 0;
  while ((m = CALL_RE.exec(text))) {
    const argAt = m.index + m[0].length, line = lineAt(idx, m.index), fn = m[1];
    const rest = text.slice(argAt, argAt + 200);
    const lit = /^(['"])((?:\\.|(?!\1).)*)\1/.exec(rest);
    let sels = null;
    if (lit) sels = [lit[2]];
    else {
      const idm = /^([A-Za-z_$][\w$]*)/.exec(rest);
      if (idm) {
        const head = text.slice(Math.max(0, m.index - 3000), m.index);
        const re = new RegExp(`(?:const|let|var)\\s+${idm[1]}\\s+of\\s*\\[([^\\]]*)\\]|(?:const|let|var)\\s+${idm[1]}\\s*=\\s*\\[([^\\]]*)\\]`, 'g');
        let best = null, dm; while ((dm = re.exec(head))) best = dm;
        if (best) sels = [...(best[1] ?? best[2]).matchAll(/'([^']*)'|"([^"]*)"/g)].map((x) => x[1] ?? x[2]);
      }
    }
    if (!sels || !sels.length) { inv.unresolved.push({ file, line, call: `${fn}(${rest.split('\n')[0].slice(0, 40)}…` }); continue; }
    for (const s of sels) addRule(inv, { file, line, source, kind: 'js', selector: fn === 'getElementById' ? `#${s}` : s });
  }
}

// ───────────────────────── selector analysis ─────────────────────────
const KEEP_FN = new Set(['not', 'is', 'where', 'has']);
const STRUCTURAL = new Set(['first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type', 'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type', 'empty', 'root', 'defined']);

// Strip pseudo-classes/elements (keep :not/:is/:where/:has). Returns { sel, statePseudos, elementPseudos }.
function stripPseudos(sel) {
  let out = '', i = 0, q = '', br = 0; const statePseudos = [], elementPseudos = [];
  while (i < sel.length) {
    const ch = sel[i];
    if (q) { out += ch; if (ch === '\\') out += sel[++i] || ''; else if (ch === q) q = ''; i++; continue; }
    if (ch === '"' || ch === "'") { q = ch; out += ch; i++; continue; }
    if (ch === '[') br++; else if (ch === ']') br--;
    if (ch !== ':' || br > 0) { out += ch; i++; continue; }
    let j = i + 1, dbl = false; if (sel[j] === ':') { dbl = true; j++; }
    const nm = /^[\w-]+/.exec(sel.slice(j))?.[0] || ''; j += nm.length;
    let arg = null;
    if (sel[j] === '(') { let d = 0, k = j; for (; k < sel.length; k++) { if (sel[k] === '(') d++; else if (sel[k] === ')' && --d === 0) break; } arg = sel.slice(j, k + 1); j = k + 1; }
    if (!dbl && KEEP_FN.has(nm)) { out += ':' + nm + (arg || ''); i = j; continue; }
    if (dbl) elementPseudos.push(nm); else if (!STRUCTURAL.has(nm)) statePseudos.push(nm);
    if (!out.trim() || /[\s>+~(,]$/.test(out)) out += '*';
    i = j;
  }
  return { sel: out.trim() || '*', statePseudos, elementPseudos };
}
const removeNot = (s) => { let r = s, p; do { p = r; r = r.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, ''); } while (r !== p); return r; };
const APP_OWNED = /(?:^|[^a-z0-9-])(?:milkviz|ytm)-|data-ytm|--ytm/i;

function analyze(b) {
  const sp = stripPseudos(b.branch);
  const core = removeNot(b.branch);
  const plain = removeNot(sp.sel).replace(/\[[^\]]*\]/g, '');
  const tags = [...plain.matchAll(/(?:^|[\s>+~,(])([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?![\w-])/g)].map((m) => m[1]);
  const classes = [...plain.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]);
  const own = APP_OWNED.test(core);
  const barTarget = /(?:^|[^\w-])\.?ytmusic-player-bar(?![\w-])|\.player-bar(?![\w-])/.test(plain);
  return { ...b, stripped: sp.sel, statePseudos: sp.statePseudos, own, barTarget, tokens: { tags: [...new Set(tags)], classes: [...new Set(classes)] } };
}
const allTokens = (a) => [...new Set([...a.tokens.tags, ...a.tokens.classes])];

// Explicit state map: which harness screens must have been reached (and, for the player, with real
// playback) before 0 matches means anything. `screens: []` = no harness screen can exercise it.
const PLAYER_SCREENS = ['player-song', 'player-video', 'player-visualizer'];
const STATE_TABLE = [
  { id: 'player/bar (needs playback)', needsPlayback: true, screens: PLAYER_SCREENS,
    re: /ytmusic-player-page|ytmusic-player-bar|ytmusic-miniplayer|ytmusic-player\b|ytmusic-av-toggle|\.av-toggle|song-button|video-button|player-bar|content-info-wrapper|ytmusic-player-queue|#side-panel|#play-pause-button|next-button|previous-button|ytp-|ytmusic-player-controls|ytmusicPlayerControls|ytmusicTrackInfo/ },
  { id: 'menu popups', screens: ['track-context-menu', 'account-menu', 'sort-menu'],
    re: /ytmusic-menu-popup-renderer|ytmusic-multi-page-menu-renderer|ytmusicMultiPageMenuRendererHost|ytmusic-menu-(service|navigation)-item|tp-yt-iron-dropdown|tp-yt-paper-listbox/ },
  { id: 'add-to-playlist dialog', screens: ['add-to-playlist'], re: /add-to-playlist/ },
  { id: 'share panel', screens: ['share-panel'], re: /yt-copy-link|share-panel|unified-share/ },
  { id: 'settings page', screens: ['settings'], re: /ytmusic-settings-page/ },
  { id: 'generic dialogs/backdrop', screens: ['add-to-playlist', 'share-panel'], re: /tp-yt-paper-dialog|tp-yt-iron-overlay-backdrop|ytmusic-popup-container|yt-dialog/ },
  { id: 'image cropper (un-gated in harness)', screens: [], re: /image-editor|cropper/i },
  { id: 'transient/error (no harness screen)', screens: [], re: /toast|snackbar|notification|mealbar|you-there|banner-promo|upsell|ytmusic-message|error|ytmusic-unified-share-error/i },
  { id: 'toggled attribute/class state', screens: [], re: /\[(?:checked|disabled|aria-checked|aria-pressed|aria-selected|aria-expanded|expanded|opened|loading|playing|is-playing)\b|\.(?:iron-selected|checked|disabled|playing|paused|loading)(?![\w-])/ },
];

// ───────────────────────── CLI ─────────────────────────
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const arm = opt('--arm');
const only = opt('--only')?.split(',').filter(Boolean);
fs.mkdirSync(CACHE, { recursive: true });
const passFile = (k) => path.join(CACHE, `pass-${k}.json`);

function printInventory(inv) {
  const bySrc = new Map();
  for (const r of inv.rules) { const e = bySrc.get(r.source) || { rules: 0, branches: 0 }; e.rules++; e.branches += r.branches; bySrc.set(r.source, e); }
  console.log(`# selector inventory  (inventory hash ${inv.hash})`);
  console.log(`# sources: ${rel(F_ENGINE)}, ${rel(F_WEBVIEW)}, ${rel(F_VIZ)}`);
  for (const n of inv.notes) console.log(`# ${n}`);
  console.log('# not extracted: engine mechanism 3 (stylesheet scanner re-emitting YT selectors); class-name regex tests such as /TouchFeedback|ripple/; CSS-in-JS inline style assignments');
  console.log(`# unresolved dynamic selector call sites (${inv.unresolved.length}) — NOT in the inventory:`);
  for (const u of inv.unresolved) console.log(`#   ${u.file}:${u.line}  ${u.call}`);
  console.log('# per source (rules / branches):');
  for (const [s, e] of bySrc) console.log(`#   ${s.padEnd(58)} ${String(e.rules).padStart(4)} / ${String(e.branches).padStart(4)}`);
  const sum = (pre) => { let r = 0, b = 0; for (const [s, e] of bySrc) if (s.startsWith(pre)) { r += e.rules; b += e.branches; } return `${r} rules / ${b} branches`; };
  const analyzed = inv.branches.map(analyze);
  const arrays = ['SURFACE_FIXES', 'ENHANCE', 'RED', 'FOCUS'].map((n) => `${n}=${bySrc.get('LightThemeEngine.swift ' + n)?.rules}r/${bySrc.get('LightThemeEngine.swift ' + n)?.branches}b`).join(' ');
  // last 5 lines: total + per-source-group summary
  console.log(`TOTAL ${inv.rules.length} rules / ${inv.branches.length} branches (app-owned: ${analyzed.filter((a) => a.own).length}); unresolved call sites: ${inv.unresolved.length}`);
  console.log(`engine arrays: ${arrays}`);
  console.log(`engine other: other-css ${sum('LightThemeEngine.swift other-css')}; inline-audit ${sum('LightThemeEngine.swift inline-audit')}`);
  console.log(`YouTubeMusicWebView.swift: css ${sum('YouTubeMusicWebView.swift css')}; js-selectors ${sum('YouTubeMusicWebView.swift js-selectors')}`);
  console.log(`visualizer.js: css ${sum('visualizer.js css')}; dom-selectors ${sum('visualizer.js dom-selectors')}`);
}

// ───────────────────────── browser passes ─────────────────────────
const withDeadline = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`deadline ${ms}ms: ${label}`)), ms))]);

const COUNT_FN = (sels) => {
  const roots = [];
  const walk = (r) => { for (const el of r.querySelectorAll('*')) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } };
  walk(document);
  const out = {};
  for (const s of sels) {
    try { const l = document.querySelectorAll(s).length; let sh = 0; for (const r of roots) sh += r.querySelectorAll(s).length; out[s] = [l, sh]; }
    catch (e) { out[s] = [-1, 0, String(e.message).slice(0, 80)]; }
  }
  return { out, roots: roots.length };
};
async function countInto(page, sels, acc, deadline = 20000) {
  const r = await withDeadline(page.evaluate(COUNT_FN, sels), deadline, 'count');
  acc.roots = Math.max(acc.roots, r.roots);
  for (const [s, v] of Object.entries(r.out)) {
    if (v[0] < 0) { acc.errs[s] = v[2]; continue; }
    const cur = acc.counts[s] || [0, 0];
    if (v[0] > cur[0] || v[1] > cur[1]) acc.counts[s] = [Math.max(cur[0], v[0]), Math.max(cur[1], v[1])];
  }
}
const barOf = (page) => page.evaluate(() => {
  const a = !!document.querySelector('ytmusic-miniplayer'), b = !!document.querySelector('ytmusic-player-bar');
  return a && b ? 'both' : a ? 'miniplayer' : b ? 'player-bar' : 'none';
});
const mediaTimes = (page) => page.evaluate(() => [...document.querySelectorAll('video,audio')].map((m) => m.currentTime));

async function runPass(kind) {
  const inv = buildInventory();
  const sels = [...new Set(inv.branches.map((b) => analyze(b).stripped))];
  const live = kind === 'live';
  if (live) process.env.YTM_LIVE = '1'; else { delete process.env.YTM_LIVE; process.env.YTM_CSS_ARM = arm; }
  let authPath = null;
  if (live) {
    authPath = path.resolve(HERE, process.env.YTM_AUTH || 'auth.json');
    if (!fs.existsSync(authPath)) throw new Error(`live pass needs a signed-in storage state: ${authPath} not found (set YTM_AUTH)`);
  }
  const { webkit } = await import('@playwright/test');
  const { loadEngineScript } = await import('./lib/engine.js');
  const { SCREENS, INTERACTIONS, BASE } = await import('./screens.js');
  const { installFixture, assertFixtureRoute } = await import('./fixtures/fixture.mjs');
  const { installVisualizer } = await import('./lib/player-mock.js');
  const ENGINE = loadEngineScript();
  const targets = [...SCREENS.map((s) => ({ ...s, kind: 'route' })), ...INTERACTIONS.map((s) => ({ ...s, kind: 'interaction' }))];
  const wanted = only ? targets.filter((t) => only.includes(t.name)) : targets;
  if (only && !wanted.length) throw new Error(`--only matched no screens (have: ${targets.map((t) => t.name).join(', ')})`);
  const t0 = Date.now(), screens = [];
  const browser = await webkit.launch();
  try {
    for (const t of wanted) {
      let rec;
      const aliasSrc = live && PLAYER_SCREENS.includes(t.name) && t.name !== 'player-song' ? screens.find((s) => s.name === 'player-song') : null;
      if (aliasSrc) { screens.push({ ...aliasSrc, name: t.name, aliasOf: 'player-song' }); console.error(`  ${t.name}: aliased to player-song (one live /watch load)`); continue; }
      for (let attempt = 1; attempt <= 2; attempt++) { // one bounded retry: a flaky opener must not read as "state not exercised"
      rec = { name: t.name, kind: t.kind, reached: false, playback: null, bar: null, signedIn: null, note: attempt > 1 ? 'retry; ' : '', roots: 0, counts: {}, errs: {} };
        let ctx; const ts = Date.now();
        try {
          ctx = await browser.newContext({ colorScheme: 'light', viewport: { width: 1280, height: 800 }, ...(live ? { storageState: authPath } : {}) });
          ctx.setDefaultTimeout(15000); ctx.setDefaultNavigationTimeout(30000);
          const page = await ctx.newPage();
          if (!live) await installFixture(ctx, page);
          await page.addInitScript({ content: ENGINE });
          await withDeadline((async () => {
            const settle = async () => {
              rec.modeLight = await page.waitForFunction(() => document.documentElement.getAttribute('data-ytm-mode') === 'light', null, { timeout: 20000 }).then(() => true, () => false);
              rec.appLayout = await page.waitForSelector('ytmusic-app-layout', { state: 'attached', timeout: 15000 }).then(() => true, () => false);
              // same content gate as tests/contrast.spec.js settle(): a real shelf/row/card rendered (bounded)
              await page.waitForSelector('ytmusic-carousel-shelf-renderer, ytmusic-shelf-renderer, ytmusic-responsive-list-item-renderer, ytmusic-two-row-item-renderer', { timeout: 15000 }).catch(() => {});
              await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
              await page.waitForTimeout(1500);
            };
            const checkEnv = async () => {
              if (live) rec.signedIn = await page.evaluate(() => { try { return window.ytcfg?.get?.('LOGGED_IN') === true; } catch { return false; } }).catch(() => false);
              else { try { await assertFixtureRoute(page, { status: 'passed' }); rec.fixtureOk = true; } catch (e) { rec.fixtureOk = false; rec.note += `fixture: ${String(e.message).split('\n')[0]}; `; } }
            };
            const booted = () => rec.modeLight && rec.appLayout && (live ? rec.signedIn === true : rec.fixtureOk !== false);
            if (live && t.kind === 'interaction' && PLAYER_SCREENS.includes(t.name)) {
              // own bounded reach (gotoPlayer waits on ytmusic-player-bar's title; signed-in loads render the miniplayer)
              await installVisualizer(page);
              await page.goto(BASE + '/watch?v=dQw4w9WgXcQ', { waitUntil: 'commit' });
              await settle(); await checkEnv();
              const pageUp = await page.waitForSelector('ytmusic-player-page', { state: 'attached', timeout: 15000 }).then(() => true, () => false);
              await page.waitForFunction(() => !!document.querySelector('ytmusic-miniplayer, ytmusic-player-bar'), null, { timeout: 15000 }).catch(() => {});
              rec.bar = await barOf(page);
              await page.evaluate(() => {
                const v = document.querySelector('video'); if (v) { v.muted = true; if (v.paused) v.play().catch(() => {}); }
                const b = document.querySelector('#play-pause-button, ytmusic-miniplayer .ytmusicPlayerControlsPlayPauseButton button');
                if (v && v.paused && b) b.click();
              }).catch(() => {});
              const a = await mediaTimes(page).catch(() => []); await page.waitForTimeout(2500); const b = await mediaTimes(page).catch(() => []);
              rec.playback = b.some((x, i) => a[i] !== undefined && x > a[i] + 0.2);
              rec.reached = booted() && pageUp && rec.bar !== 'none';
            } else {
              await page.goto(BASE + t.path, { waitUntil: 'commit' });
              await settle(); await checkEnv();
              if (t.kind === 'interaction') {
                try { await withDeadline(t.open(page), 45000, `open ${t.name}`); rec.reached = booted(); }
                catch (e) { rec.reached = false; rec.note += `open failed: ${String(e.message).split('\n')[0].slice(0, 120)}; `; }
                if (PLAYER_SCREENS.includes(t.name)) { rec.playback = false; rec.note += 'mock media (fixture has no real playback); '; }
                await page.waitForTimeout(1200);
              } else rec.reached = booted();
              rec.bar = await barOf(page).catch(() => null);
            }
            try { await countInto(page, sels, rec); }
            catch (e) { await page.evaluate(() => document.querySelectorAll('video,audio').forEach((m) => m.pause())).catch(() => {}); await countInto(page, sels, rec); rec.note += 'paused media to count; '; }
            if (t.kind === 'route' && rec.reached) {
              for (let k = 0; k < 5; k++) { await page.mouse.move(640, 400); await page.mouse.wheel(0, 700); await page.waitForTimeout(500); await countInto(page, sels, rec); }
            }
          })(), 150000, `screen ${t.name}`);
        } catch (e) { rec.reached = false; rec.note += `error: ${String(e.message).split('\n')[0].slice(0, 160)}; `; }
        finally { await ctx?.close().catch(() => {}); }
        console.error(`  ${t.name.padEnd(20)} ${Math.round((Date.now() - ts) / 1000)}s reached=${rec.reached} playback=${rec.playback} bar=${rec.bar} roots=${rec.roots} matched=${Object.keys(rec.counts).length}/${sels.length} ${rec.note}`);
      if (rec.reached) break;
      }
      screens.push(rec);
    }
  } finally { await browser.close().catch(() => {}); }
  const out = {
    version: 1, kind, arm: live ? 'live' : arm, inventoryHash: inv.hash, selectorCount: sels.length,
    expectedScreens: targets.map((t) => t.name), partial: !!only, only: only || null, startedAt: new Date(t0).toISOString(),
    durationMs: Date.now() - t0, shadowTraversed: true,
    shadowNote: 'open shadow roots traversed recursively; per-root querySelectorAll (selectors spanning a shadow boundary cannot match)',
    screens,
  };
  const file = passFile(live ? 'live' : `fixture-${arm}`);
  fs.writeFileSync(file, JSON.stringify(out, null, 1));
  console.log(`wrote ${file}${only ? '  (PARTIAL: --only; --report will refuse it)' : ''}`);
  console.log(`shadow DOM traversed: yes (max open shadow roots on one screen: ${Math.max(0, ...screens.map((s) => s.roots))})`);
}

// ───────────────────────── bundles ─────────────────────────
const SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
function linkedUrls(html) {
  const urls = new Set(), add = (u) => { try { const x = new URL(u.replace(/&amp;/g, '&'), 'https://music.youtube.com/'); if (/(^|\.)youtube\.com$/.test(x.hostname) && /\.(js|css)(\?|$)|\/s\/_\/ytmusicweb\/|\/s\/player\//.test(x.pathname + x.search)) urls.add(x.href); } catch {} };
  for (const m of html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/g)) add(m[1]);
  for (const m of html.matchAll(/<link[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/g)) add(m[1]);
  for (const m of html.matchAll(/<link[^>]*href=["']([^"']+)["'][^>]*rel=["']stylesheet["']/g)) add(m[1]);
  for (const m of html.matchAll(/"(\/s\/(?:player|f[0-9a-f]+)\/[^"]+\.(?:js|css))"/g)) add(m[1]);
  return [...urls];
}
async function getText(url, ms) {
  const r = await fetch(url, { headers: { 'user-agent': SAFARI_UA, 'accept-language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}
async function runBundles() {
  const inv = buildInventory(), an = inv.branches.map(analyze);
  const urls = new Map(); // url -> origin label
  for (const shell of ['shell-literal.html', 'shell-hashed.html']) {
    for (const u of linkedUrls(fs.readFileSync(path.join(HERE, 'fixtures', 'yt-static', shell), 'utf8'))) if (!urls.has(u)) urls.set(u, `vendored ${shell}`);
  }
  try { // today's shell, cookieless (no auth.json): bundles it links to may be newer than the vendored shells
    const html = await getText('https://music.youtube.com/', 25000);
    for (const u of linkedUrls(html)) if (!urls.has(u)) urls.set(u, 'live shell');
  } catch (e) { console.error(`live shell fetch failed (${e.message}); using vendored shell URLs only`); }
  fs.mkdirSync(path.join(CACHE, 'bundles'), { recursive: true });
  const sources = [], corpus = []; let kindJs = 0, kindCss = 0;
  for (const [url, origin] of urls) {
    const file = path.join(CACHE, 'bundles', sha(url) + '.txt'), kind = /\.css|\/ss\//.test(url) ? 'css' : 'js';
    const rec = { url: url.replace(/\?.*/, '').slice(0, 200), origin, kind, file, ok: false, bytes: 0 };
    try {
      let text; if (fs.existsSync(file) && !flag('--refresh')) text = fs.readFileSync(file, 'utf8'); else { text = await getText(url, 60000); fs.writeFileSync(file, text); }
      rec.ok = true; rec.bytes = text.length; corpus.push({ label: `${kind}:${rec.url.split('/').slice(-1)[0].slice(0, 40)}`, text, kind });
      if (kind === 'js') kindJs++; else kindCss++;
    } catch (e) { rec.error = e.message; }
    console.error(`  ${rec.ok ? 'ok ' : 'ERR'} ${kind} ${rec.bytes}B ${rec.url}${rec.error ? ' ' + rec.error : ''}`);
    sources.push(rec);
  }
  // vendored CSS for BOTH arms + player css: one live fetch only returns one arm
  for (const f of ['ytmusic-literal.css', 'ytmusic-hashed.css', 'www-player.css']) {
    const text = fs.readFileSync(path.join(HERE, 'fixtures', 'yt-static', f), 'utf8');
    corpus.push({ label: `css:vendored/${f}`, text, kind: 'css' }); sources.push({ url: `vendored ${f}`, origin: 'vendored', kind: 'css', ok: true, bytes: text.length });
  }
  const tokens = {};
  for (const a of an) for (const t of allTokens(a)) {
    if (tokens[t]) continue;
    tokens[t] = { in: corpus.filter((c) => c.text.includes(t)).map((c) => c.label) };
  }
  const out = { version: 1, inventoryHash: inv.hash, fetchedAt: new Date().toISOString(), complete: kindJs >= 1 && kindCss >= 1, liveJs: kindJs, liveCss: kindCss, sources, tokens };
  fs.writeFileSync(path.join(CACHE, 'bundles.json'), JSON.stringify(out, null, 1));
  const absent = Object.entries(tokens).filter(([, v]) => !v.in.length).map(([k]) => k);
  console.log(`bundles: ${kindJs} JS + ${kindCss} CSS fetched (+3 vendored CSS); ${Object.keys(tokens).length} tokens checked, ${absent.length} absent: ${absent.join(', ') || '(none)'}`);
  console.log(`wrote ${path.join(CACHE, 'bundles.json')}${out.complete ? '' : '  (INCOMPLETE: no live JS or CSS fetched — tokens will read as unknown)'}`);
}

// ───────────────────────── report ─────────────────────────
function loadJson(f, what) {
  if (!fs.existsSync(f)) throw new Error(`--report: missing ${what} (${f}). Run the corresponding pass first.`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
function runReport(outPath) {
  const inv = buildInventory(), an = inv.branches.map(analyze);
  const passes = {
    'fixture literal': loadJson(passFile('fixture-literal'), 'literal fixture pass (--arm literal)'),
    'fixture hashed': loadJson(passFile('fixture-hashed'), 'hashed fixture pass (--arm hashed)'),
    live: loadJson(passFile('live'), 'live pass (--live)'),
  };
  const bundles = loadJson(path.join(CACHE, 'bundles.json'), 'bundle token check (--bundles)');
  const problems = [];
  for (const [k, p] of Object.entries(passes)) {
    if (p.inventoryHash !== inv.hash) problems.push(`${k}: inventory hash ${p.inventoryHash} != current ${inv.hash} (sources changed; rerun)`);
    if (p.partial) problems.push(`${k}: PARTIAL run (--only ${p.only}); rerun without --only`);
    const have = new Set(p.screens.map((s) => s.name));
    const miss = p.expectedScreens.filter((n) => !have.has(n)); if (miss.length) problems.push(`${k}: screens missing: ${miss.join(', ')}`);
  }
  if (bundles.inventoryHash !== inv.hash) problems.push(`bundles: inventory hash ${bundles.inventoryHash} != current ${inv.hash}`);
  if (problems.length) throw new Error('--report refuses to merge:\n  ' + problems.join('\n  '));

  let censusBoth = true, censusNote = 'support both (census.md says so)';
  if (fs.existsSync(CENSUS)) { censusBoth = /Verdict:\s*support both/i.test(fs.readFileSync(CENSUS, 'utf8')); censusNote = censusBoth ? 'census: `Verdict: support both` -> old-bar rules exempt from dead' : 'census: no `support both` verdict -> old-bar rules judged normally'; }
  else { censusNote = 'census.md MISSING -> treated as support both (conservative)'; console.error('warning: ' + censusNote); }

  const exercised = (entry) => Object.entries(passes).some(([, p]) => p.screens.some((s) => entry.screens.includes(s.name) && s.reached && (!entry.needsPlayback || s.playback === true)));
  const routesComplete = Object.fromEntries(Object.entries(passes).map(([k, p]) => [k, p.screens.filter((s) => s.kind === 'route').every((s) => s.reached)]));
  const incompleteRoutes = Object.entries(routesComplete).filter(([, ok]) => !ok).map(([k]) => k);
  const rows = [];
  for (const a of an) {
    const m = {}; let total = 0, errored = null;
    for (const [k, p] of Object.entries(passes)) {
      const by = {}; let t = 0;
      for (const s of p.screens) {
        const v = s.counts[a.stripped]; if (v) { by[s.name] = v; t += v[0] + v[1]; }
        if (s.errs && s.errs[a.stripped]) errored = s.errs[a.stripped];
      }
      m[k] = { total: t, by }; total += t;
    }
    const why = [];
    let verdict;
    const states = STATE_TABLE.filter((e) => e.re.test(a.branch));
    const stateNotes = [], stateBad = [];
    if (a.statePseudos.length) stateBad.push(`pseudo :${[...new Set(a.statePseudos)].join(', :')} stripped (state not exercised)`);
    for (const e of states) {
      if (exercised(e)) { const hit = Object.entries(passes).flatMap(([k, p]) => p.screens.filter((s) => e.screens.includes(s.name) && s.reached && (!e.needsPlayback || s.playback === true)).map((s) => `${s.name}@${k}`)); stateNotes.push(`${e.id}: y (${hit.slice(0, 3).join(', ')})`); }
      else stateBad.push(`${e.id}: n (${e.screens.length ? 'no screen reached it' + (e.needsPlayback ? ' with playback' : '') : 'no harness screen exercises this'})`);
    }
    if (a.own) { verdict = 'own'; why.push('app-owned selector'); }
    else if (total > 0) verdict = 'live';
    else {
      verdict = 'suspect';
      if (errored) why.push(`selector invalid in WebKit: ${errored}`);
      if (a.barTarget && censusBoth) why.push('old-bar rule exempt (census: support both)');
      if (!a.tokens.tags.length && !a.tokens.classes.length) why.push('no custom-element/class token to check against bundles');
      if (incompleteRoutes.length) why.push(`incomplete route coverage in: ${incompleteRoutes.join(', ')}`);
      if (stateBad.length) why.push(...stateBad);
      const toks = allTokens(a);
      if (!bundles.complete) why.push('bundles incomplete (tokens unknown)');
      const present = toks.filter((t) => (bundles.tokens[t]?.in || []).length);
      const absent = toks.filter((t) => !(bundles.tokens[t]?.in || []).length);
      if (toks.length && present.length) why.push(`tokens still in bundles: ${present.join(', ')}${absent.length ? ` (absent: ${absent.join(', ')})` : ''}`);
      if (!why.length) verdict = 'dead';
    }
    rows.push({ a, m, verdict, why, stateNotes, absent: allTokens(a).filter((t) => !(bundles.tokens[t]?.in || []).length) });
  }
  const fmt = (x) => {
    if (!x.total) return '0';
    const parts = Object.entries(x.by).map(([n, v]) => `${n}:${v[0]}${v[1] ? `+${v[1]}sh` : ''}`);
    return `${x.total} [${parts.slice(0, 6).join(' ')}${parts.length > 6 ? ` +${parts.length - 6} more` : ''}]`;
  };
  const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const L = [];
  L.push('# Dead-CSS audit', '', `Inventory hash \`${inv.hash}\`; ${inv.branches.length} branches from ${inv.rules.length} rules. ${censusNote}.`, '');
  L.push('Shadow DOM: open shadow roots traversed per root (`+Nsh` = matches inside shadow roots). Selectors spanning a shadow boundary cannot match by this method.', '');
  L.push('## Pass health (reached / playback / bar)', '');
  for (const [k, p] of Object.entries(passes)) {
    L.push(`**${k}** (${p.startedAt}, ${Math.round(p.durationMs / 1000)}s): ` + p.screens.map((s) => `${s.name}=${s.reached ? 'ok' : 'FAIL'}${s.playback === true ? '+play' : ''}${s.bar && s.bar !== 'none' && PLAYER_SCREENS.includes(s.name) ? '/' + s.bar : ''}${s.aliasOf ? '(alias)' : ''}`).join(' '), '');
  }
  L.push('## Rows', '', '| # | source file:line | selector branch | literal | hashed | live | state exercised | bundle tokens absent | verdict | evidence |', '|---|---|---|---|---|---|---|---|---|---|');
  rows.forEach((r, i) => L.push(`| ${i + 1} | ${esc(r.a.file)}:${r.a.line} (${esc(r.a.source.replace(/ .*$/, '') === 'LightThemeEngine.swift' ? r.a.source.replace('LightThemeEngine.swift ', '') : r.a.source.replace(/^(YouTubeMusicWebView.swift|visualizer.js)\s*/, '$1 '))}) | \`${esc(r.a.branch)}\` | ${fmt(r.m['fixture literal'])} | ${fmt(r.m['fixture hashed'])} | ${fmt(r.m.live)} | ${esc(r.stateNotes.join('; ') || (r.why.some((w) => /not exercised|: n /.test(w)) ? 'n' : 'n/a (generic)'))} | ${esc(r.absent.join(', ') || '-')} | **${r.verdict}** | ${esc(r.why.join('; '))} |`));
  const counts = {}; for (const r of rows) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
  L.push('', '## Counts', '', ['dead', 'suspect', 'live', 'own'].map((v) => `- ${v}: ${counts[v] || 0}`).join('\n'), `- total branches: ${rows.length}`, '');
  const half = new Map();
  for (const r of rows) { const k = `${r.a.file}:${r.a.line}|${r.a.source}`; (half.get(k) || half.set(k, []).get(k)).push(r.verdict); }
  const partial = [...half].filter(([, v]) => v.includes('dead') && v.some((x) => x !== 'dead'));
  L.push(`Half-dead rules (some branches dead, others not): ${partial.length}${partial.length ? '\n' + partial.map(([k]) => `- ${k.split('|')[0]}`).join('\n') : ''}`, '');
  fs.writeFileSync(outPath, L.join('\n'));
  console.log(`wrote ${outPath}: ${['dead', 'suspect', 'live', 'own'].map((v) => `${v}=${counts[v] || 0}`).join(' ')} of ${rows.length}`);
}

// ───────────────────────── main ─────────────────────────
try {
  if (flag('--report')) { const o = opt('--report'); if (!o) throw new Error('--report needs an output path'); runReport(path.resolve(o)); }
  else if (flag('--bundles')) await runBundles();
  else if (flag('--live')) await runPass('live');
  else if (arm) {
    if (!['literal', 'hashed'].includes(arm)) throw new Error('--arm must be literal or hashed');
    if (flag('--dry')) { const inv = buildInventory(); if (flag('--list')) for (const b of inv.branches) console.log(`${b.file}:${b.line}\t${b.source}\t${b.branch}`); printInventory(inv); } else await runPass('fixture');
  } else throw new Error('usage: --arm literal|hashed [--dry] | --live | --bundles | --report <path>   (+ --only a,b, --refresh)');
} catch (e) { console.error(String(e.message || e)); process.exit(1); }
