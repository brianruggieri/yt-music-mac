import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

// Single source of truth: extract the light-theme engine JS straight out of the
// Swift file the app ships, so the harness always tests the exact code users run.
// The script lives in a Swift raw string literal: `static let script = #"""<JS>"""#`.
export function loadEngineScript() {
  const swiftPath = join(here, '..', '..', 'youtube-music-player', 'LightThemeEngine.swift');
  const swift = readFileSync(swiftPath, 'utf8');
  const open = swift.indexOf('#"""');
  const close = swift.lastIndexOf('"""#');
  if (open < 0 || close < 0 || close <= open) {
    throw new Error('Could not find the engine script delimiters in LightThemeEngine.swift');
  }
  return swift.slice(open + 4, close);
}

// The app's always-on CSS (scrollbars, theme crossfade, full-bleed rows) and the SHIPPED script
// that injects it, both read out of YouTubeMusicWebView.swift. Swift interpolations in the script
// are reproduced the way Swift evaluates them: `\(cssLiteral)` is the JSON-encoded CSS. Testing the
// real script (not a stand-in) matters: a backtick in a CSS comment once ended the old template
// literal, the script threw, and none of this CSS applied in the app while the harness, which
// injected the CSS its own way, stayed green.
export function loadAppCssParts() {
  const swiftPath = join(here, '..', '..', 'youtube-music-player', 'YouTubeMusicWebView.swift');
  const swift = readFileSync(swiftPath, 'utf8');
  const css = swift.match(/let css = """\n([\s\S]*?)\n\s*"""/);
  const js = swift.match(/let cssJs = """\n([\s\S]*?)\n\s*"""/);
  if (!css || !js) throw new Error('Could not find the app CSS / cssJs blocks in YouTubeMusicWebView.swift');
  const interpolations = [...js[1].matchAll(/\\\((\w+)\)/g)].map((m) => m[1]);
  const script = js[1].replace(/\\\((\w+)\)/g, (_, name) => {
    if (name === 'cssLiteral') return JSON.stringify(css[1]);
    if (name === 'css') return css[1];   // a raw splice, as an older version did
    throw new Error(`unknown Swift interpolation \\(${name}) in cssJs`);
  });
  return { css: css[1], script, interpolations };
}

// Init script for Playwright. It runs the shipped script once <html> exists: Playwright's WebKit
// runs init scripts before the root element exists, while WKWebView's document-start scripts
// already have it.
export function loadAppCssScript() {
  const { script } = loadAppCssParts();
  return `(function(){function run(){${script}}
if(document.documentElement){run();return;}
var mo=new MutationObserver(function(){if(document.documentElement){mo.disconnect();run();}});mo.observe(document,{childList:true});})();`;
}
