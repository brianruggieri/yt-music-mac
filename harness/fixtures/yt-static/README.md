# Vendored YouTube Music statics

Fixture mode (`../fixture.mjs`) freezes YouTube's *content* (fake youtubei responses).
Until these files existed it still booted from YouTube's **live** HTML shell and
**live** stylesheets, and both vary from load to load. That made the light-theme
screenshot gate nondeterministic. Fixture mode now serves the files in this folder
instead.

| File | What it is | Replaces |
|---|---|---|
| `shell-literal.html` | SPA document, literal CSS arm, scrubbed | every main-frame SPA document (`/`, `/explore`, `/watch`, `/channel/…`, …) |
| `shell-hashed.html` | SPA document, hashed CSS arm, scrubbed | same |
| `ytmusic-literal.css` | Main CSS bundle linked by `shell-literal.html` | `music.youtube.com/s/_/ytmusicweb/_/ss/…` (any `rs=`/`am=`) |
| `ytmusic-hashed.css` | Main CSS bundle linked by `shell-hashed.html` | same |
| `www-player.css` | Player stylesheet | `music.youtube.com/s/player/<hash>/www-player.css` |

The JS bundles stay live. They are immutable, and the shell names them by a fixed
`rs=` URL with a one-year cache lifetime. Fonts and the Google Fonts CSS also stay
live.

**Captured 2026-12-13 (both shells now boot the new bottom bar)**, Safari UA:

- hashed (cookieless fetch): `…/ss/k=ytmusicweb.yt_music_web.tn5CMn0xWak.L.W1.O/am=AAAAAAAADAAE/d=0/br=1/rs=ADGLRXJ14rvkVxi9RCEqQFHr-s8fbHsH-Q`.
- literal (**signed-in** document fetch, owner decision 2026-12-13): `…/ss/k=ytmusicweb.yt_music_web.tn5CMn0xWak.L.W1.O/am=AAAAAAAATAAC/d=0/br=1/rs=ADGLRXKfjxslCuG3zcd387pQXVJ9RIyFTA`. Why signed-in: 0 of 15 cookieless literal loads ever carried the miniplayer experiment, while the owner's signed-in session showed it 3 of 3, so a cookieless refresh cannot produce a literal miniplayer shell. The raw response stays in the gitignored `fixtures/capture/`; only the scrubbed shell is vendored, after `scrub.mjs`, `tests/scrub.spec.js` and an identifier grep all passed. The CSS and player CSS were downloaded cookieless.
- Both shells carry experiment **`52391037`**, which boots `<ytmusic-miniplayer>` in place of `<ytmusic-player-bar>` (correlation, not proven cause), and neither carries `52231202` or `52298201`. Render-checked through the fixture: 1 `ytmusic-miniplayer`, 0 `ytmusic-player-bar`, on both arms.
- player: both shells name `/s/player/b6fad11a/www-player.css`, which is the one shared file the fixture serves to both arms (they match).
- `refresh.mjs` requires `52391037`, counts and paces every request (1 s apart; 80 document fetches per arm cookieless, 3 signed-in), stops on 3 consecutive 302s, render-checks the candidate before publishing, and reports per-arm outcomes (exit 1 if any arm failed).

**Captured 2026-12-07** (superseded by the 2026-12-13 captures above; kept for history; logged out, Safari UA, cold cookieless loads) with
`refresh.mjs`:

- literal: `…/ss/k=ytmusicweb.yt_music_web.PG6ctKKxuNw.L.W1.O/am=AAAAAAAATAAC/d=0/rs=ADGLRXJ8UVMytOmu7bzfsBR1vWqdDn-t2A`, JS `rs=ADGLRXIaL8VX_pZdi7yFhxK3xyDg_Eqe0A`
- hashed: `…/ss/k=ytmusicweb.yt_music_web.PG6ctKKxuNw.L.W1.O/am=AAAAAAAADAAE/d=0/rs=ADGLRXJFVXy8vVYNzzJfkntUjeSl-bfzLQ`, JS `rs=ADGLRXIUVlhLsjwLFUOd60ZXV3OG68VTPw`
- player: `/s/player/4478f82b/www-player.css`. The `65ba00d2`, `eee434ad` and `11d0f1cd` hashes served byte-identical files that day.

### What the shells are scrubbed of

`scrub.mjs` (run by `refresh.mjs` on every capture, and runnable on its own to re-scrub the
committed shells in place) removes everything machine-, visitor- or session-specific:

- **Removed / normalised (signed-in account state):** a signed-in document carries keys a cookieless one does not have. `scrub()` removes them (value and all, including the `UPLOADS_TOS_DIALOG` config and the `consistencyTokenJars` array): `ID_TOKEN`, `SESSION_INDEX`, `LOGIN_INFO`, `USER_SESSION_ID`, `authorizedUserIndex`, `USER_HAS_UPLOADS`, `LOG_STICKINESS`, `UPLOADS_TOS_CONSENT`, `UPLOADS_TOS_DIALOG`, `termsOfServiceConsent`, `consistencyTokenJars`, `encryptedTokenJarContents`; and sets `LOGGED_IN` and `ACTIVE_ACCOUNT_CAN_UPLOAD` to `false`, the cookieless value (`fixture.mjs` flips `LOGGED_IN` to `true` itself, the same on both arms). `assertScrubbed()` refuses a shell with any of those keys or with either boolean `true`. Experiment ids and flags are NOT touched, so the literal shell keeps the signed-in cohort's experiment list; at runtime the two arms' `window.ytcfg.data_` then differ only in `EXPERIMENT_FLAGS` entries (10 flags, e.g. `music_web_enable_player_queue_native_reordering` on hashed only) and in the per-load `watchTIMING_ACTION`.
- **Blanked:** the request's IP address (`remoteHost`), visitor identifiers
  (`VISITOR_DATA`, `visitorData`, `DATASYNC_ID`, `datasyncId`), session tokens (`XSRF_TOKEN`,
  `ID_TOKEN`, `SESSION_INDEX`, `DELEGATED_SESSION_ID`), account fields (`email`, `accountName`,
  `channelId`, `CHANNEL_ID`, `LOGGED_IN_USER`), per-visitor
  experiment/rollout IDs (`deviceExperimentId`, `rolloutToken`, `appInstallData`),
  per-load logging IDs (`EVENT_ID`, `clickTrackingParams`), the per-load config-cache
  blobs (`SERIALIZED_CLIENT_CONFIG_DATA`, `SERIALIZED_COLD_HASH_DATA`,
  `SERIALIZED_HOT_HASH_DATA`, `configData`), and the `ytAtN({'T': …})` attestation token.
- **Rewritten:** the CSP nonces (random per response) are replaced with one fixed value, so
  nonce'd tags still match each other. YouTube's public web-client API key
  (`INNERTUBE_API_KEY` / `innertubeApiKey`, an `AIza…` Google key shape) is replaced with
  `FIXTURE_INNERTUBE_KEY`; fixture mode serves the youtubei calls it needs locally.
- **Dropped:** the server-rendered initial data, which is YouTube's logged-out home and
  guide; fixture mode discards it anyway.
- **Kept on purpose:** `serializedExperimentIds` and the experiment flags, because they
  decide the arm and the layout, and `TIME_CREATED_MS`, which is a capture timestamp, not an
  identifier.

Key matching tolerates whitespace around the colon, single or double quotes, an unquoted key, the `ytcfg.set('KEY', 'value')` setter spelling and the escaped JSON-in-a-string form.
`assertScrubbed()` also refuses identity-shaped values under ANY key: a `googleusercontent.com` / `ggpht.com` host, a channel id (`UC` + 22 url-safe characters), a 19+ digit number, `SAPISIDHASH`. (It cannot recognise a display name by shape; `displayName`, `USER_DISPLAY_NAME`, `userName`, `givenName`, `fullName`, `onBehalfOfUser`, `gaiaId`, `obfuscatedGaiaId`, `GAIA_ID` and `channelHandle` are refused by key when populated.) It refuses a shell that still holds a value for any blanked field, an
attestation token (any quoting), a foreign nonce, server-rendered initial data (pushed or
inline), an IPv4 or IPv6 (full or compressed) address, an email address, or a secret shape
(`AIza…` Google key, `ya29.` OAuth token, `AKIA…` AWS key, PEM block).
`tests/scrub.spec.js` feeds both functions adversarial inputs. The hashed shell is a logged-out capture; the literal one is a scrubbed signed-in capture (identifier grep: 0 hits).

```bash
node fixtures/yt-static/scrub.mjs fixtures/yt-static/shell-*.html   # re-scrub in place
```

## Why the shell had to be pinned too

YouTube chooses each of these per visitor, and each changes the render:

1. **CSS arm.** The HTML's `serializedExperimentIds` carries `52410357` for
   **literal** (plain colour literals) or `52410356` for **hashed**
   (`:root{--t<hex>:…}` + `var(--t<hex>)`). The split was about 50/50 over 60 cold
   loads, and the arm also switches the JS bundle.
2. **CSS module mask** (`am=`). An extra `…AAg` bit (about 12% of loads, in both arms,
   and no single experiment ID tracks it) changes medium buttons from 36px to 40px.
   The vendored CSS is the 36px build.
3. **Layout experiments.** With the CSS already vendored, about 1 in 5 loads still
   rendered a different layout: no document scrollbar (content 12px wider), greyed
   headings, and an artist header with a `MORE` link. Every one of those loads carried
   experiments `52231202`, `52298201` and `52391037`. These are JS and HTML flags, not
   CSS, so only a pinned shell removes them. This was the source of the "2–4px layout
   flakes" and of the large home/explore/artist-detail diffs.

With the shell pinned, the arm, the experiment flags and the JS bundle URL are all
fixed, and repeat loads render identically.

## Selecting the arm

```bash
YTM_CSS_ARM=literal npm test     # default (also what the pre-push hook runs)
YTM_CSS_ARM=hashed  npm test
```

Both arms are gated against **one** baseline set. The engine resolves the hashed
variables, so the themed render should be identical. If an arm needs its own baseline,
treat that as an engine bug before forking the snapshots.

## Census (live canary)

`node fixtures/yt-static/census.mjs [samples]` makes cold loads of music.youtube.com
within a time budget (`CENSUS_BUDGET_S`, default 360 s, under the job's 10 min) and
always prints the arm shares, the builds and the player hashes. In Actions it raises a
`::warning` for:

- a build **signature** (arm + hashed variables + medium-button height) not in
  `known-arms.json`. It detects structural changes of that kind, not every new deploy: a
  new `rs=` or `am=` with a known signature is only a `::notice`
- a load in neither arm, or in both
- one arm reaching 100% of at least 15 successful loads, which suggests the experiment ended
- incomplete coverage (failed loads, or the budget running out), reported separately

Rows with `"vendored": null` are the 40px-button builds (about 12% of loads). They are
listed so the census doesn't warn on them every week; the summary marks them
`known, not vendored`. The gate pins the 36px builds.

`known-arms.json` keys builds on arm plus structural signature (hashed variables
yes/no, button px), not on `rs=`, because `rs=` changes with every deploy. The weekly
canary runs the census as its own job. Every live test also gets a `yt-css-arm`
annotation in the report.

## Refreshing

Refresh when the census flags a new build, when an arm ends, or when the gate starts
failing because YouTube's live JS no longer matches the vendored shell. That shows up
as unstyled or missing elements, or a shell whose JS URL 404s.

1. Cookieless: `node fixtures/yt-static/refresh.mjs` (both arms) or add `literal`/`hashed`.
   Each arm needs a load that is in that arm, links that arm's `am=` from `known-arms.json`,
   carries `52391037` and none of `AVOID_EXPERIMENTS`. Cookieless the literal arm almost never
   qualifies (0 of 15), so for literal use the signed-in mode:
   `YTM_AUTH=auth.json node fixtures/yt-static/refresh.mjs literal` (at most 3 document fetches,
   `auth.json` is a Playwright storage state, gitignored). Add `--dry-run` to publish nothing, or
   `--from-raw=fixtures/capture/<raw>.html` to reuse a captured document. Either way it scrubs the
   shell, downloads the CSS (`text/css`, size floor, known selector), render-checks the CANDIDATE
   and only then writes the files together via temp-file renames.
2. If YouTube has moved the base `am=`, update `known-arms.json` first. Use the census
   output to find the new value.
3. Update the capture date and URLs above, and re-check each vendored build's `layout` in `known-arms.json` (content width, document gutter, `html` overflow-y, the scrolling element and its gutter, measured on Home at 1280×800). The "layout frame" test in `tests/fixture-guard.spec.js` fails when they change; that means every screenshot baseline will move (the last such change, 12 px more content width, moved 16 of them by 4-8%).
4. Run the gate on both arms. Eyeball any expected-vs-actual diffs, and re-baseline
   only from fixture content, never from a live or personal capture.

If YouTube ends the CSS experiment, delete the dead arm's shell and CSS, its
`CSS_ARMS` entry and its row in `known-arms.json`.

## Known limitations / follow-ups

Found in the PR #47 re-review and deliberately left for a follow-up:

- **refresh.mjs publish order.** Files are validated before anything is written, but the
  final renames are sequential (shell first). A failure between renames can still leave a
  new shell next to the old CSS. Staging files use fixed names (`.<file>.tmp`), so two
  overlapping refreshes, even for different arms, can collide on `.www-player.css.tmp`.
  Run one refresh at a time and check `git diff --stat` afterwards.
- **Scrub blind spots outside YT's current format.** `scrub()`/`assertScrubbed()` match
  quoted keys (plain or escaped JSON). They miss a visitor string under an unquoted JS
  property, a `ytAtN` call written with extra whitespace before `(`, IPv6 written as `::`
  followed by seven groups, and a spaced `initialData.push (` call outside the canonical
  SSR block. The committed shells pass a manual inspection; a capture in a new format
  should be read by a human before committing.
- **Search text containing `</script>`.** `INITIAL_ENDPOINT` is double JSON-encoded, which
  escapes it for JavaScript but not for HTML, so a search query with a literal `</script>`
  would end the inline script early. No spec searches for that.
- **Guard attribution is context-wide.** `assertFixtureRoute` checks the last main-frame
  navigation of the whole browser context, so a second tab can make a correct page fail,
  and an in-app (same-document) navigation is checked against the original boot endpoint.
  The specs use one page per test and assert content separately.
