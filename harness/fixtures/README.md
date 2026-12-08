# Deterministic fixtures

Freezes music.youtube.com content so the light-theme harness renders the **same
screens every run** (no rotating personalized content, no real PII), under a
consistent invented user — **Alex Rivera**.

## How it works

1. **Capture** (once, gitignored): real youtubei responses live in `capture/`
   (`browse-*`, `next`, `player`, `account_menu`, `guide`, `search*`). They contain
   real account data, so `capture/` is `.gitignore`d.
2. **Transform** (`transform.mjs`): a single recursive walker rewrites every content
   field — `musicResponsiveListItemRenderer` / `musicTwoRowItemRenderer` / queue /
   now-playing / account identity / sidebar / search — from the `fake-user.json` pool,
   points every thumbnail at a black-square sentinel, and scrubs names / avatars /
   `visitorData`. `build-fixtures.mjs` runs it over `capture/` → committable `data/*.json`.
3. **Serve** (`fixture.mjs` → `installFixture(context)`):
   - `youtubei/v1/{browse,search,next,player,account_menu,guide,...}` → the matching
     `data/*.json` (browse keyed by gunzipped `browseId`).
   - album art → 1×1 black SVG (kept a real `<img>` box so play-button/overlay
     detection still fires "over media"); avatar → `fake-avatar.svg`.
   - every main-frame SPA document → a **vendored, scrubbed shell** (`yt-static/shell-<arm>.html`)
     with `YTMUSIC_INITIAL_DATA` emptied, so cold-loaded home/explore/moods/guide re-fetch
     via XHR and get the fake fixtures too (no in-page hooking). The route's
     `INITIAL_ENDPOINT` is derived from the URL (`endpointForUrl`); the live document is
     never fetched. A URL shape with no mapping is **refused** (HTTP 500 + recorded error),
     never booted as Home.
   - any other YouTube document or stylesheet the routes don't claim is refused the same way
     (`live-fallthrough`), and the cookie-setting manifest / service-worker / `establish_zw`
     requests are aborted, so no live visitor cookie enters the context.
   - `assertFixtureRoute(page, info)` runs after every fixture test and fails it on a refused
     request, a live visitor cookie, or a page whose booted `INITIAL_ENDPOINT` isn't the one
     for its URL. `tests/fixture-guard.spec.js` proves each of those fails.
   - YT's main + player stylesheets → the vendored copies in `yt-static/`, for the arm
     chosen by `YTM_CSS_ARM` (`literal` default, or `hashed`). See `yt-static/README.md`.

## Rebuild after re-capturing

```bash
node fixtures/build-fixtures.mjs     # capture/ -> data/
```

## Use in a test / screenshot

```js
import { installFixture } from './fixtures/fixture.mjs';
await installFixture(context);       // before creating the page
```

See `demo.mjs` for a full example (`node fixtures/demo.mjs`).

## What's real vs fake

Fake: all titles, artists, albums, durations, view counts, playlists, the account
name/handle/avatar, now-playing, search results + suggestions, album art (black).
Kept: shelf section titles ("Listen again", "Quick picks"), mood chips, and opaque
`trackingParams` (load-bearing, non-personal).
