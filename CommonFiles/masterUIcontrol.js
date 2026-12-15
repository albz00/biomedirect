var currentSlide = 0; // == freezeFrame - 1
var clickedLink = false; // added to allow for display difference when link is clicked
var menuSlideBeforeClick = 0;
var menuClickSerial = 0;
var pendingMenuClickSerial = 0;
var menuClickConsumedSerial = 0;
var pendingMenuSeekTime = null;
var lastSlide; // Will be set after srcArray is loaded
var firstSlide = 0;

/**
 * Player timeline loaded from Firestore (see initializePlayer). Must be a real var so
 * nextSlide/update/safeSrcSegmentAt resolve; window.srcArray alone does not create this binding.
 */
var srcArray = [];

/** One-time warnings per slide index for invalid timeline rows (legacy data). */
var warnedInvalidSlide = {};

/** Nudge past color-card/content boundary so the first decoded frame is content, not a card tail. */
var CONTENT_SEEK_LEAD_IN_SEC = 0.1;
/** When skipping color-card intervals, land clearly after the detected end (seconds). */
var COLOR_CARD_RANGE_SKIP_EPS_SEC = 0.1;
/** Yellow/green has red "in front" when the next control card is red, or they touch. */
var COLOR_CARD_ADJACENCY_SEC = 0.35;
/** Minimum gap after splitting overlapping freeze cards that both stop. */
var COLOR_CARD_SEPARATION_SEC = 0.08;
/** @deprecated alias — use COLOR_CARD_RANGE_SKIP_EPS_SEC */
var YELLOW_RANGE_SKIP_EPS_SEC = COLOR_CARD_RANGE_SKIP_EPS_SEC;
/** Keep video continuous; timeline rows are chapter/navigation anchors. */
var CONTINUOUS_VIDEO_PLAYBACK = true;
/** Pause at freeze markers (yellow + green) during continuous playback. */
var PAUSE_AT_FREEZE_MARKERS = true;
/** @deprecated alias — use PAUSE_AT_FREEZE_MARKERS */
var PAUSE_AT_YELLOW_MARKERS = PAUSE_AT_FREEZE_MARKERS;

/**
 * TEMPORARY TESTING MODE — remove once green->menu mapping (Phase 2) lands.
 * When on, every menu link plays from the very start of the video (t=0) instead of
 * previewing a chapter's end frame. Toggle with the flag below or the `?menuFromZero=1`
 * query param. Default OFF so production behavior is unchanged.
 */
var TEMP_MENU_LINKS_PLAY_FROM_ZERO = false;

function menuLinksPlayFromZeroEnabled() {
    if (TEMP_MENU_LINKS_PLAY_FROM_ZERO === true) return true;
    try {
        if (typeof location !== "undefined" && location.search) {
            return /[?&]menuFromZero=1\b/.test(location.search);
        }
    } catch (e) { /* ignore */ }
    return false;
}

/* ==========================================================================
 * MARKER DEBUG OVERLAY (notifier + timeline strip) — DEBUG TOOLING ONLY.
 * Default OFF. Toggle live with Shift+D, or opt in via ?debugMarkers=1 /
 * window.DEBUG_MARKERS = true. All DOM is built lazily and self-styled
 * (injected <style>), so no per-lesson HTML/CSS edits are needed.
 * ========================================================================== */
var markerDebugOverlayBuilt = false;
var markerDebugEls = null;
var markerDebugFlashTimer = null;
var TEMP_MARKER_DEBUG_OVERLAY_DEFAULT_ON = false;

function markerDebugOverlayEnabled() {
    if (typeof window !== "undefined" && window.DEBUG_MARKERS === true) return true;
    if (typeof window !== "undefined" && window.DEBUG_MARKERS === false) return false;
    try {
        if (typeof location !== "undefined" && location.search) {
            if (/[?&]debugMarkers=0\b/.test(location.search)) return false;
            if (/[?&]debugMarkers=1\b/.test(location.search)) return true;
        }
    } catch (e) { /* ignore */ }
    return TEMP_MARKER_DEBUG_OVERLAY_DEFAULT_ON === true;
}

function isMarkerDebugTypingContext(el) {
    if (!el || !el.closest) return false;
    return !!el.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']");
}

function bindMarkerDebugVideoListeners() {
    try {
        if (typeof videoId === "undefined" || !videoId || videoId.__markerDebugMetaBound) return;
        videoId.addEventListener("loadedmetadata", function () {
            try { renderMarkerDebugStrip(); } catch (e) { /* ignore */ }
        });
        videoId.__markerDebugMetaBound = true;
    } catch (e) { /* ignore */ }
}

function setMarkerDebugOverlayOn(on) {
    if (typeof window !== "undefined") window.DEBUG_MARKERS = !!on;
    if (!on) {
        if (markerDebugEls && markerDebugEls.panel) markerDebugEls.panel.style.display = "none";
        if (markerDebugEls && markerDebugEls.flash) {
            markerDebugEls.flash.classList.remove("show");
            markerDebugEls.flash.style.display = "none";
        }
        return;
    }
    if (markerDebugEls && markerDebugEls.flash) markerDebugEls.flash.style.display = "";
    var els = ensureMarkerDebugOverlay();
    if (els && els.panel) els.panel.style.display = "block";
    try { renderMarkerDebugStrip(); } catch (e) { /* ignore */ }
    bindMarkerDebugVideoListeners();
}

function bindMarkerDebugHotkey() {
    if (typeof document === "undefined" || (typeof window !== "undefined" && window.__markerDebugHotkeyBound)) return;
    document.addEventListener("keydown", function (e) {
        if (!e || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        if (!e.shiftKey || (e.key !== "D" && e.key !== "d")) return;
        if (isMarkerDebugTypingContext(e.target)) return;
        e.preventDefault();
        setMarkerDebugOverlayOn(!markerDebugOverlayEnabled());
    });
    if (typeof window !== "undefined") window.__markerDebugHotkeyBound = true;
}

function injectMarkerDebugStyles() {
    if (typeof document === "undefined" || document.getElementById("markerDebugStyles")) return;
    var css = "" +
        "#markerDebugPanel{position:fixed;right:8px;top:8px;z-index:99999;width:360px;max-width:46vw;" +
        "font:12px/1.4 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#e8e8e8;" +
        "background:rgba(18,18,22,.92);border:1px solid #444;border-radius:8px;padding:8px 10px;" +
        "box-shadow:0 4px 18px rgba(0,0,0,.5);}" +
        "#markerDebugPanel .mdHeader{display:flex;justify-content:space-between;align-items:center;" +
        "font-weight:600;margin-bottom:4px;}" +
        "#markerDebugPanel .mdCounts{font-size:11px;color:#bdbdbd;}" +
        "#markerDebugPanel .mdState{font-size:11px;margin:2px 0;color:#cfe8ff;word-break:break-word;}" +
        "#markerDebugPanel .mdLast{font-size:11px;margin:2px 0;color:#ffe3a3;min-height:15px;word-break:break-word;}" +
        "#markerDebugStrip{position:relative;height:26px;margin:6px 0 2px;background:#26262c;" +
        "border-radius:4px;overflow:hidden;}" +
        "#markerDebugStrip .mdSpan{position:absolute;top:0;bottom:0;opacity:.85;}" +
        "#markerDebugStrip .mdSpan.yellow{background:#ffd400;}" +
        "#markerDebugStrip .mdSpan.green{background:#00d800;}" +
        "#markerDebugStrip .mdSpan.red{background:#ff1800;}" +
        "#markerDebugStrip .mdSpan.active{outline:2px solid #fff;outline-offset:-2px;opacity:1;}" +
        "#markerDebugStrip .mdTick{position:absolute;top:0;bottom:0;width:1px;background:rgba(255,255,255,.6);}" +
        "#markerDebugStrip .mdPlayhead{position:absolute;top:-2px;bottom:-2px;width:2px;background:#fff;" +
        "box-shadow:0 0 4px #fff;}" +
        "#markerDebugLegend{font-size:10px;color:#9a9a9a;margin-top:2px;}" +
        "#markerDebugFlash{position:fixed;top:14px;left:38%;transform:translateX(-50%);z-index:100000;" +
        "padding:10px 18px;border-radius:8px;font:700 16px/1 -apple-system,Segoe UI,Roboto,Arial,sans-serif;" +
        "color:#111;opacity:0;pointer-events:none;transition:opacity .12s ease;" +
        "box-shadow:0 4px 16px rgba(0,0,0,.5);}" +
        "#markerDebugFlash.show{opacity:1;}" +
        "#markerDebugFlash.yellow{background:#ffd400;}" +
        "#markerDebugFlash.green{background:#00d800;}" +
        "#markerDebugFlash.red{background:#ff1800;color:#fff;}" +
        "#markerDebugFlash.info{background:#cfe8ff;}";
    var style = document.createElement("style");
    style.id = "markerDebugStyles";
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
}

function ensureMarkerDebugOverlay() {
    if (!markerDebugOverlayEnabled()) return null;
    if (typeof document === "undefined" || !document.body) return null;
    if (markerDebugOverlayBuilt && markerDebugEls) return markerDebugEls;
    injectMarkerDebugStyles();

    var panel = document.createElement("div");
    panel.id = "markerDebugPanel";
    panel.innerHTML =
        '<div class="mdHeader"><span>Marker Debug</span><span class="mdCounts" id="markerDebugCounts"></span></div>' +
        '<div class="mdState" id="markerDebugState">state: idle</div>' +
        '<div class="mdLast" id="markerDebugLast">last: \u2014</div>' +
        '<div id="markerDebugStrip"><div class="mdPlayhead" id="markerDebugPlayhead" style="left:0;"></div></div>' +
        '<div id="markerDebugLegend">yellow/green = freeze \u00b7 red = loop \u00b7 tick = crossAt \u00b7 bar = playhead \u00b7 Shift+D toggles</div>';
    document.body.appendChild(panel);

    var flash = document.createElement("div");
    flash.id = "markerDebugFlash";
    document.body.appendChild(flash);

    markerDebugEls = {
        panel: panel,
        counts: panel.querySelector("#markerDebugCounts"),
        state: panel.querySelector("#markerDebugState"),
        last: panel.querySelector("#markerDebugLast"),
        strip: panel.querySelector("#markerDebugStrip"),
        playhead: panel.querySelector("#markerDebugPlayhead"),
        flash: flash,
    };
    markerDebugOverlayBuilt = true;
    bindMarkerDebugHotkey();
    return markerDebugEls;
}

function markerDebugVideoDuration() {
    try {
        if (typeof videoId !== "undefined" && videoId &&
            isFinite(Number(videoId.duration)) && Number(videoId.duration) > 0) {
            return Number(videoId.duration);
        }
    } catch (e) { /* ignore */ }
    var maxEnd = 0;
    for (var i = 0; i < freezeMarkers.length; i++) {
        if (isFinite(Number(freezeMarkers[i].end))) maxEnd = Math.max(maxEnd, Number(freezeMarkers[i].end));
    }
    for (var j = 0; j < loopMarkers.length; j++) {
        if (isFinite(Number(loopMarkers[j].end))) maxEnd = Math.max(maxEnd, Number(loopMarkers[j].end));
    }
    return maxEnd > 0 ? maxEnd : 0;
}

function renderMarkerDebugStrip() {
    var els = ensureMarkerDebugOverlay();
    if (!els || !els.strip) return;
    var duration = markerDebugVideoDuration();

    var yellow = 0, green = 0;
    for (var c = 0; c < freezeMarkers.length; c++) {
        if (freezeMarkers[c].markerType === "green") green++;
        else yellow++;
    }
    if (els.counts) {
        els.counts.textContent = "Y:" + yellow + " G:" + green + " R:" + loopMarkers.length +
            (duration > 0 ? " \u00b7 " + duration.toFixed(1) + "s" : "");
    }

    var stale = els.strip.querySelectorAll(".mdSpan, .mdTick");
    for (var s = 0; s < stale.length; s++) stale[s].parentNode.removeChild(stale[s]);

    if (duration <= 0) return;

    function place(marker, klass) {
        var start = Number(marker.start);
        var end = Number(marker.end);
        if (!isFinite(start) || !isFinite(end) || end < start) return;
        var leftPct = Math.max(0, Math.min(100, (start / duration) * 100));
        var widthPct = Math.max(0.6, Math.min(100 - leftPct, ((end - start) / duration) * 100));
        var span = document.createElement("div");
        span.className = "mdSpan " + klass;
        span.style.left = leftPct + "%";
        span.style.width = widthPct + "%";
        span.title = klass + " " + start.toFixed(2) + "-" + end.toFixed(2) +
            " (crossAt " + (isFinite(Number(marker.crossAt)) ? Number(marker.crossAt).toFixed(2) : "?") + ")";
        els.strip.appendChild(span);
        if (isFinite(Number(marker.crossAt))) {
            var tick = document.createElement("div");
            tick.className = "mdTick";
            tick.style.left = Math.max(0, Math.min(100, (Number(marker.crossAt) / duration) * 100)) + "%";
            els.strip.appendChild(tick);
        }
    }
    for (var f = 0; f < freezeMarkers.length; f++) {
        place(freezeMarkers[f], freezeMarkers[f].markerType === "green" ? "green" : "yellow");
    }
    for (var r = 0; r < loopMarkers.length; r++) {
        place(loopMarkers[r], "red");
    }
}

function updateMarkerDebugPlayhead() {
    if (!markerDebugOverlayEnabled()) return;
    var els = markerDebugEls;
    if (!els || !els.strip || !els.playhead) return;
    var duration = markerDebugVideoDuration();
    var t = 0;
    try {
        if (typeof videoId !== "undefined" && videoId && isFinite(Number(videoId.currentTime))) {
            t = Number(videoId.currentTime);
        }
    } catch (e) { /* ignore */ }
    if (duration > 0) {
        els.playhead.style.left = Math.max(0, Math.min(100, (t / duration) * 100)) + "%";
    }
    var cur = duration > 0 ? (t / duration) * 100 : -1;
    var spans = els.strip.querySelectorAll(".mdSpan");
    for (var i = 0; i < spans.length; i++) {
        var sp = spans[i];
        var lp = parseFloat(sp.style.left) || 0;
        var wp = parseFloat(sp.style.width) || 0;
        if (cur >= lp - 0.01 && cur <= lp + wp + 0.01) sp.classList.add("active");
        else sp.classList.remove("active");
    }
    if (els.state) {
        els.state.textContent = "state: " + guidedPlaybackState +
            " \u00b7 t=" + t.toFixed(2) +
            " \u00b7 curFreeze=" + currentFreezeFrameIdx +
            " \u00b7 seg=" + segmentTargetFreezeIdx;
    }
}

var MARKER_DEBUG_FLASH_EVENTS = {
    freeze_span_stop: "freeze stop",
    marker_pause_fired: "freeze stop",
    red_loop_entered: "loop",
    red_loop_repeat: "loop repeat",
    invisible_leapfrog_during_play: "leapfrog",
    green_passthrough_leapfrog: "leapfrog (keep playing)",
    color_card_safety_freeze_backstop: "freeze backstop",
    guided_event_trigger: "reached",
    click_step_to_red_loop: "click -> loop",
    click_step_to_yellow_stop: "click -> stop",
};

function markerDebugFlash(klass, text) {
    var els = markerDebugEls;
    if (!els || !els.flash) return;
    els.flash.className = klass || "info";
    els.flash.textContent = text || "";
    void els.flash.offsetWidth; // force reflow so the transition replays
    els.flash.classList.add("show");
    if (markerDebugFlashTimer) clearTimeout(markerDebugFlashTimer);
    markerDebugFlashTimer = setTimeout(function () {
        if (markerDebugEls && markerDebugEls.flash) markerDebugEls.flash.classList.remove("show");
    }, 900);
}

function pushMarkerDebugEvent(out) {
    if (!markerDebugOverlayEnabled()) return;
    var els = ensureMarkerDebugOverlay();
    if (!els || !out || typeof out !== "object") return;
    var ev = out.event || "";
    var type = out.markerType || null;
    var colorClass = type === "green" ? "green"
        : (type === "red" ? "red" : (type === "yellow" ? "yellow" : "info"));

    if (els.state) {
        els.state.textContent = "state: " + (out.mode || guidedPlaybackState) +
            (out.currentTime != null ? " \u00b7 t=" + out.currentTime : "") +
            " \u00b7 seg=" + (out.segmentTargetFreezeIndex != null ? out.segmentTargetFreezeIndex : segmentTargetFreezeIdx);
    }
    if (els.last) {
        var lt = out.currentTime != null ? out.currentTime
            : (out.chosenStopPoint != null ? out.chosenStopPoint : "");
        els.last.textContent = "last: " + (ev || "?") + (type ? " [" + type + "]" : "") +
            (lt !== "" ? " @" + lt + "s" : "");
    }
    if (Object.prototype.hasOwnProperty.call(MARKER_DEBUG_FLASH_EVENTS, ev)) {
        var label = (type ? type.toUpperCase() + " " : "") + MARKER_DEBUG_FLASH_EVENTS[ev];
        var at = out.currentTime != null ? out.currentTime
            : (out.chosenStopPoint != null ? out.chosenStopPoint
                : (out.chosenResumePoint != null ? out.chosenResumePoint : null));
        if (at != null) label += " @" + at + "s";
        markerDebugFlash(colorClass, label);
    }
}

bindMarkerDebugHotkey();

/* ==========================================================================
 * COLOR-CARD MASK (rolling freeze-frame cover) — hides the brief color-card
 * flash during marker-driven seeks. A single requestAnimationFrame monitor shows
 * the last clean frame over the video whenever the playhead is inside a card
 * span, then hides it once the marker logic has seeked past the card. Self-styled
 * and lazily built (no per-lesson HTML/CSS edits). Disable at runtime with
 * window.DISABLE_CARD_MASK = true.
 * ========================================================================== */
var cardMask = {
    canvas: null,
    ctx: null,
    visible: false,
    lastDrawMs: 0,
    started: false,
    hasCleanFrame: false,
    cleanFrameTime: null,
    presentedMediaTime: null,
    presentWatchStarted: false,
    holdUntilPresentedNear: null,
    presentedAtHold: null,
    blackPainted: false
};
var CARD_MASK_LEAD_SEC = 0.06;          // show cover slightly before a card would paint
var CARD_MASK_END_EDGE_SEC = 0.02;      // half a 25fps frame; stored end is the first instructional frame
var CARD_MASK_DRAW_INTERVAL_MS = 80;    // throttle clean-frame snapshots (~12fps)
var CARD_MASK_CHAPTER_JUMP_SEC = 12;    // longer than a card skip or a red-loop return
var CARD_MASK_PRESENT_TOLERANCE_SEC = 0.2;

function cardMaskEnabled() {
    if (typeof window !== "undefined" && window.DISABLE_CARD_MASK === true) return false;
    return CONTINUOUS_VIDEO_PLAYBACK === true;
}

function injectCardMaskStyles() {
    if (typeof document === "undefined" || document.getElementById("cardMaskStyles")) return;
    var css = "#cardMaskCover{position:fixed;left:0;top:0;width:0;height:0;z-index:4;" +
        "pointer-events:none;opacity:0;background:#000;mix-blend-mode:normal;transition:none;}" +
        "#cardMaskCover.show{opacity:1;}" +
        ".lesson .lessonButtons{z-index:8 !important;}";
    var style = document.createElement("style");
    style.id = "cardMaskStyles";
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
}

function ensureCardMaskOverlay() {
    if (typeof document === "undefined") return null;
    if (cardMask.canvas) return cardMask;
    injectCardMaskStyles();
    var host = document.getElementById("animation") || document.body;
    if (!host) return null;
    var canvas = document.createElement("canvas");
    canvas.id = "cardMaskCover";
    host.appendChild(canvas);
    cardMask.canvas = canvas;
    cardMask.ctx = canvas.getContext("2d");
    return cardMask;
}

/** Align the cover exactly over the video element (viewport coords -> position:fixed). */
function positionCardMaskOverVideo() {
    if (!cardMask.canvas || typeof videoId === "undefined" || !videoId) return;
    try {
        var r = videoId.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
            cardMask.canvas.style.left = r.left + "px";
            cardMask.canvas.style.top = r.top + "px";
            cardMask.canvas.style.width = r.width + "px";
            cardMask.canvas.style.height = r.height + "px";
        }
    } catch (e) { /* ignore */ }
}

/**
 * True only while this time is on a control card. The stored range end is the
 * first instructional frame after the card, so that frame is not covered.
 */
function videoTimeInsideCardSpan(t) {
    var n = Number(t);
    if (!isFinite(n)) return false;
    var ranges = getColorCardRangesFromWindow();
    for (var i = 0; i < ranges.length; i++) {
        var s = Number(ranges[i].start);
        var e = Number(ranges[i].end);
        if (!isFinite(s) || !isFinite(e)) continue;
        if (n >= s - CARD_MASK_LEAD_SEC && n < e - CARD_MASK_END_EDGE_SEC) return true;
    }
    return false;
}

/** Time of the frame the user can actually see. Falls back to currentTime. */
function maskSampleTime() {
    if (Number.isFinite(cardMask.presentedMediaTime)) return cardMask.presentedMediaTime;
    if (typeof videoId !== "undefined" && videoId && Number.isFinite(Number(videoId.currentTime))) {
        return Number(videoId.currentTime);
    }
    return NaN;
}

function watchPresentedVideoFrame(video) {
    if (!video || cardMask.presentWatchStarted) return;
    if (typeof video.requestVideoFrameCallback !== "function") return;
    cardMask.presentWatchStarted = true;
    var onFrame = function (now, metadata) {
        if (metadata && isFinite(Number(metadata.mediaTime))) {
            cardMask.presentedMediaTime = Number(metadata.mediaTime);
        }
        if (typeof video.requestVideoFrameCallback === "function") {
            video.requestVideoFrameCallback(onFrame);
        }
    };
    video.requestVideoFrameCallback(onFrame);
}

function invalidateCardMask() {
    cardMask.hasCleanFrame = false;
    cardMask.cleanFrameTime = null;
    cardMask.blackPainted = false;
    if (cardMask.ctx && cardMask.canvas && cardMask.canvas.width > 0) {
        cardMask.ctx.globalAlpha = 1;
        cardMask.ctx.clearRect(0, 0, cardMask.canvas.width, cardMask.canvas.height);
    }
}

/** Drop any picture from the previous chapter and wait for the new frame. */
function noteCardMaskNavigation(targetTime) {
    invalidateCardMask();
    var target = Number(targetTime);
    var presented = cardMask.presentedMediaTime;
    if (Number.isFinite(presented) && Math.abs(presented - target) <= CARD_MASK_PRESENT_TOLERANCE_SEC) {
        cardMask.holdUntilPresentedNear = null;
        cardMask.presentedAtHold = null;
        return;
    }
    cardMask.holdUntilPresentedNear = target;
    cardMask.presentedAtHold = Number.isFinite(presented) ? presented : null;
}

function presentedDestinationReady() {
    var target = cardMask.holdUntilPresentedNear;
    if (!Number.isFinite(target)) return true;
    var video = (typeof videoId !== "undefined") ? videoId : null;
    var hasFrameCallback = !!(video && typeof video.requestVideoFrameCallback === "function");
    var presented = cardMask.presentedMediaTime;
    if (hasFrameCallback) {
        if (video && !video.paused && Number.isFinite(Number(video.currentTime)) &&
            Math.abs(Number(video.currentTime) - target) > 0.5) {
            return true;
        }
        if (!Number.isFinite(presented)) return false;
        if (Math.abs(presented - target) > CARD_MASK_PRESENT_TOLERANCE_SEC) return false;
        if (cardMask.presentedAtHold != null && Math.abs(presented - cardMask.presentedAtHold) <= 0.02) return false;
        return true;
    }
    return !!(video && !video.seeking && Number(video.readyState) >= 2 &&
        Number.isFinite(Number(video.currentTime)) &&
        Math.abs(Number(video.currentTime) - target) <= CARD_MASK_PRESENT_TOLERANCE_SEC);
}

function paintCardMaskBlack() {
    if (!cardMask.canvas || !cardMask.ctx || cardMask.blackPainted) return;
    var canvas = cardMask.canvas;
    if (canvas.width < 2 || canvas.height < 2) {
        canvas.width = 2;
        canvas.height = 2;
    }
    cardMask.ctx.globalAlpha = 1;
    cardMask.ctx.globalCompositeOperation = "source-over";
    cardMask.ctx.fillStyle = "#000";
    cardMask.ctx.fillRect(0, 0, canvas.width, canvas.height);
    cardMask.blackPainted = true;
    cardMask.hasCleanFrame = false;
}

/** Roll the "last clean frame" snapshot while playing and clear of any card. */
function refreshCardMaskCleanFrame(nowMs) {
    if (!cardMask.canvas || !cardMask.ctx) return;
    if (typeof videoId === "undefined" || !videoId) return;
    if (videoId.paused) return;
    if (Number(videoId.readyState) < 2) return;
    var sample = maskSampleTime();
    if (videoTimeInsideCardSpan(sample)) return;
    var vw = Number(videoId.videoWidth);
    var vh = Number(videoId.videoHeight);
    if (!(vw > 0) || !(vh > 0)) return;
    if (nowMs - cardMask.lastDrawMs < CARD_MASK_DRAW_INTERVAL_MS) return;
    if (cardMask.canvas.width !== vw || cardMask.canvas.height !== vh) {
        cardMask.canvas.width = vw;
        cardMask.canvas.height = vh;
        cardMask.hasCleanFrame = false;
    }
    try {
        cardMask.ctx.globalAlpha = 1;
        cardMask.ctx.globalCompositeOperation = "source-over";
        cardMask.ctx.clearRect(0, 0, vw, vh);
        // Cross-origin video taints the canvas, but we only DISPLAY it (no pixel readback), so OK.
        cardMask.ctx.drawImage(videoId, 0, 0, vw, vh);
        cardMask.lastDrawMs = nowMs;
        cardMask.hasCleanFrame = true;
        cardMask.blackPainted = false;
        cardMask.cleanFrameTime = Number.isFinite(sample) ? sample : Number(videoId.currentTime);
    } catch (e) { /* ignore transient draw errors */ }
}

function showCardMask() {
    if (!cardMask.canvas) return;
    positionCardMaskOverVideo();
    if (!cardMask.hasCleanFrame) paintCardMaskBlack();
    if (cardMask.visible) return;
    cardMask.canvas.classList.add("show");
    cardMask.visible = true;
}

function hideCardMask() {
    if (!cardMask.canvas || !cardMask.visible) return;
    cardMask.canvas.classList.remove("show");
    cardMask.visible = false;
}

function cardMaskTick() {
    try {
        if (cardMaskEnabled() && cardMask.canvas && typeof videoId !== "undefined" && videoId) {
            watchPresentedVideoFrame(videoId);
            var sample = maskSampleTime();
            var waitingForDestination = Number.isFinite(cardMask.holdUntilPresentedNear) && !presentedDestinationReady();
            var presentedOnCard = videoTimeInsideCardSpan(sample);
            var holdCleanFrameWhileSeeking = !!(videoId.seeking && cardMask.hasCleanFrame);
            if (presentedOnCard || holdCleanFrameWhileSeeking) {
                showCardMask();
            } else if (waitingForDestination) {
                showCardMask();
            } else {
                cardMask.holdUntilPresentedNear = null;
                cardMask.presentedAtHold = null;
                hideCardMask();
                refreshCardMaskCleanFrame(Date.now());
            }
        } else {
            hideCardMask();
        }
    } catch (e) { /* the mask must never break playback */ }
    if (typeof window !== "undefined" && window.requestAnimationFrame) {
        window.requestAnimationFrame(cardMaskTick);
    }
}

function startCardMask() {
    if (cardMask.started) return;
    if (!ensureCardMaskOverlay()) return;
    cardMask.started = true;
    if (typeof videoId !== "undefined" && videoId) watchPresentedVideoFrame(videoId);
    if (typeof window !== "undefined" && window.requestAnimationFrame) {
        window.requestAnimationFrame(cardMaskTick);
    }
}

/** Unified freeze markers (yellow + green), sorted by crossAt. */
var freezeMarkers = [];
/** Loop markers (red), sorted by crossAt. */
var loopMarkers = [];
/** Chronological playback guide: freeze stops and red loop triggers. */
var playbackEvents = [];
/** Confirmed green->menu mapping: { menuId: seekTimeSeconds }. Built from window.greenMenuMapping. */
var menuGreenSeekByMenuId = {};
/** The menu button id (e.g. "menu2") of the most recent menu-link click, for green seek routing. */
var lastClickedMenuId = null;
var nextFreezeMarkerIdx = 0;
var nextPlaybackEventIdx = 0;
var pausedAtFreezeMarkerIdx = -1;
/** Stop the user just clicked away from. Do not pause on this same marker again. */
var resumeFromFreezeMarkerIdx = -1;
var lastPlaybackTimeForMarkerCheck = null;
var guidedPlaybackState = "idle"; // idle | playing_to_next_freeze | paused_at_freeze | looping_at_red | completed
var guidedTargetEventIdx = -1;
/** Freeze frame we are stopped on (segment start). */
var currentFreezeFrameIdx = -1;
/** Freeze frame we are playing toward (segment end stop). */
var nextFreezeFrameIdx = -1;
/** Alias for nextFreezeFrameIdx while a segment is active (survives red loop). */
var segmentTargetFreezeIdx = -1;
var activeRedLoopEventIdx = -1;
var activeRedLoopReturnTime = null;
var activeRedLoopPreviousFreezeIdx = -1;
/** Forward click seek still in flight. A later click must not replace it. */
var pendingClickProgression = null;
/** Ordered instructional sequences built from srcArray and the detected markers. */
var instructionalSequences = [];
/** The only progression cursor. -1 means the playhead is still before the first landing. */
var currentSequenceIndex = -1;
/** Accepted forward click. Automatic red entry cannot override it. */
var acceptedForwardRequest = null;
/** Bumped when Back, a forward click, or a menu jump supersedes an in-flight Back seek. */
var backNavigationSerial = 0;
/** Set when first-chapter entry must re-assert 0.00 on the next play() (guards against overrides). */
var pendingForcedLessonStartAtZero = false;
/** Emergency per-lesson override: use legacy chapter stepping player runtime. */
var legacyChapterPlayerOverride = false;

/** Tensegrity-only: diagnostics for short yellow flashes vs coarse timeupdate (temporary). */
var tensegrityDebugLastTimeupdateMs = 0;
var tensegrityDebugLastRoutineWallMs = 0;
var tensegrityDebugShortestMarkerSec = null;

// Need to add 1 to lastSlide to account for extra click to return to menu at end

/** @deprecated aliases — kept for tensegrity-only diagnostics */
var yellowMarkers = [];
var nextYellowMarkerIdx = 0;
var pausedAtYellowMarkerIdx = -1;
var guidedTargetMarkerIdx = -1;

function syncLegacyYellowMarkerAliases() {
    yellowMarkers = freezeMarkers;
    nextYellowMarkerIdx = nextFreezeMarkerIdx;
    pausedAtYellowMarkerIdx = pausedAtFreezeMarkerIdx;
    guidedTargetMarkerIdx = guidedTargetEventIdx;
}

/**
 * Copy Firestore lesson marker fields onto window.* for the player.
 * Call from each lesson loadSrcArray after reading lessonDoc.data().
 */
function applyLessonMarkerGlobalsFromFirestoreData(data) {
    if (!data || typeof data !== "object") return;
    if (typeof window === "undefined") return;
    if (Array.isArray(data.yellowScreenRanges)) window.yellowScreenRanges = data.yellowScreenRanges;
    if (Array.isArray(data.yellowStopMarkers)) window.yellowStopMarkers = data.yellowStopMarkers;
    if (data.greenDetection) window.greenDetection = data.greenDetection;
    if (Array.isArray(data.greenScreenRanges)) window.greenScreenRanges = data.greenScreenRanges;
    if (Array.isArray(data.greenStopMarkers)) window.greenStopMarkers = data.greenStopMarkers;
    if (data.redDetection) window.redDetection = data.redDetection;
    if (Array.isArray(data.redScreenRanges)) window.redScreenRanges = data.redScreenRanges;
    if (Array.isArray(data.redStopMarkers)) window.redStopMarkers = data.redStopMarkers;
    if (data.greenMenuMapping && typeof data.greenMenuMapping === "object") window.greenMenuMapping = data.greenMenuMapping;
    var hasYellow = (Array.isArray(window.yellowStopMarkers) && window.yellowStopMarkers.length > 0) ||
        (Array.isArray(window.yellowScreenRanges) && window.yellowScreenRanges.length > 0);
    var hasGreen = (Array.isArray(window.greenStopMarkers) && window.greenStopMarkers.length > 0) ||
        (Array.isArray(window.greenScreenRanges) && window.greenScreenRanges.length > 0) ||
        (window.greenDetection && Array.isArray(window.greenDetection.events) && window.greenDetection.events.length > 0);
    var hasRed = (Array.isArray(window.redStopMarkers) && window.redStopMarkers.length > 0) ||
        (Array.isArray(window.redScreenRanges) && window.redScreenRanges.length > 0) ||
        (window.redDetection && Array.isArray(window.redDetection.events) && window.redDetection.events.length > 0);
    if (hasYellow || hasGreen || hasRed) {
        window.shouldSkipColorCards = true;
        window.shouldSkipYellow = true;
    }
    window.forceFirstChapterStartAtZero = data.forceFirstChapterStartAtZero === true;
}

function shouldForceFirstChapterStartAtZero() {
    return typeof window !== "undefined" && window.forceFirstChapterStartAtZero === true;
}

function shouldUseLegacyChapterPlayerOverride() {
    // Legacy chapter-stepping player is only used when a page explicitly opts in.
    // (Previously the cleavage lesson was hardcoded here, which disabled the marker-driven
    // natural playback + freeze stops for that lesson.)
    return typeof window !== "undefined" && window.useLegacyChapterPlayerOverride === true;
}

/** First playable chapter row index in srcArray (after opening). */
function getFirstPlayableChapterSlideIndex() {
    if (!Array.isArray(srcArray)) return -1;
    for (var i = 1; i < srcArray.length; i++) {
        if (isPlayableContentSegment(srcArray[i])) return i;
    }
    return -1;
}

function isFirstPlayableChapterSlide(slideIdx) {
    return slideIdx === getFirstPlayableChapterSlideIndex();
}

function isFirstChapterSegment(seg) {
    if (!seg) return false;
    var ci = seg.chapterIndex;
    return ci === 1 || ci === "1";
}

function shouldApplyForceZeroForSlide(seg, slideIdx) {
    // Temporary testing aid: force every slide to start at t=0.
    if (menuLinksPlayFromZeroEnabled()) return true;
    if (!shouldForceFirstChapterStartAtZero()) return false;
    if (isFirstPlayableChapterSlide(slideIdx)) return true;
    if (isFirstChapterSegment(seg)) return true;
    return false;
}

/**
 * Chapter rows are navigation anchors only. When forceFirstChapterStartAtZero is set,
 * chapter 1 play/seek uses 0.00 — not the first mapped yellow contentStart.
 */
function resolveChapterPlaybackSeekTime(seg, slideIdx) {
    if (shouldApplyForceZeroForSlide(seg, slideIdx)) return 0;
    return segmentContentSeekTime(seg);
}

/**
 * Recompute all forward marker cursors from actual currentTime (never only advance forward).
 */
function recomputeMarkerRuntimeFromTime(t, reason) {
    var time = Number(t);
    if (!isFinite(time)) time = 0;

    nextFreezeMarkerIdx = 0;
    for (var fi = 0; fi < freezeMarkers.length; fi++) {
        if (time > freezeMarkers[fi].end + COLOR_CARD_RANGE_SKIP_EPS_SEC) {
            nextFreezeMarkerIdx = fi + 1;
        }
    }

    nextPlaybackEventIdx = 0;
    for (var pi = 0; pi < playbackEvents.length; pi++) {
        if (time > playbackEvents[pi].crossAt + 1e-4) {
            nextPlaybackEventIdx = pi + 1;
        }
    }

    if (guidedPlaybackState !== "paused_at_freeze" && guidedPlaybackState !== "playing_to_next_freeze") {
        currentFreezeFrameIdx = findPreviousFreezeMarkerIndexBeforeTime(time + 0.001);
    }

    syncLegacyYellowMarkerAliases();
    if (reason) {
        var nextEv = nextPlaybackEventIdx < playbackEvents.length ? playbackEvents[nextPlaybackEventIdx] : null;
        logPlayerMarkerDebug({
            event: "marker_cursors_recomputed",
            reason: reason,
            currentTime: Math.round(time * 1000) / 1000,
            nextFreezeMarkerIndex: nextFreezeMarkerIdx,
            nextPlaybackEventIndex: nextPlaybackEventIdx,
            currentFreezeFrameIndex: currentFreezeFrameIdx,
            nextTargetCrossAt: nextEv && isFinite(Number(nextEv.crossAt))
                ? Math.round(Number(nextEv.crossAt) * 1000) / 1000 : null,
            nextTargetKind: nextEv ? nextEv.kind : null,
        });
    }
}

/** Seek video and realign marker runtime to that time. */
function syncVideoSeekWithMarkerState(videoEl, t, reason) {
    if (!videoEl || !isFinite(Number(t))) return;
    var from = Number(videoEl.currentTime);
    var to = Number(t);
    var chapterJump = reason === "menu_navigation" || !isFinite(from) ||
        Math.abs(to - from) > CARD_MASK_CHAPTER_JUMP_SEC;
    if (chapterJump) noteCardMaskNavigation(to);
    videoEl.currentTime = to;
    lastPlaybackTimeForMarkerCheck = to;
    recomputeMarkerRuntimeFromTime(to, reason);
}

/**
 * Hard anchor for lesson entry: true video start at 0.00 (not mapped src_start).
 * @param {object} [options] preserveActiveSegment: keep segmentTarget/guided targets (play() guard)
 */
function enforceLessonStartAtZero(videoEl, slideIdx, reason, options) {
    var seg = safeSrcSegmentAt(slideIdx);
    if (!videoEl || !shouldApplyForceZeroForSlide(seg, slideIdx)) return false;
    options = options || {};
    var preserveSegment = options.preserveActiveSegment === true;
    if (!preserveSegment) {
        pausedAtFreezeMarkerIdx = -1;
        currentFreezeFrameIdx = -1;
        segmentTargetFreezeIdx = -1;
        nextFreezeFrameIdx = -1;
        guidedTargetEventIdx = -1;
        activeRedLoopEventIdx = -1;
        activeRedLoopReturnTime = null;
        activeRedLoopPreviousFreezeIdx = -1;
    }
    syncVideoSeekWithMarkerState(videoEl, 0, reason || "forced_lesson_start_at_zero");
    logPlayerMarkerDebug({
        event: "forced_lesson_start_at_zero",
        reason: reason || null,
        currentSlide: slideIdx,
        chosenResumePoint: 0,
        forceFirstChapterStartAtZero: true,
    });
    return true;
}

function isInLessonVideoClickContext() {
    return !states.menu && currentSlide > 0 && CONTINUOUS_VIDEO_PLAYBACK && freezeMarkers.length > 0;
}

function isPlayingSegmentForward() {
    return guidedPlaybackState === "playing_to_next_freeze" || guidedPlaybackState === "looping_at_red";
}

function isInVideoSurfaceClick(clickEvent) {
    var target = clickEvent && clickEvent.target ? clickEvent.target : null;
    if (!target) return false;
    var id = target.id ? String(target.id) : "";
    if (id === "videoId" || id === "animation") return true;
    if (target.closest) {
        return !!target.closest("#videoId, #animation");
    }
    return false;
}

function isActionableInVideoClick(clickEvent) {
    if (!CONTINUOUS_VIDEO_PLAYBACK) return true;
    if (!isInVideoSurfaceClick(clickEvent)) return true;
    if (!videoId) return false;
    // Click always has power: resume from a freeze, break a red loop, or (while playing a
    // segment) skip forward to the next freeze stop. No state should swallow the click.
    return true;
}

/**
 * Route video interactions through one low-latency pointer path.
 * The follow-up synthetic click is consumed so inline and runtime handlers cannot
 * advance playback twice. Keyboard/programmatic clicks still invoke nextSlide().
 */
function bindInteractiveVideoInput() {
    if (typeof document === "undefined" || typeof videoId === "undefined" || !videoId) return;
    var animContainer = document.getElementById("animation");
    var surface = animContainer || videoId;
    if (surface.__interactivePointerBound) return;

    var suppressClickUntil = 0;
    var nowMs = function () {
        return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    };
    var consumeEvent = function (evt) {
        if (evt && typeof evt.preventDefault === "function") evt.preventDefault();
        if (evt && typeof evt.stopImmediatePropagation === "function") evt.stopImmediatePropagation();
        else if (evt && typeof evt.stopPropagation === "function") evt.stopPropagation();
    };

    surface.addEventListener("pointerdown", function (evt) {
        if (evt && evt.isPrimary === false) return;
        if (evt && evt.pointerType === "mouse" && evt.button !== 0) return;
        if (!isActionableInVideoClick(evt)) return;
        suppressClickUntil = nowMs() + 750;
        if (evt && typeof evt.stopPropagation === "function") evt.stopPropagation();
        nextSlide(evt);
    }, true);

    surface.addEventListener("click", function (evt) {
        if (nowMs() <= suppressClickUntil) {
            consumeEvent(evt);
            return;
        }
        if (!isActionableInVideoClick(evt)) return;
        consumeEvent(evt);
        nextSlide(evt);
    }, true);

    surface.style.touchAction = "manipulation";
    videoId.style.touchAction = "manipulation";
    surface.__interactivePointerBound = true;
}

/**
 * Keep interactive runtime state coherent with currentTime as single source of truth.
 */
function syncInteractiveRuntimeToCurrentTime(reason) {
    if (!CONTINUOUS_VIDEO_PLAYBACK || typeof videoId === "undefined" || !videoId) {
        return { recovered: false, action: "no_video" };
    }
    var t = Number(videoId.currentTime);
    if (!isFinite(t)) t = 0;
    var paused = !!videoId.paused;
    var prevMode = guidedPlaybackState;
    var prevCurrentFreeze = currentFreezeFrameIdx;
    var prevNextFreeze = nextFreezeFrameIdx;
    var prevSegmentTarget = segmentTargetFreezeIdx;
    var prevGuidedTarget = guidedTargetEventIdx;
    var action = "no_change";
    var recovered = false;

    recomputeMarkerRuntimeFromTime(t, null);
    if (freezeMarkers.length === 0) {
        if (guidedPlaybackState !== "completed") {
            setGuidedPlaybackState("completed", reason || "runtime_sync_no_freezes");
            recovered = true;
            action = "set_completed_no_freezes";
        }
        return { recovered: recovered, action: action };
    }

    var freezeAtTime = findFreezeFrameIndexAtTime(t);
    var prevFreeze = findPreviousFreezeMarkerIndexBeforeTime(t + 0.001);
    // Segment target is the next genuine STOP (yellow); greens are pass-throughs, never targets.
    var nextTarget = findFirstStopMarkerIndexAfterTime(t);

    if (paused && resumeFromFreezeMarkerIdx >= 0) {
        // A resume click is in flight. Reclaiming paused_at_freeze here cancels play().
        action = "hold_resume_from_freeze";
    } else if (paused) {
        var seqPaused = instructionalSequences.length ? sequenceAtIndex(sequenceIndexForTime(t)) : null;
        if (seqPaused) {
            currentSequenceIndex = seqPaused.index;
            rememberSequenceSlide(seqPaused);
            var onThisStop = seqPaused.freezeStop && seqPaused.freezeIndex >= 0 &&
                t >= Number(seqPaused.cardStart != null ? seqPaused.cardStart : seqPaused.landing) - 0.05 &&
                t <= Number(seqPaused.stopFrame != null ? seqPaused.stopFrame : seqPaused.landing) + 0.35;
            if (onThisStop) {
                pausedAtFreezeMarkerIdx = seqPaused.freezeIndex;
                currentFreezeFrameIdx = seqPaused.freezeIndex;
                nextFreezeFrameIdx = -1;
                segmentTargetFreezeIdx = -1;
                guidedTargetEventIdx = -1;
                if (guidedPlaybackState !== "paused_at_freeze") {
                    setGuidedPlaybackState("paused_at_freeze", reason || "runtime_sync_sequence_stop");
                    recovered = true;
                    action = "recover_paused_at_sequence_stop";
                } else {
                    action = "sequence_stop_pause";
                }
            } else if (seqPaused.loopIndex >= 0) {
                if (pausedAtFreezeMarkerIdx >= 0) pausedAtFreezeMarkerIdx = -1;
                guidedTargetEventIdx = -1;
                segmentTargetFreezeIdx = -1;
                action = "sequence_pause_keeps_chapter";
            } else {
                action = "sequence_pause";
            }
        } else {
        // Attribute the paused state to the nearest YELLOW stop (greens never pause), so a manual
        // or edge pause near a green doesn't mislabel runtime state.
        var pauseIdx = (freezeAtTime >= 0 && isStopFreezeMarker(freezeMarkers[freezeAtTime]))
            ? freezeAtTime
            : findPreviousStopMarkerIndexBeforeTime(t + 0.001);
        if (pauseIdx >= 0) {
            pausedAtFreezeMarkerIdx = pauseIdx;
            currentFreezeFrameIdx = pauseIdx;
            nextFreezeFrameIdx = -1;
            segmentTargetFreezeIdx = -1;
            guidedTargetEventIdx = -1;
            if (guidedPlaybackState !== "paused_at_freeze") {
                setGuidedPlaybackState("paused_at_freeze", reason || "runtime_sync_paused_freeze");
                recovered = true;
                action = "recover_paused_at_freeze";
            }
        } else if (guidedPlaybackState === "playing_to_next_freeze") {
            setGuidedPlaybackState("idle", reason || "runtime_sync_paused_idle");
            recovered = true;
            action = "recover_idle_from_paused";
        }
        }
    } else if (instructionalSequences.length && guidedPlaybackState !== "looping_at_red") {
        currentSequenceIndex = sequenceIndexForTime(t);
        rememberSequenceSlide(sequenceAtIndex(currentSequenceIndex));
        action = "sequence_cursor";
    } else if (guidedPlaybackState === "looping_at_red") {
        // Red loop owns currentTime (it seeks back to the previous freeze each pass).
        // Never retarget or change state here or we clobber the loop mid-flight.
        action = "preserve_red_loop";
    } else if (guidedPlaybackState === "playing_to_next_freeze" &&
        segmentTargetFreezeIdx >= 0 && segmentTargetFreezeIdx < freezeMarkers.length) {
        // CRITICAL: do NOT recompute the target every tick while actively playing a segment.
        // Reassigning segmentTargetFreezeIdx = prevFreeze+1 the instant the playhead crosses a
        // freeze's crossAt reclassifies that freeze as "already behind us" before
        // tryCommitSegmentTargetFreezeStop / the red-loop trigger can commit the stop — which
        // made every yellow/green/red play through. Keep the active target stable; only refresh
        // the "current" pointer for coherent reporting.
        if (prevFreeze >= 0 && prevFreeze < segmentTargetFreezeIdx) {
            currentFreezeFrameIdx = prevFreeze;
        }
        action = "preserve_active_segment_target";
    } else {
        if (nextTarget >= 0 && nextTarget < freezeMarkers.length) {
            currentFreezeFrameIdx = prevFreeze;
            nextFreezeFrameIdx = nextTarget;
            segmentTargetFreezeIdx = nextTarget;
            guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(t, nextTarget);
            if (guidedPlaybackState !== "playing_to_next_freeze") {
                setGuidedPlaybackState("playing_to_next_freeze", reason || "runtime_sync_playing_segment");
                recovered = true;
                action = "recover_playing_to_next_freeze";
            } else if (prevSegmentTarget !== segmentTargetFreezeIdx || prevGuidedTarget !== guidedTargetEventIdx) {
                recovered = true;
                action = "sync_playing_segment_target";
            }
        } else {
            nextFreezeFrameIdx = -1;
            segmentTargetFreezeIdx = -1;
            guidedTargetEventIdx = -1;
            if (guidedPlaybackState !== "completed") {
                setGuidedPlaybackState("completed", reason || "runtime_sync_no_next_freeze");
                recovered = true;
                action = "recover_completed_no_next_target";
            }
        }
    }

    syncLegacyYellowMarkerAliases();
    if (recovered || reason) {
        logPlayerMarkerDebug({
            event: "runtime_sync",
            reason: reason || null,
            recoveryActionTaken: action,
            videoPaused: paused,
            currentTime: Math.round(t * 1000) / 1000,
            prevMode: prevMode,
            mode: guidedPlaybackState,
            prevCurrentFreezeFrameIndex: prevCurrentFreeze,
            prevNextFreezeFrameIndex: prevNextFreeze,
            prevSegmentTargetFreezeIndex: prevSegmentTarget,
            prevGuidedTargetEventIndex: prevGuidedTarget,
            currentFreezeFrameIndex: currentFreezeFrameIdx,
            nextFreezeFrameIndex: nextFreezeFrameIdx,
            segmentTargetFreezeIndex: segmentTargetFreezeIdx,
            nextFreezeMarkerIndex: nextFreezeMarkerIdx,
            nextPlaybackEventIndex: nextPlaybackEventIdx,
            guidedTargetEventIndex: guidedTargetEventIdx,
            recovered: recovered,
        });
    }
    return { recovered: recovered, action: action };
}

function getInteractiveControlSnapshot() {
    var inLesson = isInLessonVideoClickContext();
    var videoPaused = (typeof videoId !== "undefined" && videoId) ? !!videoId.paused : true;
    var hasActiveSegmentTarget = segmentTargetFreezeIdx >= 0 && segmentTargetFreezeIdx < freezeMarkers.length;
    var inVideoClickAllowed = false;
    var clickIgnoreReason = null;
    if (inLesson) {
        if (guidedPlaybackState === "paused_at_freeze" || guidedPlaybackState === "looping_at_red") {
            inVideoClickAllowed = true;
        } else if (videoPaused) {
            inVideoClickAllowed = true;
        } else if (isPlayingSegmentForward() && hasActiveSegmentTarget) {
            inVideoClickAllowed = false;
            clickIgnoreReason = "segment_already_playing";
        } else {
            inVideoClickAllowed = true;
        }
    }
    return {
        inVideoClickAllowed: inVideoClickAllowed,
        menuNavigationAllowed: true,
        controlsEnabled: { inVideoClick: inVideoClickAllowed, menuNavigation: true },
        controlsDisabled: (!inVideoClickAllowed && inLesson && isPlayingSegmentForward() && hasActiveSegmentTarget)
            ? ["in_video_click_while_playing"] : [],
        clickIgnoreReason: clickIgnoreReason,
    };
}

/** When paused on a freeze post-frame but state was lost, restore paused_at_freeze. */
function syncPausedFreezeStateFromVideoTime(reason) {
    if (typeof videoId === "undefined" || !videoId || !videoId.paused) return false;
    if (guidedPlaybackState === "paused_at_freeze" && pausedAtFreezeMarkerIdx >= 0) return true;
    var idx = findFreezeFrameIndexAtTime(Number(videoId.currentTime));
    if (idx < 0) {
        idx = findPreviousFreezeMarkerIndexBeforeTime(Number(videoId.currentTime) + 0.001);
    }
    if (idx < 0) return false;
    pausedAtFreezeMarkerIdx = idx;
    currentFreezeFrameIdx = idx;
    segmentTargetFreezeIdx = -1;
    nextFreezeFrameIdx = -1;
    setGuidedPlaybackState("paused_at_freeze", reason || "infer_paused_at_freeze");
    return true;
}

function logPlayerMarkerDebug(payload) {
    if (!markerDebugOverlayEnabled()) return;
    var ctrl = getInteractiveControlSnapshot();
    var base = {
        mode: guidedPlaybackState,
        videoPaused: (typeof videoId !== "undefined" && videoId) ? !!videoId.paused : true,
        currentTime: (typeof videoId !== "undefined" && videoId && isFinite(Number(videoId.currentTime)))
            ? Math.round(Number(videoId.currentTime) * 1000) / 1000 : null,
        currentFreezeFrameIndex: currentFreezeFrameIdx,
        nextFreezeFrameIndex: nextFreezeFrameIdx,
        segmentTargetFreezeIndex: segmentTargetFreezeIdx,
        nextFreezeMarkerIndex: nextFreezeMarkerIdx,
        nextPlaybackEventIndex: nextPlaybackEventIdx,
        guidedTargetEventIndex: guidedTargetEventIdx,
        freezeMarkerCount: freezeMarkers.length,
        loopMarkerCount: loopMarkers.length,
        playbackEventCount: playbackEvents.length,
        activeRedLoopEventIndex: activeRedLoopEventIdx,
        activeRedLoopPreviousFreezeIndex: activeRedLoopPreviousFreezeIdx,
        activeRedLoopReturnTime: activeRedLoopReturnTime != null && isFinite(Number(activeRedLoopReturnTime))
            ? Math.round(Number(activeRedLoopReturnTime) * 1000) / 1000 : null,
        inVideoClickAllowed: ctrl.inVideoClickAllowed,
        controlsEnabled: ctrl.controlsEnabled,
        controlsDisabled: ctrl.controlsDisabled,
    };
    var out = {};
    for (var k in base) { if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k]; }
    if (payload && typeof payload === "object") {
        for (var p in payload) { if (Object.prototype.hasOwnProperty.call(payload, p)) out[p] = payload[p]; }
    }
    console.log("[player-debug]", JSON.stringify(out));
    try { pushMarkerDebugEvent(out); } catch (debugErr) { /* overlay must never break playback */ }
}

function isTensegrityLessonPlayerDebug() {
    try {
        var p = (typeof location !== "undefined" && location.pathname) ? String(location.pathname).toLowerCase() : "";
        if (p.indexOf("tensegrity") >= 0) return true;
        var vu = (typeof window !== "undefined" && typeof window.videoUrl === "string") ? window.videoUrl.toLowerCase() : "";
        if (vu.indexOf("tensegrity") >= 0) return true;
    } catch (e) { /* ignore */ }
    return false;
}

function tensegrityPlayerDebugLog(obj) {
    if (!isTensegrityLessonPlayerDebug()) return;
    try {
        console.log("[tensegrity-player-debug]", JSON.stringify(obj));
    } catch (e) {
        console.log("[tensegrity-player-debug]", obj);
    }
}

/**
 * Classify whether a stop/seek time is still "on yellow" vs clearly past the window (for logging).
 */
function tensegrityClassifyStopTarget(stopTarget, mk) {
    var st = Number(stopTarget);
    var ys = mk && Number(mk.start);
    var ye = mk && Number(mk.end);
    var cs = mk && mk.contentStart != null ? Number(mk.contentStart) : null;
    var eps = 0.012;
    if (!isFinite(st) || !mk || !isFinite(ys) || !isFinite(ye)) return "invalid";
    if (st + eps < ys) return "before_yellow_start";
    if (st <= ye + eps) return "inside_yellow_span_or_edge";
    if (cs != null && isFinite(cs) && st < cs - eps) return "after_yellow_before_reported_content_start";
    return "post_yellow_resolved";
}

function tensegrityApproxFrame30(timeSec) {
    if (!isFinite(Number(timeSec))) return null;
    return Math.round(Number(timeSec) * 30);
}

function tensegrityDumpMarkersContext(reason) {
    if (!isTensegrityLessonPlayerDebug()) return;
    var rows = [];
    var minDur = null;
    for (var i = 0; i < freezeMarkers.length; i++) {
        var m = freezeMarkers[i];
        var dur = m.end - m.start;
        if (minDur === null || dur < minDur) minDur = dur;
        rows.push({
            index: i,
            markerType: m.markerType,
            spanStart: Math.round(m.start * 1000) / 1000,
            spanEnd: Math.round(m.end * 1000) / 1000,
            crossAt: Math.round(m.crossAt * 1000) / 1000,
            durationSec: Math.round(dur * 10000) / 10000,
            contentStart: m.contentStart != null && isFinite(Number(m.contentStart)) ? Math.round(Number(m.contentStart) * 1000) / 1000 : null,
            approxFrame30AtStart: tensegrityApproxFrame30(m.start),
            approxFrame30AtEnd: tensegrityApproxFrame30(m.end),
        });
    }
    tensegrityDebugShortestMarkerSec = minDur;
    var rawLen = (typeof window !== "undefined" && Array.isArray(window.yellowScreenRanges)) ? window.yellowScreenRanges.length : 0;
    var stopLen = (typeof window !== "undefined" && Array.isArray(window.yellowStopMarkers)) ? window.yellowStopMarkers.length : 0;
    var greenLen = (typeof window !== "undefined" && window.greenDetection && Array.isArray(window.greenDetection.events))
        ? window.greenDetection.events.length : 0;
    tensegrityPlayerDebugLog({
        event: "markers_context",
        reason: reason || null,
        freezeMarkerCount: freezeMarkers.length,
        loopMarkerCount: loopMarkers.length,
        playbackEventCount: playbackEvents.length,
        rawYellowScreenRangesCount: rawLen,
        yellowStopMarkersCount: stopLen,
        greenDetectionEventCount: greenLen,
        shortestMarkerDurationSec: minDur != null ? Math.round(minDur * 10000) / 10000 : null,
        markers: rows,
        note: "Freeze markers (yellow+green) pause at crossAt; leapfrog seeks past card via resolvePostFreezeStopTime.",
    });
    syncLegacyYellowMarkerAliases();
}

/**
 * Tensegrity-only: correlate timeupdate jumps with guided marker targets + detect likely skips.
 */
function runTensegrityTimeupdateDiagnostics(videoEl, prev, curr, mk, crossedStart, pauseFired) {
    if (!isTensegrityLessonPlayerDebug()) return;
    var t = Number(curr);
    var p = Number(prev);
    var wallNow = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    var wallMsSincePrev = tensegrityDebugLastTimeupdateMs ? (wallNow - tensegrityDebugLastTimeupdateMs) : null;
    tensegrityDebugLastTimeupdateMs = wallNow;
    var dt = (isFinite(p) && isFinite(t)) ? Math.round((t - p) * 1000) / 1000 : null;
    var playingGuide = isPlayingSegmentForward();
    var idx = guidedTargetEventIdx;
    var paused = videoEl ? !!videoEl.paused : true;
    var anomalies = [];
    var eps = YELLOW_RANGE_SKIP_EPS_SEC;
    var mkDur = (mk && isFinite(mk.start) && isFinite(mk.end)) ? (mk.end - mk.start) : null;

    if (playingGuide && mk && isFinite(p) && isFinite(t) && !paused) {
        if (p >= mk.start && t > mk.end + eps) {
            anomalies.push("playing_past_resolved_marker_end_without_pause");
        }
        if (!crossedStart && t >= mk.start && t <= mk.end + eps && p >= mk.start) {
            anomalies.push("samples_start_inside_yellow_no_prior_before_start_sample");
        }
        if (crossedStart && !pauseFired) {
            anomalies.push("crossing_condition_true_but_pause_not_fired");
        }
    }
    if (playingGuide && mk && dt != null && mkDur != null && mkDur > 0 && dt > mkDur * 1.5) {
        anomalies.push("timeupdate_delta_exceeds_target_marker_duration");
    }
    if (playingGuide && mk && dt != null && tensegrityDebugShortestMarkerSec != null &&
        tensegrityDebugShortestMarkerSec > 0 && dt > tensegrityDebugShortestMarkerSec * 2) {
        anomalies.push("timeupdate_delta_much_larger_than_shortest_marker");
    }

    var shouldLog = anomalies.length > 0;
    if (!shouldLog && playingGuide) {
        if (wallNow - tensegrityDebugLastRoutineWallMs > 400) {
            shouldLog = true;
            tensegrityDebugLastRoutineWallMs = wallNow;
        }
    }
    if (!shouldLog) return;

    var payload = {
        event: anomalies.length > 0 ? "marker_runtime_anomaly" : "guided_timeupdate_tick",
        mode: guidedPlaybackState,
        videoPaused: paused,
        guidedTargetEventIdx: idx,
        nextFreezeMarkerCursor: nextFreezeMarkerIdx,
        pausedAtFreezeMarkerIdx: pausedAtFreezeMarkerIdx,
        previousTime: isFinite(p) ? Math.round(p * 1000) / 1000 : null,
        currentTime: isFinite(t) ? Math.round(t * 1000) / 1000 : null,
        playbackJumpSec: dt,
        wallMsSincePrevTimeupdate: wallMsSincePrev != null ? Math.round(wallMsSincePrev) : null,
        crossedStartCondition: !!(mk && isFinite(p) && isFinite(t) && p < mk.crossAt && t >= mk.crossAt),
        pauseFiredThisStep: !!pauseFired,
        anomalies: anomalies.length > 0 ? anomalies : undefined,
        runtimePrecisionNote: "If anomalies include timeupdate_delta_much_larger_than_shortest_marker, HTML5 timeupdate may skip sub-frame yellow without firing crossing from prev<start.",
    };
    if (mk && idx >= 0) {
        payload.marker = {
            index: idx,
            markerType: mk.markerType,
            spanStart: Math.round(mk.start * 1000) / 1000,
            spanEnd: Math.round(mk.end * 1000) / 1000,
            crossAt: Math.round(mk.crossAt * 1000) / 1000,
            contentStart: mk.contentStart != null && isFinite(Number(mk.contentStart)) ? Math.round(Number(mk.contentStart) * 1000) / 1000 : null,
            durationSec: mkDur != null ? Math.round(mkDur * 10000) / 10000 : null,
            approxFrame30AtStart: tensegrityApproxFrame30(mk.start),
            playerUsesTimeBasedCrossing: true,
        };
    }
    tensegrityPlayerDebugLog(payload);
}

function isOpeningUIRow(seg) {
    if (!seg) return false;
    if (seg.menuLink === "Opening") return true;
    if (seg.role === "opening") return true;
    return seg.freezeFrame === null && seg.src_start == null && seg.src_end == null;
}

function isPlayableContentSegment(seg) {
    if (!seg) return false;
    var a = Number(seg.src_start);
    var b = Number(seg.src_end);
    return isFinite(a) && isFinite(b) && b > a;
}

function safeSrcSegmentAt(idx) {
    if (!Array.isArray(srcArray) || idx < 0 || idx >= srcArray.length) return null;
    return srcArray[idx];
}

function normalizeColorCardRangeRow(r, markerType) {
    if (!r) return null;
    var start = r.start != null ? Number(r.start)
        : (r.yellowStart != null ? Number(r.yellowStart)
            : (r.greenStart != null ? Number(r.greenStart)
                : (r.redStart != null ? Number(r.redStart) : (r.startTime != null ? Number(r.startTime) : NaN))));
    var end = r.end != null ? Number(r.end)
        : (r.yellowEnd != null ? Number(r.yellowEnd)
            : (r.greenEnd != null ? Number(r.greenEnd)
                : (r.redEnd != null ? Number(r.redEnd) : (r.endTime != null ? Number(r.endTime) : NaN))));
    if (!isFinite(start) || !isFinite(end) || end <= start) return null;
    var cs = r.contentStart != null && r.contentStart !== "" ? Number(r.contentStart) : null;
    var freezeTime = r.freezeTime != null ? Number(r.freezeTime) : start;
    var resumeTime = r.resumeTime != null ? Number(r.resumeTime) : end;
    return {
        markerType: markerType || r.markerType || "unknown",
        start: start,
        end: end,
        contentStart: isFinite(cs) ? cs : null,
        freezeTime: isFinite(freezeTime) ? freezeTime : start,
        resumeTime: isFinite(resumeTime) ? resumeTime : end,
    };
}

function getColorCardRangesFromWindow() {
    var out = [];
    var w = typeof window !== "undefined" ? window : null;
    if (!w) return out;
    function pushRows(rows, type) {
        if (!Array.isArray(rows)) return;
        for (var i = 0; i < rows.length; i++) {
            var n = normalizeColorCardRangeRow(rows[i], type);
            if (n) out.push(n);
        }
    }
    pushRows(w.yellowScreenRanges, "yellow");
    pushRows(w.yellowStopMarkers, "yellow");
    pushRows(w.greenScreenRanges, "green");
    pushRows(w.greenStopMarkers, "green");
    if (w.greenDetection && Array.isArray(w.greenDetection.events)) {
        pushRows(w.greenDetection.events, "green");
    }
    pushRows(w.redScreenRanges, "red");
    pushRows(w.redStopMarkers, "red");
    if (w.redDetection && Array.isArray(w.redDetection.events)) {
        pushRows(w.redDetection.events, "red");
    }
    out.sort(function(a, b) { return a.start - b.start; });
    var deduped = [];
    for (var j = 0; j < out.length; j++) {
        var row = out[j];
        var dup = false;
        for (var k = 0; k < deduped.length; k++) {
            if (Math.abs(deduped[k].start - row.start) < 1e-4 && Math.abs(deduped[k].end - row.end) < 1e-4 &&
                deduped[k].markerType === row.markerType) {
                dup = true;
                break;
            }
        }
        if (!dup) deduped.push(row);
    }
    return deduped;
}

/**
 * Playback should never sit inside a persisted color-card interval. After computing a seek time,
 * advance to just past any overlapping yellow/green (and red) card spans (leapfrog safety net).
 */
function isTimeInsideFreezeMarkerCardSpan(t) {
    if (!isFinite(Number(t))) return false;
    for (var i = 0; i < freezeMarkers.length; i++) {
        var m = freezeMarkers[i];
        if (Number(t) >= m.start - 1e-4 && Number(t) < m.end + COLOR_CARD_RANGE_SKIP_EPS_SEC) {
            return true;
        }
    }
    return false;
}

/**
 * Leapfrog nothing here. Red must stay visible to the loop trigger; yellow/green
 * freezes are handled by stop vs partner-passthrough, not by skipping their ranges.
 */
function ensureSeekPastRedCardRangesOnly(t) {
    return t;
}

function colorCardSpansAdjacent(aStart, aEnd, bStart, bEnd) {
    var as = Number(aStart), ae = Number(aEnd), bs = Number(bStart), be = Number(bEnd);
    if (!isFinite(as) || !isFinite(ae) || !isFinite(bs) || !isFinite(be)) return false;
    var eps = COLOR_CARD_ADJACENCY_SEC;
    return as <= be + eps && bs <= ae + eps;
}

function nextControlCardAfterFreeze(mk) {
    if (!mk) return { start: Infinity, type: null };
    var yStart = Number(mk.start);
    var nextStart = Infinity;
    var nextType = null;
    function consider(start, type, isSelf) {
        var s = Number(start);
        if (!isFinite(s) || isSelf) return;
        if (s <= yStart + 1e-3) return;
        if (s < nextStart) {
            nextStart = s;
            nextType = type;
        }
    }
    for (var i = 0; i < freezeMarkers.length; i++) {
        var fm = freezeMarkers[i];
        consider(fm.start, fm.markerType, fm === mk);
    }
    for (var li = 0; li < loopMarkers.length; li++) {
        consider(loopMarkers[li].start, "red", false);
    }
    return { start: nextStart, type: nextType };
}

/** True when this yellow/green has a red in front of it (next card is red, or they touch). */
function freezeHasRedInFront(mk) {
    if (!mk || (mk.markerType !== "yellow" && mk.markerType !== "green")) return false;
    var next = nextControlCardAfterFreeze(mk);
    if (next.type === "red") return true;
    var ys = Number(mk.start), ye = Number(mk.end);
    for (var j = 0; j < loopMarkers.length; j++) {
        var r = loopMarkers[j];
        if (Number(r.start) < ys - 0.05) continue;
        if (colorCardSpansAdjacent(ys, ye, r.start, r.end)) return true;
    }
    return false;
}

function isYellowRangeAdjacentToAnyRed(yStart, yEnd) {
    var ys = Number(yStart), ye = Number(yEnd);
    if (!isFinite(ys) || !isFinite(ye)) return false;
    for (var j = 0; j < loopMarkers.length; j++) {
        var r = loopMarkers[j];
        if (colorCardSpansAdjacent(ys, ye, r.start, r.end)) return true;
    }
    return false;
}

function isYellowImmediatelyFollowedByRed(mk) {
    return freezeHasRedInFront(mk);
}

function isYellowPairedWithRed(mk) {
    return freezeHasRedInFront(mk);
}

function isNonStopColorCardRange(r) {
    return false;
}

/** Skip green / red / yellow-next-to-red cards. Do not skip a genuine yellow stop. */
function ensureSeekPastNonStopColorCards(t) {
    var eps = COLOR_CARD_RANGE_SKIP_EPS_SEC;
    var cur = Number(t);
    if (!isFinite(cur)) return t;
    var ranges = getColorCardRangesFromWindow();
    var guard = 0;
    while (guard < 48) {
        guard++;
        var moved = false;
        for (var i = 0; i < ranges.length; i++) {
            var r = ranges[i];
            if (!isNonStopColorCardRange(r)) continue;
            if (cur >= r.start - 1e-4 && cur < r.end + eps) {
                cur = r.end + eps;
                moved = true;
                break;
            }
        }
        if (!moved) break;
    }
    return cur;
}

function seekJustPastMarkerCard(mk) {
    if (!mk) return NaN;
    return Number(mk.end) + COLOR_CARD_RANGE_SKIP_EPS_SEC;
}

/**
 * During guided play, NON-STOP control cards (red loops + green pass-throughs) are skipped
 * invisibly so playback keeps rolling. Yellow freeze spans are genuine stops and are handled by
 * tryCommitSegmentTargetFreezeStop / the guided-event trigger (post-marker resolve + pause).
 * NOTE: red ALSO triggers a loop via the guided-event path; this only handles the card skip when
 * the playhead lands inside a non-stop card between event ticks.
 */
function applyRedCardLeapfrogDuringGuidedPlay(videoEl, t) {
    if (!videoEl || !isFinite(Number(t))) return t;
    if (!isPlayingSegmentForward()) return t;
    var cur = Number(t);
    // Identify the non-stop card the playhead is sitting in (for accurate logging/overlay flash).
    var ranges = getColorCardRangesFromWindow();
    var hitType = null;
    for (var i = 0; i < ranges.length; i++) {
        var r = ranges[i];
        if (r.markerType === "yellow") continue;
        if (cur >= r.start - 1e-4 && cur < r.end + COLOR_CARD_RANGE_SKIP_EPS_SEC) {
            hitType = r.markerType;
            break;
        }
    }
    var past = ensureSeekPastRedCardRangesOnly(cur);
    if (Math.abs(past - cur) > 1e-5) {
        videoEl.currentTime = past;
        advanceMarkerCursorToTime(past);
        logPlayerMarkerDebug({
            event: hitType === "green" ? "green_passthrough_leapfrog" : "invisible_leapfrog_during_play",
            leapfrogApplied: true,
            leapfrogHelperUsed: true,
            chosenResumeTarget: Math.round(past * 1000) / 1000,
            previousTime: Math.round(cur * 1000) / 1000,
            markerType: hitType || "red",
        });
        return past;
    }
    return t;
}

/**
 * Per-tick color-card safety net during guided play (backstop for coarse timeupdate jumps):
 *  - red + green control cards: skip past invisibly (delegates to applyRedCardLeapfrogDuringGuidedPlay).
 *  - If the playhead landed INSIDE a freeze span (not caught by the crossing path):
 *      - genuine STOP (yellow outside a red loop): commit the freeze stop now so the card never
 *        renders. Pause + seek past via applyFreezeMarkerStopAtCrossing.
 *      - pass-through (green OR yellow inside a red loop): leapfrog past the span and keep playing.
 * Returns the (possibly leapfrogged) time; when a freeze stop fires or a pass-through leapfrogs,
 * currentTime is moved, so the caller's currentTime-change guard short-circuits the tick.
 */
function applyColorCardSafetyDuringGuidedPlay(videoEl, t) {
    if (!videoEl || !isFinite(Number(t))) return t;
    if (guidedPlaybackState === "looping_at_red") return t;
    if (!isPlayingSegmentForward()) return t;

    if (guidedPlaybackState === "playing_to_next_freeze") {
        var c0 = Number(t);
        for (var si = 0; si < freezeMarkers.length; si++) {
            var stopMk = freezeMarkers[si];
            if (!stopMk || !isStopFreezeMarker(stopMk)) continue;
            var ss = Number(stopMk.start);
            var se = Number(stopMk.end);
            if (!isFinite(ss) || !isFinite(se)) continue;
            // The paused instructional frame is end + EPS. That frame is already
            // outside the card. Including it made the resume click land "inside"
            // the stop and pause again, so the first click never started playback.
            var resumeFrame = se + COLOR_CARD_RANGE_SKIP_EPS_SEC;
            if (si === resumeFromFreezeMarkerIdx) continue;
            var owned = acceptedForwardRequest;
            if (owned && owned.dest != null && isFinite(Number(owned.dest)) && Number(owned.dest) > resumeFrame + 0.08) continue;
            if (c0 >= ss - 1e-4 && c0 < resumeFrame - 1e-4) {
                logPlayerMarkerDebug({
                    event: "color_card_safety_freeze_backstop",
                    freezeStopFired: true,
                    leapfrogApplied: true,
                    markerType: stopMk.markerType,
                    markerIndex: si,
                    insideSpanStop: true,
                    previousTime: Math.round(c0 * 1000) / 1000,
                });
                applyFreezeMarkerStopAtCrossing(videoEl, stopMk, si, t, t, "color_card_safety_inside_freeze_span");
                return t;
            }
        }
    }

    if (guidedPlaybackState !== "playing_to_next_freeze") return t;
    var c = Number(t);
    for (var i = 0; i < freezeMarkers.length; i++) {
        var mk = freezeMarkers[i];
        if (!mk || isStopFreezeMarker(mk)) continue;
        if (!mk.insideRedLoop) continue;
        var s = Number(mk.start);
        var e = Number(mk.end);
        if (!isFinite(s) || !isFinite(e)) continue;
        if (c >= s - 1e-4 && c <= e + COLOR_CARD_RANGE_SKIP_EPS_SEC) {
            handleGreenPassthroughEvent(videoEl, { marker: mk, freezeMarkerIndex: i }, c, c);
            return Number(videoEl.currentTime);
        }
    }
    return t;
}

function ensureSeekPastColorCardRanges(t) {
    var eps = COLOR_CARD_RANGE_SKIP_EPS_SEC;
    var cur = Number(t);
    if (!isFinite(cur)) return t;
    var ranges = getColorCardRangesFromWindow();
    if (!ranges.length) return cur;
    var guard = 0;
    while (guard < 48) {
        guard++;
        var moved = false;
        for (var i = 0; i < ranges.length; i++) {
            var r = ranges[i];
            if (cur >= r.start - 1e-4 && cur < r.end + eps) {
                cur = r.end + eps;
                moved = true;
                break;
            }
        }
        if (!moved) break;
    }
    return cur;
}

/** @deprecated — use ensureSeekPastColorCardRanges */
function ensureSeekPastYellowRanges(t) {
    return ensureSeekPastColorCardRanges(t);
}

function segmentContentSeekTime(seg) {
    if (!seg) return null;
    var c = seg.contentStart;
    if (c != null && c !== "" && Number.isFinite(Number(c))) return Number(c);
    return seg.src_start != null ? Number(seg.src_start) : null;
}

function segmentContentEndTime(seg) {
    if (!seg) return null;
    var c = seg.contentEnd;
    if (c != null && c !== "" && Number.isFinite(Number(c))) return Number(c);
    return seg.src_end != null ? Number(seg.src_end) : null;
}

function buildFreezeMarkerFromRange(row, markerIndex) {
    var crossAt = isFinite(row.freezeTime) ? row.freezeTime : row.start;
    return {
        markerType: row.markerType,
        semantics: "freeze",
        markerIndex: markerIndex,
        start: row.start,
        end: row.end,
        crossAt: crossAt,
        contentStart: row.contentStart,
        freezeTime: row.freezeTime,
        resumeTime: row.resumeTime,
        isFreeze: true,
        isLoop: false,
    };
}

function buildLoopMarkerFromRange(row, markerIndex, previousFreezeIdx) {
    var crossAt = row.start;
    return {
        markerType: "red",
        semantics: "loop",
        markerIndex: markerIndex,
        start: row.start,
        end: row.end,
        crossAt: crossAt,
        contentStart: row.contentStart,
        previousFreezeMarkerIndex: previousFreezeIdx,
        isFreeze: false,
        isLoop: true,
    };
}

function clipFreezeMarkerSpan(mk, newStart, newEnd) {
    var s = Number(newStart);
    var e = Number(newEnd);
    if (!isFinite(s) || !isFinite(e) || e <= s + 0.04) return false;
    mk.start = s;
    mk.end = e;
    if (!isFinite(Number(mk.crossAt)) || Number(mk.crossAt) < s || Number(mk.crossAt) > e) {
        mk.crossAt = s;
    }
    mk.freezeTime = s;
    return true;
}

/**
 * Yellow-stop and green cards that share a span clip into each other (especially near the
 * end of a lesson). Split them so a yellow stop lands on clean content, then the green
 * can pass through on the next click. Do not pull a yellow-red pair apart.
 */
function freezeMarkerRankForOverlap(mk) {
    if (!mk) return 9;
    if (mk.markerType === "yellow" && !mk.insideRedLoop) return 0;
    if (mk.markerType === "green") return 1;
    return 2;
}

function sequentializeOverlappingFreezePair(earlier, later) {
    var gap = COLOR_CARD_SEPARATION_SEC;
    var a0 = Number(earlier.start);
    var a1 = Number(earlier.end);
    var b0 = Number(later.start);
    var b1 = Number(later.end);
    if (!isFinite(a0) || !isFinite(a1) || !isFinite(b0) || !isFinite(b1)) return false;
    var unionStart = Math.min(a0, b0);
    var unionEnd = Math.max(a1, b1);
    if (unionEnd - unionStart < 0.12) return false;
    var mid = unionStart + (unionEnd - unionStart) * 0.5;
    if (!clipFreezeMarkerSpan(earlier, unionStart, Math.max(unionStart + 0.06, mid))) return false;
    if (!clipFreezeMarkerSpan(later, Math.min(unionEnd - 0.06, mid + gap), unionEnd)) return false;
    return true;
}

function disentangleOverlappingFreezeMarkers() {
    if (!freezeMarkers.length) return;
    var gap = COLOR_CARD_SEPARATION_SEC;
    freezeMarkers.sort(function(a, b) {
        var ds = Number(a.start) - Number(b.start);
        if (Math.abs(ds) > 1e-4) return ds;
        return freezeMarkerRankForOverlap(a) - freezeMarkerRankForOverlap(b);
    });
    var kept = [];
    for (var i = 0; i < freezeMarkers.length; i++) {
        var cur = freezeMarkers[i];
        if (!cur) continue;
        var prev = kept.length ? kept[kept.length - 1] : null;
        if (!prev) {
            kept.push(cur);
            continue;
        }
        var overlap = Number(cur.start) < Number(prev.end) + gap;
        if (!overlap) {
            kept.push(cur);
            continue;
        }
        var prevPaired = prev.markerType === "yellow" && prev.insideRedLoop;
        var curPaired = cur.markerType === "yellow" && cur.insideRedLoop;
        var prevStop = prev.markerType === "yellow" && !prev.insideRedLoop;
        var curStop = cur.markerType === "yellow" && !cur.insideRedLoop;

        // Stacked yellow-stop + green: sequentialize so they no longer share one span.
        if ((prevStop && cur.markerType === "green") || (prev.markerType === "green" && curStop)) {
            var earlier = freezeMarkerRankForOverlap(prev) <= freezeMarkerRankForOverlap(cur) ? prev : cur;
            var later = earlier === prev ? cur : prev;
            if (earlier !== prev) {
                kept.pop();
                if (!sequentializeOverlappingFreezePair(earlier, later)) {
                    kept.push(earlier);
                    continue;
                }
                kept.push(earlier);
                kept.push(later);
                continue;
            }
            if (!sequentializeOverlappingFreezePair(prev, cur)) continue;
            kept.push(cur);
            continue;
        }

        // Paired yellow next to red: keep the yellow intact so the loop can still fire.
        if (prevPaired && cur.markerType === "green") {
            if (!clipFreezeMarkerSpan(cur, Number(prev.end) + gap, Math.max(Number(cur.end), Number(prev.end) + gap + 0.12))) {
                continue;
            }
            kept.push(cur);
            continue;
        }
        if (curPaired && prev.markerType === "green") {
            if (!clipFreezeMarkerSpan(prev, Number(prev.start), Number(cur.start) - gap)) {
                kept.pop();
            }
            kept.push(cur);
            continue;
        }

        if (prev.markerType === cur.markerType) {
            if (!sequentializeOverlappingFreezePair(prev, cur)) continue;
            kept.push(cur);
            continue;
        }
        kept.push(cur);
    }
    freezeMarkers = kept;
}

function reindexLoopPreviousFreezeAnchors() {
    for (var i = 0; i < loopMarkers.length; i++) {
        loopMarkers[i].previousFreezeMarkerIndex = findPreviousFreezeMarkerIndexBeforeTime(loopMarkers[i].start);
    }
}

function findPreviousFreezeMarkerIndexBeforeTime(t) {
    var best = -1;
    for (var i = 0; i < freezeMarkers.length; i++) {
        if (freezeMarkers[i].crossAt < t - 1e-4) best = i;
        else break;
    }
    return best;
}

/** Next freeze boundary strictly after playhead time (forward-only segment target). */
function findFirstFreezeMarkerIndexAfterTime(t) {
    if (!isFinite(Number(t))) return -1;
    for (var i = 0; i < freezeMarkers.length; i++) {
        if (Number(freezeMarkers[i].crossAt) > Number(t) + 1e-4) return i;
    }
    return -1;
}

/**
 * The time span a red marker loops over: from its loop-return anchor (previous freeze) to the red.
 */
function getRedLoopSpanForMarker(loopMk) {
    if (!loopMk) return null;
    var endTime = Number(loopMk.crossAt);
    var prevIdx = loopMk.previousFreezeMarkerIndex;
    var startTime = (prevIdx >= 0 && prevIdx < freezeMarkers.length)
        ? Number(freezeMarkers[prevIdx].crossAt)
        : 0;
    if (!isFinite(endTime)) return null;
    if (!isFinite(startTime)) startTime = 0;
    return { startTime: startTime, endTime: endTime };
}

/** Yellow/green with no red in front = freeze. Same card with red in front = loop partner, not a stop. */
function isYellowAdjacentToAnyRed(mk) {
    return freezeHasRedInFront(mk);
}

function isStopFreezeMarker(mk) {
    if (!mk) return false;
    if (mk.markerType !== "yellow" && mk.markerType !== "green") return false;
    return !mk.insideRedLoop;
}

/** Next genuine STOP (yellow) boundary strictly after playhead time — the real segment target. */
function findFirstStopMarkerIndexAfterTime(t) {
    if (!isFinite(Number(t))) return -1;
    for (var i = 0; i < freezeMarkers.length; i++) {
        if (Number(freezeMarkers[i].crossAt) > Number(t) + 1e-4 && isStopFreezeMarker(freezeMarkers[i])) {
            return i;
        }
    }
    return -1;
}

/** Nearest STOP (yellow) marker index at or before t — used to attribute paused state. */
function findPreviousStopMarkerIndexBeforeTime(t) {
    var best = -1;
    for (var i = 0; i < freezeMarkers.length; i++) {
        if (freezeMarkers[i].crossAt < Number(t) - 1e-4) {
            if (isStopFreezeMarker(freezeMarkers[i])) best = i;
        } else {
            break;
        }
    }
    return best;
}

/**
 * Partner freeze (yellow/green with red in front): skip only this card so playback
 * can reach the red and loop. Never skip the red.
 */
function handleGreenPassthroughEvent(videoEl, ev, prev, t) {
    var mk = ev && ev.marker ? ev.marker : null;
    if (!mk) return;
    var past = seekJustPastMarkerCard(mk);
    var redStart = Infinity;
    for (var li = 0; li < loopMarkers.length; li++) {
        var rs = Number(loopMarkers[li].start);
        if (isFinite(rs) && rs >= Number(mk.start) - 0.05 && rs < redStart) redStart = rs;
    }
    if (isFinite(redStart) && isFinite(Number(past)) && Number(past) >= redStart - 1e-4) {
        past = Math.max(Number(t), redStart - 0.04);
    }
    logPlayerMarkerDebug({
        event: "partner_freeze_keep_playing",
        leapfrogApplied: true,
        leapfrogHelperUsed: true,
        markerType: mk.markerType || "yellow",
        markerSemantics: "freeze",
        markerIndex: ev.freezeMarkerIndex,
        previousTime: isFinite(Number(prev)) ? Math.round(Number(prev) * 1000) / 1000 : null,
        chosenStopPoint: isFinite(Number(mk.crossAt)) ? Math.round(Number(mk.crossAt) * 1000) / 1000 : null,
        chosenResumeTarget: isFinite(Number(past)) ? Math.round(Number(past) * 1000) / 1000 : null,
        clickAction: "play_into_red_loop",
    });
    if (isFinite(Number(past)) && Number(past) > Number(videoEl.currentTime) + 1e-4) {
        videoEl.currentTime = Number(past);
    }
    var ownedReq = acceptedForwardRequest;
    if (ownedReq && !ownedReq.pause && videoEl.paused && ownedReq.dest != null &&
        isFinite(Number(ownedReq.dest)) && Number(videoEl.currentTime) + 0.05 < Number(ownedReq.dest)) {
        try { videoEl.play(); } catch (resumeErr) { console.log(resumeErr); }
    }
    advanceMarkerCursorToTime(Number(videoEl.currentTime));
    if (segmentTargetFreezeIdx >= 0 && segmentTargetFreezeIdx < freezeMarkers.length) {
        guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(videoEl.currentTime), segmentTargetFreezeIdx);
    } else {
        guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(videoEl.currentTime), -1);
    }
    lastPlaybackTimeForMarkerCheck = isFinite(Number(prev)) ? Number(prev) : Number(videoEl.currentTime);
    syncLegacyYellowMarkerAliases();
}

function buildUnifiedPlaybackEvents() {
    var events = [];
    for (var fi = 0; fi < freezeMarkers.length; fi++) {
        events.push({
            kind: "freeze",
            eventIndex: events.length,
            crossAt: freezeMarkers[fi].crossAt,
            freezeMarkerIndex: fi,
            marker: freezeMarkers[fi],
        });
    }
    for (var li = 0; li < loopMarkers.length; li++) {
        events.push({
            kind: "loop",
            eventIndex: events.length,
            crossAt: loopMarkers[li].crossAt,
            loopMarkerIndex: li,
            marker: loopMarkers[li],
        });
    }
    events.sort(function(a, b) { return a.crossAt - b.crossAt; });
    for (var ei = 0; ei < events.length; ei++) events[ei].eventIndex = ei;
    return events;
}

function loadPlaybackMarkersFromWindow() {
    freezeMarkers = [];
    loopMarkers = [];
    playbackEvents = [];
    var w = typeof window !== "undefined" ? window : null;
    if (!w) return;

    var yellowRows = [];
    if (Array.isArray(w.yellowStopMarkers) && w.yellowStopMarkers.length > 0) {
        yellowRows = w.yellowStopMarkers;
    } else if (Array.isArray(w.yellowScreenRanges)) {
        yellowRows = w.yellowScreenRanges;
    }
    for (var yi = 0; yi < yellowRows.length; yi++) {
        var yr = normalizeColorCardRangeRow(yellowRows[yi], "yellow");
        if (yr) freezeMarkers.push(buildFreezeMarkerFromRange(yr, freezeMarkers.length));
    }

    var greenRows = [];
    if (Array.isArray(w.greenStopMarkers) && w.greenStopMarkers.length > 0) {
        greenRows = w.greenStopMarkers;
    } else if (Array.isArray(w.greenScreenRanges)) {
        greenRows = w.greenScreenRanges;
    } else if (w.greenDetection && Array.isArray(w.greenDetection.events)) {
        greenRows = w.greenDetection.events;
    }
    for (var gi = 0; gi < greenRows.length; gi++) {
        var gr = normalizeColorCardRangeRow(greenRows[gi], "green");
        if (gr) freezeMarkers.push(buildFreezeMarkerFromRange(gr, freezeMarkers.length));
    }
    freezeMarkers.sort(function(a, b) { return a.crossAt - b.crossAt; });
    for (var fr = 0; fr < freezeMarkers.length; fr++) freezeMarkers[fr].markerIndex = fr;

    var redRows = [];
    if (Array.isArray(w.redStopMarkers) && w.redStopMarkers.length > 0) {
        redRows = w.redStopMarkers;
    } else if (Array.isArray(w.redScreenRanges)) {
        redRows = w.redScreenRanges;
    } else if (w.redDetection && Array.isArray(w.redDetection.events)) {
        redRows = w.redDetection.events;
    }
    for (var ri = 0; ri < redRows.length; ri++) {
        var rr = normalizeColorCardRangeRow(redRows[ri], "red");
        if (!rr) continue;
        var prevFreeze = findPreviousFreezeMarkerIndexBeforeTime(rr.start);
        loopMarkers.push(buildLoopMarkerFromRange(rr, loopMarkers.length, prevFreeze));
    }
    loopMarkers.sort(function(a, b) { return a.crossAt - b.crossAt; });
    for (var lr = 0; lr < loopMarkers.length; lr++) loopMarkers[lr].markerIndex = lr;

    // Yellow/green with a red in front is a loop partner (not a stop).
    for (var pf = 0; pf < freezeMarkers.length; pf++) {
        freezeMarkers[pf].insideRedLoop = freezeHasRedInFront(freezeMarkers[pf]);
    }
    disentangleOverlappingFreezeMarkers();
    freezeMarkers.sort(function(a, b) { return a.crossAt - b.crossAt; });
    for (var fr2 = 0; fr2 < freezeMarkers.length; fr2++) freezeMarkers[fr2].markerIndex = fr2;
    for (var pf2 = 0; pf2 < freezeMarkers.length; pf2++) {
        freezeMarkers[pf2].insideRedLoop = freezeHasRedInFront(freezeMarkers[pf2]);
    }
    reindexLoopPreviousFreezeAnchors();

    // Build the green->menu seek lookup. A saved chapter selection IS the link: any entry with a
    // finite seekTime routes its menu click. byMenuId only holds rows where a chapter was selected,
    // so unmapped/"none" links fall through to the existing t=0 behavior. (confirmed/needsManualReview
    // remain optional review metadata and do not gate playback.)
    menuGreenSeekByMenuId = {};
    var gmm = w.greenMenuMapping && w.greenMenuMapping.byMenuId ? w.greenMenuMapping.byMenuId : null;
    if (gmm && typeof gmm === "object") {
        for (var mk in gmm) {
            if (!Object.prototype.hasOwnProperty.call(gmm, mk)) continue;
            var entry = gmm[mk];
            if (!entry) continue;
            var seekT = Number(entry.seekTime);
            if (isFinite(seekT)) menuGreenSeekByMenuId[mk] = seekT;
        }
    }

    playbackEvents = buildUnifiedPlaybackEvents();
    nextFreezeMarkerIdx = 0;
    nextPlaybackEventIdx = 0;
    pausedAtFreezeMarkerIdx = -1;
    currentFreezeFrameIdx = -1;
    nextFreezeFrameIdx = -1;
    segmentTargetFreezeIdx = -1;
    guidedTargetEventIdx = -1;
    activeRedLoopEventIdx = -1;
    activeRedLoopReturnTime = null;
    activeRedLoopPreviousFreezeIdx = -1;
    syncLegacyYellowMarkerAliases();
    rebuildInstructionalSequences();
    logMarkerRuntimeInventory("load_playback_markers");
}

function logMarkerRuntimeInventory(reason) {
    var w = typeof window !== "undefined" ? window : null;
    var yellowSource = "none";
    var greenSource = "none";
    var redSource = "none";
    var yellowRaw = 0;
    var greenRaw = 0;
    var redRaw = 0;
    if (w) {
        if (Array.isArray(w.yellowStopMarkers) && w.yellowStopMarkers.length > 0) {
            yellowSource = "yellowStopMarkers";
            yellowRaw = w.yellowStopMarkers.length;
        } else if (Array.isArray(w.yellowScreenRanges) && w.yellowScreenRanges.length > 0) {
            yellowSource = "yellowScreenRanges";
            yellowRaw = w.yellowScreenRanges.length;
        }
        if (Array.isArray(w.greenStopMarkers) && w.greenStopMarkers.length > 0) {
            greenSource = "greenStopMarkers";
            greenRaw = w.greenStopMarkers.length;
        } else if (Array.isArray(w.greenScreenRanges) && w.greenScreenRanges.length > 0) {
            greenSource = "greenScreenRanges";
            greenRaw = w.greenScreenRanges.length;
        } else if (w.greenDetection && Array.isArray(w.greenDetection.events)) {
            greenSource = "greenDetection.events";
            greenRaw = w.greenDetection.events.length;
        }
        if (Array.isArray(w.redStopMarkers) && w.redStopMarkers.length > 0) {
            redSource = "redStopMarkers";
            redRaw = w.redStopMarkers.length;
        } else if (w.redDetection && Array.isArray(w.redDetection.events) && w.redDetection.events.length > 0) {
            redSource = "redDetection.events";
            redRaw = w.redDetection.events.length;
        }
    }
    var yellowFreeze = 0;
    var greenFreeze = 0;
    for (var fi = 0; fi < freezeMarkers.length; fi++) {
        if (freezeMarkers[fi].markerType === "yellow") yellowFreeze++;
        if (freezeMarkers[fi].markerType === "green") greenFreeze++;
    }
    var nextEv = guidedTargetEventIdx >= 0 && guidedTargetEventIdx < playbackEvents.length
        ? playbackEvents[guidedTargetEventIdx] : (nextPlaybackEventIdx >= 0 && nextPlaybackEventIdx < playbackEvents.length
            ? playbackEvents[nextPlaybackEventIdx] : null);
    var snapshot = {
        reason: reason || null,
        chapterRowCount: Array.isArray(srcArray) ? srcArray.length : 0,
        windowYellowSource: yellowSource,
        windowYellowRawCount: yellowRaw,
        windowGreenSource: greenSource,
        windowGreenRawCount: greenRaw,
        windowRedSource: redSource,
        windowRedRawCount: redRaw,
        runtimeFreezeMarkerCount: freezeMarkers.length,
        runtimeYellowFreezeCount: yellowFreeze,
        runtimeGreenFreezeCount: greenFreeze,
        runtimeLoopMarkerCount: loopMarkers.length,
        runtimePlaybackEventCount: playbackEvents.length,
        nextTargetEventIndex: guidedTargetEventIdx >= 0 ? guidedTargetEventIdx : nextPlaybackEventIdx,
        nextTargetKind: nextEv ? nextEv.kind : null,
        nextTargetMarkerType: nextEv && nextEv.marker ? nextEv.marker.markerType : null,
        nextTargetCrossAt: nextEv && isFinite(Number(nextEv.crossAt))
            ? Math.round(Number(nextEv.crossAt) * 1000) / 1000 : null,
        currentFreezeFrameIndex: currentFreezeFrameIdx,
        nextFreezeFrameIndex: nextFreezeFrameIdx,
        segmentTargetFreezeIndex: segmentTargetFreezeIdx,
        guidedPlaybackState: guidedPlaybackState,
    };
    if (typeof window !== "undefined") window.__playerMarkerRuntimeSnapshot = snapshot;
    logPlayerMarkerDebug({ event: "marker_runtime_inventory", inventory: snapshot });
}

/** @deprecated — use loadPlaybackMarkersFromWindow */
function loadYellowMarkersFromWindow() {
    loadPlaybackMarkersFromWindow();
}

function advanceMarkerCursorToTime(t) {
    recomputeMarkerRuntimeFromTime(t, null);
}

function setGuidedPlaybackState(nextState, reason) {
    guidedPlaybackState = nextState;
    var ctrl = getInteractiveControlSnapshot();
    logPlayerMarkerDebug({
        event: "state",
        reason: reason || null,
        currentFreezeFrameIndex: currentFreezeFrameIdx,
        nextFreezeFrameIndex: nextFreezeFrameIdx,
        segmentTargetFreezeIndex: segmentTargetFreezeIdx,
        controlsEnabled: ctrl.controlsEnabled,
        controlsDisabled: ctrl.controlsDisabled,
        inVideoClickAllowed: ctrl.inVideoClickAllowed,
    });
}

/**
 * Which freeze boundary the playhead is on (post-freeze content), not a chapter row.
 */
function findFreezeFrameIndexAtTime(t) {
    if (!isFinite(Number(t)) || freezeMarkers.length === 0) return -1;
    var best = -1;
    var bestPost = -Infinity;
    for (var i = 0; i < freezeMarkers.length; i++) {
        var post = resolvePostFreezeStopTime(freezeMarkers[i], i, "locate_freeze_at_time");
        if (!isFinite(Number(post))) continue;
        if (Number(post) <= Number(t) + 0.25 && Number(post) >= bestPost) {
            bestPost = Number(post);
            best = i;
        }
    }
    return best;
}

function findNextSegmentPlaybackEventIdx(t, targetFreezeIdx) {
    var targetCross = Infinity;
    if (targetFreezeIdx >= 0 && targetFreezeIdx < freezeMarkers.length) {
        targetCross = Number(freezeMarkers[targetFreezeIdx].crossAt);
        if (!isFinite(targetCross)) return -1;
    }
    for (var i = 0; i < playbackEvents.length; i++) {
        var ev = playbackEvents[i];
        var cross = Number(ev.crossAt);
        if (!isFinite(cross) || cross < Number(t) - 1e-4) continue;
        if (isFinite(targetCross) && targetCross !== Infinity && cross > targetCross + 1e-4) break;
        if (ev.kind === "loop") return i;
        if (ev.kind === "freeze" && isStopFreezeMarker(ev.marker)) return i;
    }
    return -1;
}

/** Advance only past freeze boundaries strictly before the active segment (never skip target freeze). */
function advancePastSkippedFreezeEventsInSegment(t) {
    if (segmentTargetFreezeIdx < 0) return;
    while (guidedTargetEventIdx >= 0 && guidedTargetEventIdx < playbackEvents.length) {
        var ev = playbackEvents[guidedTargetEventIdx];
        if (ev.kind === "freeze" && ev.freezeMarkerIndex < currentFreezeFrameIdx) {
            if (Number(t) >= Number(ev.crossAt) - 1e-4) {
                guidedTargetEventIdx++;
                nextPlaybackEventIdx = guidedTargetEventIdx;
                continue;
            }
        }
        break;
    }
    syncLegacyYellowMarkerAliases();
}

/** Resolve segment target freeze when play() guard cleared segmentTargetFreezeIdx. */
function resolveActiveSegmentTargetFreezeIdx(prev, t) {
    if (segmentTargetFreezeIdx >= 0 && segmentTargetFreezeIdx < freezeMarkers.length) {
        return segmentTargetFreezeIdx;
    }
    if (guidedPlaybackState !== "playing_to_next_freeze") return -1;
    var fromTime = isFinite(Number(prev)) ? Number(prev) : (isFinite(Number(t)) ? Number(t) : 0);
    // Target the next genuine STOP (yellow); greens are pass-throughs and never segment targets.
    var idx = findFirstStopMarkerIndexAfterTime(fromTime);
    if (idx < 0 && nextFreezeMarkerIdx >= 0 && nextFreezeMarkerIdx < freezeMarkers.length &&
        isStopFreezeMarker(freezeMarkers[nextFreezeMarkerIdx])) {
        idx = nextFreezeMarkerIdx;
    }
    return idx;
}

/**
 * Segment runtime: reaching the target freeze control span (yellow or green) ends the segment
 * immediately — resolve post-marker instructional frame and pause (leapfrog, not play-through).
 */
function tryCommitSegmentTargetFreezeStop(videoEl, prev, t) {
    if (guidedPlaybackState !== "playing_to_next_freeze") return false;
    if (!videoEl || !isFinite(Number(prev)) || !isFinite(Number(t))) return false;
    var idx = resolveActiveSegmentTargetFreezeIdx(prev, t);
    if (idx < 0 || idx >= freezeMarkers.length) return false;
    if (segmentTargetFreezeIdx < 0) {
        segmentTargetFreezeIdx = idx;
        nextFreezeFrameIdx = idx;
        guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(prev), idx);
        syncLegacyYellowMarkerAliases();
        logPlayerMarkerDebug({
            event: "segment_target_recovered",
            segmentTargetFreezeIndex: idx,
            guidedTargetEventIndex: guidedTargetEventIdx,
            reason: "missing_segment_target_during_play",
        });
    }
    var mk = freezeMarkers[idx];
    if (!mk) return false;
    // Defensive: only YELLOW is a genuine stop. If the target somehow resolved to a green
    // pass-through, re-target the next yellow and let the leapfrog paths skip the green.
    if (!isStopFreezeMarker(mk)) {
        var ny = findFirstStopMarkerIndexAfterTime(Number(t));
        segmentTargetFreezeIdx = ny;
        nextFreezeFrameIdx = ny;
        if (ny >= 0) guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(t), ny);
        return false;
    }
    var p = Number(prev);
    var c = Number(t);
    var spanStart = Number(mk.start);
    var spanEnd = Number(mk.end);
    var crossAt = Number(mk.crossAt);
    if (!isFinite(spanStart) || !isFinite(spanEnd)) return false;

    var enteredControlSpan = p < spanStart - 1e-4 && c >= spanStart - 1e-4;
    var insideControlSpan = c >= spanStart - 1e-4 && c <= spanEnd + COLOR_CARD_RANGE_SKIP_EPS_SEC;
    var crossedFreezeTrigger = isFinite(crossAt) && p < crossAt - 1e-4 && c >= crossAt - 1e-4;
    var coarseJumpIntoSpan = p < spanStart - 1e-4 && insideControlSpan;
    if (!enteredControlSpan && !insideControlSpan && !crossedFreezeTrigger && !coarseJumpIntoSpan) {
        return false;
    }

    var resolvedStop = resolvePostFreezeStopTime(mk, idx, "segment_target_freeze_span");
    logPlayerMarkerDebug({
        event: "freeze_span_stop",
        freezeStopFired: true,
        leapfrogApplied: true,
        markerType: mk.markerType,
        markerIndex: idx,
        segmentTargetFreezeIndex: idx,
        chosenStopPoint: isFinite(crossAt) ? Math.round(crossAt * 1000) / 1000 : null,
        chosenResumeTarget: isFinite(Number(resolvedStop))
            ? Math.round(Number(resolvedStop) * 1000) / 1000 : null,
        previousTime: Math.round(p * 1000) / 1000,
        currentTime: Math.round(c * 1000) / 1000,
    });
    applyFreezeMarkerStopAtCrossing(videoEl, mk, idx, prev, t, "segment_target_freeze_span");
    return true;
}

/**
 * CLICK semantics: play from current freeze-frame boundary to the next freeze-frame boundary.
 * Red markers in between trigger loop-back; they are not segment endpoints.
 */
function beginPlayToNextFreezeFrame(reason) {
    if (!CONTINUOUS_VIDEO_PLAYBACK) return;
    if (freezeMarkers.length === 0) {
        setGuidedPlaybackState("completed", reason || "no_freeze_markers");
        if (typeof videoId !== "undefined" && videoId) {
            try { videoId.pause(); } catch (noMkErr) { console.log(noMkErr); }
        }
        return;
    }
    var t = Number(videoId.currentTime);
    if (!isFinite(t)) t = 0;
    recomputeMarkerRuntimeFromTime(t, reason || "begin_play_segment");
    var fromIdx = pausedAtFreezeMarkerIdx >= 0 ? pausedAtFreezeMarkerIdx : -1;
    if (fromIdx < 0) {
        fromIdx = findPreviousFreezeMarkerIndexBeforeTime(t + 0.001);
    }
    // Segment target is the next genuine STOP (yellow/green with no red in front).
    // A freeze with red in front is the loop partner; reds between trigger the GIF loop.
    var nextIdx = findFirstStopMarkerIndexAfterTime(t);
    currentFreezeFrameIdx = fromIdx;
    pausedAtFreezeMarkerIdx = -1;
    syncLegacyYellowMarkerAliases();

    if (nextIdx < 0 || nextIdx >= freezeMarkers.length) {
        var loopEvIdx = -1;
        for (var lei = 0; lei < playbackEvents.length; lei++) {
            var loopEv = playbackEvents[lei];
            if (!loopEv || loopEv.kind !== "loop") continue;
            if (Number(loopEv.crossAt) > Number(t) + 1e-4) {
                loopEvIdx = lei;
                break;
            }
        }
        if (loopEvIdx >= 0) {
            segmentTargetFreezeIdx = -1;
            nextFreezeFrameIdx = -1;
            activeRedLoopEventIdx = -1;
            activeRedLoopReturnTime = null;
            activeRedLoopPreviousFreezeIdx = -1;
            guidedTargetEventIdx = loopEvIdx;
            setGuidedPlaybackState("playing_to_next_freeze", reason || "play_into_trailing_red_loop");
            logPlayerMarkerDebug({
                event: "play_segment_into_trailing_red_loop",
                reason: reason || null,
                currentFreezeFrameIndex: currentFreezeFrameIdx,
                guidedTargetEventIndex: guidedTargetEventIdx,
                clickAction: "play_current_freeze_to_red_loop",
            });
            syncLegacyYellowMarkerAliases();
            return;
        }
        segmentTargetFreezeIdx = -1;
        nextFreezeFrameIdx = -1;
        guidedTargetEventIdx = -1;
        activeRedLoopEventIdx = -1;
        activeRedLoopReturnTime = null;
        activeRedLoopPreviousFreezeIdx = -1;
        setGuidedPlaybackState("completed", reason || "play_past_last_freeze");
        logPlayerMarkerDebug({
            event: "play_segment_no_next_freeze",
            reason: reason || null,
            currentFreezeFrameIndex: currentFreezeFrameIdx,
        });
        if (typeof videoId !== "undefined" && videoId) {
            try { videoId.pause(); } catch (pastLastErr) { console.log(pastLastErr); }
        }
        return;
    }

    segmentTargetFreezeIdx = nextIdx;
    nextFreezeFrameIdx = nextIdx;
    activeRedLoopEventIdx = -1;
    activeRedLoopReturnTime = null;
    activeRedLoopPreviousFreezeIdx = -1;
    guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(t, nextIdx);
    setGuidedPlaybackState("playing_to_next_freeze", reason || "play_to_next_freeze");
    var targetMk = freezeMarkers[nextIdx];
    logPlayerMarkerDebug({
        event: "play_segment_start",
        reason: reason || null,
        currentFreezeFrameIndex: currentFreezeFrameIdx,
        nextFreezeFrameIndex: nextFreezeFrameIdx,
        segmentTargetFreezeIndex: segmentTargetFreezeIdx,
        markerType: targetMk ? targetMk.markerType : null,
        markerSemantics: "freeze",
        chosenStopPoint: targetMk ? Math.round(Number(targetMk.crossAt) * 1000) / 1000 : null,
        guidedTargetEventIndex: guidedTargetEventIdx,
        clickAction: "play_current_freeze_to_next_freeze",
    });
    syncLegacyYellowMarkerAliases();
}

/**
 * Sequence Back is leaving. A forward click already owns its destination, so Back
 * steps from that destination. Otherwise the playhead's sequence is current.
 */
function sequenceIndexForBack(video) {
    var req = acceptedForwardRequest;
    var t = video ? ownershipTimeForClick(video) : NaN;
    var atPlayhead = sequenceIndexForTime(t);
    if (req && req.sequenceIndex >= 0 && sequenceAtIndex(req.sequenceIndex)) {
        if (atPlayhead < 0 || req.sequenceIndex >= atPlayhead) return req.sequenceIndex;
    }
    if (atPlayhead >= 0) return atPlayhead;
    if (currentSequenceIndex >= 0) return currentSequenceIndex;
    return -1;
}

/**
 * Where a red-backed sequence starts playing on Back.
 * The point stays on this sequence and still has the red ahead, so the
 * existing loop entry can take over. The loop-return frame is that start
 * when it sits between the landing and the red.
 */
function backPlayheadForRedSequence(seq) {
    var landing = Number(seq.landing);
    var ret = Number(seq.loopReturn);
    var red = Number(seq.redStart);
    var start = isFinite(landing) ? landing : (isFinite(ret) ? ret : 0);
    if (isFinite(ret) && isFinite(red) && ret + 0.02 < red &&
        (!isFinite(landing) || ret + 1e-3 >= landing)) {
        start = ret;
    }
    if (isFinite(landing) && start + 1e-3 < landing) start = landing;
    if (isFinite(red) && start + 1e-3 >= red) {
        var beforeRed = red - 0.05;
        if (!isFinite(landing) || beforeRed + 1e-3 >= landing) start = beforeRed;
    }
    return start;
}

/**
 * Previous instructional sequence.
 * A red-backed sequence starts playing so its red loop engages.
 * A standalone freeze shows its paused instructional frame.
 */
function decideBackNavigation(video) {
    var fromIdx = sequenceIndexForBack(video);
    var current = sequenceAtIndex(fromIdx);
    var prev = current ? sequenceAtIndex(current.previousIndex) : null;
    if (!prev) {
        return { action: "back-to-start", sequenceIndex: -1, dest: 0, pause: true, loop: false };
    }
    var redBacked = prev.loopIndex >= 0 && isFinite(Number(prev.redStart));
    if (redBacked) {
        return {
            action: "back-to-loop",
            sequenceIndex: prev.index,
            dest: backPlayheadForRedSequence(prev),
            pause: false,
            loop: true,
        };
    }
    var frame = sequencePresentationTime(prev);
    return {
        action: prev.freezeStop ? "back-to-freeze" : "back-to-frame",
        sequenceIndex: prev.index,
        dest: isFinite(Number(frame)) ? Number(frame) : Number(prev.landing),
        pause: true,
        loop: false,
    };
}

function releasePlaybackOwnership() {
    acceptedForwardRequest = null;
    pendingClickProgression = null;
    activeRedLoopEventIdx = -1;
    activeRedLoopReturnTime = null;
    activeRedLoopPreviousFreezeIdx = -1;
    guidedTargetEventIdx = -1;
    segmentTargetFreezeIdx = -1;
    nextFreezeFrameIdx = -1;
    pausedAtFreezeMarkerIdx = -1;
    resumeFromFreezeMarkerIdx = -1;
}

function executeBackNavigation(decision, reason) {
    if (!decision || typeof videoId === "undefined" || !videoId) return false;
    var serial = ++backNavigationSerial;
    var seq = sequenceAtIndex(decision.sequenceIndex);
    var dest = Number(decision.dest);
    releasePlaybackOwnership();
    logPlayerMarkerDebug({
        event: "back_to_previous_sequence",
        clickBranchTaken: decision.action,
        reason: reason || null,
        sequenceIndex: decision.sequenceIndex,
        markerType: decision.loop ? "red" : (seq && seq.freezeStop ? "freeze" : null),
        markerIndex: seq ? (decision.loop ? seq.loopIndex : seq.freezeIndex) : null,
        chosenResumePoint: isFinite(dest) ? Math.round(dest * 1000) / 1000 : 0,
        clickAction: decision.action,
    });
    if (decision.action === "back-to-start" || !seq) {
        syncVideoSeekWithMarkerState(videoId, 0, reason || "back_to_start");
        try { videoId.pause(); } catch (e) { console.log(e); }
        currentSequenceIndex = -1;
        setGuidedPlaybackState("idle", reason || "back_to_start");
        return true;
    }
    currentSequenceIndex = seq.index;
    rememberSequenceSlide(seq);
    if (decision.loop) {
        try { videoId.pause(); } catch (pauseErr) { console.log(pauseErr); }
        setGuidedPlaybackState("idle", reason || "back_to_red_sequence");
        var started = false;
        function beginPreviousLoop() {
            if (serial !== backNavigationSerial) {
                videoId.removeEventListener("seeked", beginPreviousLoop);
                return;
            }
            var now = Number(videoId.currentTime);
            if (!isFinite(dest) || Math.abs(now - dest) > 0.2) return;
            if (started) return;
            started = true;
            videoId.removeEventListener("seeked", beginPreviousLoop);
            pausedAtFreezeMarkerIdx = -1;
            resumeFromFreezeMarkerIdx = -1;
            activeRedLoopEventIdx = -1;
            activeRedLoopReturnTime = null;
            activeRedLoopPreviousFreezeIdx = -1;
            currentSequenceIndex = seq.index;
            rememberSequenceSlide(seq);
            setGuidedPlaybackState("playing_to_next_freeze", reason || "back_to_red_sequence");
            try { videoId.play(); } catch (playErr) { console.log(playErr); }
        }
        videoId.addEventListener("seeked", beginPreviousLoop);
        if (!isFinite(dest) || Math.abs(Number(videoId.currentTime) - dest) <= 0.03) {
            beginPreviousLoop();
        } else {
            syncVideoSeekWithMarkerState(videoId, dest, reason || "back_to_red_sequence");
            if (!videoId.seeking && Math.abs(Number(videoId.currentTime) - dest) <= 0.03) {
                beginPreviousLoop();
            }
        }
        return true;
    }
    if (seq.freezeStop && seq.freezeIndex >= 0) {
        if (isFinite(dest)) syncVideoSeekWithMarkerState(videoId, dest, reason || "back_to_freeze");
        commitSequencePause(seq, reason || "back_to_freeze");
        return true;
    }
    if (isFinite(dest)) syncVideoSeekWithMarkerState(videoId, dest, reason || "back_to_frame");
    try { videoId.pause(); } catch (framePauseErr) { console.log(framePauseErr); }
    pausedAtFreezeMarkerIdx = -1;
    setGuidedPlaybackState("idle", reason || "back_to_frame");
    return true;
}

/**
 * Back leaves the current instructional sequence for the previous one.
 * The sequence list decides the destination. Freeze-marker search does not.
 */
function goBackToPreviousFreezeAndPlay(reason) {
    if (!CONTINUOUS_VIDEO_PLAYBACK || typeof videoId === "undefined" || !videoId) {
        backSlide();
        return;
    }
    if (!instructionalSequences.length) {
        backSlide();
        return;
    }
    executeBackNavigation(decideBackNavigation(videoId), reason);
}

function beginPlayToNextEvent(reason) {
    beginPlayToNextFreezeFrame(reason);
}

/** @deprecated — use beginPlayToNextEvent */
function beginPlayToNextMarker(reason) {
    beginPlayToNextEvent(reason);
}

function nearestPlaybackEventInfoAtTime(t) {
    if (!Array.isArray(playbackEvents) || playbackEvents.length === 0 || !isFinite(Number(t))) return null;
    var bestIdx = -1;
    var bestDist = Infinity;
    for (var i = 0; i < playbackEvents.length; i++) {
        var ev = playbackEvents[i];
        var d = Math.abs(Number(ev.crossAt) - Number(t));
        if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
        }
    }
    if (bestIdx < 0) return null;
    var best = playbackEvents[bestIdx];
    return {
        eventIndex: best.eventIndex,
        semantics: best.kind,
        markerType: best.marker && best.marker.markerType ? best.marker.markerType : null,
        markerIndex: best.kind === "freeze" ? best.freezeMarkerIndex : (best.kind === "loop" ? best.loopMarkerIndex : null),
        crossAt: isFinite(Number(best.crossAt)) ? Math.round(Number(best.crossAt) * 1000) / 1000 : null,
        deltaSec: isFinite(Number(bestDist)) ? Math.round(Number(bestDist) * 1000) / 1000 : null,
    };
}

function resolvePostFreezeStopTime(marker, markerIndex, logReason) {
    if (!marker) return null;
    var base = seekJustPastMarkerCard(marker);
    if (!isFinite(Number(base))) base = Number(marker.end) + COLOR_CARD_RANGE_SKIP_EPS_SEC;
    if (marker.markerType === "green") {
        if (marker.resumeTime != null && isFinite(Number(marker.resumeTime)) &&
            Number(marker.resumeTime) >= marker.end) {
            base = Number(marker.resumeTime) + COLOR_CARD_RANGE_SKIP_EPS_SEC;
        }
        if (marker.contentStart != null && isFinite(Number(marker.contentStart)) &&
            Number(marker.contentStart) > base) {
            base = Number(marker.contentStart);
        }
    } else if (marker.contentStart != null && isFinite(Number(marker.contentStart)) &&
        Number(marker.contentStart) > marker.end) {
        base = Number(marker.contentStart);
    }
    var resolved = base;
    if (marker.markerType === "green") {
        resolved = ensureSeekPastNonStopColorCards(base);
        var pastGreenSpan = seekJustPastMarkerCard(marker);
        if (isFinite(Number(pastGreenSpan)) && resolved < pastGreenSpan) resolved = pastGreenSpan;
    } else if (marker.markerType === "yellow" && isStopFreezeMarker(marker)) {
        // Don't land inside a green that was stacked on this yellow stop.
        for (var gi = 0; gi < freezeMarkers.length; gi++) {
            var gmk = freezeMarkers[gi];
            if (!gmk || gmk.markerType !== "green") continue;
            if (Number(gmk.start) <= Number(marker.end) + 0.25 &&
                Number(gmk.end) > Number(marker.start) - 0.25) {
                var pastGreen = Number(gmk.end) + COLOR_CARD_RANGE_SKIP_EPS_SEC;
                if (pastGreen > resolved) resolved = pastGreen;
            }
        }
    }
    var leapfrogAdjusted = Math.abs(resolved - base) > 1e-6;
    // "locate_freeze_at_time" is a pure read-only locator that runs for EVERY freeze marker on
    // EVERY timeupdate (27+ calls/tick) — skip its log so real fire events stay readable.
    if (logReason !== "locate_freeze_at_time") {
        logPlayerMarkerDebug({
            event: "resolved_post_freeze_target",
            reason: logReason || null,
            markerType: marker.markerType,
            markerSemantics: marker.semantics,
            markerIndex: markerIndex,
            isFreeze: true,
            isLoop: false,
            chosenStopPoint: Math.round(Number(marker.crossAt) * 1000) / 1000,
            chosenResumePoint: Math.round(Number(resolved) * 1000) / 1000,
            resolvedPostMarkerContentPoint: Math.round(Number(resolved) * 1000) / 1000,
            leapfrogHelperUsed: leapfrogAdjusted,
            clickAction: guidedPlaybackState === "paused_at_freeze" ? "resume_past_freeze_card" : "n/a",
        });
    }
    tensegrityPlayerDebugLog({
        event: "resolve_post_freeze",
        reason: logReason || null,
        markerIndex: markerIndex,
        markerType: marker.markerType,
        spanStart: Math.round(Number(marker.start) * 1000) / 1000,
        spanEnd: Math.round(Number(marker.end) * 1000) / 1000,
        contentStart: marker.contentStart != null && isFinite(Number(marker.contentStart))
            ? Math.round(Number(marker.contentStart) * 1000) / 1000 : null,
        chosenSeekAfterEndPlusEps: Math.round(base * 1000) / 1000,
        resolvedPostMarkerTarget: Math.round(Number(resolved) * 1000) / 1000,
        resolvedKind: tensegrityClassifyStopTarget(resolved, marker),
        leapfrogAdjusted: leapfrogAdjusted,
    });
    return resolved;
}

/** @deprecated — use resolvePostFreezeStopTime */
function resolvePostYellowStopTime(marker, markerIndex, logReason) {
    return resolvePostFreezeStopTime(marker, markerIndex, logReason);
}

function getLoopReturnTimeForRedMarker(loopMarker) {
    if (!loopMarker) return null;
    var redAt = Number(loopMarker.crossAt);
    if (!isFinite(redAt)) redAt = Number(loopMarker.start);
    var prevIdx = loopMarker.previousFreezeMarkerIndex;
    var ret = NaN;
    if (prevIdx >= 0 && prevIdx < freezeMarkers.length) {
        var anchor = freezeMarkers[prevIdx];
        ret = seekJustPastMarkerCard(anchor);
        if (anchor && anchor.contentStart != null && isFinite(Number(anchor.contentStart)) &&
            Number(anchor.contentStart) > Number(anchor.end) &&
            Number(anchor.contentStart) < redAt - 1e-4) {
            ret = Number(anchor.contentStart);
        }
    }
    if (!isFinite(Number(ret))) ret = 0;
    // The GIF must restart BEFORE the red. If the partner card sits on the red,
    // fall back to the previous real freeze so we loop the content, not a one-frame skip.
    if (!isFinite(redAt) || Number(ret) >= redAt - 0.05) {
        var stopIdx = findPreviousStopMarkerIndexBeforeTime(isFinite(redAt) ? redAt : 0);
        if (stopIdx >= 0 && stopIdx < freezeMarkers.length) {
            ret = seekJustPastMarkerCard(freezeMarkers[stopIdx]);
        }
    }
    if (isFinite(redAt) && Number(ret) >= redAt - 0.05) {
        ret = Math.max(0, redAt - 0.12);
    }
    return Number(ret);
}

/** Instructional landing of a red-backed sequence. Earlier than the loop-return seek. */
function instructionalSequenceStart(loopIdx) {
    if (!loopMarkers || loopIdx < 0 || loopIdx >= loopMarkers.length) return NaN;
    var loopMk = loopMarkers[loopIdx];
    if (!loopMk) return NaN;
    var prevIdx = loopMk.previousFreezeMarkerIndex;
    if (!(prevIdx >= 0 && prevIdx < freezeMarkers.length)) return NaN;
    var anchor = freezeMarkers[prevIdx];
    if (!anchor || !anchor.insideRedLoop) return NaN;
    var anchorEnd = Number(anchor.end);
    var redAt = Number(loopMk.start);
    var redEnd = Number(loopMk.end);
    if (!isFinite(redEnd)) redEnd = redAt;
    if (!isFinite(anchorEnd) || !isFinite(redEnd) || !(redEnd > anchorEnd)) return NaN;
    var seqStart = anchorEnd;
    var contentStart = Number(anchor.contentStart);
    if (isFinite(contentStart) && contentStart >= anchorEnd - 1e-3 && isFinite(redAt) && contentStart < redAt) {
        seqStart = Math.min(seqStart, contentStart);
    }
    if (menuGreenSeekByMenuId) {
        for (var menuId in menuGreenSeekByMenuId) {
            if (!Object.prototype.hasOwnProperty.call(menuGreenSeekByMenuId, menuId)) continue;
            var seek = Number(menuGreenSeekByMenuId[menuId]);
            if (isFinite(seek) && Math.abs(seek - anchorEnd) <= 0.05) seqStart = Math.min(seqStart, seek);
        }
    }
    return seqStart;
}

/**
 * Loop index whose instructional sequence is on screen at t.
 * The span starts at the anchor freeze's content frame, which is also the
 * chapter landing. That landing is earlier than the loop-return seek.
 * It ends at the red. A later continuation is already past this sequence.
 */
function findLoopSequenceIndexForInstructionalTime(t) {
    var n = Number(t);
    if (!isFinite(n) || !loopMarkers || loopMarkers.length === 0) return -1;
    var found = -1;
    for (var i = 0; i < loopMarkers.length; i++) {
        var loopMk = loopMarkers[i];
        if (!loopMk) continue;
        var seqStart = instructionalSequenceStart(i);
        var redEnd = Number(loopMk.end);
        if (!isFinite(redEnd)) redEnd = Number(loopMk.start);
        if (!isFinite(seqStart) || !isFinite(redEnd)) continue;
        if (n + 1e-3 >= seqStart && n < redEnd + 1e-3) found = i;
    }
    return found;
}

/** First red-backed sequence whose instructional frame is still ahead of t. */
function nextUnseenInstructionalSequence(t) {
    var n = Number(t);
    if (!isFinite(n) || !loopMarkers) return -1;
    for (var i = 0; i < loopMarkers.length; i++) {
        var seqStart = instructionalSequenceStart(i);
        if (isFinite(seqStart) && n + 1e-3 < seqStart) return i;
    }
    return -1;
}

/**
 * Time used to decide which sequence a click belongs to.
 * A presented frame just ahead of currentTime is the frame the student sees.
 * A presented time far from currentTime is stale, so currentTime wins.
 */
function ownershipTimeForClick(video) {
    var t = Number(video.currentTime);
    var presented = (typeof cardMask !== "undefined" && Number.isFinite(cardMask.presentedMediaTime))
        ? Number(cardMask.presentedMediaTime) : NaN;
    if (!isFinite(t)) return presented;
    if (!isFinite(presented)) return t;
    if (presented + 1e-3 >= t && presented - t <= 0.25) return presented;
    if (!video.seeking && Math.abs(presented - t) <= 0.25) return Math.max(t, presented);
    return t;
}

function resumeSeekWouldGoBackward(resumeAt, fromTime) {
    return isFinite(Number(resumeAt)) && isFinite(Number(fromTime)) &&
        Number(fromTime) > Number(resumeAt) + 0.05;
}

/**
 * True only while a forward click seek has not reached its destination yet.
 * Once the playhead is at that destination, the next click is a new step.
 * A seek that jumps backward is no longer this click, so it must not swallow the next one.
 */
function clickProgressionInFlight(video) {
    if (!pendingClickProgression || !isFinite(Number(pendingClickProgression.dest))) return false;
    var dest = Number(pendingClickProgression.dest);
    var now = video ? Number(video.currentTime) : NaN;
    var from = Number(pendingClickProgression.from);
    if (!video || !isFinite(now)) {
        pendingClickProgression = null;
        return false;
    }
    if (now + 0.05 >= dest) {
        pendingClickProgression = null;
        return false;
    }
    if (!video.seeking || (isFinite(from) && now + 0.05 < from)) {
        pendingClickProgression = null;
        return false;
    }
    return true;
}

function noteClickProgression(dest, reason) {
    if (!isFinite(Number(dest))) {
        pendingClickProgression = null;
        return;
    }
    var from = (typeof videoId !== "undefined" && videoId && isFinite(Number(videoId.currentTime)))
        ? Number(videoId.currentTime) : NaN;
    pendingClickProgression = { dest: Number(dest), reason: reason || null, from: from };
    if (typeof videoId !== "undefined" && videoId && !videoId.__clickProgressionBound) {
        videoId.__clickProgressionBound = true;
        videoId.addEventListener("seeked", function () {
            if (pendingClickProgression && !this.seeking) {
                var arrived = Number(this.currentTime);
                var wanted = Number(pendingClickProgression.dest);
                if (isFinite(arrived) && isFinite(wanted) && arrived + 0.05 >= wanted) {
                    pendingClickProgression = null;
                }
            }
            settleForwardRequest(this);
        });
    }
}

/** Paused on a real stop's own frame, so resume may play forward from that stop. */
function clickIsOnStandaloneStop(video, time) {
    if (!video || !video.paused) return false;
    var n = Number(time);
    if (!isFinite(n)) return false;
    var idx = pausedAtFreezeMarkerIdx;
    if (!(idx >= 0 && idx < freezeMarkers.length) || !isStopFreezeMarker(freezeMarkers[idx])) {
        idx = findPreviousStopMarkerIndexBeforeTime(n + 0.001);
    }
    if (!(idx >= 0 && idx < freezeMarkers.length) || !isStopFreezeMarker(freezeMarkers[idx])) return false;
    var mk = freezeMarkers[idx];
    var start = Number(mk.start);
    var end = Number(mk.end);
    if (!isFinite(start) || !isFinite(end)) return false;
    var resume = end + COLOR_CARD_RANGE_SKIP_EPS_SEC;
    return n + 1e-3 >= start && n <= resume + 0.25;
}

/**
 * One sequence list joins each playable chapter row to its freeze card and,
 * when a red sits inside that chapter, to that red. Playback decisions read
 * this list. They do not choose among the old segment, event, and pause cursors.
 */
function rebuildInstructionalSequences() {
    var rows = [];
    if (Array.isArray(srcArray)) {
        for (var i = 0; i < srcArray.length; i++) {
            var seg = srcArray[i];
            if (!isPlayableContentSegment(seg) || isOpeningUIRow(seg)) continue;
            var landing = segmentContentSeekTime(seg);
            var contentEnd = segmentContentEndTime(seg);
            if (!isFinite(Number(landing))) continue;
            var landingNum = Number(landing);
            if (rowIsRedLoopSegment(landingNum)) continue;
            rows.push({
                slideIndex: i,
                landing: landingNum,
                contentEnd: isFinite(Number(contentEnd)) ? Number(contentEnd) : null,
                title: seg.menuLink || seg.title || seg.name || "",
            });
        }
    }
    if (!rows.length) {
        for (var fi = 0; fi < freezeMarkers.length; fi++) {
            var bare = freezeMarkers[fi];
            var bareLanding = isFinite(Number(bare.contentStart)) ? Number(bare.contentStart) : Number(bare.end);
            if (!isFinite(bareLanding)) continue;
            rows.push({ slideIndex: -1, landing: bareLanding, contentEnd: null, title: bare.markerType || "" });
        }
    }
    rows.sort(function (a, b) { return a.landing - b.landing; });
    var unique = [];
    for (var u = 0; u < rows.length; u++) {
        var prevRow = unique.length ? unique[unique.length - 1] : null;
        if (prevRow && Math.abs(prevRow.landing - rows[u].landing) <= 0.08) {
            if (!prevRow.title && rows[u].title) prevRow.title = rows[u].title;
            if (prevRow.slideIndex < 0 && rows[u].slideIndex >= 0) prevRow.slideIndex = rows[u].slideIndex;
            if (rows[u].contentEnd != null) prevRow.contentEnd = rows[u].contentEnd;
            continue;
        }
        unique.push(rows[u]);
    }
    var built = [];
    for (var s = 0; s < unique.length; s++) {
        var row = unique[s];
        var nextLanding = (s + 1 < unique.length) ? unique[s + 1].landing : null;
        var contentEnd = row.contentEnd;
        if (nextLanding != null && (contentEnd == null || contentEnd > nextLanding)) contentEnd = nextLanding;
        var freezeIdx = freezeIndexNearestLanding(row.landing);
        var freeze = freezeIdx >= 0 ? freezeMarkers[freezeIdx] : null;
        var loopIdx = loopIndexForSequence(freezeIdx, row.landing, contentEnd != null ? contentEnd : nextLanding);
        var loop = loopIdx >= 0 ? loopMarkers[loopIdx] : null;
        var redStart = loop ? Number(loop.start) : null;
        var redEnd = loop ? Number(loop.end) : null;
        if (loop && !isFinite(redEnd)) redEnd = redStart;
        var postRed = null;
        var loopReturn = null;
        if (loop && isFinite(redEnd)) {
            postRed = redEnd + COLOR_CARD_RANGE_SKIP_EPS_SEC;
            if (nextLanding != null && postRed > nextLanding) postRed = nextLanding;
            loopReturn = getLoopReturnTimeForRedMarker(loop);
        }
        var freezeStop = !!(freeze && isStopFreezeMarker(freeze));
        var stopFrame = null;
        var resumeTime = null;
        if (freezeStop) {
            stopFrame = resolvePostFreezeStopTime(freeze, freezeIdx, "sequence_model");
            resumeTime = isFinite(Number(stopFrame)) ? Number(stopFrame) : seekJustPastMarkerCard(freeze);
        }
        var menuIds = [];
        if (menuGreenSeekByMenuId) {
            for (var menuId in menuGreenSeekByMenuId) {
                if (!Object.prototype.hasOwnProperty.call(menuGreenSeekByMenuId, menuId)) continue;
                var seek = Number(menuGreenSeekByMenuId[menuId]);
                if (isFinite(seek) && Math.abs(seek - row.landing) <= 0.08) menuIds.push(menuId);
            }
        }
        built.push({
            index: s,
            previousIndex: s > 0 ? s - 1 : -1,
            nextIndex: s + 1 < unique.length ? s + 1 : -1,
            landing: row.landing,
            contentStart: row.landing,
            contentEnd: contentEnd,
            slideIndex: row.slideIndex,
            title: row.title || "",
            freezeIndex: freezeIdx,
            freezeStop: freezeStop,
            cardStart: freeze ? Number(freeze.start) : null,
            cardEnd: freeze ? Number(freeze.end) : null,
            stopFrame: isFinite(Number(stopFrame)) ? Number(stopFrame) : null,
            resumeTime: isFinite(Number(resumeTime)) ? Number(resumeTime) : null,
            loopIndex: loopIdx,
            loopReturn: isFinite(Number(loopReturn)) ? Number(loopReturn) : null,
            postRed: isFinite(Number(postRed)) ? Number(postRed) : null,
            redStart: isFinite(Number(redStart)) ? Number(redStart) : null,
            redEnd: isFinite(Number(redEnd)) ? Number(redEnd) : null,
            menuIds: menuIds,
        });
    }
    instructionalSequences = built;
    currentSequenceIndex = -1;
    acceptedForwardRequest = null;
    if (typeof window !== "undefined") window.__instructionalSequences = instructionalSequences;
    logPlayerMarkerDebug({
        event: "instructional_sequences_built",
        count: instructionalSequences.length,
    });
}

/** A red-loop timeline row is the red card itself, not a separate lesson. */
function rowIsRedLoopSegment(landing) {
    var target = Number(landing);
    if (!isFinite(target)) return false;
    var nearRed = false;
    var nearFreeze = false;
    for (var i = 0; i < loopMarkers.length; i++) {
        if (Math.abs(Number(loopMarkers[i].start) - target) <= 0.12) nearRed = true;
    }
    for (var f = 0; f < freezeMarkers.length; f++) {
        var mk = freezeMarkers[f];
        if (!mk) continue;
        if (isFinite(Number(mk.end)) && Math.abs(Number(mk.end) - target) <= 0.12) nearFreeze = true;
        if (isFinite(Number(mk.contentStart)) && Math.abs(Number(mk.contentStart) - target) <= 0.12) nearFreeze = true;
    }
    return nearRed && !nearFreeze;
}

function freezeIndexNearestLanding(landing) {
    var best = -1;
    var bestDist = 0.35;
    var target = Number(landing);
    if (!isFinite(target)) return -1;
    for (var i = 0; i < freezeMarkers.length; i++) {
        var mk = freezeMarkers[i];
        if (!mk) continue;
        var dist = Infinity;
        if (isFinite(Number(mk.end))) dist = Math.min(dist, Math.abs(Number(mk.end) - target));
        if (isFinite(Number(mk.contentStart))) dist = Math.min(dist, Math.abs(Number(mk.contentStart) - target));
        if (dist < bestDist) {
            bestDist = dist;
            best = i;
        }
    }
    return best;
}

function loopIndexForSequence(freezeIdx, landing, contentEnd) {
    var matched = -1;
    for (var i = 0; i < loopMarkers.length; i++) {
        var loop = loopMarkers[i];
        if (!loop) continue;
        if (freezeIdx >= 0 && loop.previousFreezeMarkerIndex === freezeIdx) return i;
        var redAt = Number(loop.start);
        if (!isFinite(redAt) || redAt + 1e-3 < Number(landing)) continue;
        if (contentEnd != null && isFinite(Number(contentEnd)) && redAt >= Number(contentEnd) + 0.05) continue;
        if (matched < 0) matched = i;
    }
    return matched;
}

function sequenceIndexForTime(t) {
    var n = Number(t);
    if (!isFinite(n) || !instructionalSequences.length) return -1;
    var best = -1;
    for (var i = 0; i < instructionalSequences.length; i++) {
        if (instructionalSequences[i].landing <= n + 1e-3) best = i;
        else break;
    }
    return best;
}

function sequenceAtIndex(idx) {
    if (idx < 0 || idx >= instructionalSequences.length) return null;
    return instructionalSequences[idx];
}

function timeIsInSequenceCard(seq, t) {
    if (!seq || !isFinite(Number(seq.cardStart)) || !isFinite(Number(seq.landing))) return false;
    return Number(t) >= Number(seq.cardStart) - 0.05 && Number(t) < Number(seq.landing) + 1e-3;
}

function rememberSequenceSlide(seq) {
    if (!seq || seq.slideIndex < 0) return;
    if (currentSlide === seq.slideIndex) return;
    currentSlide = seq.slideIndex;
    try { syncMenuSideButton(); } catch (sideErr) { /* side buttons are optional */ }
}

function settleForwardRequest(video) {
    if (!video || !instructionalSequences.length) return;
    var now = Number(video.currentTime);
    if (!isFinite(now)) return;
    currentSequenceIndex = sequenceIndexForTime(now);
    rememberSequenceSlide(sequenceAtIndex(currentSequenceIndex));
    var req = acceptedForwardRequest;
    if (!req || req.dest == null || !isFinite(Number(req.dest))) return;
    var seekTarget = isFinite(Number(req.seekTarget)) ? Number(req.seekTarget) : null;
    // A loop-return seek that was already in flight can finish after the click and
    // put the playhead back on the sequence being exited. The accepted request wins.
    if (req.blockLoopIndex >= 0 && seekTarget != null && now + 0.2 < seekTarget) {
        video.currentTime = seekTarget;
        return;
    }
    if (now + 0.05 < Number(req.dest)) {
        if (video.paused && !video.seeking && guidedPlaybackState === "playing_to_next_freeze") {
            try { video.play(); } catch (resumeErr) { console.log(resumeErr); }
        }
        return;
    }
    if (req.pause) {
        commitSequencePause(sequenceAtIndex(req.sequenceIndex), req.action || "sequence_arrived");
        return;
    }
    acceptedForwardRequest = null;
    pendingClickProgression = null;
    if (video.paused && !video.seeking) {
        setGuidedPlaybackState("playing_to_next_freeze", "sequence_presented");
        try { video.play(); } catch (resumeErr) { console.log(resumeErr); }
    }
}

function forwardRequestBlocksLoop(loopIdx, t) {
    var req = acceptedForwardRequest;
    if (!req) return false;
    if (req.blockLoopIndex >= 0 && req.blockLoopIndex === loopIdx) return true;
    if (req.dest != null && isFinite(Number(req.dest)) && Number(t) + 0.05 < Number(req.dest)) return true;
    return false;
}

function approachSequenceDecision(seq, t) {
    if (!seq) return { action: "play-on", sequenceIndex: -1, dest: null, seek: false, pause: false, blockLoopIndex: -1, freezeIndex: -1 };
    var near = timeIsInSequenceCard(seq, t) || Number(t) + 0.4 >= seq.landing;
    if (seq.freezeStop) {
        var frame = isFinite(Number(seq.stopFrame)) ? Number(seq.stopFrame) : seq.landing;
        return {
            action: near ? "present-stop" : "play-to-stop",
            sequenceIndex: seq.index,
            dest: frame,
            seek: !!near,
            pause: true,
            blockLoopIndex: -1,
            freezeIndex: seq.freezeIndex,
        };
    }
    return {
        action: near ? "present" : "play-to-landing",
        sequenceIndex: seq.index,
        dest: seq.landing,
        seek: true,
        pause: false,
        blockLoopIndex: -1,
        freezeIndex: -1,
    };
}

function sequencePresentationTime(seq) {
    if (!seq) return null;
    if (seq.freezeStop && isFinite(Number(seq.stopFrame))) return Number(seq.stopFrame);
    if (isFinite(Number(seq.landing))) return Number(seq.landing);
    return null;
}

/**
 * One click leaves the current sequence for the next one.
 * Breaking a red is the media step that stops the rewind. The request still
 * owns the next sequence's presentation until that sequence is on screen.
 * The animation after the red plays on the way there.
 */
function decideForwardClick(video) {
    if (!video || !instructionalSequences.length) return null;
    var time = ownershipTimeForClick(video);
    var paused = !!video.paused;
    var idx = sequenceIndexForTime(time);
    if (idx < 0) return approachSequenceDecision(instructionalSequences[0], time);
    var seq = instructionalSequences[idx];
    if (time + 0.05 < seq.landing) return approachSequenceDecision(seq, time);
    var next = sequenceAtIndex(seq.nextIndex);
    if (!next) {
        return { action: "play-on", sequenceIndex: idx, dest: null, seekTarget: null, seek: false, pause: false, blockLoopIndex: seq.loopIndex >= 0 ? seq.loopIndex : -1, freezeIndex: -1 };
    }
    var arrival = sequencePresentationTime(next);
    if (seq.loopIndex >= 0 && isFinite(Number(arrival))) {
        var postRed = Number(seq.postRed);
        var breakAtPostRed = isFinite(postRed) && time < postRed - 0.02 && postRed + 0.02 < arrival;
        return {
            action: breakAtPostRed ? "advance-from-red" : "advance-to-next",
            sequenceIndex: next.index,
            dest: arrival,
            seekTarget: breakAtPostRed ? postRed : arrival,
            seek: true,
            pause: !!next.freezeStop,
            blockLoopIndex: seq.loopIndex,
            freezeIndex: next.freezeStop ? next.freezeIndex : -1,
        };
    }
    if (seq.freezeStop && paused && isFinite(Number(seq.stopFrame)) && time <= Number(seq.stopFrame) + 0.35) {
        var resumeAt = isFinite(Number(seq.resumeTime)) ? Number(seq.resumeTime) : Number(seq.stopFrame);
        var seekResume = resumeAt > time + 0.02;
        return {
            action: "advance-to-next",
            sequenceIndex: next.index,
            dest: arrival,
            seekTarget: seekResume ? resumeAt : null,
            seek: seekResume,
            pause: !!next.freezeStop,
            blockLoopIndex: -1,
            freezeIndex: next.freezeStop ? next.freezeIndex : -1,
        };
    }
    return {
        action: "advance-to-next",
        sequenceIndex: next.index,
        dest: arrival,
        seekTarget: arrival,
        seek: true,
        pause: !!next.freezeStop,
        blockLoopIndex: -1,
        freezeIndex: next.freezeStop ? next.freezeIndex : -1,
    };
}

function commitSequencePause(seq, reason) {
    if (!videoId) return;
    acceptedForwardRequest = null;
    pendingClickProgression = null;
    if (seq && seq.freezeStop && seq.freezeIndex >= 0 && seq.freezeIndex < freezeMarkers.length) {
        var mk = freezeMarkers[seq.freezeIndex];
        var at = Number(videoId.currentTime);
        applyFreezeMarkerStopAtCrossing(videoId, mk, seq.freezeIndex, at, at, reason || "sequence_pause");
        currentSequenceIndex = seq.index;
        rememberSequenceSlide(seq);
        return;
    }
    try { videoId.pause(); } catch (pauseErr) { console.log(pauseErr); }
    pausedAtFreezeMarkerIdx = -1;
    setGuidedPlaybackState("idle", reason || "sequence_pause");
    if (seq) {
        currentSequenceIndex = seq.index;
        rememberSequenceSlide(seq);
    }
}

/**
 * Carry out a decision. Seeking is separate from the decision, and a seek
 * that leaves a red stops at the post-red frame so the following animation plays.
 */
function executeForwardRequest(req, reason) {
    if (!req || typeof videoId === "undefined" || !videoId) return false;
    backNavigationSerial++;
    var seq = sequenceAtIndex(req.sequenceIndex);
    acceptedForwardRequest = {
        action: req.action,
        sequenceIndex: req.sequenceIndex,
        dest: isFinite(Number(req.dest)) ? Number(req.dest) : null,
        seekTarget: isFinite(Number(req.seekTarget)) ? Number(req.seekTarget) : null,
        seek: !!req.seek,
        pause: !!req.pause,
        blockLoopIndex: req.blockLoopIndex >= 0 ? req.blockLoopIndex : -1,
        freezeIndex: req.freezeIndex >= 0 ? req.freezeIndex : -1,
        reason: reason || req.action,
    };
    activeRedLoopEventIdx = -1;
    activeRedLoopReturnTime = null;
    activeRedLoopPreviousFreezeIdx = -1;
    guidedTargetEventIdx = -1;
    segmentTargetFreezeIdx = -1;
    nextFreezeFrameIdx = -1;
    if (req.action !== "resume-stop") {
        pausedAtFreezeMarkerIdx = -1;
        resumeFromFreezeMarkerIdx = -1;
    }
    var fromTime = Number(videoId.currentTime);
    var now = fromTime;
    var dest = acceptedForwardRequest.dest;
    var seekTarget = isFinite(Number(req.seekTarget)) ? Number(req.seekTarget) : dest;
    if (req.seek && isFinite(seekTarget) && seekTarget > now + 0.02) {
        noteClickProgression(seekTarget, req.action);
        syncVideoSeekWithMarkerState(videoId, seekTarget, reason || req.action);
        now = Number(videoId.currentTime);
    }
    var shown = sequenceAtIndex(sequenceIndexForTime(now));
    if (shown) currentSequenceIndex = shown.index;
    rememberSequenceSlide(shown || seq);
    logPlayerMarkerDebug({
        event: "sequence_forward",
        clickBranchTaken: req.action,
        reason: reason || null,
        sequenceIndex: req.sequenceIndex,
        markerIndex: seq && seq.loopIndex >= 0 ? seq.loopIndex : (seq ? seq.freezeIndex : null),
        markerType: seq && seq.loopIndex >= 0 ? "red" : (seq && seq.freezeStop ? "freeze" : null),
        chosenResumePoint: isFinite(dest) ? Math.round(dest * 1000) / 1000 : null,
        clickAction: req.action,
    });
    if (typeof window !== "undefined" && window.__biomeClickLogNote) {
        try { window.__biomeClickLogNote(req, Number(videoId.currentTime), fromTime); } catch (logErr) { /* recorder is optional */ }
    }
    if (req.pause && isFinite(dest) && now + 0.05 >= dest) {
        commitSequencePause(seq, reason || req.action);
        return true;
    }
    if (req.action === "resume-stop" && req.freezeIndex >= 0) {
        noteResumeFromFreeze(req.freezeIndex);
        pausedAtFreezeMarkerIdx = -1;
    }
    setGuidedPlaybackState("playing_to_next_freeze", reason || req.action);
    try { videoId.play(); } catch (playErr) { console.log(playErr); }
    return true;
}

function adoptInstructionalSequenceAt(t, pause) {
    backNavigationSerial++;
    var idx = sequenceIndexForTime(t);
    var seq = sequenceAtIndex(idx);
    currentSequenceIndex = idx;
    acceptedForwardRequest = null;
    pendingClickProgression = null;
    activeRedLoopEventIdx = -1;
    activeRedLoopReturnTime = null;
    activeRedLoopPreviousFreezeIdx = -1;
    guidedTargetEventIdx = -1;
    segmentTargetFreezeIdx = -1;
    nextFreezeFrameIdx = -1;
    rememberSequenceSlide(seq);
    if (pause && seq && seq.freezeStop && seq.freezeIndex >= 0) {
        pausedAtFreezeMarkerIdx = seq.freezeIndex;
        currentFreezeFrameIdx = seq.freezeIndex;
        setGuidedPlaybackState("paused_at_freeze", "sequence_menu");
    } else {
        pausedAtFreezeMarkerIdx = -1;
        resumeFromFreezeMarkerIdx = -1;
        setGuidedPlaybackState(pause ? "idle" : guidedPlaybackState, "sequence_menu");
    }
}

function clearForwardRequestIfSequenceChanged() {
    var req = acceptedForwardRequest;
    if (!req || req.blockLoopIndex < 0 || req.dest != null) return;
    var seq = sequenceAtIndex(currentSequenceIndex);
    if (!seq || seq.loopIndex !== req.blockLoopIndex) acceptedForwardRequest = null;
}

function instructionalControllerOnTimeupdate(video, prev, t) {
    if (!instructionalSequences.length || !video) return false;
    var now = Number(t);
    if (!isFinite(now)) now = Number(video.currentTime);
    currentSequenceIndex = sequenceIndexForTime(now);
    rememberSequenceSlide(sequenceAtIndex(currentSequenceIndex));
    clearForwardRequestIfSequenceChanged();
    var req = acceptedForwardRequest;
    var live = Number(video.currentTime);
    if (!isFinite(live)) live = now;
    var exitAt = req && isFinite(Number(req.seekTarget)) ? Number(req.seekTarget) : null;
    var stillOnExitedLoop = !!(req && req.blockLoopIndex >= 0 && exitAt != null && live + 0.2 < exitAt);
    if (!stillOnExitedLoop && req && req.dest != null && isFinite(Number(req.dest)) && live + 0.05 >= Number(req.dest)) {
        if (req.pause) {
            commitSequencePause(sequenceAtIndex(req.sequenceIndex), req.action || "sequence_arrived");
            lastPlaybackTimeForMarkerCheck = Number(video.currentTime);
            return true;
        }
        acceptedForwardRequest = null;
        pendingClickProgression = null;
        return true;
    }
    var playingForward = guidedPlaybackState === "playing_to_next_freeze";
    if (!acceptedForwardRequest && guidedPlaybackState === "looping_at_red" && activeRedLoopEventIdx >= 0 &&
        !forwardRequestBlocksLoop(activeRedLoopEventIdx, now)) {
        var loopMkActive = loopMarkers[activeRedLoopEventIdx];
        var redLoopBoundary = loopMkActive ? Number(loopMkActive.crossAt) : NaN;
        var loopReturnAt = Number(activeRedLoopReturnTime);
        if (loopMkActive && isFinite(redLoopBoundary) && isFinite(loopReturnAt) &&
            now >= redLoopBoundary - 1e-4 && Math.abs(now - loopReturnAt) > 0.02) {
            video.currentTime = loopReturnAt;
            lastPlaybackTimeForMarkerCheck = loopReturnAt;
            logPlayerMarkerDebug({
                event: "red_loop_repeat",
                markerType: "red",
                markerSemantics: "loop",
                markerIndex: activeRedLoopEventIdx,
                previousFreezeMarkerIndex: activeRedLoopPreviousFreezeIdx,
                chosenResumePoint: Math.round(loopReturnAt * 1000) / 1000,
                sequenceIndex: currentSequenceIndex,
            });
            return true;
        }
    }
    if (playingForward) {
        var seq = sequenceAtIndex(currentSequenceIndex);
        if (seq && seq.loopIndex >= 0 && isFinite(Number(seq.redStart)) && isFinite(Number(seq.postRed)) &&
            !forwardRequestBlocksLoop(seq.loopIndex, now) &&
            now >= Number(seq.redStart) - 1e-3 && now < Number(seq.postRed) - 1e-3 &&
            guidedPlaybackState !== "looping_at_red") {
            var loopMk = loopMarkers[seq.loopIndex];
            if (loopMk) {
                handleRedLoopMarkerCrossing(video, loopMk, seq.loopIndex, prev, now);
                return true;
            }
        }
        var stopSeq = stopSequenceReached(prev, now);
        if (stopSeq) {
            commitSequencePause(stopSeq, "sequence_stop_reached");
            return true;
        }
    }
    if (guidedPlaybackState === "playing_to_next_freeze") {
        applyColorCardSafetyDuringGuidedPlay(video, now);
    }
    settleForwardRequest(video);
    return true;
}

function stopSequenceReached(prev, t) {
    var prevN = Number(prev);
    var now = Number(t);
    if (!isFinite(now)) return null;
    for (var i = 0; i < instructionalSequences.length; i++) {
        var seq = instructionalSequences[i];
        if (!seq.freezeStop || !isFinite(Number(seq.stopFrame))) continue;
        if (seq.freezeIndex === resumeFromFreezeMarkerIdx) continue;
        var frame = Number(seq.stopFrame);
        var req = acceptedForwardRequest;
        if (req && req.dest != null && isFinite(Number(req.dest)) && Number(req.dest) > frame + 0.08 && !req.pause) {
            continue;
        }
        var crossed = isFinite(prevN) && prevN < frame - 1e-3 && now >= frame - 1e-3;
        var insideCard = isFinite(Number(seq.cardStart)) && now >= Number(seq.cardStart) - 1e-3 && now < frame - 1e-3;
        if (crossed || insideCard) return seq;
    }
    return null;
}

function decideInstructionalClick(video) {
    return decideForwardClick(video);
}

function presentUnseenInstructionalSequence(loopIdx, dest, reason) {
    return executeForwardRequest(decideForwardClick(videoId), reason || "click_present_sequence");
}

function exitLoopSequenceOnClick(loopIdx, reason) {
    return executeForwardRequest(decideForwardClick(videoId), reason || "click_exit_red_sequence");
}

/**
 * Single freeze stop path for autoplay and click/resume (resolve post-marker, seek, pause).
 */
function noteResumeFromFreeze(idx) {
    if (idx >= 0 && idx < freezeMarkers.length) resumeFromFreezeMarkerIdx = idx;
}

function clearResumeFromFreezeAfterLeaving(t) {
    if (resumeFromFreezeMarkerIdx < 0 || !isFinite(Number(t))) return;
    var mk = freezeMarkers[resumeFromFreezeMarkerIdx];
    if (!mk || !isFinite(Number(mk.end))) {
        resumeFromFreezeMarkerIdx = -1;
        return;
    }
    if (Number(t) > Number(mk.end) + COLOR_CARD_RANGE_SKIP_EPS_SEC + 0.05) {
        resumeFromFreezeMarkerIdx = -1;
    }
}

function applyFreezeMarkerStopAtCrossing(videoEl, mk, freezeIdx, prev, t, reason) {
    if (freezeIdx === resumeFromFreezeMarkerIdx) {
        logPlayerMarkerDebug({
            event: "resume_same_stop_ignored",
            reason: reason || null,
            markerIndex: freezeIdx,
            markerType: mk ? mk.markerType : null,
            playbackInterrupted: false,
            playbackRequested: true,
        });
        return;
    }
    resumeFromFreezeMarkerIdx = -1;
    var resolvedStop = resolvePostFreezeStopTime(mk, freezeIdx, reason || "marker_crossing_pause");
    var stopTarget = isFinite(Number(resolvedStop)) ? Number(resolvedStop) : (mk.end + COLOR_CARD_RANGE_SKIP_EPS_SEC);
    videoEl.currentTime = stopTarget;
    try {
        videoEl.pause();
    } catch (pauseErr) { console.log(pauseErr); }
    var pauseConfirmed = videoEl.paused === true;
    pausedAtFreezeMarkerIdx = freezeIdx;
    currentFreezeFrameIdx = freezeIdx;
    nextFreezeFrameIdx = -1;
    segmentTargetFreezeIdx = -1;
    guidedTargetEventIdx = -1;
    setGuidedPlaybackState("paused_at_freeze", "freeze_marker_reached");
    logPlayerMarkerDebug({
        event: "marker_pause_fired",
        reason: reason || null,
        markerType: mk.markerType,
        markerSemantics: "freeze",
        markerIndex: freezeIdx,
        isFreeze: true,
        isLoop: false,
        freezeStopFired: true,
        leapfrogApplied: true,
        chosenStopPoint: Math.round(Number(mk.crossAt) * 1000) / 1000,
        chosenResumeTarget: Math.round(Number(stopTarget) * 1000) / 1000,
        chosenResumePoint: Math.round(Number(stopTarget) * 1000) / 1000,
        resolvedPostMarkerContentPoint: Math.round(Number(stopTarget) * 1000) / 1000,
        leapfrogHelperUsed: true,
        pauseExecuted: pauseConfirmed,
        clickAction: "resume_past_freeze_card",
        previousFreezeMarkerIndex: null,
    });
    tensegrityPlayerDebugLog({
        event: "marker_pause_detail",
        mode: guidedPlaybackState,
        markerIndex: pausedAtFreezeMarkerIdx,
        markerType: mk.markerType,
        spanStart: Math.round(Number(mk.start) * 1000) / 1000,
        spanEnd: Math.round(Number(mk.end) * 1000) / 1000,
        contentStart: mk.contentStart != null && isFinite(Number(mk.contentStart))
            ? Math.round(Number(mk.contentStart) * 1000) / 1000 : null,
        previousTime: Math.round(prev * 1000) / 1000,
        currentTimeBeforePause: Math.round(Number(t) * 1000) / 1000,
        crossedStartCondition: true,
        pauseFired: true,
        actualStopTarget: Math.round(Number(stopTarget) * 1000) / 1000,
        stopTargetKind: tensegrityClassifyStopTarget(stopTarget, mk),
    });
    runTensegrityTimeupdateDiagnostics(videoEl, prev, t, mk, true, true);
    lastPlaybackTimeForMarkerCheck = Number(stopTarget);
    recomputeMarkerRuntimeFromTime(Number(stopTarget), "freeze_stop_committed");
    syncLegacyYellowMarkerAliases();
}

function handleFreezeMarkerCrossing(videoEl, mk, freezeIdx, prev, t) {
    applyFreezeMarkerStopAtCrossing(videoEl, mk, freezeIdx, prev, t, "marker_crossing_pause");
}

function handleRedLoopMarkerCrossing(videoEl, loopMk, loopIdx, prev, t) {
    var returnTime = getLoopReturnTimeForRedMarker(loopMk);
    if (!isFinite(Number(returnTime))) return;
    var pastRed = ensureSeekPastColorCardRanges(loopMk.end + COLOR_CARD_RANGE_SKIP_EPS_SEC);
    activeRedLoopEventIdx = loopIdx;
    activeRedLoopReturnTime = Number(returnTime);
    activeRedLoopPreviousFreezeIdx = loopMk.previousFreezeMarkerIndex;
    videoEl.currentTime = Number(returnTime);
    setGuidedPlaybackState("looping_at_red", "red_loop_entered");
    if (typeof window !== "undefined" && window.__biomeClickLogEvent) {
        try { window.__biomeClickLogEvent("red_loop_entered", loopIdx); } catch (recErr) { /* recorder is optional */ }
    }
    logPlayerMarkerDebug({
        event: "red_loop_entered",
        markerType: "red",
        markerSemantics: "loop",
        markerIndex: loopIdx,
        isFreeze: false,
        isLoop: true,
        chosenStopPoint: Math.round(Number(loopMk.crossAt) * 1000) / 1000,
        chosenResumePoint: Math.round(Number(returnTime) * 1000) / 1000,
        resolvedPostMarkerContentPoint: Math.round(Number(pastRed) * 1000) / 1000,
        leapfrogHelperUsed: true,
        previousFreezeMarkerIndex: loopMk.previousFreezeMarkerIndex,
        clickAction: "break_loop_and_resume_past_red",
    });
    guidedTargetEventIdx = (guidedTargetEventIdx >= 0) ? guidedTargetEventIdx + 1 : nextPlaybackEventIdx;
    nextPlaybackEventIdx = guidedTargetEventIdx;
    lastPlaybackTimeForMarkerCheck = Number(returnTime);
    syncLegacyYellowMarkerAliases();
}

function classifyGuidedEventTrigger(ev, prev, t) {
    if (!ev || !isFinite(Number(t))) return { shouldFire: false, reason: "invalid_event_or_time" };
    var crossAt = Number(ev.crossAt);
    if (!isFinite(crossAt)) return { shouldFire: false, reason: "invalid_cross_at" };
    if (Number(t) < crossAt) return { shouldFire: false, reason: "before_cross_at" };

    var eps = COLOR_CARD_RANGE_SKIP_EPS_SEC;
    var mk = ev.marker || null;
    var mkEnd = mk && isFinite(Number(mk.end)) ? Number(mk.end) : crossAt;
    var prevNum = Number(prev);
    var hasPrev = isFinite(prevNum);
    var crossedByPrev = hasPrev && prevNum < crossAt && Number(t) >= crossAt;
    if (crossedByPrev) return { shouldFire: true, reason: "crossed_by_prev_sample" };

    // If no prior sample or coarse sampling landed us on/near marker zone, still fire.
    if (!hasPrev) return { shouldFire: true, reason: "no_prev_sample_at_or_past_cross_at" };
    if (prevNum <= mkEnd + eps && Number(t) >= crossAt) {
        return { shouldFire: true, reason: "reached_marker_without_clean_prev_cross_sample" };
    }

    // Target is stale (we are already clearly past this marker from prior ticks).
    return { shouldFire: false, reason: "stale_target_already_past_marker" };
}

function breakRedLoopAndResumePastRed(reason) {
    if (instructionalSequences.length && typeof videoId !== "undefined" && videoId) {
        executeForwardRequest(decideForwardClick(videoId), reason || "break_red_loop");
        return;
    }
    if (activeRedLoopEventIdx < 0 || activeRedLoopEventIdx >= loopMarkers.length) {
        try { videoId.play(); } catch (e) { console.log(e); }
        return;
    }
    var loopMk = loopMarkers[activeRedLoopEventIdx];
    var resumeTarget = ensureSeekPastColorCardRanges(loopMk.end + COLOR_CARD_RANGE_SKIP_EPS_SEC);
    var savedSegmentTarget = segmentTargetFreezeIdx;
    activeRedLoopEventIdx = -1;
    activeRedLoopReturnTime = null;
    activeRedLoopPreviousFreezeIdx = -1;
    syncVideoSeekWithMarkerState(videoId, Number(resumeTarget), reason || "break_red_loop");
    if (savedSegmentTarget >= 0 && savedSegmentTarget < freezeMarkers.length) {
        segmentTargetFreezeIdx = savedSegmentTarget;
        nextFreezeFrameIdx = savedSegmentTarget;
        guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(resumeTarget), savedSegmentTarget);
        setGuidedPlaybackState("playing_to_next_freeze", reason || "break_red_loop");
    } else {
        beginPlayToNextFreezeFrame(reason || "break_red_loop");
    }
    logPlayerMarkerDebug({
        event: "red_loop_broken",
        markerType: "red",
        markerSemantics: "loop",
        chosenResumePoint: Math.round(Number(resumeTarget) * 1000) / 1000,
        resolvedPostMarkerContentPoint: Math.round(Number(resumeTarget) * 1000) / 1000,
        leapfrogHelperUsed: true,
        clickAction: "resume_after_loop_break",
    });
    pausedAtFreezeMarkerIdx = -1;
    resumeFromFreezeMarkerIdx = -1;
    try { videoId.play(); } catch (e2) { console.log(e2); }
}

function clickLogRequested() {
    try {
        if (typeof location !== "undefined" && String(location.search || "").indexOf("clicklog=1") !== -1) return true;
        if (typeof localStorage !== "undefined" && localStorage.getItem("biomeClickLog") === "1") return true;
    } catch (e) { /* storage can be blocked */ }
    return false;
}

/**
 * Records physical clicks and the playback events that follow them.
 * Open the lesson with ?clicklog=1. The log stays in sessionStorage.
 */
function installManualClickRecorder() {
    if (!clickLogRequested() || typeof window === "undefined" || window.__biomeClickLogInstalled) return;
    if (typeof videoId === "undefined" || !videoId) return;
    var rows = [];
    try { rows = JSON.parse(sessionStorage.getItem("biomeClickLog") || "[]"); } catch (e) { rows = []; }
    if (!Array.isArray(rows)) rows = [];
    var physical = null;
    window.addEventListener("pointerdown", function (evt) {
        var surface = evt.target && evt.target.closest ? evt.target.closest("#animation, #videoId") : null;
        if (!surface) return;
        var stamp = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
        physical = { trusted: !!(evt && evt.isTrusted), at: stamp };
        setTimeout(function () {
            if (!physical || physical.at !== stamp) return;
            rows.push({
                n: rows.length + 1,
                iso: new Date().toISOString(),
                event: "click",
                trusted: !!physical.trusted,
                absorbed: true,
                before: videoId ? Math.round(Number(videoId.currentTime) * 1000) / 1000 : null,
                sequenceIndex: currentSequenceIndex,
                state: guidedPlaybackState,
                seeking: !!(videoId && videoId.seeking),
                requested: pendingClickProgression ? pendingClickProgression.dest : null,
                actual: videoId ? Math.round(Number(videoId.currentTime) * 1000) / 1000 : null,
            });
            physical = null;
            persist();
        }, 0);
    }, true);
    function persist() {
        try { sessionStorage.setItem("biomeClickLog", JSON.stringify(rows.slice(-80))); } catch (e) { /* quota */ }
        paint();
    }
    function paint() {
        var panel = document.getElementById("biomeClickLogPanel");
        if (!panel) return;
        var last = rows.length ? rows[rows.length - 1] : null;
        panel.textContent = last
            ? ("clicks " + rows.length + "  seq " + last.sequenceIndex + "  " + (last.action || last.event || "") +
                "  req " + last.requested + "  at " + last.actual)
            : "click log ready";
    }
    window.__biomeClickLogNote = function (req, actual, fromTime) {
        var seq = req && req.sequenceIndex >= 0 ? sequenceAtIndex(req.sequenceIndex) : null;
        var fresh = physical && ((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now()) - physical.at < 1000;
        rows.push({
            n: rows.length + 1,
            iso: new Date().toISOString(),
            event: "click",
            trusted: !!(fresh && physical.trusted),
            before: isFinite(Number(fromTime)) ? Math.round(Number(fromTime) * 1000) / 1000 : null,
            shown: (typeof cardMask !== "undefined" && Number.isFinite(cardMask.presentedMediaTime))
                ? Math.round(Number(cardMask.presentedMediaTime) * 1000) / 1000 : null,
            sequenceIndex: req ? req.sequenceIndex : currentSequenceIndex,
            title: seq ? seq.title : "",
            loopIndex: seq ? seq.loopIndex : -1,
            state: guidedPlaybackState,
            seeking: !!(videoId && videoId.seeking),
            action: req ? req.action : null,
            requested: req && isFinite(Number(req.dest)) ? Math.round(Number(req.dest) * 1000) / 1000 : null,
            actual: isFinite(Number(actual)) ? Math.round(Number(actual) * 1000) / 1000 : null,
        });
        physical = null;
        persist();
    };
    window.__biomeClickLogEvent = function (name, detail) {
        rows.push({
            n: rows.length + 1,
            iso: new Date().toISOString(),
            event: name,
            sequenceIndex: currentSequenceIndex,
            state: guidedPlaybackState,
            actual: videoId ? Math.round(Number(videoId.currentTime) * 1000) / 1000 : null,
            detail: detail || null,
        });
        persist();
    };
    videoId.addEventListener("seeked", function () {
        window.__biomeClickLogEvent("seeked", null);
    });
    videoId.addEventListener("play", function () {
        window.__biomeClickLogEvent("play", null);
    });
    videoId.addEventListener("pause", function () {
        window.__biomeClickLogEvent("pause", null);
    });
    var panel = document.createElement("div");
    panel.id = "biomeClickLogPanel";
    panel.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:40;background:rgba(0,0,0,.72);color:#fff;font:12px/1.3 sans-serif;padding:6px 8px;pointer-events:none;";
    panel.textContent = "click log ready";
    document.body.appendChild(panel);
    window.__biomeClickLogInstalled = true;
    window.__biomeClickLog = rows;
}

// Initialize function - called after timeline array is loaded from Firestore
function initializePlayer(videoUrl, timelineArray) {
    srcArray = Array.isArray(timelineArray) ? timelineArray : [];
    window.srcArray = srcArray;
    window.videoUrl = videoUrl;  // make video globally accessible
    warnedInvalidSlide = {};

    // Set the video source
    document.getElementById("videoId").src = videoUrl;
    if (videoId && !videoId.__menuSeekBound) {
        videoId.addEventListener("loadedmetadata", function () {
            if (pendingMenuSeekTime == null || !isFinite(Number(pendingMenuSeekTime))) return;
            syncVideoSeekWithMarkerState(this, Number(pendingMenuSeekTime), "menu_navigation_metadata");
            if (instructionalSequences.length) adoptInstructionalSequenceAt(Number(pendingMenuSeekTime), true);
            try { this.pause(); } catch (e) { console.log(e); }
            if (!instructionalSequences.length) setGuidedPlaybackState("idle", "menu_navigation_metadata");
        });
        videoId.__menuSeekBound = true;
    }
    
    lastSlide = srcArray.length; // see note below
    // Pause all videos upon loading
    videoId.pause();
    loadPlaybackMarkersFromWindow();
    installManualClickRecorder();
    legacyChapterPlayerOverride = shouldUseLegacyChapterPlayerOverride();
    if (legacyChapterPlayerOverride) {
        CONTINUOUS_VIDEO_PLAYBACK = false;
        PAUSE_AT_FREEZE_MARKERS = false;
        PAUSE_AT_YELLOW_MARKERS = false;
        logPlayerMarkerDebug({
            event: "legacy_chapter_player_override_enabled",
            reason: "lesson_specific_override",
            lessonPath: (typeof location !== "undefined" && location.pathname) ? location.pathname : null,
        });
    }
    tensegrityDebugLastTimeupdateMs = 0;
    tensegrityDebugLastRoutineWallMs = 0;
    tensegrityDumpMarkersContext("initialize_player");
    lastPlaybackTimeForMarkerCheck = null;
    if (typeof window !== "undefined" && typeof window.pauseAtFreezeMarkersEnabled === "boolean") {
        PAUSE_AT_FREEZE_MARKERS = window.pauseAtFreezeMarkersEnabled;
    } else if (typeof window !== "undefined" && typeof window.pauseAtYellowMarkersEnabled === "boolean") {
        PAUSE_AT_FREEZE_MARKERS = window.pauseAtYellowMarkersEnabled;
    } else {
        PAUSE_AT_FREEZE_MARKERS = true;
    }
    // Interactive marker runtime always requires freeze stops when marker data is present.
    if (CONTINUOUS_VIDEO_PLAYBACK && playbackEvents.length > 0 && !PAUSE_AT_FREEZE_MARKERS) {
        PAUSE_AT_FREEZE_MARKERS = true;
        logPlayerMarkerDebug({
            event: "freeze_pause_forced_on",
            reason: "interactive_marker_runtime",
        });
    }
    PAUSE_AT_YELLOW_MARKERS = PAUSE_AT_FREEZE_MARKERS;
    logPlayerMarkerDebug({
        event: "markers_loaded",
        reason: "initialize_player",
        freezeMarkerCount: freezeMarkers.length,
        loopMarkerCount: loopMarkers.length,
        playbackEventCount: playbackEvents.length,
        forceFirstChapterStartAtZero: shouldForceFirstChapterStartAtZero(),
    });

    // Startup diagnostic: confirm which playback path is active and whether the lesson
    // actually delivered markers to the player (helps verify wiped/regenerated lesson data).
    try {
        var wDiag = typeof window !== "undefined" ? window : {};
        var winCount = function (arr) { return Array.isArray(arr) ? arr.length : 0; };
        var yellowFreezeCount = 0;
        var greenFreezeCount = 0;
        for (var di = 0; di < freezeMarkers.length; di++) {
            if (freezeMarkers[di].markerType === "yellow") yellowFreezeCount++;
            else if (freezeMarkers[di].markerType === "green") greenFreezeCount++;
        }
        console.info("[player] playback mode:", {
            legacyOverride: legacyChapterPlayerOverride === true,
            CONTINUOUS_VIDEO_PLAYBACK: CONTINUOUS_VIDEO_PLAYBACK === true,
            PAUSE_AT_FREEZE_MARKERS: PAUSE_AT_FREEZE_MARKERS === true,
            freezeMarkerCount: freezeMarkers.length,
            yellowFreezeCount: yellowFreezeCount,
            greenFreezeCount: greenFreezeCount,
            loopMarkerCount: loopMarkers.length,
            playbackEventCount: playbackEvents.length,
            windowYellowStopMarkers: winCount(wDiag.yellowStopMarkers),
            windowGreenStopMarkers: winCount(wDiag.greenStopMarkers),
            windowRedStopMarkers: winCount(wDiag.redStopMarkers),
            srcArrayRows: Array.isArray(srcArray) ? srcArray.length : 0,
        });
    } catch (diagErr) { /* diagnostics must never break init */ }

    // Marker debug overlay (notifier + timeline strip). Off unless Shift+D /
    // ?debugMarkers=1 / window.DEBUG_MARKERS. Hotkey is bound at script load.
    if (markerDebugOverlayEnabled()) {
        try {
            ensureMarkerDebugOverlay();
            renderMarkerDebugStrip();
            bindMarkerDebugVideoListeners();
        } catch (overlayErr) { /* overlay must never break init */ }
    }

    // Color-card mask: hide the brief color-card flash during marker-driven seeks.
    if (cardMaskEnabled()) {
        try { startCardMask(); } catch (maskErr) { /* mask must never break init */ }
    }

    setGuidedPlaybackState("idle", "initialize");

    // One global pointer-first route prevents duplicate inline/runtime clicks while
    // preserving nextSlide() and the complete playback state machine unchanged.
    bindInteractiveVideoInput();
    // Record the menu button in capture, before the lesson script writes currentSlide
    // and before the parent onclick="nextSlide()" runs. Do not assign currentSlide here.
    var menuPage = document.getElementById("lessonMenuPage");
    if (menuPage && !menuPage.__menuMapBound) {
        menuPage.addEventListener("click", function (evt) {
            var btn = evt && evt.target && evt.target.closest ? evt.target.closest("button[id^='menu']") : null;
            if (!btn) return;
            menuClickSerial += 1;
            pendingMenuClickSerial = menuClickSerial;
            menuSlideBeforeClick = currentSlide;
            lastClickedMenuId = btn.id || null;
            var turn = menuClickSerial;
            var closeTurn = function () {
                if (menuClickSerial !== turn) return;
                pendingMenuClickSerial = 0;
            };
            if (typeof queueMicrotask === "function") queueMicrotask(closeTurn);
            else setTimeout(closeTurn, 0);
        }, true);
        menuPage.__menuMapBound = true;
    }
    // Back returns to the previous instructional sequence.
    if (CONTINUOUS_VIDEO_PLAYBACK) {
        var backBtn = document.getElementById("btnBack");
        if (backBtn && !backBtn.__interactiveBackBound) {
            backBtn.addEventListener("click", function (evt) {
                if (evt && typeof evt.preventDefault === "function") evt.preventDefault();
                if (evt && typeof evt.stopImmediatePropagation === "function") evt.stopImmediatePropagation();
                else if (evt && typeof evt.stopPropagation === "function") evt.stopPropagation();
                goBackToPreviousFreezeAndPlay("back_button_click");
            }, true);
            backBtn.__interactiveBackBound = true;
        }
    }

    videoId.addEventListener("pause", function() {
        if (!instructionalSequences.length || this.seeking) return;
        if (guidedPlaybackState === "paused_at_freeze") return;
        if (acceptedForwardRequest) return;
        if (guidedPlaybackState === "playing_to_next_freeze" || guidedPlaybackState === "looping_at_red") {
            setGuidedPlaybackState("idle", "video_paused");
        }
    });

    videoId.addEventListener("play", function() {
        if (!CONTINUOUS_VIDEO_PLAYBACK) return;
        if (pendingForcedLessonStartAtZero) {
            pendingForcedLessonStartAtZero = false;
            enforceLessonStartAtZero(this, currentSlide, "play_listener_force_zero_guard", {
                preserveActiveSegment: true,
            });
            if (segmentTargetFreezeIdx < 0) {
                beginPlayToNextFreezeFrame("play_listener_force_zero_guard");
            }
        }
        if (instructionalSequences.length && acceptedForwardRequest) {
            lastPlaybackTimeForMarkerCheck = Number(this.currentTime);
            return;
        }
        if (instructionalSequences.length && pausedAtFreezeMarkerIdx >= 0) {
            var seqAtPlay = sequenceAtIndex(sequenceIndexForTime(Number(this.currentTime)));
            var resumeMatches = seqAtPlay && seqAtPlay.freezeStop &&
                seqAtPlay.freezeIndex === pausedAtFreezeMarkerIdx;
            if (!resumeMatches) {
                pausedAtFreezeMarkerIdx = -1;
                resumeFromFreezeMarkerIdx = -1;
            }
        }
        if (pausedAtFreezeMarkerIdx >= 0 && pausedAtFreezeMarkerIdx < freezeMarkers.length) {
            var resumedMarkerIdx = pausedAtFreezeMarkerIdx;
            var mk = freezeMarkers[resumedMarkerIdx];
            var resumeTarget = resolvePostFreezeStopTime(mk, resumedMarkerIdx, "resume_after_freeze");
            var playheadNow = Number(this.currentTime);
            if (isFinite(Number(resumeTarget)) && isFinite(playheadNow) &&
                playheadNow > Number(resumeTarget) + 0.05) {
                pausedAtFreezeMarkerIdx = -1;
                resumeFromFreezeMarkerIdx = -1;
                logPlayerMarkerDebug({
                    event: "resume_skipped_already_past_stop",
                    reason: "playhead_ahead_of_stored_freeze",
                    markerIndex: resumedMarkerIdx,
                    chosenResumePoint: Math.round(Number(resumeTarget) * 1000) / 1000,
                    currentTime: Math.round(playheadNow * 1000) / 1000,
                });
            } else {
            noteResumeFromFreeze(resumedMarkerIdx);
            pausedAtFreezeMarkerIdx = -1;
            currentFreezeFrameIdx = resumedMarkerIdx;
            if (isFinite(Number(resumeTarget))) {
                syncVideoSeekWithMarkerState(this, Number(resumeTarget), "resume_after_freeze");
            }
            beginPlayToNextFreezeFrame("resume_after_freeze");
            logPlayerMarkerDebug({
                event: "resume_fired",
                reason: "resume_after_freeze",
                markerType: mk.markerType,
                markerSemantics: "freeze",
                markerIndex: resumedMarkerIdx,
                chosenResumePoint: Math.round(Number(this.currentTime) * 1000) / 1000,
                clickAction: "play_current_freeze_to_next_freeze",
            });
            return;
            }
        }
        if (!isPlayingSegmentForward()) {
            beginPlayToNextFreezeFrame("play_event");
        }
        lastPlaybackTimeForMarkerCheck = Number(this.currentTime);
    });

    videoId.addEventListener("ended", function() {
        if (!CONTINUOUS_VIDEO_PLAYBACK) return;
        guidedTargetEventIdx = -1;
        syncLegacyYellowMarkerAliases();
        setGuidedPlaybackState("completed", "video_ended");
    });
    
    // Listener to pause video when reach specified time and implements looping // FindMe4
    videoId.addEventListener("timeupdate", function(){
        var t = this.currentTime;

        if (markerDebugOverlayEnabled()) {
            try { updateMarkerDebugPlayhead(); } catch (phErr) { /* overlay must never break playback */ }
        }

        if (CONTINUOUS_VIDEO_PLAYBACK) {
            syncInteractiveRuntimeToCurrentTime(null);
            if (!instructionalSequences.length && guidedPlaybackState === "playing_to_next_freeze" &&
                (segmentTargetFreezeIdx < 0 || segmentTargetFreezeIdx >= freezeMarkers.length) &&
                freezeMarkers.length > 0) {
                var aimingLoop = guidedTargetEventIdx >= 0 &&
                    guidedTargetEventIdx < playbackEvents.length &&
                    playbackEvents[guidedTargetEventIdx] &&
                    playbackEvents[guidedTargetEventIdx].kind === "loop";
                if (!aimingLoop) {
                    beginPlayToNextFreezeFrame("missing_segment_target_rearm");
                }
            }
            if (PAUSE_AT_FREEZE_MARKERS && playbackEvents.length > 0) {
                clearResumeFromFreezeAfterLeaving(t);
                var prev = Number(lastPlaybackTimeForMarkerCheck);
                if (!isFinite(prev)) prev = Number(t);
                advanceMarkerCursorToTime(t);
                var mkGuide = null;
                var crossedStart = false;
                var pauseFired = false;

                if (instructionalSequences.length) {
                    instructionalControllerOnTimeupdate(this, prev, t);
                    lastPlaybackTimeForMarkerCheck = Number(this.currentTime);
                    return;
                }

                if (guidedPlaybackState === "playing_to_next_freeze") {
                    if (tryCommitSegmentTargetFreezeStop(this, prev, t)) {
                        return;
                    }
                }

                if (guidedPlaybackState === "looping_at_red" && activeRedLoopEventIdx >= 0 &&
                    activeRedLoopReturnTime != null && isFinite(Number(activeRedLoopReturnTime))) {
                    var loopMkActive = loopMarkers[activeRedLoopEventIdx];
                    var redLoopBoundary = loopMkActive ? Number(loopMkActive.crossAt) : NaN;
                    var loopReturnAt = Number(activeRedLoopReturnTime);
                    if (loopMkActive && isFinite(redLoopBoundary) && isFinite(loopReturnAt) &&
                        Number(t) >= redLoopBoundary - 1e-4 &&
                        Math.abs(Number(t) - loopReturnAt) > 0.02) {
                        this.currentTime = loopReturnAt;
                        lastPlaybackTimeForMarkerCheck = loopReturnAt;
                        logPlayerMarkerDebug({
                            event: "red_loop_repeat",
                            markerType: "red",
                            markerSemantics: "loop",
                            markerIndex: activeRedLoopEventIdx,
                            previousFreezeMarkerIndex: activeRedLoopPreviousFreezeIdx,
                            chosenResumePoint: Math.round(loopReturnAt * 1000) / 1000,
                            clickAction: "break_loop_on_click",
                        });
                        return;
                    }
                }

                if (guidedPlaybackState === "playing_to_next_freeze") {
                    if (segmentTargetFreezeIdx < 0) {
                        var recoveredIdx = resolveActiveSegmentTargetFreezeIdx(prev, t);
                        if (recoveredIdx >= 0) {
                            segmentTargetFreezeIdx = recoveredIdx;
                            nextFreezeFrameIdx = recoveredIdx;
                            guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(t, recoveredIdx);
                            syncLegacyYellowMarkerAliases();
                        }
                    }
                    advancePastSkippedFreezeEventsInSegment(t);
                }

                if (guidedPlaybackState === "playing_to_next_freeze" &&
                    guidedTargetEventIdx >= 0 &&
                    guidedTargetEventIdx < playbackEvents.length) {
                    var evEarly = playbackEvents[guidedTargetEventIdx];
                    var triggerEarly = classifyGuidedEventTrigger(evEarly, prev, t);
                    if (triggerEarly.shouldFire && evEarly.kind === "loop") {
                        handleRedLoopMarkerCrossing(this, evEarly.marker, evEarly.loopMarkerIndex, prev, t);
                        return;
                    }
                    if (triggerEarly.shouldFire && evEarly.kind === "freeze" && isStopFreezeMarker(evEarly.marker)) {
                        applyFreezeMarkerStopAtCrossing(this, evEarly.marker, evEarly.freezeMarkerIndex, prev, t, "autoplay_freeze_crossing");
                        return;
                    }
                    if (triggerEarly.reason === "stale_target_already_past_marker" && evEarly.kind === "loop") {
                        handleRedLoopMarkerCrossing(this, evEarly.marker, evEarly.loopMarkerIndex, prev, t);
                        return;
                    }
                }

                t = applyColorCardSafetyDuringGuidedPlay(this, t);
                if (Math.abs(Number(this.currentTime) - Number(t)) > 1e-5) {
                    lastPlaybackTimeForMarkerCheck = Number(this.currentTime);
                    return;
                }

                if (guidedPlaybackState === "playing_to_next_freeze" &&
                    guidedTargetEventIdx >= 0 &&
                    guidedTargetEventIdx < playbackEvents.length) {
                    var ev = playbackEvents[guidedTargetEventIdx];
                    mkGuide = ev.marker;
                    var trigger = classifyGuidedEventTrigger(ev, prev, t);
                    crossedStart = trigger.shouldFire;
                    if (trigger.shouldFire) {
                        logPlayerMarkerDebug({
                            event: "guided_event_trigger",
                            markerType: ev.marker && ev.marker.markerType ? ev.marker.markerType : null,
                            markerSemantics: ev.kind,
                            markerIndex: ev.kind === "freeze" ? ev.freezeMarkerIndex
                                : (ev.kind === "loop" ? ev.loopMarkerIndex : null),
                            triggerReason: trigger.reason,
                            previousTime: isFinite(prev) ? Math.round(prev * 1000) / 1000 : null,
                            currentTime: isFinite(Number(t)) ? Math.round(Number(t) * 1000) / 1000 : null,
                            chosenStopPoint: isFinite(Number(ev.crossAt)) ? Math.round(Number(ev.crossAt) * 1000) / 1000 : null,
                            segmentTargetFreezeIndex: segmentTargetFreezeIdx,
                        });
                        if (ev.kind === "freeze") {
                            if (isStopFreezeMarker(ev.marker)) {
                                pauseFired = true;
                                applyFreezeMarkerStopAtCrossing(this, ev.marker, ev.freezeMarkerIndex, prev, t, "autoplay_freeze_crossing");
                                return;
                            }
                            if (ev.marker && ev.marker.insideRedLoop) {
                                guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(t), segmentTargetFreezeIdx);
                                lastPlaybackTimeForMarkerCheck = isFinite(Number(prev)) ? Number(prev) : Number(t);
                                return;
                            }
                            // green = pass-through: leapfrog the card and keep playing.
                            handleGreenPassthroughEvent(this, ev, prev, t);
                            return;
                        }
                        if (ev.kind === "loop") {
                            handleRedLoopMarkerCrossing(this, ev.marker, ev.loopMarkerIndex, prev, t);
                            return;
                        }
                    } else if (trigger.reason === "stale_target_already_past_marker") {
                        logPlayerMarkerDebug({
                            event: "guided_event_stale_target_recover",
                            markerType: ev.marker && ev.marker.markerType ? ev.marker.markerType : null,
                            markerSemantics: ev.kind,
                            markerIndex: ev.kind === "freeze" ? ev.freezeMarkerIndex
                                : (ev.kind === "loop" ? ev.loopMarkerIndex : null),
                            triggerReason: trigger.reason,
                            previousTime: isFinite(prev) ? Math.round(prev * 1000) / 1000 : null,
                            currentTime: isFinite(Number(t)) ? Math.round(Number(t) * 1000) / 1000 : null,
                            segmentTargetFreezeIndex: segmentTargetFreezeIdx,
                        });
                        if (ev.kind === "freeze") {
                            if (isStopFreezeMarker(ev.marker)) {
                                pauseFired = true;
                                applyFreezeMarkerStopAtCrossing(this, ev.marker, ev.freezeMarkerIndex, prev, t, "autoplay_freeze_stale_recover");
                                return;
                            }
                            if (ev.marker && ev.marker.insideRedLoop) {
                                guidedTargetEventIdx = findNextSegmentPlaybackEventIdx(Number(t), segmentTargetFreezeIdx);
                                lastPlaybackTimeForMarkerCheck = isFinite(Number(prev)) ? Number(prev) : Number(t);
                                return;
                            }
                            // green = pass-through: leapfrog the card and keep playing.
                            handleGreenPassthroughEvent(this, ev, prev, t);
                            return;
                        }
                        if (ev.kind === "loop") {
                            handleRedLoopMarkerCrossing(this, ev.marker, ev.loopMarkerIndex, prev, t);
                            return;
                        }
                        advancePastSkippedFreezeEventsInSegment(t);
                    }
                }
                runTensegrityTimeupdateDiagnostics(this, prev, t, mkGuide, crossedStart, pauseFired);
            }
            lastPlaybackTimeForMarkerCheck = Number(t);
            return;
        }

        // Legacy slice mode: skip color-card intervals when configured.
        if ((typeof window.shouldSkipColorCards !== "undefined" && window.shouldSkipColorCards) ||
            (typeof window.shouldSkipYellow !== "undefined" && window.shouldSkipYellow)) {
            var skipRanges = getColorCardRangesFromWindow();
            var epsSkip = COLOR_CARD_RANGE_SKIP_EPS_SEC;
            for (var si = 0; si < skipRanges.length; si++) {
                var sr = skipRanges[si];
                if (t >= sr.start && t < sr.end) {
                    this.currentTime = sr.end + epsSkip;
                    return;
                }
            }
        }

        var cur = safeSrcSegmentAt(currentSlide);
        if (!cur) return;
        if (isOpeningUIRow(cur)) return;
        var endMark = Number(cur.src_end);
        if (!isFinite(endMark)) return;
        if (this.currentTime >= endMark) {
            // if next slide is a loop, then autoplay next slide
            var nextSeg = safeSrcSegmentAt(currentSlide + 1);
            if (currentSlide + 1 < lastSlide && nextSeg && nextSeg.loop) {
                currentSlide++;
                updateVideoId(true);
            }
            // if current slide is a loop, then loop
            else if (cur.loop) {
                updateVideoId(true);
            }
            else {
                this.pause();
            }
        }
        lastPlaybackTimeForMarkerCheck = Number(t);
    });
}

// Variable for controling menu. menuFrame is what animation will be shown when the menu appears. Can be set to anything supported by video tag
// var menu=document.getElementById("lessonMenuPage");

//Setup the page (this is already done in CSS so this is redundant, but doesn't hurt to be extra sure)
window.onload = function() {
	$('#lessonMenuPage').css('display', 'block');
	$('#lesson').css('display', 'none');
    $('.side').css('display', 'none');
};

//States
var states={
	menu: true,
	lastSlide: false
};

function executeClick(btnURL, clickEvent) {
    var evt = clickEvent || (typeof window !== "undefined" ? window.event : null);
    if (evt && typeof evt.stopPropagation === "function") {
        evt.stopPropagation();
    }
    self.location.href = btnURL;
}

function executeClickNewWindow(btnURL, clickEvent) {
    var evt = clickEvent || (typeof window !== "undefined" ? window.event : null);
    if (evt && typeof evt.stopPropagation === "function") {
        evt.stopPropagation();
    }
    window.open(btnURL);
}

//Avoid picking slides that don't exist
function checkSlideNum(){
	if(currentSlide < firstSlide){
        currentSlide = firstSlide;
    }
    else if (currentSlide == lastSlide) {
		states.lastSlide = true;
	}
	else if (currentSlide != lastSlide) {
		states.lastSlide = false;
	}
}

/* Updates video. Default: play = true
 * When called with play=true or without arguments, it will play the next scene
 * When called with play=false, it will go to the stop point(last frame) of the scene
 *                              i.e. the last frame (src_end) of currentSlide
*/
function updateVideoId(play=true){ // FindMe3
    var seg = safeSrcSegmentAt(currentSlide);
    if (!seg) return;

	if (play) {
        if (currentSlide === 0 || isOpeningUIRow(seg)) {
            return;
        }
        if (!isPlayableContentSegment(seg)) {
            if (!warnedInvalidSlide[currentSlide]) {
                console.warn("Timeline: slide " + currentSlide + " has no valid playback timing; skipping seek (regenerate timeline or fix chapter mapping).");
                warnedInvalidSlide[currentSlide] = true;
            }
            return;
        }
        // Confirmed green->menu mapping: jump this menu link to its matched green anchor and resume
        // the normal marker logic. Takes priority over the temporary force-to-zero fallback. Links
        // without a confirmed mapping fall through to the existing behavior (t=0) unchanged.
        if (CONTINUOUS_VIDEO_PLAYBACK && lastClickedMenuId &&
            Object.prototype.hasOwnProperty.call(menuGreenSeekByMenuId, lastClickedMenuId)) {
            var greenSeek = Number(menuGreenSeekByMenuId[lastClickedMenuId]);
            if (isFinite(greenSeek)) {
                var routedMenuId = lastClickedMenuId;
                lastClickedMenuId = null; // consume so unrelated entries don't reuse it
                syncVideoSeekWithMarkerState(videoId, greenSeek, "menu_green_jump");
                if (instructionalSequences.length) {
                    adoptInstructionalSequenceAt(greenSeek, true);
                    try { videoId.pause(); } catch (eGreenPause) { console.log(eGreenPause); }
                } else {
                    beginPlayToNextFreezeFrame("menu_green_jump");
                    try { videoId.play(); } catch (eGreen) { console.log(eGreen); }
                }
                logPlayerMarkerDebug({
                    event: "menu_green_jump",
                    reason: "confirmed_green_menu_mapping",
                    menuId: routedMenuId,
                    chosenResumePoint: Math.round(greenSeek * 1000) / 1000,
                    clickAction: "menu_link_to_green_anchor",
                    sequenceIndex: currentSequenceIndex,
                });
                return;
            }
        }
        var forcedZeroStart = shouldApplyForceZeroForSlide(seg, currentSlide);
        if (forcedZeroStart) {
            pendingForcedLessonStartAtZero = true;
            enforceLessonStartAtZero(videoId, currentSlide, "lesson_entry_force_zero");
            if (CONTINUOUS_VIDEO_PLAYBACK) {
                beginPlayToNextFreezeFrame("lesson_entry_force_zero");
                logPlayerMarkerDebug({
                    event: "lesson_entry_seek",
                    reason: "lesson_entry_force_zero",
                    forcedFirstChapterAtZero: true,
                    chosenResumePoint: 0,
                    clickAction: "menu_or_chapter_entry_at_video_start",
                });
                try { videoId.play(); } catch (errZero) { console.log(errZero); }
            }
            return;
        }
        var startTime = resolveChapterPlaybackSeekTime(seg, currentSlide);
        if (startTime == null || !isFinite(startTime)) startTime = Number(seg.src_start);
            if ((typeof window.shouldSkipColorCards !== "undefined" && window.shouldSkipColorCards) ||
                (typeof window.shouldSkipYellow !== "undefined" && window.shouldSkipYellow)) {
                var navRanges = getColorCardRangesFromWindow();
                var epsNav = COLOR_CARD_RANGE_SKIP_EPS_SEC;
                for (var ni = 0; ni < navRanges.length; ni++) {
                    var nr = navRanges[ni];
                    if (startTime >= nr.start && startTime < nr.end) {
                        startTime = nr.end + epsNav;
                    }
                }
            }
            startTime = ensureSeekPastColorCardRanges(startTime);
            startTime += CONTENT_SEEK_LEAD_IN_SEC;
            var segEnd = Number(seg.src_end);
            if (isFinite(segEnd) && startTime > segEnd - 0.02) {
                startTime = segEnd - 0.035;
            }
            syncVideoSeekWithMarkerState(videoId, startTime, "chapter_jump_play");
            if (CONTINUOUS_VIDEO_PLAYBACK) {
                beginPlayToNextFreezeFrame("chapter_jump_play");
                logPlayerMarkerDebug({
                    event: "chapter_seek_target",
                    reason: "chapter_jump_play",
                    forcedFirstChapterAtZero: false,
                    chosenResumePoint: Math.round(Number(videoId.currentTime) * 1000) / 1000,
                    leapfrogHelperUsed: true,
                });
                try { videoId.play(); } catch (err) { console.log(err); }
            }
	}
	else {
		//Go to end of last clip
        var endTime = segmentContentEndTime(seg);
        if (endTime == null || !isFinite(endTime)) endTime = Number(seg.src_end);
		if (isFinite(endTime)) {
            if ((typeof window.shouldSkipColorCards !== "undefined" && window.shouldSkipColorCards) ||
                (typeof window.shouldSkipYellow !== "undefined" && window.shouldSkipYellow)) {
                var endRanges = getColorCardRangesFromWindow();
                var eps2 = 0.05;
                for (var ej = 0; ej < endRanges.length; ej++) {
                    var er = endRanges[ej];
                    if (endTime > er.start && endTime <= er.end + eps2) {
                        endTime = er.end + eps2;
                    }
                }
            }
            syncVideoSeekWithMarkerState(videoId, endTime, "chapter_anchor_preview");
            segmentTargetFreezeIdx = -1;
            nextFreezeFrameIdx = -1;
            guidedTargetEventIdx = -1;
            if (CONTINUOUS_VIDEO_PLAYBACK) {
                try { videoId.pause(); } catch (err2) { console.log(err2); }
                setGuidedPlaybackState("idle", "chapter_anchor_preview");
            }
		}
		else if (!isOpeningUIRow(seg) && !warnedInvalidSlide[currentSlide]) {
            console.warn("Timeline: slide " + currentSlide + " has no valid src_end for pause frame.");
            warnedInvalidSlide[currentSlide] = true;
        }
	}
}

/* Updates page in relation to menu. */
function update(playVid){ // FindMe2
	checkSlideNum();

    if (!Array.isArray(srcArray) || srcArray.length === 0) return;

	// Hide the menu unless on the first animation
	if(states.menu == true){
		$('#lesson').css('display', 'none');
		$('#lessonMenuPage').css('display', 'block');
		states.menu = false;
	}
    
    // Transition to menu if advancing from last slide
    if (states.lastSlide == true) {
        $('#lesson').css('display', 'none');
        $('#lessonMenuPage').fadeIn(); // display: block
        playVid = false;
        states.menu = true;
        currentSlide = 0;
    }

	// Show or hide mid-lesson side button
    var curSeg = safeSrcSegmentAt(currentSlide);
	if (!curSeg || !curSeg.side) {
		$('.btnSide').css('display', 'none');
	}
	else {
        $('.btnSide').css('display', 'none'); // reset
		$(curSeg.side).css('display', 'inline-block');
    }

	// If starting mid lesson: hide menu, display lesson
	if($('#lessonMenuPage').attr('display') != 'none' && currentSlide != firstSlide){
		$('#lessonMenuPage').css('display', 'none');
		$('#lesson').css('display', 'block');
	}

	// currentSlide UI index; keep quiet to avoid debug spam.
    
    if (currentSlide > 0 && currentSlide < srcArray.length) {
    	if (playVid) {
            var seg = safeSrcSegmentAt(currentSlide);
            var forceZeroInteractiveEntry = shouldApplyForceZeroForSlide(seg, currentSlide);
            if (clickedLink && !forceZeroInteractiveEntry) {
                logPlayerMarkerDebug({
                    event: "menu_lesson_entry",
                    entryPath: "chapter_anchor_preview",
                    currentSlide: currentSlide,
                    clickAction: "menu_chapter_preview_end_frame",
                });
                updateVideoId(false);
                clickedLink = false;
            } else {
                if (clickedLink) {
                    logPlayerMarkerDebug({
                        event: "menu_lesson_entry",
                        entryPath: "interactive_force_zero_start",
                        currentSlide: currentSlide,
                        forceFirstChapterStartAtZero: true,
                        clickAction: "skip_chapter_preview_use_video_start",
                    });
                    clickedLink = false;
                }
                updateVideoId(true);
            }
        }
        else {
            updateVideoId(false);
        }  
    }
}

/**
 * CLICK while a segment is playing: step to the very NEXT marker event in time and act on it:
 *  - next event is a red -> drop into that red's loop (jump back to its anchor and loop).
 *  - next event is a genuine yellow stop -> pause there.
 *  - pass-through freezes (green / yellow-inside-a-red-loop) are skipped while scanning.
 * This keeps clicks incremental (one thing at a time) instead of blowing past reds to the far
 * segment-target yellow.
 */
function advanceToNextMarkerEventOnClick(reason, clickedElement) {
    if (instructionalSequences.length && typeof videoId !== "undefined" && videoId) {
        executeForwardRequest(decideForwardClick(videoId), reason || "click_step_to_next_event");
        return true;
    }
    try { videoId.play(); } catch (e) { console.log(e); }
    return true;
}

/**
 * CLICK while a segment is playing: jump straight to the next freeze stop (yellow/green),
 * leapfrogging any cards (and any red in between) and pausing on the post-card content.
 * This gives clicks "power over all" — they are never swallowed mid-segment.
 */
function skipToNextFreezeStopOnClick(reason, clickedElement) {
    var nowT = (typeof videoId !== "undefined" && videoId && isFinite(Number(videoId.currentTime)))
        ? Number(videoId.currentTime) : 0;
    var idx = (segmentTargetFreezeIdx >= 0 && segmentTargetFreezeIdx < freezeMarkers.length)
        ? segmentTargetFreezeIdx
        : findFirstStopMarkerIndexAfterTime(nowT);
    if (idx < 0 || idx >= freezeMarkers.length) {
        // No yellow stop ahead — let it keep playing to the end.
        logPlayerMarkerDebug({
            event: "click_skip_to_next_stop",
            clickBranchTaken: "no_freeze_ahead_play_through",
            clickedElement: clickedElement || null,
            clickAction: "skip_forward_no_remaining_freeze",
        });
        return false;
    }
    var mk = freezeMarkers[idx];
    logPlayerMarkerDebug({
        event: "click_skip_to_next_stop",
        clickBranchTaken: "skip_to_next_freeze_stop",
        clickedElement: clickedElement || null,
        markerType: mk.markerType,
        markerSemantics: "freeze",
        markerIndex: idx,
        segmentTargetFreezeIndex: idx,
        chosenStopPoint: isFinite(Number(mk.crossAt)) ? Math.round(Number(mk.crossAt) * 1000) / 1000 : null,
        clickAction: "skip_forward_to_next_freeze_stop",
    });
    applyFreezeMarkerStopAtCrossing(videoId, mk, idx, nowT, nowT, reason || "click_skip_to_next_stop");
    return true;
}

function menuButtonFromEvent(clickEvent) {
    var target = clickEvent && clickEvent.target ? clickEvent.target : null;
    if (!target || !target.closest) return null;
    return target.closest("button[id^='menu']");
}

function normalizeMenuLabel(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function menuRowLink(slideIdx) {
    var seg = safeSrcSegmentAt(slideIdx);
    return seg ? normalizeMenuLabel(seg.menuLink) : "";
}

/**
 * Lesson scripts store either the destination row or the row before the parent
 * nextSlide() increment. A matching chapter name picks which of those two rows
 * is real. Generated timelines name rows "Green freeze N", so the name often
 * matches neither row; those scripts were written for exactly one +1.
 */
function resolveLegacyMenuSlide(assigned, buttonLabel) {
    if (!isFinite(Number(assigned))) return null;
    var assignedIdx = Number(assigned);
    var label = normalizeMenuLabel(buttonLabel);
    var assignedLink = menuRowLink(assignedIdx);
    var nextLink = menuRowLink(assignedIdx + 1);
    if (label && assignedLink && assignedLink === label) {
        var named = safeSrcSegmentAt(assignedIdx);
        if (named && isPlayableContentSegment(named) && !isOpeningUIRow(named)) {
            return { slideIndex: assignedIdx, legacyAdjust: "assigned-row" };
        }
    }
    if (label && nextLink && nextLink === label) {
        var namedNext = safeSrcSegmentAt(assignedIdx + 1);
        if (namedNext && isPlayableContentSegment(namedNext) && !isOpeningUIRow(namedNext)) {
            return { slideIndex: assignedIdx + 1, legacyAdjust: "following-row" };
        }
    }
    var nextSeg = safeSrcSegmentAt(assignedIdx + 1);
    if (nextSeg && isPlayableContentSegment(nextSeg) && !isOpeningUIRow(nextSeg)) {
        return { slideIndex: assignedIdx + 1, legacyAdjust: "script-index-plus-one" };
    }
    var assignedSeg = safeSrcSegmentAt(assignedIdx);
    if (assignedSeg && !isOpeningUIRow(assignedSeg) && isPlayableContentSegment(assignedSeg)) {
        return { slideIndex: assignedIdx, legacyAdjust: "assigned-row-unlabeled" };
    }
    return null;
}

function menuPauseTimeForSlide(slideIdx) {
    var seg = safeSrcSegmentAt(slideIdx);
    if (!seg || isOpeningUIRow(seg) || !isPlayableContentSegment(seg)) return null;
    if (shouldApplyForceZeroForSlide(seg, slideIdx)) return 0;
    var start = segmentContentSeekTime(seg);
    if (start == null || !isFinite(Number(start))) start = Number(seg.src_start);
    if (!isFinite(Number(start))) return null;
    return Number(start);
}

function menuNavigationLessonId() {
    var path = "";
    try { path = String(location.pathname || ""); } catch (e) { path = ""; }
    var file = path.split("/").pop() || "";
    var stem = file.replace(/\.html$/i, "");
    var modeSuffix = "";
    if (path.indexOf("/TextX/") !== -1 || /X$/i.test(stem)) modeSuffix = "_x";
    else if (path.indexOf("/TextT/") !== -1 || /T$/i.test(stem)) modeSuffix = "_t";
    var base = stem.replace(/[TX]$/i, "");
    var parts = base.split(/(?<=[a-z])(?=[A-Z])/).filter(Boolean);
    if (!parts.length) return null;
    return parts.join("_").toLowerCase() + modeSuffix;
}

function showLessonFromMenu() {
    if (typeof $ !== "undefined") {
        $('#lessonMenuPage').css('display', 'none');
        $('#lesson').css('display', 'block');
    }
    states.menu = false;
    states.lastSlide = false;
}

function syncMenuSideButton() {
    if (typeof $ === "undefined") return;
    var curSeg = safeSrcSegmentAt(currentSlide);
    if (!curSeg || !curSeg.side) {
        $('.btnSide').css('display', 'none');
        return;
    }
    $('.btnSide').css('display', 'none');
    $(curSeg.side).css('display', 'inline-block');
}

function applyPausedMenuSeek(video, t, reason) {
    pendingMenuSeekTime = Number(t);
    syncVideoSeekWithMarkerState(video, pendingMenuSeekTime, reason || "menu_navigation");
    if (instructionalSequences.length) {
        adoptInstructionalSequenceAt(Number(t), true);
        try { video.pause(); } catch (seqPauseErr) { console.log(seqPauseErr); }
        return;
    }
    segmentTargetFreezeIdx = -1;
    nextFreezeFrameIdx = -1;
    guidedTargetEventIdx = -1;
    pausedAtFreezeMarkerIdx = -1;
    try { video.pause(); } catch (pauseErr) { console.log(pauseErr); }
    setGuidedPlaybackState("idle", reason || "menu_navigation");
}

function findPlayableSegmentIndexForTime(t) {
    if (!Array.isArray(srcArray) || !isFinite(Number(t))) return -1;
    var time = Number(t);
    var best = -1;
    var bestStart = -Infinity;
    for (var i = 0; i < srcArray.length; i++) {
        var seg = srcArray[i];
        if (!isPlayableContentSegment(seg) || isOpeningUIRow(seg)) continue;
        var start = Number(seg.src_start);
        // A green timestamp is the start of its chapter. When it also falls on the
        // previous row's end, keep the chapter that begins at this time.
        if (!isFinite(start) || start > time + 0.02) continue;
        if (start >= bestStart) {
            bestStart = start;
            best = i;
        }
    }
    return best;
}

function menuNavigationMode() {
    var path = "";
    try { path = String(location.pathname || ""); } catch (e) { path = ""; }
    if (path.indexOf("/TextX/") !== -1 || /_x(?:\.|$)/.test(path)) return "no-text";
    if (path.indexOf("/TextT/") !== -1 || /_t(?:\.|$)/.test(path)) return "text";
    return "unknown";
}

function logMenuNavigation(entry) {
    var row = entry || {};
    if (row.lessonId == null) row.lessonId = menuNavigationLessonId();
    if (row.mode == null) row.mode = menuNavigationMode();
    console.info("[menu-nav]", row);
}

var menuNavigationActive = false;

/**
 * One menu click resolves one paused destination.
 * A saved green-menu timestamp is the chapter anchor and is used for the seek
 * and the paused frame. Otherwise the lesson script index is matched to the
 * source-array chapter name, with one historical +1 when the script stored the
 * row before nextSlide(). This function does not add another increment.
 */
function navigateFromMenuButton(btn) {
    if (menuNavigationActive) {
        logMenuNavigation({
            menuId: btn && btn.id ? btn.id : null,
            path: (typeof location !== "undefined") ? location.pathname : null,
            duplicatePrevented: true,
            ok: false,
        });
        return;
    }
    menuNavigationActive = true;
    try {
    var menuId = btn && btn.id ? btn.id : null;
    var label = btn ? String(btn.textContent || "").replace(/\s+/g, " ").trim() : "";
    var assignedSlide = currentSlide;
    var previousSlide = menuSlideBeforeClick;
    var mappedSlides = (typeof window !== "undefined" && window.menuToSlideIndex) ? window.menuToSlideIndex : {};
    var mappedSlide = menuId && typeof mappedSlides[menuId] === "number" ? mappedSlides[menuId] : null;
    var legacyAssigned = null;
    var legacySource = null;
    if (clickedLink === true || assignedSlide !== previousSlide) {
        legacyAssigned = assignedSlide;
        legacySource = "lesson-script";
    } else if (mappedSlide != null) {
        legacyAssigned = mappedSlide;
        legacySource = "menuToSlideIndex";
    }
    var legacy = legacyAssigned != null ? resolveLegacyMenuSlide(legacyAssigned, label) : null;
    var greenSeek = menuId && Object.prototype.hasOwnProperty.call(menuGreenSeekByMenuId, menuId)
        ? Number(menuGreenSeekByMenuId[menuId]) : NaN;
    var source = null;
    var slideIndex = null;
    var seekTime = null;
    var legacyAdjust = legacy ? legacy.legacyAdjust : null;
    var videoSrc = "";
    try {
        videoSrc = (typeof videoId !== "undefined" && videoId) ? (videoId.currentSrc || videoId.getAttribute("src") || "") : "";
    } catch (e) { videoSrc = ""; }

    if (isFinite(greenSeek)) {
        source = "greenMenuMapping";
        seekTime = greenSeek;
        var greenSlide = findPlayableSegmentIndexForTime(greenSeek);
        slideIndex = greenSlide >= 0 ? greenSlide : (legacy ? legacy.slideIndex : null);
    } else if (legacy) {
        source = legacySource;
        slideIndex = legacy.slideIndex;
        seekTime = menuPauseTimeForSlide(slideIndex);
    }

    var baseLog = {
        menuId: menuId,
        label: label,
        path: (typeof location !== "undefined") ? location.pathname : null,
        previousSlide: previousSlide,
        assignedSlide: legacyAssigned,
        mappingSource: source,
        legacyAdjust: legacyAdjust,
        slideIndex: slideIndex,
        seekTime: seekTime != null && isFinite(Number(seekTime)) ? Math.round(Number(seekTime) * 1000) / 1000 : null,
        videoPresent: !!videoSrc,
        duplicatePrevented: false,
    };

    if (source == null || seekTime == null || !isFinite(Number(seekTime))) {
        baseLog.ok = false;
        baseLog.reason = "missing-menu-mapping";
        logMenuNavigation(baseLog);
        clickedLink = false;
        pendingMenuSeekTime = null;
        return;
    }

    if (typeof videoId === "undefined" || !videoId) {
        baseLog.ok = false;
        baseLog.reason = "missing-video";
        baseLog.videoPresent = false;
        logMenuNavigation(baseLog);
        clickedLink = false;
        return;
    }

    if (slideIndex != null) currentSlide = slideIndex;
    clickedLink = false;
    lastClickedMenuId = null;
    showLessonFromMenu();
    syncMenuSideButton();
    applyPausedMenuSeek(videoId, Number(seekTime), "menu_navigation");
    baseLog.currentSlide = currentSlide;
    baseLog.finalSeek = Math.round(Number(videoId.currentTime) * 1000) / 1000;
    baseLog.paused = videoId.paused !== false;
    baseLog.ok = true;
    if (!videoSrc) baseLog.reason = "video-src-pending";
    logMenuNavigation(baseLog);
    } finally {
        menuNavigationActive = false;
    }
}

function instructionalTimeForSlide(slideIdx) {
    var seg = safeSrcSegmentAt(slideIdx);
    if (!seg || !isPlayableContentSegment(seg)) return null;
    if (shouldApplyForceZeroForSlide(seg, slideIdx)) return 0;
    var start = segmentContentSeekTime(seg);
    if (start == null || !isFinite(Number(start))) start = Number(seg.src_start);
    if (!isFinite(Number(start))) return null;
    return ensureSeekPastColorCardRanges(Number(start));
}

function pendingMenuButton(clickEvent) {
    var menuBtn = menuButtonFromEvent(clickEvent);
    if (menuBtn) return menuBtn;
    if (!pendingMenuClickSerial || pendingMenuClickSerial === menuClickConsumedSerial) return null;
    if (!lastClickedMenuId || typeof document === "undefined" || !document.getElementById) return null;
    return document.getElementById(lastClickedMenuId);
}

// Video clicks advance playback. Menu clicks resolve a chapter and pause.
function nextSlide(clickEvt){ // FindMe1
    var clickEvent = clickEvt || ((typeof window !== "undefined" && window.event) ? window.event : null);
    var menuBtn = pendingMenuButton(clickEvent);
    var menuClick = !!(menuBtn || pendingMenuClickSerial || (clickedLink && lastClickedMenuId));
    if (menuClick) {
        var alreadyHandled = (clickEvent && clickEvent.__menuNavHandled) ||
            (pendingMenuClickSerial && pendingMenuClickSerial === menuClickConsumedSerial);
        if (alreadyHandled) {
            logMenuNavigation({
                menuId: (menuBtn && menuBtn.id) || lastClickedMenuId || null,
                path: (typeof location !== "undefined") ? location.pathname : null,
                duplicatePrevented: true,
                ok: false,
            });
            return;
        }
        if (clickEvent) clickEvent.__menuNavHandled = true;
        if (pendingMenuClickSerial) menuClickConsumedSerial = pendingMenuClickSerial;
        if (!menuBtn && lastClickedMenuId && typeof document !== "undefined" && document.getElementById) {
            menuBtn = document.getElementById(lastClickedMenuId);
        }
        if (!menuBtn) {
            logMenuNavigation({
                menuId: lastClickedMenuId || null,
                path: (typeof location !== "undefined") ? location.pathname : null,
                duplicatePrevented: false,
                ok: false,
                reason: "missing-menu-button",
            });
            clickedLink = false;
            lastClickedMenuId = null;
            return;
        }
        navigateFromMenuButton(menuBtn);
        return;
    }
    pendingMenuSeekTime = null;
    if (!isActionableInVideoClick(clickEvent)) {
        logPlayerMarkerDebug({
            event: "click_branch",
            clickBranchTaken: "ignored_in_video_while_playing",
            clickIgnoredReason: "segment_already_playing",
            currentFreezeFrameIndex: currentFreezeFrameIdx,
            segmentTargetFreezeIndex: segmentTargetFreezeIdx,
        });
        return;
    }
    var syncResult = syncInteractiveRuntimeToCurrentTime("click_preflight_sync");
    var clickTarget = clickEvent && clickEvent.target
        ? (clickEvent.target.id || clickEvent.target.className || clickEvent.target.tagName || "unknown")
        : "unknown";
    var nowTime = (typeof videoId !== "undefined" && videoId && isFinite(Number(videoId.currentTime)))
        ? Number(videoId.currentTime) : null;
    var nearest = nearestPlaybackEventInfoAtTime(nowTime);
    var baseClickDebug = {
        event: "click_intent",
        clickedElement: clickTarget,
        mode: guidedPlaybackState,
        currentTime: nowTime != null ? Math.round(nowTime * 1000) / 1000 : null,
        currentSlide: currentSlide,
        nearestMarkerEventIndex: nearest ? nearest.eventIndex : null,
        nearestMarkerIndex: nearest ? nearest.markerIndex : null,
        nearestMarkerType: nearest ? nearest.markerType : null,
        nearestMarkerSemantics: nearest ? nearest.semantics : null,
        nearestMarkerCrossAt: nearest ? nearest.crossAt : null,
        nearestMarkerDeltaSec: nearest ? nearest.deltaSec : null,
    };

    if (CONTINUOUS_VIDEO_PLAYBACK && videoId && isFinite(Number(videoId.currentTime))) {
        if (clickProgressionInFlight(videoId)) {
            logPlayerMarkerDebug({
                event: "click_branch",
                clickBranchTaken: "keep_pending_progression",
                clickedElement: baseClickDebug.clickedElement,
                clickAction: "keep_pending_seek",
                chosenResumePoint: pendingClickProgression
                    ? Math.round(Number(pendingClickProgression.dest) * 1000) / 1000 : null,
            });
            return;
        }
        if (instructionalSequences.length) {
            executeForwardRequest(decideForwardClick(videoId), "video_click");
            return;
        }
    }

    if (isInLessonVideoClickContext()) {
        logPlayerMarkerDebug({
            clickedElement: baseClickDebug.clickedElement,
            clickAction: "ignored_chapter_advance_use_freeze_clicks",
            currentSlide: baseClickDebug.currentSlide,
        });
        return;
    }
    var enteringFromMenu = currentSlide <= 0;
    var nextSlideIdx = currentSlide + 1;
    if (Array.isArray(srcArray) && nextSlideIdx > 0 && nextSlideIdx < srcArray.length) {
        while (nextSlideIdx < srcArray.length && !isOpeningUIRow(safeSrcSegmentAt(nextSlideIdx)) &&
            !isPlayableContentSegment(safeSrcSegmentAt(nextSlideIdx))) {
            nextSlideIdx++;
        }
    }
    var entrySeg = safeSrcSegmentAt(nextSlideIdx);
    var forceZeroMenuEntry = shouldApplyForceZeroForSlide(entrySeg, nextSlideIdx);
    if (forceZeroMenuEntry && CONTINUOUS_VIDEO_PLAYBACK && freezeMarkers.length > 0) {
        currentSlide = nextSlideIdx;
        $('#lessonMenuPage').css('display', 'none');
        $('#lesson').css('display', 'block');
        states.menu = false;
        clickedLink = false;
        logPlayerMarkerDebug({
            event: "menu_lesson_entry",
            entryPath: "interactive_force_zero_start",
            currentSlide: currentSlide,
            forceFirstChapterStartAtZero: true,
            clickAction: "menu_direct_interactive_entry_at_zero",
        });
        updateVideoId(true);
        return;
    }
    logPlayerMarkerDebug({
        clickedElement: baseClickDebug.clickedElement,
        currentSlide: baseClickDebug.currentSlide,
        clickAction: enteringFromMenu ? "advance_chapter_row_menu_navigation" : "advance_chapter_row",
    });
	currentSlide++;
    if (Array.isArray(srcArray) && currentSlide > 0 && currentSlide < srcArray.length) {
        while (currentSlide < srcArray.length && !isOpeningUIRow(safeSrcSegmentAt(currentSlide)) && !isPlayableContentSegment(safeSrcSegmentAt(currentSlide))) {
            currentSlide++;
        }
    }
	update(true); // Go to FindMe2
}

//Go to previous slide
function backSlide() {
    if (!Array.isArray(srcArray) || currentSlide <= 1) return;
    var curBack = safeSrcSegmentAt(currentSlide);
    if (curBack && curBack.loop) {
        currentSlide--;
    }
    currentSlide--;
    while (currentSlide > 0 && !isOpeningUIRow(safeSrcSegmentAt(currentSlide)) && !isPlayableContentSegment(safeSrcSegmentAt(currentSlide))) {
        currentSlide--;
    }
    if (currentSlide < 1) {
        currentSlide = 1;
    }
    var bs = safeSrcSegmentAt(currentSlide);
    if (bs && bs.loop) {
        update(true);
    }
    else {
        update(false);
    }
}

// Global variables for jQuery mouseovers
var isSlowerOn = true;
var isFasterOn = true;

//Toggle Rate. Current speeds available:  0.5x, 1x, 2x
function slowDown(vidRate) {
    var rate = document.getElementById(vidRate);
	if (rate.playbackRate > 1) {
		rate.playbackRate -= 1;
        btnFaster.style.opacity = "1.0"; // 1x
        isFasterOn = true;
    }
    else if (rate.playbackRate == 1) {
		rate.playbackRate -= 0.5;
        btnSlower.style.opacity = "0.6"; // 0.5x
        isSlowerOn = false;
    }
}

function speedUp(vidRate) {
    var rate = document.getElementById(vidRate);
	if (rate.playbackRate < 1) {
		rate.playbackRate += 0.5;
        btnSlower.style.opacity = "1.0"; // 1x
        isSlowerOn = true;
    }
    else if (rate.playbackRate == 1) {
        rate.playbackRate += 1;
        btnFaster.style.opacity = "0.6"; // 2x
        isFasterOn = false;
    }
}

//Side Lesson Block
var sideVid = null;
var currentSlideSide = 0;
const firstSlideSide = 0;
var lastSlideSide = 0;
var sideSrcArray = null;
var sideId = '';

function openSide(sideIdString, sideVidId, sideArray) {
    sideId = sideIdString;
    
    $(sideId).fadeIn(); // automatically sets display = block
	$('#lesson').css('display', 'none');

	sideVid = document.getElementById(sideVidId);
	sideSrcArray = sideArray;
	lastSlideSide = sideSrcArray.length - 1;
	nextSlideSide(); // automatically advance slide and start playing
}

function closeSide() {
    $('#lesson').fadeIn(); // automatically sets display = block
    $(sideId).css('display', 'none');

	// reset values
	sideVid = null;
	currentSlideSide = 0;
	lastSlideSide = 0;
	sideSrcArray = null;
	sideId = '';
}

function nextSlideSide() {
	currentSlideSide++;
    
    if (currentSlideSide == sideSrcArray.length) {
        closeSide();
    }
    else {
        if (sideSrcArray[currentSlideSide].src_start != null) {
            sideVid.currentTime = sideSrcArray[currentSlideSide].src_start;
            console.log(currentSlideSide);
        }
        else {
            console.error("Invalid sideSrcArray[currentSlideSide]src_start. currentSlide = " + currentSlideSide);
        }
        try {
            sideVid.play();

            sideVid.addEventListener("timeupdate", function () {
                // if finished playing clip (reach src_end)
                if (sideSrcArray &&
                    this.currentTime >= sideSrcArray[currentSlideSide].src_end) {
                    // if next slide is a loop, then autoplay next slide
                    if (currentSlideSide + 1 <= lastSlideSide && 
                        sideSrcArray[currentSlideSide + 1].loop) {
                        currentSlideSide++;
                        playSideVid(true);
                    }
                    // if current slide is a loop, then loop
                    else if (sideSrcArray[currentSlideSide].loop) {
                        playSideVid(true);
                    }
                    // if last slide, automatically close side
                    else if (currentSlideSide == lastSlideSide) {
                        closeSide();
                    }
                    else {
                        this.pause();
                    }
                }
            });
        }
        catch (err) { console.log(err); }
    }
}

function backSlideSide() {
    if (currentSlideSide > 0) {
        if (sideSrcArray[currentSlideSide].loop) {
            currentSlideSide--;
        }
        currentSlideSide--;
    }
    
    if (currentSlideSide > 0) {
        console.log(currentSlideSide);
        playSideVid(false);
    }
    else {
        closeSide();
    }
}

function playSideVid(play) {
    if (play) {
		if (sideSrcArray[currentSlideSide].src_start != null) {
			sideVid.currentTime = sideSrcArray[currentSlideSide].src_start;
		}
		else {
			console.error("Invalid sideSrcArray/currentSlideSide/src_start. currentSlideSide = " + currentSlideSide);
        }
		try {
			sideVid.play();
            console.log("sideplay");
		}
		catch (err) { console.log(err); }
	}
	else{
		//Go to end of last clip
		if (sideSrcArray[currentSlideSide].src_end) {
			sideVid.currentTime = sideSrcArray[currentSlideSide].src_end;
		}
		else {
			console.error("Invalid sideSrcArray[currentSlideSide]src_end. currentSlideSide = " + currentSlideSide);
        }
	}
}
// End Side Lesson Block

//JQuery Button Implementation
$(function(){
    
	//LessonMenu BTN_ToCentralMenu mouseover
	$("#btnToCentralMenu").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_ToCentralMenuOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_ToCentralMenuHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_ToCentralMenuOver.jpg'); },
		mouseleave: function () { $(this).attr('src', '../../../../CommonFiles/Buttons/BTN_ToCentralMenu.jpg'); }
	});
    
	//LessonMenu BTN_TogTextLessonMenuT mouseover
	$("#btnTogTextLessonMenuT").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuTOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuTHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuTOver.jpg'); },
		mouseleave: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuT.jpg'); }
	});
    
	//LessonMenu BTN_TogTextLessonMenuX mouseover
	$("#btnTogTextLessonMenuX").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuXOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuXHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_TogLessonMenuXOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_TogLessonMenuX.jpg'); }
	});
    
    //LessonMenu BTN_ToPopUps mouseover
    $("#btnToPopUps").on({
        mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_PopUpOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_PopUpHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_PopUpOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_PopUp.jpg'); }
    });
    
	//LessonMenu BTN_Excerpts mouseover
	$("#btnExcerpts").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_ExcerptsOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_ExcerptsHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_ExcerptsOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Excerpts.jpg'); }
	});
    
	//LessonMenu BTN_Questions mouseover
	$("#btnQuestions").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_QuestionsOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_QuestionsHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_QuestionsOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Questions.jpg'); }
	});

	//LessonMenu BTN_Feedback mouseover
	$("#btnFeedback").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_FeedbackOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_FeedbackHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_FeedbackOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Feedback.jpg'); }
	});

	//Lesson BTN_Back mouseover
	$("#btnBack").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_BackOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_BackHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_BackOver.jpg'); },
		mouseleave: function () { $(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Back.jpg'); }
	});
    
	//Lesson BTN_LessonMenu mouseover
	$("#btnLessonMenu").on({
		mouseup: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_LessonMenuOver.jpg'); },
		mousedown: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_LessonMenuHit.jpg'); },
		mouseenter: function () {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_LessonMenuOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_LessonMenu.jpg'); }
	});

	//Lesson BTN_Fast mouseover
	$("#btnFaster").on({
		mouseup: function () { if (isFasterOn) {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_FastOver.jpg');} },
		mousedown: function () { if (isFasterOn) {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_FastHit.jpg');} },
		mouseenter: function () { if (isFasterOn) {$(this).attr('src','../../../../CommonFiles/Buttons/BTN_FastOver.jpg');} },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Fast.jpg'); }
	});

	//Lesson BTN_Slow mouseover
	$("#btnSlower").on({
		mouseup: function () { if (isSlowerOn) $(this).attr('src','../../../../CommonFiles/Buttons/BTN_SlowOver.jpg'); },
		mousedown: function () { if (isSlowerOn) $(this).attr('src','../../../../CommonFiles/Buttons/BTN_SlowHit.jpg'); },
		mouseenter: function () { if (isSlowerOn) $(this).attr('src','../../../../CommonFiles/Buttons/BTN_SlowOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Slow.jpg'); }
	});

	//Lesson BTN_BlindScript mouseover
	$("#btnBlindScript").on({
		mouseup: function () { if (isSlowerOn) $(this).attr('src','../../../../CommonFiles/Buttons/BTN_BlindScriptOver.jpg'); },
		mousedown: function () { if (isSlowerOn) $(this).attr('src','../../../../CommonFiles/Buttons/BTN_BlindScriptHit.jpg'); },
		mouseenter: function () { if (isSlowerOn) $(this).attr('src','../../../../CommonFiles/Buttons/BTN_BlindScriptOver.jpg'); },
		mouseleave: function () {$(this).attr('src', '../../../../CommonFiles/Buttons/BTN_BlindScript.jpg'); }
	});

	// Normal back button
	$('#btnBack').on('click', function(e){
        if (CONTINUOUS_VIDEO_PLAYBACK) {
            if (e && typeof e.preventDefault === "function") e.preventDefault();
            if (e && typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
            return;
        }
		backSlide();
	});
});

// Side lesson buttons
$(function () {
	// Back Button for sides
	$(".btnSideBack").on({
		mouseup: function () { $(this).attr('src', '../../../../CommonFiles/Buttons/BTN_BackOver.jpg'); },
		mousedown: function () { $(this).attr('src', '../../../../CommonFiles/Buttons/BTN_BackHit.jpg'); },
		mouseenter: function () { $(this).attr('src', '../../../../CommonFiles/Buttons/BTN_BackOver.jpg'); },
		mouseleave: function () { $(this).attr('src', '../../../../CommonFiles/Buttons/BTN_Back.jpg'); }
	});
});
// End side lesson buttons

document.onkeydown=function(e){
    switch(e.keyCode){
        case 13:
		//'Enter' keyCode
        if (sideVid){
            nextSlideSide();
            console.log('enter side');
        }
        else {
            nextSlide();
            console.log('enter');
        }
		break;

		case 32:
		//'SpaceBar' keyCode
        if (sideVid){
            nextSlideSide();
            console.log('space key side');
        }
        else {
            nextSlide();
            console.log('space keystroke');
        }
		break;

		case 39:
		//right arrow
        if (sideVid){
            nextSlideSide();
            console.log('right arrow side');
        }
        else {
            nextSlide();
            console.log('right arrow');
        }
		break;

		case 34:
		//'PgDn' keyCode
        if (sideVid){
            nextSlideSide();
            console.log('pgdn side');
        }
        else {
            nextSlide();
            console.log('PgDn');
        }
		break;

		case 37:
		//left arrow
        if (sideVid){
            backSlideSide();
            console.log('left arrow side');
        }
        else if (CONTINUOUS_VIDEO_PLAYBACK) {
            goBackToPreviousFreezeAndPlay("back_key_left");
        }
        else {
            backSlide();
            console.log('left arrow');
        }
		break;

		case 33:
		//'PgUp' keyCode
        if (sideVid){
            backSlideSide();
            console.log('pgup side');
        }
        else if (CONTINUOUS_VIDEO_PLAYBACK) {
            goBackToPreviousFreezeAndPlay("back_key_pgup");
        }
        else {
            backSlide();
            console.log('PgUp');
        }
		break;

/*		case 77:
		//'ctrlM' keyCode
		backMenu();
		console.log('M keystroke');
		break;
*/	}
}

/* Size each instructional video to the largest box that fits the viewport
   at the file's own ratio. The element box stays the painted frame so the
   card mask, which copies getBoundingClientRect, does not letterbox. */
function fitInstructionalVideoElement(video) {
	if (!video || !(Number(video.videoWidth) > 0) || !(Number(video.videoHeight) > 0)) return;
	var scale = Math.min(window.innerWidth / video.videoWidth, window.innerHeight / video.videoHeight);
	if (!isFinite(scale) || scale <= 0) return;
	video.style.width = Math.floor(video.videoWidth * scale) + 'px';
	video.style.height = Math.floor(video.videoHeight * scale) + 'px';
}

function fitInstructionalVideos() {
	var nodes = document.querySelectorAll('video.video');
	for (var i = 0; i < nodes.length; i++) fitInstructionalVideoElement(nodes[i]);
	if (typeof positionCardMaskOverVideo === 'function') positionCardMaskOverVideo();
}

window.addEventListener('resize', fitInstructionalVideos);
document.addEventListener('loadedmetadata', function (event) {
	if (event.target && event.target.tagName === 'VIDEO') fitInstructionalVideos();
}, true);
