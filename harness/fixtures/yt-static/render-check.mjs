// Render the vendored shell of one arm through the fixture machinery (offline for the
// shell/CSS, live JS bundle) and report which bottom player bar it booted.
//   node fixtures/yt-static/render-check.mjs hashed
// The CLI prints the state and exits 0 for either bar; a non-zero exit means "could not
// render" (no bar appeared, or a fixture error). Callers decide whether a bar is acceptable.
//
// renderBar(arm, candidate) can render a CANDIDATE that is not on disk yet:
// candidate = { shell, css, player } (strings). Page-level routes take precedence over the
// context-level fixture routes, so the candidate is served instead of the vendored files and
// nothing is published until the check passes (refresh.mjs relies on this).
import { webkit, devices } from '@playwright/test';
import { installFixture, endpointForUrl, CSS_ARMS } from '../fixture.mjs';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);   // see installFixture: WebKit needs it to decode UTF-8 CSS
const WATCH = 'https://music.youtube.com/watch?v=dQw4w9WgXcQ';

export async function renderBar(arm, candidate) {
  process.env.YTM_CSS_ARM = arm;
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext({ ...devices['Desktop Safari'], viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await installFixture(context, page);
    if (candidate) {
      const css = { 'content-type': 'text/css; charset=UTF-8' };
      if (candidate.css) await page.route(/music\.youtube\.com\/s\/_\/ytmusicweb\/_\/ss\//, (r) =>
        r.fulfill({ status: 200, headers: css, body: Buffer.concat([BOM, Buffer.from(candidate.css)]) }));
      if (candidate.player) await page.route(/(music|www)\.youtube\.com\/s\/player\/[^/]+\/www-player\.css/, (r) =>
        r.fulfill({ status: 200, headers: css, body: Buffer.concat([BOM, Buffer.from(candidate.player)]) }));
      if (candidate.shell) await page.route(/^https:\/\/music\.youtube\.com\//, (route) => {
        const req = route.request();
        if (req.resourceType() !== 'document' || req.frame().parentFrame() !== null) return route.fallback();
        const html = candidate.shell
          .replace(/"INITIAL_ENDPOINT"\s*:\s*"(?:[^"\\]|\\.)*"/, () => `"INITIAL_ENDPOINT":${JSON.stringify(JSON.stringify(endpointForUrl(req.url())))}`)
          .replace("'YTMUSIC_INITIAL_DATA': initialData", "'YTMUSIC_INITIAL_DATA': []")
          .replace('"LOGGED_IN":false', '"LOGGED_IN":true');   // same faked-signed-in flip as fixture.mjs
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      });
    }
    await page.goto(WATCH, { waitUntil: 'commit' });
    await page.waitForFunction(() => document.querySelector('ytmusic-miniplayer, ytmusic-player-bar'), null, { timeout: 30_000 });
    return await page.evaluate(() => ({
      miniplayer: document.querySelectorAll('ytmusic-miniplayer').length,
      playerBar: document.querySelectorAll('ytmusic-player-bar').length,
    }));
  } finally { await browser.close(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arm = process.argv[2];
  if (!CSS_ARMS[arm]) throw new Error(`usage: render-check.mjs ${Object.keys(CSS_ARMS).join('|')}`);
  console.log(`${arm}: ${JSON.stringify(await renderBar(arm))}`);   // throws (non-zero) if it cannot render
}
