// Stream smoother: makes the Song<->Video mode toggle audibly seamless.
//
// YT tears the media element down on toggle (~250-450ms silence, upstream, measured
// identical in plain Chrome — see .claude/plans/seamless-mode-switch.md). Two modules
// mask it: an MSE audio BRIDGE that replays retained bytes of the outgoing stream
// across the gap, and a LOUDNESS layer that matches the two differently-mastered
// uploads' levels. Both are fail-silent: any error degrades to the (visually masked)
// gap, never broken playback.
//
// MUST inject at document START, main frame only: the fetch hook has to see the first
// /youtubei/v1/player call and the prototype patches must precede YT's player boot.
// Spec + review history: .claude/plans/seamless-mode-switch.md (4 codex rounds).
(function () {
    'use strict';
    if (!/(^|\.)music\.youtube\.com$/.test(location.hostname)) return;
    if (window.__streamSmoother) return;

    // Kill switches. Pre-seeded values win, and the pre-seeded OBJECT keeps its
    // identity — a caller holding the object it seeded can still flip switches.
    // A frozen/sealed seed must not throw the installer (strict mode): missing keys
    // then read undefined => that feature stays off, which is the fail-safe direction.
    var flags = window.__smootherFlags = window.__smootherFlags || {};
    try {
        if (!('bridge' in flags)) flags.bridge = true;
        if (!('loudness' in flags)) flags.loudness = true;
        // Warm RUN (spec Revision 3a): a warm bridge plays silently during hover so no
        // seek is left for swap-out. Default OFF until the R12' release gate (Now
        // Playing, media keys, CPU) passes in-app; off == the Revision 2 build.
        if (!('warmRun' in flags)) flags.warmRun = false;
        // Retention/coverage-miss diagnostics. Off in release; the DEBUG toggle probe
        // seeds it on so the extra bookkeeping never runs on the latency-sensitive path.
        if (!('diag' in flags)) flags.diag = false;
    } catch (e) {}

    // ---- telemetry ---------------------------------------------------------------
    function emit(module, event, detail) {
        try {
            document.dispatchEvent(new CustomEvent('ytm-smoother',
                { detail: Object.assign({ module: module, event: event, t: Math.round(performance.now()) }, detail || {}) }));
        } catch (e) {}
    }

    // ---- loudness metadata cache (fetch hook + cold-load seed) -------------------
    // videoId -> {loudnessDb, perceptualLoudnessDb, ts}. Looked up by videoId ONLY —
    // response arrival order is never treated as "active stream" identity.
    var loudnessCache = new Map();
    var LOUDNESS_CACHE_MAX = 20;

    function cacheLoudness(videoId, audioConfig) {
        if (!videoId || !audioConfig) return;
        if (typeof audioConfig.loudnessDb !== 'number' && typeof audioConfig.perceptualLoudnessDb !== 'number') return;
        loudnessCache.delete(videoId);                       // refresh LRU position
        loudnessCache.set(videoId, {
            loudnessDb: audioConfig.loudnessDb,
            perceptualLoudnessDb: audioConfig.perceptualLoudnessDb,
            ts: Date.now()
        });
        while (loudnessCache.size > LOUDNESS_CACHE_MAX) {
            loudnessCache.delete(loudnessCache.keys().next().value);
        }
        emit('loudness', 'cached', { videoId: videoId, loudnessDb: audioConfig.loudnessDb, perceptualLoudnessDb: audioConfig.perceptualLoudnessDb });
        if (flags.loudness) loudnessOnCached(videoId);        // staging hook (loudness module)
    }

    function harvestPlayerResponse(pr) {
        try {
            if (!pr) return;
            var vid = pr.videoDetails && pr.videoDetails.videoId;
            var ac = pr.playerConfig && pr.playerConfig.audioConfig;
            cacheLoudness(vid, ac);
        } catch (e) {}
    }

    var origFetch = window.fetch;
    window.fetch = function () {
        // Call-original-exactly-once: our work happens on the returned promise; the
        // original is invoked a single time and its result/throw passes through.
        var result = origFetch.apply(this, arguments);
        try {
            var url = arguments[0] && (typeof arguments[0] === 'string' ? arguments[0] : arguments[0].url);
            if (url && url.indexOf('/youtubei/v1/player') !== -1) {
                result.then(function (res) {
                    try { res.clone().json().then(harvestPlayerResponse, function () {}); } catch (e) {}
                }, function () {});
            }
        } catch (e) {}
        return result;
    };

    // YT Music on WebKit issues /youtubei/v1/player via XHR, not fetch (measured:
    // the fetch hook alone caught zero responses in-app). Same harvest, same
    // call-original-exactly-once discipline; the load listener is passive.
    if (typeof XMLHttpRequest !== 'undefined') {
        var origXhrOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (method, url) {
            try {
                if (typeof url === 'string' && url.indexOf('/youtubei/v1/player') !== -1 && !this.__smootherWatched) {
                    this.__smootherWatched = true;
                    this.addEventListener('load', function () {
                        try { harvestPlayerResponse(JSON.parse(this.responseText)); } catch (e) {}
                    });
                }
            } catch (e) {}
            return origXhrOpen.apply(this, arguments);
        };
    }

    // Cold-load track arrives embedded, not via fetch.
    function seedInitial() { harvestPlayerResponse(window.ytInitialPlayerResponse); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', seedInitial);
    else seedInitial();

    // ---- MediaSource ownership map ----------------------------------------------
    // objectURL -> MediaSource lets us resolve WHICH MediaSource is attached to the
    // main <video> (video.src lookup) so preload/ad sources are never bridged.
    var urlToMediaSource = new Map();            // capped; entries die with src rotation
    var ownedMedia = new WeakSet();              // bridge-owned MediaSource/SourceBuffer/elements: excluded from capture

    var origCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
        var url = origCreateObjectURL.apply(this, arguments);
        try {
            if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource && !ownedMedia.has(obj)) {
                urlToMediaSource.set(url, obj);
                if (urlToMediaSource.size > 8) urlToMediaSource.delete(urlToMediaSource.keys().next().value);
            }
        } catch (e) {}
        return url;
    };

    // ---- audio byte retention (appendBuffer hook) --------------------------------
    // Per audio SourceBuffer: ordered committed append history (arbitrary chunks — no
    // segment parsing), pending copy until updateend commits it, replayability flag.
    // 8MB TOTAL live budget, stop-retaining semantics (never evict a group's head;
    // whole non-attached groups evicted first). See spec §hook-layer-4.
    var RETAIN_BUDGET = 8 * 1024 * 1024;
    var retainedTotal = 0;
    var buffers = new Map();                     // SourceBuffer -> state
    var mediaSourceBuffers = new WeakMap();      // MediaSource -> [SourceBuffer]

    function bufState(sb) { return buffers.get(sb); }

    function dropGroup(ms) {
        var list = mediaSourceBuffers.get(ms) || [];
        list.forEach(function (sb) {
            var st = buffers.get(sb);
            if (st) { retainedTotal -= st.bytes; buffers.delete(sb); }
        });
    }

    function attachedMediaSource(videoEl) {
        try { return videoEl && videoEl.src ? urlToMediaSource.get(videoEl.src) : null; } catch (e) { return null; }
    }

    function evictForBudget(needed, keepMs) {
        if (retainedTotal + needed <= RETAIN_BUDGET) return true;
        // Evict whole groups not attached to the main video, oldest first.
        var mainVideo = document.querySelector('video');
        var attached = attachedMediaSource(mainVideo);
        urlToMediaSource.forEach(function (ms) {
            if (retainedTotal + needed <= RETAIN_BUDGET) return;
            if (ms !== attached && ms !== keepMs) dropGroup(ms);
        });
        return retainedTotal + needed <= RETAIN_BUDGET;
    }

    var origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mime) {
        var sb = origAddSourceBuffer.apply(this, arguments);
        try {
            if (ownedMedia.has(this)) { ownedMedia.add(sb); return sb; }
            var list = mediaSourceBuffers.get(this) || [];
            if (!list.length) {
                // First buffer on this MediaSource: arm lifecycle cleanup. Without it,
                // rotated-out MediaSources pin their SourceBuffer entries and byte
                // counts in the strong `buffers` Map forever (codex diff review #1).
                var msRef = this;
                this.addEventListener('sourceclose', function () { try { dropGroup(msRef); } catch (e) {} });
            }
            list.push(sb);
            mediaSourceBuffers.set(this, list);
            if (typeof mime === 'string' && mime.indexOf('audio/') === 0) {
                buffers.set(sb, {
                    mime: mime, ms: this, chunks: [], bytes: 0,
                    pending: null, replayable: true, lastAppendTs: 0,
                    sb: sb, diag: !flags.diag ? null : { appends: 0, skipped: 0, changeTypes: 0, abortsIdle: 0, abortsUpdating: 0, removes: 0, lastRemove: null, createdTs: Math.round(performance.now()) }
                });
                sb.addEventListener('updateend', function () {
                    var st = bufState(sb);
                    if (!st || !st.pending) return;
                    // Commit the pending copy: the append succeeded end-to-end.
                    if (evictForBudget(st.pending.byteLength, st.ms)) {
                        st.chunks.push(st.pending);
                        st.bytes += st.pending.byteLength;
                        retainedTotal += st.pending.byteLength;
                    } else if (st.bytes > 0) {
                        // Stop-retaining: keep committed head, mark tail-capped.
                        if (!st.capped) { st.capped = true; emit('retention', 'cap', { bytes: st.bytes }); }
                        st.replayable = st.replayable && true;   // history stays valid, just incomplete tail
                        st.tailIncomplete = true;
                    }
                    st.pending = null;
                });
                sb.addEventListener('error', function () {
                    var st = bufState(sb);
                    if (st) { st.pending = null; st.replayable = false; }
                });
            }
        } catch (e) {}
        return sb;
    };

    var origChangeType = SourceBuffer.prototype.changeType;
    if (origChangeType) {
        SourceBuffer.prototype.changeType = function (mime) {
            var r = origChangeType.apply(this, arguments);
            // Only after the native call succeeded: reset retention for this buffer.
            try {
                var st = bufState(this);
                if (st) {
                    retainedTotal -= st.bytes;
                    var dg = st.diag || (flags.diag ? {} : null);
                    if (dg) { dg.changeTypes = (dg.changeTypes || 0) + 1; dg.lastChangeTypeTs = Math.round(performance.now()); }
                    buffers.set(this, { mime: mime, ms: st.ms, chunks: [], bytes: 0, pending: null, replayable: true, lastAppendTs: 0, sb: this, diag: dg });
                    emit('retention', 'reset-changetype', { mime: mime, droppedBytes: st.bytes });
                }
            } catch (e) {}
            return r;
        };
    }

    var origAbort = SourceBuffer.prototype.abort;
    SourceBuffer.prototype.abort = function () {
        // Whether an append was in flight must be read BEFORE the native call clears it.
        var wasUpdating = false;
        try { wasUpdating = this.updating === true; } catch (e) {}
        var r = origAbort.apply(this, arguments);
        // abort() resets MSE parser state; bytes of an INTERRUPTED append are partially
        // consumed, so a concatenated replay across that boundary feeds the parser data
        // it discarded — invalidate. An IDLE abort (YT: every toggle, and before it
        // backfills behind a seek) still runs the reset: a media segment split across
        // earlier appends is dropped half-parsed. Measured (u8): YT appended 69.89s+,
        // aborted, re-sent init + 59.91s; a straight concatenated replay let the
        // truncated segment's mdat swallow the backfill, so the bridge lost the
        // playhead. Record the boundary; the replay resets its own parser there.
        try {
            var st = bufState(this);
            if (st) {
                st.pending = null;
                if (st.diag) { if (wasUpdating) st.diag.abortsUpdating++; else st.diag.abortsIdle++; }
                if (wasUpdating) { st.replayable = false; emit('retention', 'abort-nonreplayable', {}); }
                else {
                    var rs = st.resets || (st.resets = []);
                    if (st.chunks.length && rs[rs.length - 1] !== st.chunks.length) rs.push(st.chunks.length);
                }
            }
        } catch (e) {}
        return r;
    };

    // Passive: counts YT's own range removals (diagnostics for coverage misses).
    var origRemove = SourceBuffer.prototype.remove;
    if (origRemove) {
        SourceBuffer.prototype.remove = function (a, b) {
            var r = origRemove.apply(this, arguments);
            try { if (!flags.diag) return r; var st = bufState(this); if (st && st.diag) { st.diag.removes++; st.diag.lastRemove = [+(+a).toFixed(2), b === Infinity ? 'inf' : +(+b).toFixed(2)]; } } catch (e) {}
            return r;
        };
    }

    var origAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
        var st = null, copy = null, nonDefault = false;
        try {
            if (!ownedMedia.has(this)) {
                st = bufState(this);
                if (st && !st.capped) {
                    // Non-default append semantics change the resulting timeline in
                    // ways a plain byte replay can't reproduce — decline to bridge.
                    nonDefault = (this.timestampOffset !== 0) ||
                        (this.appendWindowStart !== 0) ||
                        (this.appendWindowEnd !== Infinity) ||
                        (this.mode === 'sequence');
                    var u8 = data instanceof ArrayBuffer ? new Uint8Array(data)
                        : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                        : null;
                    if (u8) copy = u8.slice();
                }
            }
        } catch (e) { st = null; }
        var r = origAppendBuffer.apply(this, arguments);
        // Pending becomes visible only after the native call returned without throwing.
        try {
            if (st) {
                if (st.diag) { st.diag.appends++; if (!copy || nonDefault) st.diag.skipped++; }
                if (nonDefault) { st.replayable = false; }
                else if (copy) { st.pending = copy; st.lastAppendTs = performance.now(); }
            }
        } catch (e) {}
        return r;
    };

    // ---- playback position tracker -----------------------------------------------
    // Capture-phase document listeners reach media elements without bubbling and
    // survive element replacement. Estimate = lastCt + elapsed*rate while advancing.
    var pos = { lastCt: 0, wallTs: 0, rate: 1, advancing: false, el: null };
    // Player-scoped identity: preview/ad <video>s outside ytmusic-player must not
    // drive position, swap qualification, or resets (codex diff review #3). When no
    // ytmusic-player exists (early load, harness stubs), accept any unowned video.
    function inPlayerScope(t) {
        try {
            if (!t.closest || !document.querySelector('ytmusic-player')) return true;
            return !!t.closest('ytmusic-player');
        } catch (e) { return true; }
    }
    function isMainVideo(t) { return t && t.tagName === 'VIDEO' && !ownedMedia.has(t) && inPlayerScope(t); }
    document.addEventListener('timeupdate', function (e) {
        if (!isMainVideo(e.target)) return;
        pos.lastCt = e.target.currentTime; pos.wallTs = performance.now();
        pos.rate = e.target.playbackRate; pos.advancing = !e.target.paused; pos.el = e.target;
        // Steady playback outside a swap keeps the stable id fresh; captured at swapOut
        // so a click-time URL flip can't masquerade the NEW id as the OLD one.
        if (!swap.active) stableId = currentVideoId() || stableId;
    }, true);
    ['waiting', 'pause', 'seeking', 'emptied'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            if (!isMainVideo(e.target)) return;
            if (pos.advancing) { pos.lastCt = estimatePos(); pos.wallTs = performance.now(); }
            pos.advancing = false;
        }, true);
    });
    ['playing', 'ratechange'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            if (!isMainVideo(e.target)) return;
            pos.lastCt = e.target.currentTime; pos.wallTs = performance.now();
            pos.rate = e.target.playbackRate; pos.advancing = !e.target.paused;
        }, true);
    });
    function estimatePos() {
        return pos.lastCt + (pos.advancing ? (performance.now() - pos.wallTs) / 1000 * pos.rate : 0);
    }

    // ---- swap window state ---------------------------------------------------------
    // Armed by visualizer.js's ytm-swapfade {phase:'out'}; both modules key off it.
    // generation increments per swap; handoverSeen latches the qualified handover
    // (emptied observed, then playing with ct>0) so async continuations can bail.
    //
    // `released` is a separate, stricter input than `emptiedSeen`: it opens only when
    // the element that was playing AT swap-out (outEl) lets go — its own `emptied`, or
    // it leaving the DOM. Another element's `emptied` (a preload, the incoming element
    // resetting) says nothing about whether the outgoing audio has stopped, and opening
    // the bridge latch on it would double the two streams. Loudness keeps `emptiedSeen`:
    // any resource boundary is a valid pre-audio apply point for it.
    var swap = {
        generation: 0, active: false, emptiedSeen: false, handoverSeen: false, outTs: 0, oldId: null,
        outEl: null, outPos: null, released: false, releaseTs: 0, stopPos: null
    };
    var stableId = null;         // last videoId observed during steady (non-swap) playback
    var releasePoll = null;      // 25ms detach check while the outgoing element is still held

    function currentVideoId() {
        try { return new URLSearchParams(location.search).get('v'); } catch (e) { return null; }
    }

    function stopReleasePoll() {
        if (releasePoll) { clearInterval(releasePoll); releasePoll = null; }
    }

    // The instant the outgoing element let go, which is where its audio actually went
    // silent. stopPos comes from the per-swap tracker (frozen by pause/waiting/seeking),
    // never from outEl.currentTime: `emptied` has already reset that to 0.
    function markReleased(via) {
        if (!swap.active || swap.released) return;
        var now = performance.now(), op = swap.outPos;
        swap.released = true; swap.releaseTs = now;
        swap.stopPos = op ? op.lastCt + (op.advancing ? (now - op.wallTs) / 1000 : 0) : null;
        stopReleasePoll();
        emit('swap', 'released', {
            generation: swap.generation, via: via, outToReleaseMs: Math.round(now - swap.outTs),
            stopPos: swap.stopPos === null ? null : +swap.stopPos.toFixed(3)
        });
        onSwapReleased(swap.generation);
    }

    // YT may drop the outgoing element instead of emptying it. Detached alone does NOT
    // mean silent: HTML runs the removal-induced pause at the next stable state, so a
    // check that lands in between sees a detached element that is still playing — and
    // opening the latch there doubles both streams (codex diff review r2 #1). So
    // release requires the CONFIRMED pause too. We wait for it rather than calling
    // pause() ourselves: the element is YT's, and a remove+reinsert move (which the
    // spec exempts from that pause) would be wrongly stopped by us. The wait costs
    // nothing in practice: the removal pause fires `pause`, which re-runs this check
    // (player-scope listener below), and the 25ms poll backs it up.
    function checkOutDetached() {
        try {
            var o = swap.outEl;
            if (swap.active && !swap.released && o && !o.isConnected && o.paused) markReleased('detached');
        } catch (e) {}
    }

    document.addEventListener('ytm-swapfade', function (e) {
        if (!e.detail || e.detail.phase !== 'out') return;
        swap.generation++; swap.active = true; swap.emptiedSeen = false; swap.handoverSeen = false;
        swap.outTs = performance.now(); swap.oldId = stableId || currentVideoId();
        swap.released = false; swap.releaseTs = 0; swap.stopPos = null;
        swap.outEl = mainVideo();
        // Seeded from the global tracker when it is watching this element; otherwise
        // the element's own currentTime, which is still live here (visualizer.js emits
        // `out` from a capture listener, ahead of YT's own click handling).
        swap.outPos = null;
        try {
            if (swap.outEl) {
                swap.outPos = pos.el === swap.outEl
                    ? { lastCt: estimatePos(), wallTs: swap.outTs, advancing: pos.advancing }
                    : { lastCt: swap.outEl.currentTime, wallTs: swap.outTs, advancing: !swap.outEl.paused };
            }
        } catch (err) { swap.outPos = null; }
        stopReleasePoll();
        if (swap.outEl) releasePoll = setInterval(function () {
            if (!swap.active || swap.released) return stopReleasePoll();
            checkOutDetached();
        }, 25);
        emit('swap', 'out', { generation: swap.generation, oldId: swap.oldId, pos: estimatePos() });
        onSwapOut(swap.generation);
    });
    // Per-swap outgoing tracker: only events from outEl, only until release. The
    // global `pos` tracker follows whatever the main video is, which during a swap can
    // already be the incoming element.
    ['timeupdate', 'playing'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            var op = swap.outPos;
            if (!op || !swap.active || swap.released || e.target !== swap.outEl) return;
            // A timeupdate queued before YT's load() can be dispatched after it, reading
            // the reset currentTime (0) and pinning stopPos to the track start (seen with
            // the event loop stalled ~90ms at swap-out). An element with nothing loaded
            // says nothing about where its audio stopped.
            if (e.target.readyState === 0) return;
            op.lastCt = e.target.currentTime; op.wallTs = performance.now(); op.advancing = !e.target.paused;
        }, true);
    });
    ['pause', 'waiting', 'seeking'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            var op = swap.outPos;
            if (!op || !swap.active || swap.released || e.target !== swap.outEl) return;
            var now = performance.now();
            if (op.advancing) { op.lastCt += (now - op.wallTs) / 1000; op.wallTs = now; }
            op.advancing = false;
        }, true);
    });
    ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'timeupdate', 'pause', 'waiting', 'seeking', 'durationchange'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            if (swap.active && !swap.released && isMainVideo(e.target)) checkOutDetached();
        }, true);
    });
    document.addEventListener('emptied', function (e) {
        if (!isMainVideo(e.target)) return;
        if (swap.active) {
            // Release first: stopPos is read at this exact moment, before other work.
            // No outEl (nothing was playing at out) falls back to "any emptied".
            if (e.target === swap.outEl || !swap.outEl) markReleased('emptied');
            if (!swap.emptiedSeen) {
                swap.emptiedSeen = true;
                onSwapEmptied(swap.generation, e.target);   // pre-audio boundary: loudness applies here
            }
        } else {
            onOutsideBoundary();                  // resource boundary outside a swap: compensation resets unconditionally
        }
    }, true);
    var srcChanges = 0;          // diagnostics: main-element loads (re-attaches) seen
    document.addEventListener('loadstart', function (e) { if (isMainVideo(e.target)) srcChanges++; }, true);
    document.addEventListener('loadstart', function (e) {
        if (!isMainVideo(e.target) || swap.active) return;
        onOutsideBoundary();
    }, true);

    // Supersession: a toggle click that does NOT produce a swap-out. visualizer.js only
    // emits `out` while the main video is playing, so a second click inside the gap
    // (outgoing already torn down, incoming not yet playing) slips past it — and the
    // live bridge would keep playing the first generation's audio over the second
    // swap. Same selector and no-op rule as visualizer.js. The check runs in a LATER
    // TASK, not a microtask: visualizer's own capture listener (which emits `out`
    // synchronously) is registered after ours and runs after us in this dispatch, and
    // a microtask checkpoint can fall between the two listeners.
    var TOGGLE_SEL = '.av-toggle button.song-button, .av-toggle button.video-button:not(#milkviz-seg-btn)';
    document.addEventListener('click', function (e) {
        try {
            var btn = e.target && e.target.closest && e.target.closest(TOGGLE_SEL);
            if (!btn || btn.getAttribute('aria-pressed') === 'true') return;
            var g0 = swap.generation, hadSwap = swap.active || !!bridge;
            if (!hadSwap) return;
            setTimeout(function () {
                try {
                    if (swap.generation !== g0) return;   // `out` arrived: the normal swap path owns it
                    swap.generation++; swap.active = false; stopReleasePoll();
                    onSuperseded(swap.generation);
                    emit('swap', 'superseded', { generation: swap.generation, prev: g0 });
                } catch (err) {}
            }, 0);
        } catch (err) {}
    }, true);
    // Qualified handover: after the swap's `emptied`, the new stream is audibly live.
    // `playing` alone is NOT sufficient — YT may start at 0 and seek back afterward, in
    // which case the one `playing` fires at ct===0 and a single-shot latch would leave
    // the bridge doubling with the new stream until its hard timer. `timeupdate` with
    // ct>0 covers that ordering (bridge-review blocker).
    // Qualified by `released`, not `emptiedSeen`: a stray emptied from another element
    // must not let an incoming `playing` end the bridge before the outgoing is gone.
    function maybeHandover(e) {
        if (!swap.active || !swap.released || swap.handoverSeen) return;
        if (!isMainVideo(e.target) || e.target.paused || !(e.target.currentTime > 0)) return;
        swap.handoverSeen = true; swap.active = false;
        emit('swap', 'handover', { generation: swap.generation, newId: currentVideoId() });
        onHandover(swap.generation, e.target);
    }
    document.addEventListener('playing', maybeHandover, true);
    document.addEventListener('timeupdate', maybeHandover, true);
    // Swap window safety valve: if no qualified handover within 5s, close the window.
    setInterval(function () {
        if (swap.active && performance.now() - swap.outTs > 5000) {
            swap.active = false;
            emit('swap', 'expired', { generation: swap.generation });
            onSwapExpired(swap.generation);
        }
    }, 1000);

    // ---- module slots ---------------------------------------------------------------
    // Implemented by the bridge and loudness modules below; foundation calls them.
    function onSwapOut(generation) {
        if (flags.bridge) bridgeOnSwapOut(generation);
        else if (warm) warmDiscard(warm, 'flag-off');
        if (flags.loudness) loudnessOnSwapOut(generation);
    }
    function onSwapReleased(generation) {
        if (flags.bridge) bridgeOnReleased(generation);
    }
    function onSwapEmptied(generation, el) {
        if (flags.loudness) loudnessOnEmptied(generation, el);
    }
    // Cleanup runs whatever the flag says: a bridge or warm build from before a
    // runtime flag flip must still be torn down.
    function onSuperseded(generation) {
        bridgeOnSuperseded();
        if (flags.loudness) loudnessOnExpired(generation);
    }
    function onHandover(generation, videoEl) {
        if (flags.bridge) bridgeOnHandover(generation);
        if (flags.loudness) loudnessOnHandover(generation, videoEl);
    }
    function onSwapExpired(generation) {
        if (flags.bridge) bridgeOnHandover(generation);       // ramp/teardown path is shared
        if (flags.loudness) loudnessOnExpired(generation);
    }
    function onOutsideBoundary() {
        // A new resource outside a swap (track change, ad) means a warm bridge holds
        // the wrong stream's audio.
        if (warm) warmDiscard(warm, 'media-boundary');
        if (flags.loudness) loudnessOnOutsideBoundary();
    }

    // === MODULE: audio bridge =========================================================
    // The toggle tears the main element down, so for ~300ms nothing is decoding. We
    // replay the OUTGOING stream's own retained bytes through a hidden, owned <audio>
    // for exactly that gap — same bytes, same timeline position, same volume, so the
    // listener hears one continuous stream. Two hard rules, both audible if broken:
    // it never plays while the main element is still alive (two-input latch), and it
    // never survives the incoming stream's first audio (ramped handover).

    var bridgeTune = { hardMs: 3500, rampMs: 150, stepMs: 12, maxAppends: 3, posTolerance: 0.1, minRunway: 0.25, alignMinMs: 25, alignMaxMs: 3000, alignSlackS: 0.03, alignLeadS: 0.05, alignSeekMaxMs: 800, alignRampMs: 80, alignReseekSkewS: 0.05, alignMaxReseeks: 3, warmIdleMs: 4000, warmMaxAgeMs: 20000, primeLeadS: 0.04, primeDriftS: 0.02, runningStart: true, runDriftMaxS: 0.06, seekLeadS: 0.15, seekLeadAdapt: true, warmDriftS: 0.06, warmMaxReseeks: 4, warmTickMs: 250, warmSettleMs: 100, warmStableS: 0.015, warmStableMs: 200, warmRequireSettled: true, warmMainSettleMs: 400, discardDeferMs: 1500, warmVolFloor: 0 };
    var bridge = null;                          // at most one live bridge, ever
    // At most one WARM bridge: built on toggle intent (hover/press/focus), paused, not
    // tied to any swap generation. The cold build takes ~150-190ms (measured) and was
    // the dominant residual silence; building it before the click lets the bridge start
    // the moment the outgoing element lets go. It never plays while warm, and it only
    // becomes `bridge` through bridgeAdopt.
    var warm = null;
    var warmToken = 0;

    // Most-recently-appended replayable audio retention for a MediaSource. Shared with
    // the probe surface below so the bridge and the probe can never disagree.
    function retentionForMediaSource(ms) {
        var list = mediaSourceBuffers.get(ms) || [];
        var best = null;
        list.forEach(function (sb) {
            var st = buffers.get(sb);
            // Most BYTES wins, not most recent: a near-empty secondary buffer (measured:
            // 7 chunks, valid ftyp head, zero playable range) can be the most recently
            // appended and would replay to nothing.
            if (st && st.replayable && st.bytes > 10 * 1024 && (!best || st.bytes > best.bytes)) best = st;
        });
        return best;   // {mime, chunks, bytes, ...} or null
    }

    // Native effective volume: the loudness layer's accessor reports the value YT set,
    // not what the element actually carries, so mute/level decisions read underneath it.
    function nativeVolumeOf(el) {
        try { return nativeVolumeGet ? nativeVolumeGet.call(el) : el.volume; } catch (e) { return 0; }
    }

    function bridgeAbort(generation, reason, extra) {
        emit('bridge', 'abort', Object.assign({ generation: generation, reason: reason }, extra || {}));
    }

    // Idempotent: every exit path routes through here, including the ones that fire
    // while an async continuation is still queued.
    function bridgeTeardown(b) {
        try { if (b.rampTimer) clearInterval(b.rampTimer); } catch (e) {}
        try { if (b.hardTimer) clearTimeout(b.hardTimer); } catch (e) {}
        b.rampTimer = null; b.hardTimer = null;
        b.listeners.forEach(function (l) {
            try { l[0].removeEventListener(l[1], l[2], l[3]); } catch (e) {}
        });
        b.listeners = [];
        try { if (b.el) b.el.pause(); } catch (e) {}
        // Explicit detach before the URL goes (R16'): the element lets go of the owned
        // MediaSource now, instead of whenever WebKit collects it. Pause first: measured
        // (WebKit, playing element, max event-loop lag over the next 600ms) pause then
        // detach = 89ms, detach then pause = 131-184ms, detach alone = 122-176ms.
        try { if (b.el) { b.el.removeAttribute('src'); b.el.load(); } } catch (e) {}
        try { if (b.url) URL.revokeObjectURL(b.url); } catch (e) {}
        try { if (b.el && b.el.parentNode) b.el.parentNode.removeChild(b.el); } catch (e) {}
        if (bridge === b) bridge = null;
    }

    // Telemetry pairs with the 'start' emission: a bridge that made noise ends, one
    // that never did aborts. Reason always travels.
    // Undo the alignment hold's native silence on the incoming stream. Uses the
    // loudness layer's reapply when its accessor owns the element (reinstates the
    // compensated value); plain write otherwise. Idempotent.
    function bridgeRestoreMain(b) {
        if (!b || !b.holding) return;
        b.holding = false;               // clears the reapply() hold-guard before we write
        try {
            // Restore the element we actually silenced, not whatever is current — YT can
            // replace the media element mid-hold, and our zero is still sitting on the old
            // one. Reapplying a detached element is harmless; skipping it is not.
            var held = b.heldEl || mainVideo();
            if (held) {
                if (volumePatched) reapply(held);
                else held.volume = b.heldVol;
            }
            var m = mainVideo();
            if (volumePatched && m && m !== held) reapply(m);   // element swapped mid-hold
        } catch (e) {}
        b.heldEl = null;
    }

    function bridgeStop(b, reason) {
        if (!b || b.stopped) return;
        b.stopped = true;
        // The alignment hold's document listeners belong to the bridge too. Without this
        // a stop mid-hold (superseded, pagehide, hard-timeout) left seeked/timeupdate
        // capture listeners on the document until the next media event happened by.
        if (b.holdCleanup) { try { b.holdCleanup(); } catch (e) {} b.holdCleanup = null; }
        if (b.holdTimer) { clearInterval(b.holdTimer); b.holdTimer = null; }
        bridgeRestoreMain(b);
        var started = b.started;
        bridgeTeardown(b);
        emit('bridge', started ? 'end' : 'abort', { generation: b.generation, reason: reason, warm: !!b.warm });
    }

    // The only exit before adopt. Idempotent, and it never touches main-element volume:
    // a warm bridge has never held anything.
    // Teardown contract (R16'), synchronous and in order: silent + paused; runOp and
    // token invalidated so no pending warm continuation can act; warm listeners and
    // timers gone; then bridgeTeardown (element listeners, explicit detach, revoke).
    //
    // deferMs > 0 (bridgeTune.discardDeferMs, default 1500; 0 = the R16' contract as written):
    // everything above happens now EXCEPT the native pause/detach, which runs deferMs
    // later; the element stays silent (volume 0) and inert (all its listeners removed,
    // token/runOp dead). Measured (WebKit mock): pausing + detaching a PLAYING element
    // blocks the event loop ~89ms in a later task, and at swap-out that pushed the cold
    // fallback's audible to 557ms against 0-1ms for a plain cold switch; deferred, 0ms.
    function warmDiscard(w, reason, deferMs) {
        if (!w || w.state === 'discarded' || w.state === 'adopted') return;
        w.state = 'discarded';
        if (warm === w) warm = null;
        var defer = deferMs > 0 && !w.el.paused;
        try { w.el.volume = 0; if (!defer) w.el.pause(); } catch (e) {}
        var token = w.token;
        w.token = 0;                        // never matches a captured token again
        warmDropOwn(w);                     // bumps runOp, drops warm-run listeners + tick
        if (defer) {
            w.listeners.forEach(function (l) { try { l[0].removeEventListener(l[1], l[2], l[3]); } catch (e) {} });
            w.listeners = [];
            setTimeout(function () { bridgeTeardown(w); }, deferMs);
        } else bridgeTeardown(w);
        emit('bridge', 'warm-discard', { token: token, reason: reason, ageMs: Math.round(performance.now() - w.buildTs), deferredMs: defer ? deferMs : 0 });
    }

    // Warm-only lifetime pieces: the idle/age timers and the pagehide listener. Adopt
    // drops these and keeps the element/MediaSource/SourceBuffer listeners, which the
    // live bridge still needs.
    function warmDropOwn(w) {
        try { if (w.idleTimer) clearTimeout(w.idleTimer); } catch (e) {}
        try { if (w.ageTimer) clearTimeout(w.ageTimer); } catch (e) {}
        w.idleTimer = null; w.ageTimer = null;
        w.warmListeners.forEach(function (l) {
            try { l[0].removeEventListener(l[1], l[2], l[3]); } catch (e) {}
        });
        w.warmListeners = [];
        warmRunDrop(w);
    }

    // The warm run's own watcher + maintenance tick (R9'). Dropped on adopt, discard and
    // run failure; bumping runOp means a continuation already queued (a `seeked`, a
    // play() promise) finds its operation gone and does nothing.
    function warmRunDrop(w) {
        w.runOp = (w.runOp || 0) + 1;
        try { if (w.runTick) clearInterval(w.runTick); } catch (e) {}
        w.runTick = null;
        (w.warmRunListeners || []).forEach(function (l) {
            try { l[0].removeEventListener(l[1], l[2], l[3]); } catch (e) {}
        });
        w.warmRunListeners = [];
    }

    // One record shape for both paths, so the shared build and teardown never branch
    // on where a record came from. `live` flips at adopt (warm) or creation (cold).
    function recAlive(rec) {
        return rec.live ? (bridge === rec && !rec.stopped) : (warm === rec && rec.state === 'building');
    }
    function recExit(rec, reason) {
        if (rec.live) bridgeStop(rec, reason); else warmDiscard(rec, reason);
    }

    // Listeners are owned by the bridge instance so teardown can drop every one of
    // them — a leaked capture listener on the main element outlives the swap.
    function bridgeListen(b, target, type, fn, capture) {
        var wrapped = function (e) {
            try { fn(e); } catch (err) { recExit(b, 'listener-threw'); }
        };
        try {
            target.addEventListener(type, wrapped, !!capture);
            b.listeners.push([target, type, wrapped, !!capture]);
        } catch (e) {}
    }

    // Byte-identical stream, just fewer appends: the per-chunk updateend round trip is
    // pure startup latency and we are racing a ~300ms gap.
    // resets: chunk indices where the source ran a parser reset (abort). A part never
    // spans one; parts.resetBefore[k] says to abort() before appending part k. Each
    // reset can add one part beyond maxParts.
    function bridgeConcat(chunks, maxParts, resets) {
        var total = 0, i;
        for (i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
        var target = Math.ceil(total / maxParts), parts = [], group = [], groupBytes = 0;
        var cut = {}, pendingReset = false;
        (resets || []).forEach(function (k) { if (k > 0 && k < chunks.length) cut[k] = true; });
        parts.resetBefore = [];
        function flush() {
            var out = new Uint8Array(groupBytes), off = 0;
            group.forEach(function (c) { out.set(c, off); off += c.byteLength; });
            parts.resetBefore.push(pendingReset); pendingReset = false;
            parts.push(out); group = []; groupBytes = 0;
        }
        for (i = 0; i < chunks.length; i++) {
            if (cut[i]) { if (groupBytes > 0) flush(); pendingReset = true; }
            group.push(chunks[i]); groupBytes += chunks[i].byteLength;
            // The last part absorbs the remainder rather than spilling into an extra one.
            if (groupBytes >= target && parts.length < maxParts - 1) flush();
        }
        if (groupBytes > 0) flush();
        return parts;
    }

    function bridgeCovers(sb, t) {
        try {
            var r = sb.buffered, tol = bridgeTune.posTolerance;
            for (var i = 0; i < r.length; i++) {
                // Needs actual runway ahead, not just membership: a capped retention
                // whose range ends at ~t would start a bridge with nothing to play and
                // sit silent until the hard timer.
                if (t >= r.start(i) - tol && t <= r.end(i) - bridgeTune.minRunway) return true;
            }
        } catch (e) {}
        return false;
    }

    // Debug-only (coverage-miss): each retained chunk as box@seconds — 'I<ts>' for an
    // init segment (mdhd timescale), 'M<s>' for a fragment (tfdt start), '.' for a
    // continuation chunk — so a miss shows which time ranges the replay actually holds.
    function bridgeFindBox(u8, name, from) {
        var a = name.charCodeAt(0), b = name.charCodeAt(1), c = name.charCodeAt(2), e = name.charCodeAt(3);
        for (var i = from || 4; i + 4 <= u8.length; i++) if (u8[i] === a && u8[i + 1] === b && u8[i + 2] === c && u8[i + 3] === e) return i;
        return -1;
    }
    function bridgeChunkTimeline(chunks) {
        var ts = 0, out = [];
        chunks.forEach(function (u8) {
            try {
                var t4 = u8.length >= 8 ? String.fromCharCode(u8[4], u8[5], u8[6], u8[7]) : '';
                if (t4 === 'ftyp') {
                    var m = bridgeFindBox(u8, 'mdhd');
                    if (m > 0) { var v = u8[m + 4], o = m + 8 + (v === 1 ? 16 : 8); ts = ((u8[o] << 24) >>> 0) + (u8[o + 1] << 16) + (u8[o + 2] << 8) + u8[o + 3]; }
                    out.push('I' + ts);
                } else {
                    var f = bridgeFindBox(u8, 'tfdt');
                    if (f < 0 || !ts) { out.push('.'); return; }
                    var fv = u8[f + 4], p = f + 8, dt = 0;
                    var n = fv === 1 ? 8 : 4;
                    for (var k = 0; k < n; k++) dt = dt * 256 + u8[p + k];
                    out.push('M' + (dt / ts).toFixed(2));
                }
            } catch (e) { out.push('?'); }
        });
        return out.join(' ');
    }

    function bridgeCoverageMiss(rec, st, sb, t) {
        if (!flags.diag) { emit('bridge', 'coverage-miss', { generation: rec.generation, warm: !rec.live, trackedPos: +t.toFixed(2) }); return; }
        var ranges = [];
        try { for (var ri = 0; ri < sb.buffered.length; ri++) ranges.push([+sb.buffered.start(ri).toFixed(2), +sb.buffered.end(ri).toFixed(2)]); } catch (e) {}
        var head = '';
        try {
            var h = st.chunks[0];
            for (var hi = 0; hi < 8 && hi < h.length; hi++) head += (h[hi] < 16 ? '0' : '') + h[hi].toString(16);
        } catch (e) {}
        // Why the retained history does not cover the playing position (u4: returning
        // to a stream replayed only a ~10s block AHEAD of the playhead). Everything the
        // in-app run needs to tell a reset/cap/eviction/reattach apart.
        var d = {};
        try {
            var ytr = [];
            try { for (var yi = 0; st.sb && yi < st.sb.buffered.length; yi++) ytr.push([+st.sb.buffered.start(yi).toFixed(2), +st.sb.buffered.end(yi).toFixed(2)]); }
            catch (e) { ytr = 'detached'; }
            var boxes = st.chunks.map(function (c) {
                var t4 = c.length >= 8 ? String.fromCharCode(c[4], c[5], c[6], c[7]) : '';
                return /^[a-z]{4}$/.test(t4) ? t4 : '.';
            }).join('');
            var sib = (mediaSourceBuffers.get(st.ms) || []).map(function (x) { var y = buffers.get(x); return y ? (y.bytes + (y.replayable ? '' : '!') + (y === st ? '*' : '')) : 'v'; });
            var att = attachedMediaSource(mainVideo());
            var timeline = bridgeChunkTimeline(st.chunks);
            d = { timeline: timeline,
                ytRanges: JSON.stringify(ytr), bytes: st.bytes, capped: !!st.capped, tailIncomplete: !!st.tailIncomplete,
                replayable: !!st.replayable, boxes: boxes.slice(0, 80), lastAppendAgoMs: st.lastAppendTs ? Math.round(performance.now() - st.lastAppendTs) : null,
                diag: JSON.stringify(st.diag || null), siblings: JSON.stringify(sib), attachedSame: att === st.ms,
                retainedTotal: retainedTotal, mainSrcChanges: srcChanges, tso: st.sb ? st.sb.timestampOffset : null
            };
        } catch (e) { d = { diagErr: String(e) }; }
        emit('bridge', 'coverage-miss', Object.assign({ generation: rec.generation, warm: !rec.live, trackedPos: +t.toFixed(2), ranges: JSON.stringify(ranges), chunksN: st.chunks.length, head: head }, d));
    }

    // The guards both paths share: is there a stream worth continuing, and is it ours
    // to continue? Returns {reason} on decline.
    function bridgeCheck(v) {
        if (!v) return { reason: 'no-main-video' };
        var ms = attachedMediaSource(v);
        if (!ms) return { reason: 'no-attached-mediasource' };
        var st = retentionForMediaSource(ms);
        if (!st) return { reason: 'no-replayable-retention' };
        if (v.muted) return { reason: 'muted' };
        var vol = nativeVolumeOf(v);
        if (!(vol > 0)) return { reason: 'zero-volume' };
        if (v.paused) return { reason: 'paused' };
        // paused === false but stalled means there is no audio to continue.
        if (!pos.advancing) return { reason: 'not-advancing' };
        if (v.playbackRate !== 1) return { reason: 'playback-rate' };
        if (document.querySelector('.ad-showing, ytmusic-player[ad-showing]')) return { reason: 'ad-showing' };
        return { ms: ms, st: st, vol: vol };
    }

    function bridgeRecord(st, attachedMs) {
        var el = document.createElement('audio');
        var msrc = new MediaSource();
        // Owned BEFORE any hooked call touches them, or the foundation would capture
        // our own replay into retention and charge it against the byte budget.
        ownedMedia.add(el); ownedMedia.add(msrc);
        return {
            el: el, ms: msrc, sb: null, url: null, mime: st.mime,
            retentionRef: st, attachedMs: attachedMs,
            bytes: st.bytes, bytesAtBuild: 0, chunksAtBuild: 0, buildTs: performance.now(), builtTs: 0,
            live: false, warm: false, generation: 0, posAtOut: 0, outTs: 0, volume: 0,
            replayReady: false, started: false, playRequested: false, stopped: false,
            rampTimer: null, hardTimer: null, holdTimer: null, holdCleanup: null, listeners: []
        };
    }

    // The one build pipeline, cold and warm: owned <audio> + owned MediaSource, ≤3
    // appends serialized through updateend, then onReady(sb) for the caller's own
    // coverage check. Every continuation re-checks recAlive, so a discard or stop
    // while an append is in flight simply ends the chain.
    function bridgeBuild(rec, st, onReady) {
        var el = rec.el, msrc = rec.ms;
        bridgeListen(rec, el, 'error', function () { recExit(rec, 'element-error'); });
        bridgeListen(rec, msrc, 'sourceclose', function () { recExit(rec, 'sourceclose'); });
        bridgeListen(rec, msrc, 'sourceopen', function () {
            if (!recAlive(rec)) return;
            // The outgoing teardown may have abort()ed in the gap since swap-out —
            // a concatenated replay across that boundary feeds discarded bytes.
            if (!st.replayable) return recExit(rec, 'retention-invalidated');
            var sb;
            try { sb = msrc.addSourceBuffer(st.mime); } catch (e) { return recExit(rec, 'addsourcebuffer-failed'); }
            rec.sb = sb;
            ownedMedia.add(sb);                 // the addSourceBuffer wrapper already did this; cheap and order-proof
            bridgeListen(rec, sb, 'error', function () { recExit(rec, 'sourcebuffer-error'); });
            bridgeListen(rec, el, 'ended', function () { recExit(rec, 'bridge-ended'); });

            rec.chunksAtBuild = st.chunks.length; rec.bytesAtBuild = st.bytes;
            var parts = bridgeConcat(st.chunks, bridgeTune.maxAppends, st.resets), idx = 0;
            rec.bytes = 0; parts.forEach(function (u8) { rec.bytes += u8.byteLength; });
            function pump() {
                try { if (parts.resetBefore[idx]) sb.abort(); sb.appendBuffer(parts[idx++]); }
                catch (e) { recExit(rec, e && e.name === 'QuotaExceededError' ? 'quota-exceeded' : 'append-failed'); }
            }
            bridgeListen(rec, sb, 'updateend', function () {
                if (!recAlive(rec)) return;
                if (idx < parts.length) return pump();
                onReady(sb);
            });
            if (parts.length) pump(); else recExit(rec, 'no-replay-bytes');
        });

        el.style.display = 'none';
        try { (document.body || document.documentElement).appendChild(el); } catch (e) {}
        rec.url = URL.createObjectURL(msrc);
        el.src = rec.url;
    }

    // Seek/play timing (R14): every seek the bridge issues, warm or live, goes through
    // here so `seek-timing` can report request->seeked, and play request->resolve.
    // seekLeadS is to be set from the measured warm medians, not assumed.
    function bridgeSeekTimingInstall(rec) {
        if (rec.seekTimingOn) return;
        rec.seekTimingOn = true;
        bridgeListen(rec, rec.el, 'seeked', function () {
            if (!rec.seekReqTs || rec.seekedTs) return;
            rec.seekedTs = performance.now();
            emit('bridge', 'seek-timing', {
                phase: 'seek', kind: rec.seekKind, warm: !rec.live || !!rec.warm, token: rec.token || null,
                generation: rec.generation || null, seekMs: Math.round(rec.seekedTs - rec.seekReqTs),
                seekReqTs: Math.round(rec.seekReqTs), seekedTs: Math.round(rec.seekedTs)
            });
        });
    }
    function bridgeSeek(rec, target, kind) {
        bridgeSeekTimingInstall(rec);
        rec.seekKind = kind; rec.seekReqTs = performance.now(); rec.seekedTs = 0;
        rec.el.currentTime = target;
    }
    function bridgePlayTiming(rec, kind) {
        rec.playResolvedTs = performance.now();
        emit('bridge', 'seek-timing', {
            phase: 'play', kind: kind, warm: !rec.live || !!rec.warm, token: rec.token || null,
            generation: rec.generation || null, playMs: Math.round(rec.playResolvedTs - rec.playReqTs),
            playReqTs: Math.round(rec.playReqTs), playResolvedTs: Math.round(rec.playResolvedTs),
            seekReqTs: rec.seekReqTs ? Math.round(rec.seekReqTs) : null, seekedTs: rec.seekedTs ? Math.round(rec.seekedTs) : null
        });
    }

    // Live-only lifetime: the hard backstop and the guards that make the bridge wrong
    // to hear. The swap's own pause/emptied/seeking on the main element are NOT
    // teardown signals — only intent that makes the bridge wrong to hear.
    function bridgeArmLive(b) {
        b.hardTimer = setTimeout(function () { bridgeStop(b, 'hard-timeout'); }, bridgeTune.hardMs);
        bridgeListen(b, document, 'volumechange', function (e) {
            if (!isMainVideo(e.target)) return;
            if (b.holding) return;   // alignment hold zeroes the main element itself
            if (e.target.muted || !(nativeVolumeOf(e.target) > 0)) bridgeStop(b, 'main-muted');
        }, true);
        bridgeListen(b, document, 'ratechange', function (e) {
            if (!isMainVideo(e.target)) return;
            if (e.target.playbackRate !== 1) bridgeStop(b, 'main-ratechange');
        }, true);
        bridgeListen(b, window, 'pagehide', function () { bridgeStop(b, 'pagehide'); });
    }

    // Readiness of the bridge element's own playback, kept CURRENT rather than
    // first-seen: a seek or stall after `playing` means it is not producing audio
    // again until a fresh `playing` (or `seeked` while still running and buffered).
    // Without that, a corrective seek at release reported audible-at-0ms while the
    // element was still seeking (codex diff review r2 #2). Any pause we did not cause is
    // an interruption (WebKit can interrupt silent playback): stop rather than carry a
    // dead bridge into the alignment hold, which would silence the incoming stream
    // against nothing (r2 #3). Teardown removes these listeners before its own pause().
    //
    // seedPlaying (R15): a running-ready warm bridge is adopted while ALREADY playing, so
    // no fresh `playing` will come. bridgeAdopt has just proven fulfilled play, !paused,
    // !seeking and readyState >= 3, which is exactly what playingTs asserts; a later
    // seeking/waiting still clears it through the same guards.
    function bridgeWatchPlayback(b, opts) {
        if (b.watching) return;
        b.watching = true;
        b.playingTs = (opts && opts.seedPlaying) ? performance.now() : 0;
        bridgeListen(b, b.el, 'playing', function () {
            if (!b.playingTs) b.playingTs = performance.now();
            bridgeEmitAudible(b);
        });
        bridgeListen(b, b.el, 'seeked', function () {
            if (!b.playingTs && !b.el.paused && b.el.readyState >= 3) b.playingTs = performance.now();
            bridgeEmitAudible(b);
        });
        ['seeking', 'waiting'].forEach(function (ev) {
            bridgeListen(b, b.el, ev, function () { b.playingTs = 0; });
        });
        bridgeListen(b, b.el, 'pause', function () {
            // A pause the warm owner issued itself (normalization at adopt) can still be
            // in the event queue: it is not an interruption. (Classified by the record's
            // first pause listener; see warmBuild.)
            if (b.pauseWasOwn) return;
            bridgeStop(b, 'bridge-paused');
        });
    }

    // Emitted once the bridge is really producing audio: the play() promise has
    // fulfilled (so this is not a rejected start) AND the element's own `playing`
    // fired. Whichever lands second emits; playingTs is the stamp either way.
    // A running start was already `playing` (silently) before release; it becomes
    // audible at the unmute, so the later of the two stamps is the audible moment.
    function bridgeEmitAudible(b) {
        if (b.audibleEmitted || !b.playingTs || !b.started || b.el.seeking || b.el.paused) return;
        b.audibleEmitted = true;
        var ts = b.running ? Math.max(b.playingTs, b.unmuteTs) : b.playingTs;
        emit('bridge', 'audible', {
            generation: b.generation, warm: !!b.warm, running: !!b.running,
            emptiedToAudibleMs: Math.round(ts - b.releaseTs), reseeked: !!b.reseeked
        });
    }

    // Running start: once replay is ready but BEFORE release, play the bridge at native
    // volume 0. Measured (Playwright WebKit): play() is cheap (~0-1ms) while the outgoing
    // element is still alive, but blocks the main thread 40-200ms when issued inside
    // the outgoing teardown — i.e. exactly at release, where the latch used to call it.
    // A pre-roll (play+pause once at build) did NOT remove that cost; only having the
    // element already running does. Unmuting at release costs ~0ms. Inaudible until
    // then, so "never audible while the outgoing element is alive" still holds; the
    // latch now gates the unmute instead of play().
    //
    // ORDER MATTERS: seek first, play only after `seeked`. A seek still pending when
    // play() is issued got stuck behind the outgoing teardown and took ~420-460ms to
    // land (measured) — the element reported `playing` throughout, which is how the
    // first version of this falsely logged audible-at-0ms. A seek on the PAUSED
    // element at swap-out lands in 2-4ms (measured), well before release (~40ms).
    function bridgeRunSilent(b) {
        b.running = true; b.runPending = true;
        try {
            var op = swap.outPos, now = performance.now();
            var target = op ? op.lastCt + (op.advancing ? (now - op.wallTs) / 1000 : 0) : b.posAtOut;
            // Led by the median out->release span (same as the warm prime): the element's
            // reported currentTime barely moves in the ~15-30ms between play() and
            // release (measured), so this is where the release-time reading lands.
            target += bridgeTune.primeLeadS;
            if (Math.abs(b.el.currentTime - target) > bridgeTune.primeDriftS) bridgeSeek(b, target, 'run-silent');
            b.el.volume = 0;                // owned element: the accessor passes through natively
            var gone = false;
            var go = function () {
                if (gone) return;
                gone = true; b.runPending = false;
                if (bridge !== b || b.stopped) return;
                // Release beat the seek: too late for a silent run, start normally.
                if (swap.released) { b.running = false; return bridgeMaybeStart(b); }
                bridgeWatchPlayback(b);
                b.playReqTs = performance.now();
                var p = b.el.play();
                emit('bridge', 'run-silent', { generation: b.generation, warm: !!b.warm, pos: +b.el.currentTime.toFixed(3), waitMs: Math.round(performance.now() - now) });
                var ok = function () {
                    if (bridge !== b || b.stopped) return;
                    bridgePlayTiming(b, 'run-silent');
                    b.runOk = true;
                    if (b.playRequested) { b.started = true; bridgeEmitAudible(b); }
                };
                if (p && typeof p.then === 'function') p.then(ok, function () { bridgeStop(b, 'play-rejected'); });
                else ok();
            };
            if (b.el.seeking) bridgeListen(b, b.el, 'seeked', function () { try { go(); } catch (e) { bridgeStop(b, 'run-failed'); } });
            else go();
        } catch (e) {
            bridgeStop(b, 'run-failed');
        }
    }

    // Two-input latch (replay ready AND the outgoing element has released) with a
    // handover veto. Called from both inputs; whichever lands second starts us.
    function bridgeMaybeStart(b) {
        if (!b || b.stopped || b.started || b.playRequested || bridge !== b) return;
        if (!b.replayReady || swap.handoverSeen) return;
        if (b.generation !== swap.generation) { bridgeStop(b, 'stale-generation'); return; }
        if (!swap.released) {
            if (bridgeTune.runningStart && !b.running) bridgeRunSilent(b);
            return;
        }
        if (b.running) {
            if (b.runPending) return;       // its `seeked` continuation sees the release and starts normally
            return bridgeUnmute(b);
        }
        try {
            // Start where the outgoing audio actually went silent, not where it was at
            // the click: the click->release span already played once through the
            // outgoing element, and replaying it from posAtOut is an audible ~35ms echo.
            var stopPos = swap.stopPos;
            if (!(stopPos >= 0)) stopPos = b.posAtOut;
            b.stopPos = stopPos; b.releaseTs = swap.releaseTs;
            // A warm bridge was primed at adopt so its seek is already done; re-seeking
            // a near-identical position would throw that away for nothing.
            var seeked = false;
            if (Math.abs(b.el.currentTime - stopPos) > bridgeTune.primeDriftS) { bridgeSeek(b, stopPos, 'start'); seeked = true; }
            if (!bridgeCovers(b.sb, stopPos)) { bridgeCoverageMiss(b, b.retentionRef, b.sb, stopPos); return bridgeStop(b, 'stop-not-buffered'); }
            var main = mainVideo();
            if (main && 'preservesPitch' in b.el) b.el.preservesPitch = main.preservesPitch;
            b.el.volume = b.volume;         // owned element: the accessor passes through natively
            bridgeWatchPlayback(b);
            b.playRequested = true;         // before play(): a handover during the pending promise must still tear down
            b.playReqTs = performance.now();
            var p = b.el.play();
            var now = performance.now();
            emit('bridge', 'start', {
                generation: b.generation, warm: !!b.warm, adoptMs: b.warm ? b.adoptMs : null,
                trackedPos: +stopPos.toFixed(3), posAtOut: +b.posAtOut.toFixed(3), primed: !seeked,
                latencyMs: Math.round(now - b.outTs), releaseToStartMs: Math.round(now - b.releaseTs), bytes: b.bytes
            });
            if (p && typeof p.then === 'function') {
                // `started` flips only when playback truly began — a rejected play()
                // must read as an ABORT in telemetry (a silent bridge is not a bridge).
                p.then(function () {
                    if (bridge !== b || b.stopped) return;
                    bridgePlayTiming(b, 'start');
                    b.started = true;
                    bridgeEmitAudible(b);
                }, function () { bridgeStop(b, 'play-rejected'); });
            } else {
                b.started = true;
                bridgeEmitAudible(b);
            }
        } catch (e) {
            bridgeStop(b, 'start-failed');
        }
    }

    // Release-side half of a running start: align to where the outgoing went silent,
    // then unmute. No play() here — that is the call that blocks inside the teardown.
    function bridgeUnmute(b) {
        try {
            var stopPos = swap.stopPos;
            if (!(stopPos >= 0)) stopPos = b.posAtOut;
            b.stopPos = stopPos; b.releaseTs = swap.releaseTs;
            // The silent run must still be running. An interrupted one would unmute into
            // nothing, and the handover would then align against a stopped bridge.
            if (b.el.paused || b.el.ended) return bridgeStop(b, 'bridge-not-playing');
            var driftMs = Math.round((b.el.currentTime - stopPos) * 1000);
            var seeked = false;
            // Wider tolerance than the paused path: a seek on the now-PLAYING element
            // issued inside the teardown stalls ~300-450ms before it lands (measured),
            // which is far worse than a few tens of ms of misalignment. Beyond the cap
            // the content would audibly jump or repeat, so it is still corrected.
            if (Math.abs(driftMs) > bridgeTune.runDriftMaxS * 1000) {
                bridgeSeek(b, stopPos, 'unmute-reseek'); seeked = true;
                // `seeking` is queued, so invalidate synchronously: the audible check
                // right below must not see the pre-seek `playing`.
                b.playingTs = 0; b.reseeked = true;
            }
            if (!bridgeCovers(b.sb, stopPos)) { bridgeCoverageMiss(b, b.retentionRef, b.sb, stopPos); return bridgeStop(b, 'stop-not-buffered'); }
            var main = mainVideo();
            if (main && 'preservesPitch' in b.el) b.el.preservesPitch = main.preservesPitch;
            b.playRequested = true;
            b.el.volume = b.volume;
            var now = performance.now();
            b.unmuteTs = now;
            emit('bridge', 'start', {
                generation: b.generation, warm: !!b.warm, adoptMs: b.warm ? b.adoptMs : null, running: true,
                trackedPos: +stopPos.toFixed(3), posAtOut: +b.posAtOut.toFixed(3), driftMs: driftMs, reseeked: seeked,
                latencyMs: Math.round(now - b.outTs), releaseToStartMs: Math.round(now - b.releaseTs), bytes: b.bytes
            });
            if (b.runOk) { b.started = true; bridgeEmitAudible(b); }
        } catch (e) {
            bridgeStop(b, 'start-failed');
        }
    }

    // ---- warm on intent --------------------------------------------------------------
    // Intent = the pointer onto a toggle button, a press, or keyboard focus. Delegated
    // capture listeners on document, never cached element refs: YT re-renders the
    // toggle freely and visualizer.js restyles it.
    function warmStaleReason(w) {
        if (w.state !== 'building' && w.state !== 'ready') return 'state';
        if (performance.now() - w.buildTs > bridgeTune.warmMaxAgeMs) return 'max-age';
        var ms = attachedMediaSource(mainVideo());
        if (ms !== w.attachedMs) return 'mediasource-changed';
        if (retentionForMediaSource(ms) !== w.retentionRef) return 'retention-changed';
        return null;
    }

    function warmOnIntent(kind) {
        if (!flags.bridge) return;
        var w = warm;
        if (w) {
            if (w.idleTimer) { clearTimeout(w.idleTimer); w.idleTimer = null; }
            var stale = warmStaleReason(w);
            if (!stale) {
                // A ready build from before the flag went on starts running now.
                if (flags.warmRun && w.state === 'ready' && !w.runEver) warmRunStart(w);
                return;
            }
            warmDiscard(w, stale);
        }
        // Mid-swap the outgoing stream is about to go away: warming it would only
        // build something the next boundary discards.
        if (bridge || swap.active) return;
        var g = bridgeCheck(mainVideo());
        if (g.reason) return;
        warmBuild(g, kind);
    }

    function warmBuild(g, kind) {
        var w = bridgeRecord(g.st, g.ms);
        w.token = ++warmToken; w.state = 'building'; w.intent = kind;
        w.idleTimer = null; w.ageTimer = null; w.warmListeners = [];
        w.warmRunListeners = []; w.runTick = null; w.runOp = 0; w.ownPauses = 0;
        w.everPlayed = false;               // R16: latched before any warm play(), never reset
        // Silent from creation: nothing under the warm owner ever writes a non-zero
        // volume; only the live unmute/start after release does (R9').
        try { w.el.volume = 0; } catch (e) {}
        // First pause listener on the element, and it outlives adopt: classifies every
        // pause event as ours (counted in warmPauseOwn) or an interruption, whichever
        // watcher (warm or live) is installed when the event lands. Without it, an own
        // pause queued across adopt went unconsumed and later swallowed a real one.
        bridgeListen(w, w.el, 'pause', function () {
            w.pauseWasOwn = w.ownPauses > 0;
            if (w.pauseWasOwn) w.ownPauses--;
        });
        warm = w;
        try {
            // Absolute deadline from build START, so a construction that never finishes
            // is bounded too.
            w.ageTimer = setTimeout(function () { warmDiscard(w, 'max-age'); }, bridgeTune.warmMaxAgeMs);
            var onHide = function () { warmDiscard(w, 'pagehide'); };
            window.addEventListener('pagehide', onHide);
            w.warmListeners.push([window, 'pagehide', onHide, false]);
            bridgeBuild(w, g.st, function (sb) {
                var p = estimatePos();
                if (!bridgeCovers(sb, p)) {
                    bridgeCoverageMiss(w, g.st, sb, p);
                    warmDiscard(w, 'position-not-buffered');
                    // Built too early (e.g. ~50ms after a handover, before YT appended the
                    // playhead's segment): retry while the pointer stays on the toggle,
                    // once the retention has grown or a different stream is attached.
                    return warmArmRetry(g.st, g.ms, w.chunksAtBuild, w.intent);
                }
                w.state = 'ready'; w.replayReady = true; w.builtTs = performance.now();
                emit('bridge', 'warm-built', {
                    token: w.token, intent: w.intent, buildMs: Math.round(w.builtTs - w.buildTs),
                    bytes: w.bytes, chunks: w.chunksAtBuild
                });
                if (flags.warmRun) warmRunStart(w);
            });
        } catch (e) { warmDiscard(w, 'build-threw'); }
    }

    // ---- warm run (R9' / R10' / R11', gated by flags.warmRun) -------------------------
    // Measured in-app (u2): with the warm build done, the residual is the SEEK. Priming
    // the paused, hidden MSE <audio> at swap-out did not land before release (35-41ms
    // away), so every warm switch waited for it. A warm-running bridge does its seeks
    // during hover, where they cost nothing audible: seek to the main position + lead,
    // play at volume 0, and keep it aligned. At swap-out it is already playing, so the
    // release only has to unmute.
    //
    // Ownership: everything here runs only while `warm === w && w.state === 'ready'`.
    // It never reads swap.* and never treats the record as the live bridge. Every async
    // continuation carries (token, runOp); warmRunDrop (adopt, discard, failure) bumps
    // runOp, so nothing queued here can act after the record changes owner.
    // Learned seek lead (s), page-wide, per start class; null = seekLeadS. Measured
    // (headless WebKit): the settled offset after seek+play differs by class: the first
    // play of a freshly built element loses ~220-310ms, a re-play after pause+seek
    // ~490-560ms. One shared lead oscillated between the two.
    var warmLead = { fresh: null, replay: null };
    // When the main element last (re)started running: its own clock holds ~70ms after a
    // resume and ~140-180ms after a seek (measured, settling within ~250ms), so a run
    // aligned to it sooner aims at a moving target. 0 = not observed (long settled),
    // -1 = stopped since. Passive: only the warm run reads it.
    var mainRunSince = 0;
    document.addEventListener('playing', function (e) { if (isMainVideo(e.target) && !e.target.paused) mainRunSince = performance.now(); }, true);
    document.addEventListener('seeked', function (e) { if (isMainVideo(e.target) && !e.target.paused) mainRunSince = performance.now(); }, true);
    ['pause', 'waiting', 'seeking', 'emptied', 'loadstart'].forEach(function (ev) {
        document.addEventListener(ev, function (e) { if (isMainVideo(e.target)) mainRunSince = -1; }, true);
    });
    // Volume the warm run plays at. 0 by default. warmVolFloor (Debug/probe tunable,
    // e.g. 1e-4 = -80dB, inaudible) tests whether WebKit idles a volume-0 element's
    // audio rendering, so that the unmute pays a pipeline re-preroll (u4: ~160ms of
    // tap silence even with a running unmute at emptied+0).
    function warmSilentVol() { return bridgeTune.warmVolFloor > 0 ? Math.min(bridgeTune.warmVolFloor, 0.001) : 0; }
    function warmRunOwns(w) { return warm === w && w.state === 'ready' && !!w.runActive; }
    function warmOpLive(w, token, op) { return warmRunOwns(w) && w.token === token && w.runOp === op; }

    function warmRunListen(w, target, type, fn, capture) {
        var wrapped = function (e) {
            try { fn(e); } catch (err) { warmDiscard(w, 'warm-run-threw'); }
        };
        try {
            target.addEventListener(type, wrapped, !!capture);
            w.warmRunListeners.push([target, type, wrapped, !!capture]);
        } catch (e) {}
    }

    // Eligible to run alongside: the main element is producing audio at 1x and the
    // position tracker is following it (estimatePos is what the run aligns to).
    function warmMainEligible(m) {
        return !!m && !m.paused && !m.seeking && m.readyState >= 3 && m.playbackRate === 1 &&
            pos.el === m && pos.advancing;
    }

    // Our own pause: counted so the watchers can tell it from an interruption.
    function warmPauseOwn(w) {
        try {
            if (!w.el.paused) { w.ownPauses = (w.ownPauses || 0) + 1; w.el.pause(); }
        } catch (e) {}
    }

    function warmRunStart(w) {
        if (!flags.warmRun || !flags.bridge || w.runActive || warm !== w || w.state !== 'ready') return;
        w.runActive = true; w.runEver = true;
        w.reseeks = 0; w.playOk = false; w.seekPending = false; w.playPending = false;
        w.driftRef = null; w.driftRefTs = 0; w.settledOp = -1; w.runLead = warmLeadS('fresh'); w.runClass = 'fresh';
        try { w.el.volume = warmSilentVol(); } catch (e) {}
        bridgeSeekTimingInstall(w);         // first, so seekedTs is stamped before the run's own seeked handler
        var el = w.el;
        // Warm-only watcher: an unexpected pause marks the run not ready (the tick
        // re-arms it); it never routes through live teardown.
        warmRunListen(w, el, 'pause', function () {
            if (w.pauseWasOwn) return;
            if (!warmRunOwns(w)) return;
            w.runOp++; w.playOk = false; w.seekPending = false; w.playPending = false;
            w.reseeks++;                    // interruptions share the re-seek budget: no restart loop
            emit('bridge', 'warm-run-invalidate', { token: w.token, reason: 'bridge-paused' });
            if (w.reseeks > bridgeTune.warmMaxReseeks) warmDiscard(w, 'warm-interrupted');
        });
        warmRunListen(w, el, 'seeked', function () { if (w.seekDone) w.seekDone(); });
        // Main-element lifecycle: invalidate on anything that stops or moves its audio,
        // re-arm from its CURRENT state (no waiting for a fresh `playing`).
        ['pause', 'waiting', 'seeking', 'emptied', 'loadstart'].forEach(function (ev) {
            warmRunListen(w, document, ev, function (e) {
                if (isMainVideo(e.target)) warmInvalidate(w, 'main-' + ev);
            }, true);
        });
        warmRunListen(w, document, 'ratechange', function (e) {
            if (!isMainVideo(e.target)) return;
            if (e.target.playbackRate !== w.runRate) warmInvalidate(w, 'main-ratechange');
            warmEnsureRunning(w);
        }, true);
        ['seeked', 'playing', 'canplay', 'timeupdate'].forEach(function (ev) {
            warmRunListen(w, document, ev, function (e) {
                if (isMainVideo(e.target)) warmEnsureRunning(w);
            }, true);
        });
        w.runTick = setInterval(function () {
            try { warmRunTick(w); } catch (e) { warmDiscard(w, 'warm-run-threw'); }
        }, bridgeTune.warmTickMs);
        warmEnsureRunning(w);
    }

    // Play rejected (or similar): stop running but keep the record as a plain warm
    // build, so adopt still has the Revision 2 prime path.
    function warmRunStop(w, reason) {
        warmRunDrop(w);
        w.runActive = false; w.playOk = false; w.seekPending = false; w.playPending = false;
        warmPauseOwn(w);
        emit('bridge', 'warm-run-stop', { token: w.token, reason: reason });
    }

    function warmInvalidate(w, reason) {
        if (!warmRunOwns(w)) return;
        var was = w.playOk || w.playPending || w.seekPending || !w.el.paused;
        w.runOp++; w.seekPending = false; w.playPending = false; w.playOk = false;
        warmPauseOwn(w);
        if (was) emit('bridge', 'warm-run-invalidate', { token: w.token, reason: reason });
    }

    function warmRunTick(w) {
        if (warm !== w || w.state !== 'ready') return;
        if (!flags.warmRun || !flags.bridge) return warmDiscard(w, 'flag-off');
        if (!w.runActive) return;
        // preservesPitch has no event: compare on every tick.
        var m = mainVideo();
        if (m && 'preservesPitch' in m && (w.playOk || w.playPending) && m.preservesPitch !== w.runPitch) warmInvalidate(w, 'main-pitch');
        warmEnsureRunning(w);
    }

    function warmEnsureRunning(w) {
        if (!warmRunOwns(w)) return;
        var stale = warmStaleReason(w);
        if (stale) return warmDiscard(w, stale);
        var m = mainVideo(), el = w.el;
        if (!warmMainEligible(m)) {
            if (w.playOk || w.playPending || w.seekPending || !el.paused) warmInvalidate(w, warmIneligibleReason(m));
            return;
        }
        if (w.seekPending || w.playPending) return;   // one operation at a time
        var now0 = performance.now();
        // Eligible again without a `playing` (R10': re-arm from state): settle from now.
        if (mainRunSince < 0) mainRunSince = now0;
        if (mainRunSince > 0 && now0 - mainRunSince < bridgeTune.warmMainSettleMs) return;
        if (!w.playOk || el.paused) return warmSeekPlay(w, 'start');
        if (el.seeking || el.readyState < 3) return;  // stalled: not running-ready, may recover
        var now = performance.now();
        if (now - w.playResolvedTs < bridgeTune.warmSettleMs) return;
        var drift = el.currentTime - estimatePos();
        w.driftMs = Math.round(drift * 1000);
        // Act on SETTLED drift only. Measured (WebKit): after play() the element's clock
        // holds once for ~80-100ms some 300-450ms in, then runs steadily at a fixed
        // offset. A drift read before that is not the offset the listener will hear,
        // and correcting it chases noise (re-seek loop into the cap).
        if (w.driftRef === null || Math.abs(drift - w.driftRef) > bridgeTune.warmStableS) { w.driftRef = drift; w.driftRefTs = now; return; }
        if (now - w.driftRefTs < bridgeTune.warmStableMs) return;
        if (Math.abs(drift) <= bridgeTune.warmDriftS) {
            if (w.settledOp !== w.runOp) {
                w.settledOp = w.runOp;
                emit('bridge', 'warm-ready', {
                    token: w.token, driftMs: w.driftMs, reseeks: w.reseeks, leadMs: Math.round(w.runLead * 1000),
                    sinceBuildMs: Math.round(now - w.buildTs)
                });
            }
            return;
        }
        if (w.reseeks >= bridgeTune.warmMaxReseeks) return warmDiscard(w, 'warm-drift');
        w.reseeks++;
        // The settled miss is the lead error (seek + play + clock start-up differ from
        // the lead). Learn it page-wide, like the alignment hold's adaptive lead, so the
        // next seek (this lifetime or the next hover's) lands closer.
        if (bridgeTune.seekLeadAdapt) warmLead[w.runClass] = Math.min(1, Math.max(0, w.runLead - drift));
        warmSeekPlay(w, 'drift');
    }
    function warmLeadS(cls) { var l = warmLead[cls || 'fresh']; return l === null ? bridgeTune.seekLeadS : l; }
    function warmIneligibleReason(m) {
        if (!m) return 'main-missing';
        if (m.paused) return 'main-paused';
        if (m.seeking) return 'main-seeking';
        if (m.playbackRate !== 1) return 'main-rate';
        if (m.readyState < 3) return 'main-ready-state';
        return 'main-not-advancing';
    }

    function warmSeekPlay(w, why) {
        var el = w.el, op = ++w.runOp;
        w.driftRef = null; w.driftRefTs = 0;
        warmPauseOwn(w);
        w.playOk = false; w.playPending = false;
        try { el.volume = warmSilentVol(); } catch (e) {}
        var cls = w.played ? 'replay' : 'fresh';
        var lead = warmLeadS(cls), target = estimatePos() + lead;
        if (!bridgeCovers(w.sb, target)) return warmDiscard(w, 'run-not-covering');
        w.seekPending = true; w.seekOp = op; w.runWhy = why; w.runLead = lead; w.runClass = cls;
        // Completion is scoped to THIS seek: the handler captures (token, op), and a
        // `seeked` while the element is still seeking belongs to an older seek whose
        // event was already queued when this one began (codex diff review #3).
        var token = w.token;
        w.seekDone = function () {
            if (!warmOpLive(w, token, op) || !w.seekPending || w.seekOp !== op || w.el.seeking) return;
            w.seekPending = false; w.seekDone = null;
            warmPlay(w, op);
        };
        bridgeSeek(w, target, 'warm-' + why);
        if (!el.seeking) w.seekDone();
    }

    function warmPlay(w, op) {
        var m = mainVideo();
        if (!warmMainEligible(m)) return;   // the next ensure re-seeks from fresh state
        var el = w.el, token = w.token;
        // Copy the main element's playback config before play, rate only at 1x.
        try { if ('preservesPitch' in el && 'preservesPitch' in m) el.preservesPitch = m.preservesPitch; } catch (e) {}
        w.runPitch = m.preservesPitch;
        try { el.playbackRate = 1; } catch (e) {}
        w.runRate = 1;
        try { el.volume = warmSilentVol(); } catch (e) {}
        w.playPending = true; w.playReqTs = performance.now();
        var ok = function () {
            if (!warmOpLive(w, token, op)) return;
            w.playPending = false; w.playOk = true; w.played = true;
            bridgePlayTiming(w, 'warm-' + w.runWhy);
            emit('bridge', 'warm-run', {
                token: w.token, why: w.runWhy, cls: w.runClass, leadMs: Math.round(w.runLead * 1000), reseeks: w.reseeks,
                seekMs: w.seekedTs ? Math.round(w.seekedTs - w.seekReqTs) : null, playMs: Math.round(w.playResolvedTs - w.playReqTs)
            });
        };
        var bad = function () {
            if (!warmOpLive(w, token, op)) return;
            warmRunStop(w, 'play-rejected');
        };
        w.everPlayed = true;
        var p = el.play();
        if (p && typeof p.then === 'function') p.then(ok, bad);
        else ok();
    }

    // R11': running-ready is proven at adopt, never assumed. Evaluated synchronously.
    function warmRunReadiness(w, posAtOut) {
        if (!w.runEver) return { ready: false, reason: 'not-running' };
        if (!w.runActive) return { ready: false, reason: 'run-stopped' };
        if (!flags.warmRun) return { ready: false, reason: 'flag-off' };
        if (w.seekPending) return { ready: false, reason: 'seek-pending' };
        if (w.playPending) return { ready: false, reason: 'play-pending' };
        if (!w.playOk) return { ready: false, reason: 'play-not-fulfilled' };
        var el = w.el;
        if (el.paused) return { ready: false, reason: 'paused' };
        if (el.ended) return { ready: false, reason: 'ended' };
        if (el.seeking) return { ready: false, reason: 'seeking' };
        if (el.readyState < 3) return { ready: false, reason: 'ready-state-' + el.readyState };
        var ct = el.currentTime, runway = 0;
        try {
            var r = el.buffered;
            for (var i = 0; i < r.length; i++) if (ct >= r.start(i) && ct <= r.end(i)) runway = r.end(i) - ct;
        } catch (e) {}
        if (runway < bridgeTune.minRunway) return { ready: false, reason: 'no-runway' };
        var driftMs = Math.round((ct - posAtOut) * 1000);
        if (Math.abs(driftMs) > bridgeTune.runDriftMaxS * 1000) return { ready: false, reason: 'drift', driftMs: driftMs };
        // Stricter than R11' as written: the element clock must also have settled (see
        // warmEnsureRunning), or an in-range drift can still jump ~100ms after unmute.
        if (bridgeTune.warmRequireSettled && w.settledOp !== w.runOp) return { ready: false, reason: 'unsettled', driftMs: driftMs };
        return { ready: true, driftMs: driftMs };
    }

    // Pointer/focus currently on the toggle (delegated, like the intent listeners).
    var toggleHover = false;
    // One retry budget per hover: the deadline and try count survive the failing
    // rebuilds that re-arm through here, and end with the hover or the page.
    var warmRetryTimer = null, warmRetryDeadline = 0, warmRetryTries = 0;
    var WARM_RETRY_MAX = 5;
    function warmRetryCancel() {
        if (warmRetryTimer) clearTimeout(warmRetryTimer);
        warmRetryTimer = null; warmRetryDeadline = 0; warmRetryTries = 0;
    }
    window.addEventListener('pagehide', function () { toggleHover = false; warmRetryCancel(); });
    function warmArmRetry(st, ms, chunksAtFail, kind) {
        if (warmRetryTimer) clearTimeout(warmRetryTimer);
        warmRetryTimer = null;
        if (!toggleHover || warmRetryTries >= WARM_RETRY_MAX) return warmRetryCancel();
        if (!warmRetryDeadline) warmRetryDeadline = performance.now() + bridgeTune.warmIdleMs;
        function tick() {
            warmRetryTimer = null;
            if (!flags.bridge || warm || bridge || swap.active || !toggleHover) return warmRetryCancel();
            if (performance.now() > warmRetryDeadline) return warmRetryCancel();
            var att = attachedMediaSource(mainVideo());
            var cur = att ? retentionForMediaSource(att) : null;
            var grown = cur && (cur !== st || att !== ms || cur.chunks.length > chunksAtFail);
            if (grown) {
                warmRetryTries++;
                emit('bridge', 'warm-retry', { tries: warmRetryTries, chunks: cur.chunks.length, chunksAtFail: chunksAtFail, sameRetention: cur === st });
                warmOnIntent(kind || 'retry');
                return;                    // a failing rebuild re-arms through this path again
            }
            warmRetryTimer = setTimeout(tick, 300);
        }
        warmRetryTimer = setTimeout(tick, 300);
    }

    function warmArmIdle(w) {
        if (!w || (w.state !== 'building' && w.state !== 'ready')) return;
        if (w.idleTimer) clearTimeout(w.idleTimer);
        w.idleTimer = setTimeout(function () { warmDiscard(w, 'idle'); }, bridgeTune.warmIdleMs);
    }

    function inToggle(t) {
        try { return !!(t && t.closest && t.closest('.av-toggle')); } catch (e) { return false; }
    }
    // pointerenter/leave do not bubble but still run the document's CAPTURE phase, so
    // the same delegated listener sees them.
    ['pointerover', 'pointerenter', 'pointerdown', 'focusin'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            try {
                if (e.target && e.target.closest && e.target.closest(TOGGLE_SEL)) { toggleHover = true; warmOnIntent(ev); }
            } catch (err) {}
        }, true);
    });
    ['pointerout', 'pointerleave', 'focusout'].forEach(function (ev) {
        document.addEventListener(ev, function (e) {
            try {
                if (!inToggle(e.target) || inToggle(e.relatedTarget)) return;   // moving between the two buttons is not leaving
                toggleHover = false;
                warmRetryCancel();
                if (!warm) return;
                warmArmIdle(warm);
            } catch (err) {}
        }, true);
    });

    // Synchronous and atomic: from the first line the record belongs to the live
    // bridge, and its only exit is bridgeStop. Element/MediaSource/SB listeners already
    // live in w.listeners and route through recExit, so flipping `live` re-points them.
    function warmAdoptVeto(w, g, posAtOut) {
        if (w.state !== 'ready') return 'not-ready';
        if (performance.now() - w.buildTs > bridgeTune.warmMaxAgeMs) return 'max-age';
        if (w.retentionRef !== g.st) return 'retention-changed';
        if (w.attachedMs !== g.ms) return 'mediasource-changed';
        // Appends after the warm build are not in its buffer; fine only while what IS
        // there still covers the swap position with runway.
        if (!w.sb || !bridgeCovers(w.sb, posAtOut)) return 'not-covering';
        return null;
    }

    function bridgeAdopt(w, generation, g, posAtOut) {
        // Readiness is judged on the warm record as it stands, before ownership moves.
        var rr = warmRunReadiness(w, posAtOut);
        warm = null; w.state = 'adopted';
        // R15 step 1: warm watcher + tick gone, every queued warm continuation dead.
        warmDropOwn(w);
        var now = performance.now();
        w.live = true; w.warm = true;
        w.generation = generation; w.posAtOut = posAtOut;
        w.volume = g.vol;                   // frozen now, same as the cold path
        w.outTs = now; w.adoptMs = Math.round(now - swap.outTs);
        bridge = w;
        if (rr.ready) {
            // R11'/R15: adopt the RUNNING element as-is. No seek: that seek is exactly
            // what release used to wait for. Step 2: live guards, seeded from the
            // playback just proven. Step 3: running-start state; runOk only from a
            // fulfilled play.
            bridgeWatchPlayback(w, { seedPlaying: true });
            w.started = false; w.playRequested = false;
            w.running = true; w.runPending = false; w.runOk = !!w.playOk;
            bridgeArmLive(w);
            emit('bridge', 'warm-adopt', {
                generation: generation, token: w.token, adoptMs: w.adoptMs,
                ageMs: Math.round(now - w.builtTs), running: true, driftMs: rr.driftMs
            });
            return bridgeMaybeStart(w);     // pre-release: nothing to do; release unmutes
        }
        if (w.runEver) {
            // Not running-ready: normalize to a paused, silent, never-started record,
            // then take the Revision 2 prime path. The pause is ours (counted), so the
            // live pause guard installed later does not read it as an interruption.
            w.runOp++;
            try { w.el.volume = 0; } catch (e) {}
            warmPauseOwn(w);
            w.running = false; w.runPending = false; w.runOk = false; w.playOk = false;
            w.playingTs = 0; w.reseeked = false; w.unmuteTs = 0;
        }
        bridgeArmLive(w);
        // Prime the seek while paused, so it lands before release (~30-50ms away) and
        // the start needs no seek at all. Lead = median out->emptied.
        var primed = posAtOut + bridgeTune.primeLeadS;
        try { bridgeSeek(w, primed, 'prime'); } catch (e) {}
        var adoptEv = {
            generation: generation, token: w.token, adoptMs: w.adoptMs,
            ageMs: Math.round(now - w.builtTs), primedPos: +primed.toFixed(3)
        };
        if (w.runEver) { adoptEv.running = false; adoptEv.notReadyReason = rr.reason; if (rr.driftMs !== undefined) adoptEv.driftMs = rr.driftMs; }
        emit('bridge', 'warm-adopt', adoptEv);
        bridgeMaybeStart(w);
    }

    function bridgeOnSwapOut(generation) {
        try {
            // A new swap over a live bridge: instant teardown, no ramp. A brief hard cut
            // beats two generations of old audio overlapping (rapid double-toggle).
            if (bridge) bridgeStop(bridge, 'superseded');

            var w = warm;
            var g = bridgeCheck(mainVideo());
            if (g.reason) {
                // The swap consumes the warm build either way: it holds the outgoing
                // stream, which is about to be gone.
                if (w) warmDiscard(w, 'swap-declined');
                return bridgeAbort(generation, g.reason);
            }
            var posAtOut = estimatePos();          // snapshot: extrapolated, never click-time ct
            if (w) {
                var veto = warmAdoptVeto(w, g, posAtOut);
                // R16: a warm bridge that has played but is not running-ready costs more
                // to rescue (pause stall + slow seek on a just-played element: 554ms in
                // u3) than a fresh cold build. Discard it fully and fall through to the
                // cold path below with the same g / posAtOut / generation.
                if (!veto && w.everPlayed && !warmRunReadiness(w, posAtOut).ready) {
                    warmDiscard(w, 'not-ready-played', bridgeTune.discardDeferMs);
                    w = null; veto = 'not-ready-played';
                }
                if (!veto) {
                    try { return bridgeAdopt(w, generation, g, posAtOut); }
                    catch (e) {
                        // Past the first line of adopt the record is live-owned, so
                        // bridgeStop is its only exit, whether or not `bridge` was set.
                        w.live = true; bridge = w;
                        return bridgeStop(w, 'adopt-threw');
                    }
                }
                if (w) warmDiscard(w, veto);
            }

            var b = bridge = bridgeRecord(g.st, g.ms);
            if (veto === 'not-ready-played') b.fallback = 'cold';
            b.live = true; b.generation = generation; b.posAtOut = posAtOut;
            b.volume = g.vol;                      // frozen at capture; later volumechange is never mirrored
            b.outTs = performance.now();
            bridgeArmLive(b);
            bridgeBuild(b, g.st, function (sb) {
                // Default timestampOffset means the replay keeps the original timeline,
                // so the tracked position must land inside it or we'd play the wrong audio.
                if (!bridgeCovers(sb, b.posAtOut)) {
                    bridgeCoverageMiss(b, g.st, sb, b.posAtOut);
                    return bridgeStop(b, 'position-not-buffered');
                }
                b.replayReady = true;
                bridgeMaybeStart(b);
            });
        } catch (e) {
            if (warm) warmDiscard(warm, 'swapout-threw');
            if (bridge) bridgeStop(bridge, 'swapout-threw');
            else bridgeAbort(generation, 'swapout-threw');
        }
    }

    // Second latch input: the outgoing element has released, so anything we play from
    // here on cannot double with it.
    function bridgeOnReleased(generation) {
        try {
            var b = bridge;
            if (!b || b.stopped || b.generation !== generation) return;
            bridgeMaybeStart(b);
        } catch (e) {}
    }

    // A toggle click that produced no swap-out: the live bridge holds a generation
    // nobody is listening for any more, and the warm build holds a stream that is gone.
    function bridgeOnSuperseded() {
        try {
            if (bridge) bridgeStop(bridge, 'superseded');
            if (warm) warmDiscard(warm, 'superseded');
        } catch (e) {}
    }

    // Wall-clock crossfade-out, not tick-count: occluded/backgrounded windows throttle
    // timers to ~1s, and a tick-counted ramp would then lose the race against the hard
    // timer. Elapsed-time math degrades to "one late tick, then stop".
    function bridgeBeginRamp(b, ms, reason) {
        if (b.rampTimer) return;
        var v0 = 0;
        try { v0 = b.el.volume; } catch (e) { v0 = b.volume; }
        var rampT0 = performance.now();
        b.rampTimer = setInterval(function () {
            try {
                var f = (performance.now() - rampT0) / ms;
                if (f >= 1) return bridgeStop(b, reason);
                b.el.volume = Math.max(0, v0 * (1 - f));
            } catch (e) { bridgeStop(b, 'ramp-failed'); }
        }, bridgeTune.stepMs);
    }

    // Qualified handover (or the foundation's expired-window sweep, same path). The new
    // stream seeks back to ~the CLICK position while the bridge has been playing past
    // it — an immediate crossfade therefore REPLAYS that overlap audibly (measured as
    // user-reported duplication). Alignment hold: keep the bridge sounding, natively
    // silence the incoming stream, and let its playhead run until it catches the
    // bridge's; then restore its volume and fast-crossfade. The content between click
    // and catch-up plays exactly once (via the bridge); the main element's duplicate
    // pass is spent silently.
    function bridgeOnHandover(generation) {
        try {
            var b = bridge;
            if (!b || b.stopped || b.generation !== generation) return;
            if (!b.started) return bridgeStop(b, 'handover-before-start');
            if (b.rampTimer || b.holdTimer) return;
            // Never hold the incoming stream silent against a bridge that is not
            // sounding: a stopped one is torn down, a stalled one just ramps out.
            if (b.el.paused || b.el.ended) return bridgeStop(b, 'bridge-not-playing');
            if (b.el.readyState < 3 || b.el.seeking) return bridgeBeginRamp(b, bridgeTune.rampMs, 'handover-unready');
            var main = mainVideo();
            var mainCt = main ? main.currentTime : -1;
            var bridgeCt = 0;
            try { bridgeCt = b.el.currentTime; } catch (e) {}
            var aheadMs = Math.round((bridgeCt - mainCt) * 1000);
            emit('bridge', 'handover-align', { generation: generation, mainCt: +mainCt.toFixed(3), bridgeCt: +bridgeCt.toFixed(3), aheadMs: aheadMs });
            // Convergence needs a seek: both playheads advance at 1x, so waiting for
            // the silenced main to "catch" the still-playing bridge chases a moving
            // target forever (measured: 178ms apart after a 1.2s hold). Instead: keep
            // the bridge sounding, natively silence the incoming stream, and SEEK it to
            // the bridge's position + a small lead (covering seek latency); release on
            // landing. The overlap plays exactly once, via the bridge. alignMaxMs caps
            // insanity (an early bogus ct on the incoming stream must not trigger a
            // far-forward seek).
            if (main && mainCt >= 0 && aheadMs > bridgeTune.alignMinMs && aheadMs < bridgeTune.alignMaxMs) {
                b.holding = true;
                b.heldEl = main;
                b.heldVol = nativeVolumeOf(main);
                // Cache the PRE-mute value before the native write below. The zero goes in
                // through nativeVolumeSet, which bypasses the patched setter, so userVolume
                // never sees it — and a later reapply() on an element that was never seeded
                // would read the native 0, cache 0 as "the user's volume", and write 0 back
                // forever. Seeding first makes that read the real value instead.
                if (volumePatched) seedVolume(main);
                var seekOk = false;
                try {
                    if (volumePatched && nativeVolumeSet) nativeVolumeSet.call(main, 0);
                    else main.volume = 0;
                    var target = b.el.currentTime + bridgeTune.alignLeadS;
                    main.currentTime = target;
                    seekOk = true;
                    emit('bridge', 'align-seek', { generation: generation, target: +target.toFixed(3) });
                } catch (e) {}
                if (!seekOk) {
                    bridgeRestoreMain(b);
                    bridgeBeginRamp(b, bridgeTune.rampMs, 'handover');
                    return;
                }
                var holdT0 = performance.now();
                var reseeks = 0;
                var releaseDone = false;
                function holdCleanup() {
                    if (b.holdTimer) { clearInterval(b.holdTimer); b.holdTimer = null; }
                    document.removeEventListener('seeked', tryRelease, true);
                    document.removeEventListener('timeupdate', tryRelease, true);
                }
                b.holdCleanup = holdCleanup;        // bridgeStop runs it on every exit
                var lastLead = bridgeTune.alignLeadS;
                function doRelease(m, caught) {
                    releaseDone = true;
                    holdCleanup();
                    var skewMs = m ? Math.round((m.currentTime - b.el.currentTime) * 1000) : null;
                    bridgeRestoreMain(b);
                    emit('bridge', 'align-release', { generation: generation, caught: caught, heldMs: Math.round(performance.now() - holdT0), skewMs: skewMs, reseeks: reseeks });
                    bridgeBeginRamp(b, bridgeTune.alignRampMs, 'handover');
                }
                function tryRelease() {
                    try {
                        if (releaseDone) return;
                        if (b.stopped) { releaseDone = true; holdCleanup(); return; }
                        var m = mainVideo();
                        var expired = performance.now() - holdT0 > bridgeTune.alignSeekMaxMs;
                        if (!m) { if (expired) doRelease(null, false); return; }
                        if (expired) return doRelease(m, false);
                        if (m.seeking) return;                     // wait for the seek to settle
                        // Seek latency varies (measured 33-200ms) while the bridge keeps
                        // advancing, so a fixed lead lands with real skew EITHER way —
                        // behind (lead too small: releasing would replay = duplication) or
                        // ahead (lead too big: skips content). Adapt the lead by the
                        // observed miss and re-seek until inside the slack; bounded budget.
                        var skew = m.currentTime - b.el.currentTime;
                        if (Math.abs(skew) <= bridgeTune.alignReseekSkewS) return doRelease(m, true);
                        if (reseeks < bridgeTune.alignMaxReseeks) {
                            reseeks++;
                            lastLead = Math.min(0.5, Math.max(0.05, lastLead - skew + 0.02));
                            m.currentTime = b.el.currentTime + lastLead;
                            return;
                        }
                        // Budget exhausted: never release audibly while BEHIND the bridge
                        // (behind = guaranteed duplication); ahead-of-bridge releases with
                        // a bounded skip, and the expiry cap bounds the behind-wait.
                        if (skew >= -bridgeTune.alignSlackS) return doRelease(m, true);
                    } catch (e) {
                        releaseDone = true;
                        holdCleanup();
                        bridgeRestoreMain(b);
                        bridgeBeginRamp(b, bridgeTune.rampMs, 'handover');
                    }
                }
                // Event-driven release: `seeked`/`timeupdate` deliver even when interval
                // timers are throttled (occluded window); the interval is the fallback.
                document.addEventListener('seeked', tryRelease, true);
                document.addEventListener('timeupdate', tryRelease, true);
                b.holdTimer = setInterval(tryRelease, 15);
                return;
            }
            bridgeBeginRamp(b, bridgeTune.rampMs, 'handover');
        } catch (e) {}
    }

    // === MODULE: loudness match =======================================================
    // ATV and OMV are independently mastered uploads, so the toggle steps the level. We
    // retarget the INCOMING stream to the outgoing one's level with an invisible gain
    // layer underneath YT's volume slider: the public `volume` accessor keeps reporting
    // the value YT set, while the element natively carries userVolume * comp.gain. No UI
    // jump, no persisted attenuation, no feedback loop, no base/comp entanglement.
    //
    // Gain is STAGED when the incoming /player response lands inside the swap window and
    // APPLIED at `emptied` — the last boundary guaranteed to precede audible audio
    // (`playing` is queued after audio may already be out). Every terminal path resets.

    var comp = { gain: 1, videoId: null, el: null };   // el = the element carrying the gain
    // Candidates are keyed by videoId — never "last response wins". A prefetch or ad
    // /player response landing inside the ~300ms window must not hijack the gain that
    // gets applied pre-audio (reviewer blocker #1): at apply time the candidate is
    // SELECTED by the videoId the swap actually navigated to.
    var candidates = new Map();   // videoId -> {generation, gain, L_old, L_new, deltaDb}
    var openSwap = null;          // {generation, oldId, oldEntry} while a swap window is open
    var GAIN_FLOOR = 0.25;        // ~-12dB; beyond this something is wrong — clamp, fail-safe

    // ---- volume accessor patch (installed lazily, once, by the first swap) ----------
    var volumePatched = false;
    var nativeVolumeGet = null, nativeVolumeSet = null;
    var userVolume = new WeakMap();          // element -> the value its owner believes it set

    function effectiveGain() { return flags.loudness ? comp.gain : 1; }

    function seedVolume(el) {
        // Unseen element: its native value IS the public value (nothing has written
        // compensation through us yet), so the seed can never make a readback jump.
        if (!userVolume.has(el)) userVolume.set(el, nativeVolumeGet.call(el));
        return userVolume.get(el);
    }

    function mainVideo() {
        try {
            var v = document.querySelector('ytmusic-player video') || document.querySelector('video');
            return v && !ownedMedia.has(v) ? v : null;
        } catch (e) { return null; }
    }

    // Re-apply from STORED userVolume — never read-modify-write, which would fold the
    // previous compensation into the user's own value.
    function reapply(el) {
        try {
            if (!volumePatched || !el || ownedMedia.has(el)) return;
            // The alignment hold OWNS this element's volume. The bridge natively silenced it
            // and is still sounding the same audio a beat ahead; bridgeRestoreMain is the one
            // writer allowed to bring it back, on release. Writing here would un-mute the
            // incoming stream mid-hold and the listener would hear the overlap twice — the
            // exact duplication the hold exists to prevent. Every volume write in the loudness
            // module funnels through here (reapply, and setComp's two reapply calls), so this
            // is the only place the rule has to hold.
            if (bridge && bridge.holding && el === bridge.heldEl) return;
            nativeVolumeSet.call(el, seedVolume(el) * effectiveGain());
        } catch (e) {}
    }

    function installVolumePatch() {
        if (volumePatched) return;
        var d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
        if (!d || typeof d.get !== 'function' || typeof d.set !== 'function') return;
        nativeVolumeGet = d.get; nativeVolumeSet = d.set;
        // Install migration: seed everything that already exists before the descriptor
        // is replaced, so a readback can never jump or come back undefined.
        try {
            Array.prototype.forEach.call(document.querySelectorAll('video,audio'), function (el) {
                if (!ownedMedia.has(el)) userVolume.set(el, nativeVolumeGet.call(el));
            });
        } catch (e) {}
        Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
            configurable: true,
            enumerable: d.enumerable,
            get: function () {
                if (ownedMedia.has(this)) return nativeVolumeGet.call(this);   // bridge audio: untouched
                return seedVolume(this);
            },
            set: function (v) {
                if (ownedMedia.has(this)) { nativeVolumeSet.call(this, v); return; }
                seedVolume(this);
                var n = Number(v);
                // Out of range: hand the raw value to the native setter so its error
                // reproduces exactly, and commit nothing.
                if (!(n >= 0 && n <= 1)) { nativeVolumeSet.call(this, v); return; }
                // Compensation applies ONLY to the element carrying it (or the main
                // video when none is assigned yet) — a secondary element must never be
                // silently attenuated where no reset path would find it (codex #4).
                var g = (this === comp.el || (!comp.el && this === mainVideo())) ? effectiveGain() : 1;
                nativeVolumeSet.call(this, n * g);
                userVolume.set(this, n);      // committed only after the native write returned
            }
        });
        volumePatched = true;
        // One-way install: the patch stays, but the kill switch has to bite immediately
        // rather than waiting for the next volume write. Turning it OFF also clears all
        // compensation state — otherwise a stale gain survives (boundary resets are
        // flag-gated) and re-enabling would resurrect it on an unrelated stream.
        try {
            var on = flags.loudness;
            Object.defineProperty(flags, 'loudness', {
                configurable: true, enumerable: true,
                get: function () { return on; },
                set: function (v) {
                    on = v;
                    var carrier = comp.el || mainVideo();
                    if (!v) { comp.gain = 1; comp.videoId = null; comp.el = null; candidates.clear(); openSwap = null; }
                    reapply(carrier);
                }
            });
        } catch (e) {}
        emit('loudness', 'patch-installed', {});
    }

    // ---- compensation state --------------------------------------------------------
    function setComp(gain, videoId, el) {
        var prevEl = comp.el;
        var changed = comp.gain !== gain;
        comp.gain = gain;
        comp.videoId = videoId || null;
        var target = el || prevEl || mainVideo();
        comp.el = gain !== 1 ? target : null;
        if (changed) {
            // The element that CARRIED the old gain must be rewritten too, or a reset
            // aimed at querySelector('video') can leave the real carrier attenuated.
            if (prevEl && prevEl !== target) reapply(prevEl);
            reapply(target);
        }
    }

    // Pairwise field selection (reviewer #3): perceptualLoudnessDb and loudnessDb sit
    // on different reference scales, so a delta must come from the SAME field on both
    // sides — perceptual if both have it, else loudnessDb if both have it, else null.
    function pairLoudness(oldEntry, newEntry) {
        if (!oldEntry || !newEntry) return null;
        if (typeof oldEntry.perceptualLoudnessDb === 'number' && typeof newEntry.perceptualLoudnessDb === 'number') {
            return { L_old: oldEntry.perceptualLoudnessDb, L_new: newEntry.perceptualLoudnessDb };
        }
        if (typeof oldEntry.loudnessDb === 'number' && typeof newEntry.loudnessDb === 'number') {
            return { L_old: oldEntry.loudnessDb, L_new: newEntry.loudnessDb };
        }
        return null;
    }

    // Select the candidate for this generation — URL-confirmed ONLY. Measured in-app:
    // the SPA URL commits to the incoming id before `emptied`, so confirmation is
    // always available on the real page. An unconfirmed sole-candidate fallback was
    // tried and dropped (codex diff review #2): the one response in a window can be an
    // ad/prefetch, and a wrong gain that sticks beats a missed compensation.
    function pickCandidate(generation) {
        var pick = currentVideoId();
        if (pick && openSwap && pick !== openSwap.oldId) {
            var c = candidates.get(pick);
            return (c && c.generation === generation) ? { id: pick, c: c } : null;
        }
        return null;
    }

    function applyCandidate(c, videoId, el) {
        setComp(c.gain, videoId, el);
        emit('loudness', 'apply', {
            generation: c.generation, newId: videoId, L_old: c.L_old,
            L_new: c.L_new, deltaDb: c.deltaDb, gain: c.gain
        });
    }

    // ---- slots ---------------------------------------------------------------------
    function loudnessOnSwapOut(generation) {
        try {
            installVolumePatch();
            candidates.clear();
            var oldId = swap.oldId;
            openSwap = { generation: generation, oldId: oldId, oldEntry: oldId ? loudnessCache.get(oldId) : null };
            emit('loudness', 'armed', { generation: generation, oldId: oldId, hasOldMeta: !!openSwap.oldEntry });
        } catch (e) { candidates.clear(); openSwap = null; setComp(1, null); }
    }

    // Called from cacheLoudness: metadata may land any time inside the window. Every
    // response becomes a CANDIDATE keyed by videoId; only the videoId the swap actually
    // navigated to is ever applied (a prefetch/ad response cannot hijack the gain).
    function loudnessOnCached(videoId) {
        try {
            if (!openSwap || !swap.active || swap.generation !== openSwap.generation) return;
            if (!videoId || videoId === openSwap.oldId) return;
            var pair = pairLoudness(openSwap.oldEntry, loudnessCache.get(videoId));
            if (!pair) { emit('loudness', 'candidate-unusable', { generation: openSwap.generation, newId: videoId }); return; }
            // YT's own normalization is attenuate-only toward its reference, so a
            // stream's POST-normalization loudness is min(L, 0) — modelling it any other
            // way double-corrects. No boost path exists on the element, so an incoming
            // quieter stream stays as-is (documented residual dip).
            var deltaDb = Math.min(pair.L_new, 0) - Math.min(pair.L_old, 0);
            var gain = deltaDb > 0.5 ? Math.max(Math.pow(10, -deltaDb / 20), GAIN_FLOOR) : 1;
            candidates.set(videoId, {
                generation: openSwap.generation, gain: gain,
                L_old: pair.L_old, L_new: pair.L_new, deltaDb: deltaDb
            });
            emit('loudness', 'candidate', {
                generation: openSwap.generation, oldId: openSwap.oldId, newId: videoId,
                L_old: pair.L_old, L_new: pair.L_new, deltaDb: deltaDb, gain: gain
            });
            // Arrived past the pre-audio boundary: apply immediately if this candidate
            // is the (URL-confirmed or unambiguous) stream the player moved to.
            if (swap.emptiedSeen && !swap.handoverSeen) {
                var sel = pickCandidate(openSwap.generation);
                if (sel && sel.id === videoId) applyCandidate(sel.c, sel.id, openSwap.el || mainVideo());
            }
        } catch (e) {}
    }

    // THE apply point: resource teardown, guaranteed to precede any audio of the
    // incoming stream. `el` is the element that actually fired `emptied` — never a
    // querySelector guess (reviewer #4).
    function loudnessOnEmptied(generation, el) {
        try {
            setComp(1, null, el);                          // old compensation never crosses the boundary
            if (openSwap) openSwap.el = el;                // late-arrival applies target THIS element
            var sel = pickCandidate(generation);
            if (sel) applyCandidate(sel.c, sel.id, el);
            else emit('loudness', 'no-candidate-at-emptied', { generation: generation, urlId: currentVideoId(), nCandidates: candidates.size });
        } catch (e) { candidates.clear(); setComp(1, null, el); }
    }

    function loudnessOnHandover(generation, videoEl) {
        try {
            if (comp.videoId) {
                // Revalidate against the stream that actually arrived (codex r4 #5),
                // and re-assert the native write unconditionally — the element may have
                // been replaced since emptied and a gain-equality guard would skip the
                // write on the new element (reviewer #5).
                var expected = comp.videoId, actual = currentVideoId();
                if (actual && actual !== expected && actual !== (openSwap && openSwap.oldId)) {
                    setComp(1, null, videoEl);
                    emit('loudness', 'revalidate-reset', { generation: generation, expected: expected, actual: actual });
                } else {
                    if (videoEl && comp.el && videoEl !== comp.el) {
                        var prevCarrier = comp.el;
                        comp.el = videoEl;            // element replaced since emptied
                        reapply(prevCarrier);         // restore the abandoned carrier to native
                    } else if (videoEl) {
                        comp.el = videoEl;
                    }
                    reapply(comp.el);
                }
            } else {
                setComp(1, null, videoEl);
                emit('loudness', 'skip', { generation: generation, reason: 'nothing-applied' });
            }
            candidates.clear(); openSwap = null;
        } catch (e) { candidates.clear(); openSwap = null; setComp(1, null); }
    }

    function loudnessOnExpired(generation) {
        try {
            candidates.clear(); openSwap = null; setComp(1, null);
            emit('loudness', 'expired-reset', { generation: generation });
        } catch (e) {}
    }

    // Every media boundary outside a swap window: unconditional reset, no URL
    // correlation to get wrong. Compensation can never leak across streams.
    function loudnessOnOutsideBoundary() {
        try {
            var was = comp.gain;
            candidates.clear(); openSwap = null; setComp(1, null);
            if (was !== 1) emit('loudness', 'boundary-reset', { was: was });
        } catch (e) {}
    }

    // ---- shared internals exposed to the modules + probe ---------------------------
    window.__streamSmoother = {
        flags: flags,
        emit: emit,
        loudnessCache: loudnessCache,
        currentVideoId: currentVideoId,
        estimatePos: estimatePos,
        attachedMediaSource: function () { return attachedMediaSource(document.querySelector('video')); },
        retention: {
            forMediaSource: retentionForMediaSource,
            totalBytes: function () { return retainedTotal; }
        },
        bridgeTuning: bridgeTune,
        ownedMedia: ownedMedia,
        swapState: function () { return { generation: swap.generation, active: swap.active, released: swap.released, handoverSeen: swap.handoverSeen }; },
        warmState: function () {
            var w = warm;
            if (!w) return null;
            var out = { token: w.token, state: w.state };
            if (w.runEver) {
                var rr = warmRunReadiness(w, estimatePos());
                out.runActive = !!w.runActive; out.runReady = rr.ready; out.notReadyReason = rr.reason || null;
                out.driftMs = rr.driftMs === undefined ? null : rr.driftMs; out.reseeks = w.reseeks;
                out.playOk = !!w.playOk; out.seekPending = !!w.seekPending; out.playPending = !!w.playPending;
                out.leadMs = Math.round((w.runLead || 0) * 1000);
            }
            out.el = w.el;
            return out;
        }
    };

    // Live kill switch for the warm run (R12'): turning it off tears down a warm
    // bridge that has run, through the warm exit; turning it on starts a ready one.
    // Accessor install fails on a frozen seed — then the maintenance tick's flag check
    // is the backstop.
    try {
        var warmRunOn = !!flags.warmRun;
        Object.defineProperty(flags, 'warmRun', {
            configurable: true, enumerable: true,
            get: function () { return warmRunOn; },
            set: function (v) {
                warmRunOn = !!v;
                try {
                    var w = warm;
                    if (!w) return;
                    if (!warmRunOn) { if (w.runEver) warmDiscard(w, 'flag-off'); }
                    else if (w.state === 'ready' && !w.runEver) warmRunStart(w);
                } catch (e) {}
            }
        });
    } catch (e) {}

    emit('foundation', 'installed', {});
})();
