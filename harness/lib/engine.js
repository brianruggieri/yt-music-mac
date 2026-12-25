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

// The app's always-on CSS (scrollbars, theme crossfade, full-bleed rows), extracted from the
// `let css = """ ... """` block in YouTubeMusicWebView.swift. Returns an init script that
// appends it at document start, the way the app's WKUserScript does. Only specs that test that
// CSS inject it; the snapshot specs predate it and run without it.
export function loadAppCssScript() {
  const swiftPath = join(here, '..', '..', 'youtube-music-player', 'YouTubeMusicWebView.swift');
  const swift = readFileSync(swiftPath, 'utf8');
  const m = swift.match(/let css = """\n([\s\S]*?)\n\s*"""/);
  if (!m) throw new Error('Could not find the app CSS block in YouTubeMusicWebView.swift');
  const css = JSON.stringify(m[1]);
  // Playwright's WebKit runs init scripts before <html> exists (WKWebView's document-start
  // scripts already have it), so wait for the root element before appending.
  return `(function(){function add(){var s=document.createElement('style');s.id='ytm-app-css';s.textContent=${css};document.documentElement.appendChild(s);}
if(document.documentElement){add();return;}
var mo=new MutationObserver(function(){if(document.documentElement){mo.disconnect();add();}});mo.observe(document,{childList:true});})();`;
}
