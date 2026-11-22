'use strict';
/**
 * RideTube - search and play videos through the car daemon jap-ridetube-d (ytd.js, a root service), which
 * fetches them on the car itself, plays the sound through BMW's own media player (the car's audio source)
 * and decodes the picture (ytdec) into
 * /dev/shm/mgu-video-ridetube, which the renderer (mgu-render) draws in this app's layer (op 19).
 *
 * Screens (a TV-style dark look: navy, neon pink and cyan, big 16:9 tiles):
 *   VIEW  (first) drawn page. Browsing: an icon rail on the left (Search = the HMI menu, Home, Subscriptions,
 *         Watch later; the page shown lit, a pink mark) and, right of it, rows of tiles: a 320 x 180
 *         thumb (its length in a pill), the title in up to two lines, "channel · 125K views · 1 day ago".
 *           home     shelves, each titled, turned sideways on their own: Continue watching, the account's
 *                    Home shelves (daemon `feed` shelves; an older daemon: its flat list as a grid), Watch later
 *           subs     the account's Subscriptions shelves (or the flat list as a grid)
 *           wl / results   a grid, four a row: Watch later, a search's results
 *           Not signed in, on a feed page: the sign-in card, a QR code for google.com/device and the code to
 *           enter there (the daemon's TV device sign-in: it keeps the account, the app never sees a token).
 *           The page scrolls (a finger, the controller turned on the page); the controller pushed or turned onto
 *           a tile brings it into view (ctx.onPageFocus), the arrows at a shelf's edges turn it for a finger.
 *           Thumbs are asked only for the tiles drawn, and drawn from a pool of 56 picture ids.
 *           player   where the kit runs the screen: the video over the whole screen (no header, no bar), under
 *                    the overlay: back to the list and the title / channel (top), -10 s, play / pause,
 *                    +10 s (middle), the progress bar with the times (bottom). A tap or the controller shows
 *                    it; it hides 4 s later while the picture plays (a tap beside the controls hides it at once);
 *                    preparing, paused, driving or no picture: it stays, with the "Preparing... N %" ring.
 *                    The controller pushed left goes back to the list (the HMI's BACK key closes the screen).
 *                    Where the HMI runs the screen: the video in a box under the header, over the HMI's bar.
 *         bar: none where the kit runs the screen (the rail and the overlay have its jobs; a "Playing" rail entry
 *         while something plays), so the pages reach the screen's bottom. Where the HMI runs the screen: all five
 *         (Play/Pause, -10 s, +10 s, the list / Now playing, Search), and the header has the page tabs (G.frame).
 *   MAIN  HMI menu (Search): the HMI's speller, Now playing, Results, Home, Subscriptions, Watch later, recent
 *         searches / suggestions, then Sign in / Sign out (pressed twice).
 *
 * Video only while parked (kit parked.js), unless the "Video while driving" setting is on (for a car coded
 * for video in motion): driving off turns the picture off (daemon `video off`,
 * renderer DROP_VIDEO), the sound plays on; parked again, it comes back. The app stays ACTIVE
 * while hidden as long as sound plays (ctx.background), because closing the socket stops playback.
 * Never exits: every handler logs its errors.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const QR = require('./kit/qr');
const { setImage } = require('./kit/record');
const { HMI } = require('./kit/display');
const { tr, short } = require('./tr');
const Parked = require('./kit/parked');
const { Touchpad, TouchMode, MODE: PAD_MODE } = require('./kit/touchpad');
const { Ctl, Model, clock, SERVICE_NEED, SOCKET, FEEDS, SHELF_MAX } = require('./yt');
const { spell } = require('./speller');
const { listSheet } = require('./kit/sheet');

const W = 1600, H = 520;
const BOX = { x: 12, y: 38, w: 1576, h: 432 };          // the video, in the page's visible part (y 38..520)
const VID = 1, VPATH = process.env.MGU_YT_VIDEO || '/dev/shm/mgu-video-ridetube';     // (env: tests)
const POOL0 = 8, POOL = 56;                               // picture ids POOL0.. for the thumbs drawn (a pool, by video)
const TOP = 38;                                          // the page shows from here down (the kit: y 38..520 + extra)
const RAIL_W = 116;                                      // the icon rail, x 12..116
const X0 = 136, TW = 320, TH = 180, PITCH = 348, PER_ROW = 4;   // tiles: 16:9 thumbs, four a row, the fifth peeking
const TILE_H = TH + 98, HEAD_H = 50, SHELF_GAP = 30, GRID_GAP = 22;   // a tile with its text; a shelf's title row
const VOL_MS = 2000;                                     // 10.1.0: the volume pill shows this long after a change
// shortcut (as JustAnotherPU's 0.5.0): the car's top volume is not known yet; the bar grows past it - set it when measured
const VOL_MAX = 40;
const SKIP_HOLD_MS = 600;                                // 10.1.0: -10 s / +10 s held this long: previous / next video
const OVERLAY_MS = 4000;                                 // the player's controls hide this long after a tap (playing)
const SEARCH_MS = 8000;                                  // a search with no answer by then is an error on screen
const SUGGEST = ['Music', 'News', 'Cars', 'Podcasts', 'Comedy', 'Trailers'].map((x) => tr(x));
const SLOTS = ['BTN_S1', 'BTN_S2', 'BTN_S3', 'BTN_S4', 'BTN_S5', 'BTN_S6'];
const TABS = ['home', 'subs', 'wl'];
const NAMES = { home: tr('Home'), subs: tr('Subscriptions'), wl: tr('Watch later'), results: tr('Results'), settings: tr('Settings'), queue: tr('Queue') };
const FEED_MS = 15000;                                   // a feed with no answer by then is an error on screen
const SIGNIN_URL = 'https://www.google.com/device';

process.on('uncaughtException', (e) => { try { mgu.log.error('uncaught', e); } catch (x) { /* nothing left to log with */ } });

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const parked = Parked.watch(ctx, log, { strict: true });
        // the drive lock: Video while driving counts only once switched on while parked, so a press while moving
        // cannot bring the picture up; switching it off works at once
        let videoDrivingOk = false;
        const noVideo = () => {
            const on = settings.get('video_driving') === true, moving = parked.moving();
            videoDrivingOk = moving ? videoDrivingOk && on : on;
            return moving && !videoDrivingOk;
        };

        /* ---------- the daemon ---------- */
        const ctl = new Ctl(process.env.MGU_YT_SOCKET || SOCKET, log);
        const model = new Model((o) => ctl.send(o));
        let mode = 'home', browse = 'home', dirty = true;   // browse: the list the player goes back to
        const changed = () => { dirty = true; if (ctx.background) ctx.background('playing', model.active()); labels(); leftPlay(); leftPlayerCheck(); };
        if (settings.onChange) settings.onChange(() => { dirty = true; });     // (the settings sheet's, the Settings page's: drawn at once)
        const isFeed = (m) => FEEDS.indexOf(m) >= 0;
        // a feed tab: signed in, (re)load it; signed out, ask for a sign-in code (the daemon says the one shown again).
        // A new device flow starts only from here (show), the account button or the page's "tap" - never on its own
        const openFeed = () => {
            if (!isFeed(mode)) return;
            if (model.auth.state !== 'signed_in') { model.authStart(); return; }
            model.feed(mode);
            if (mode === 'home') model.feed('wl', true);                 // (Home's shelf: Watch later's first page)
            if (mode === 'subs') model.loadChannels();                    // Home's last shelf (one request at a time: idempotent)
        };
        const backKey = {};                              // page -> the tile the controller was on when it was left
        // 10.0.0 (owner, 21.11.2026: «выхожу из видео, но не выхожу из программы, звук продолжает идти»): leaving the
        // player for a page of the app pauses it, as leaving the app does (the same setting, Pause on leaving); one
        // still preparing pauses once it starts. Back in the player (Now playing), a video paused so plays on.
        let leftPlayer = null;                           // {id, prep}: paused (or to pause) by leaving the player
        function leavePlayer() {
            if (settings.get('stop_on_leave') === false) return;
            if (model.state === 'playing') { log.info('left the player: paused'); model.pause(); leftPlayer = { id: model.id, prep: false }; }
            else if (model.state === 'preparing') leftPlayer = { id: model.id, prep: true };
        }
        function leftPlayerCheck() {
            if (!leftPlayer || !leftPlayer.prep || model.state === 'preparing') return;
            leftPlayer.prep = false;
            if (model.state === 'playing' && mode !== 'player' && model.id === leftPlayer.id) { log.info('left the player while preparing: paused'); model.pause(); }
        }
        function show(m) {
            if (m !== mode) { dirty = true; if (laid.mode === mode && laid.where[focusKey]) backKey[mode] = focusKey; }   // (a tile of this page)
            const was = mode;
            mode = m;
            if (m !== 'player') browse = m; else wake();
            if (was === 'player' && m !== 'player') leavePlayer();
            else if (m === 'player' && was !== 'player' && leftPlayer) {
                const lp = leftPlayer; leftPlayer = null;
                if (!lp.prep && model.state === 'paused' && model.id === lp.id) { log.info('back in the player: plays on'); model.toggle(); }
            }
            openFeed(); sync(); labels();
        }
        function goBack(m) {
            show(m);
            if (backKey[m] && ctx.focus) ctx.focus(backKey[m]);
        }
        ctl.on('up', () => { model.setConnected(true); changed(); });
        ctl.on('down', () => { model.setConnected(false); changed(); });
        ctl.on('msg', (m) => {
            model.onMsg(m);
            if (m.ev === 'error') log.warn('jap-ridetube-d: ' + m.msg);
            if (m.ev === 'state') log.info('jap-ridetube-d: ' + m.state + (m.id ? ' ' + m.id : ''));
            if (m.ev === 'auth') { log.info('jap-ridetube-d: account ' + m.state); if (m.state === 'signed_in') openFeed(); }
            changed();
        });
        ctl.connect();

        /* ---------- hidden channels (a channel page's Hide), members-only videos (a setting) ---------- */
        const HIDDEN = path.join(ctx.dataDir, 'hidden.json');
        let hidden = [];
        try { hidden = JSON.parse(fs.readFileSync(HIDDEN, 'utf8')).filter((s) => typeof s === 'string'); } catch (e) { /* none yet */ }
        function toggleHidden(name) {
            hidden = hidden.indexOf(name) >= 0 ? hidden.filter((x) => x !== name) : hidden.concat(name);
            try { fs.writeFileSync(HIDDEN, JSON.stringify(hidden)); } catch (e) { log.warn('hidden: ' + e.message); }
            dirty = true;
        }
        // what Home, Subscriptions, Watch later and Search show (a channel's own page shows all)
        const shown = (items) => items.filter((r) => hidden.indexOf(r.channel) < 0 && !(r.members && !settings.get('members')));

        /* ---------- searches: recent first, then suggestions ---------- */
        const RECENT = path.join(ctx.dataDir, 'recent.json');
        let recent = [];
        try { recent = JSON.parse(fs.readFileSync(RECENT, 'utf8')).filter((s) => typeof s === 'string').slice(0, SLOTS.length); } catch (e) { /* none yet */ }
        const slots = () => recent.concat(SUGGEST.filter((s) => recent.indexOf(s) < 0)).slice(0, SLOTS.length);
        const showSlots = () => slots().forEach((s, i) => ui.text(SLOTS[i], s));
        function search(q) {
            q = String(q || '').trim();
            if (!q) return;
            recent = [q].concat(recent.filter((s) => s.toLowerCase() !== q.toLowerCase())).slice(0, SLOTS.length);
            try { fs.writeFileSync(RECENT, JSON.stringify(recent)); } catch (e) { log.warn('recent: ' + e.message); }
            showSlots();
            model.search(q);               // (not sent: the results screen says why)
            show('results');
            ui.open('VIEW');
        }
        ui.onClick('BTN_SEARCH', () => spell(ctx.app, tr('Search videos'))
            .then((t) => search(t))
            .catch((e) => { log.error('speller', e); ui.text('MAIN_INFO', tr('The keyboard did not open: %s', e.message || e)); }));
        SLOTS.forEach((b, i) => ui.onClick(b, () => search(slots()[i])));
        ui.onClick('BTN_NOW', () => { show('player'); ui.open('VIEW'); });
        ui.onClick('BTN_RESULTS', () => { show('results'); ui.open('VIEW'); });
        [['BTN_HOME', 'home'], ['BTN_SUBS', 'subs'], ['BTN_WL', 'wl']].forEach(([b, m]) => ui.onClick(b, () => { show(m); ui.open('VIEW'); }));
        // Sign in: the Home tab shows how (after a failed try, asks again). Sign out: pressed twice within 5 s
        let signOutArmed = null;
        ui.onClick('BTN_ACCOUNT', () => {
            if (model.auth.state !== 'signed_in') { show('home'); model.authStart(true); ui.open('VIEW'); return; }
            if (!signOutArmed) { signOutArmed = setTimeout(() => { signOutArmed = null; labels(); }, 5000); labels(); return; }
            clearTimeout(signOutArmed); signOutArmed = null;
            model.signOut();
            labels();
        });
        showSlots();

        function info() {
            let s;
            if (!model.connected) s = tr('The RideTube service (jap-ridetube-d) is not running');
            else if (model.serviceOld()) s = oldText();
            else if (model.searchError) s = tr('Search: %s', model.searchError);
            else if (model.error) s = tr('Error: %s', model.error);
            else if (model.active()) s = (model.state === 'preparing' ? tr('Preparing %s %: ', Math.round(model.pct)) : model.state === 'paused' ? tr('Paused: ') : tr('Playing: ')) + model.title;
            else s = tr('Search, or pick a recent search below');
            ui.text('MAIN_INFO', s);
        }
        info();
        setInterval(() => { try { sleepTick(); model.checkSearch(Date.now(), SEARCH_MS); model.checkFeeds(Date.now(), FEED_MS); if (ui.isVisible('MAIN')) info(); } catch (e) { log.error('info', e); } }, 1000);

        /* ---------- playing ---------- */
        // the decoder's picture size. Full-screen layout: the whole screen, for the full view (ytdec fits, or
        // fills when that crops at most 15 %; the fill setting, on by default, always crops); the player draws the same frame
        // smaller (op 19 fits it into its box). The daemon has no rect change, so the size is the full view's
        // from the start. Else the box in screen pixels.
        function rect() {
            const pl = ctx.display && ctx.display.place, s = (pl && pl.scale) || 1;
            const even = (v, max) => Math.min(max, Math.max(16, Math.round(v / 2) * 2));
            if (pl && pl.full) return even(pl.w, 2048) + 'x' + even(pl.h, 2048);
            return even(BOX.w * s, 1920) + 'x' + even(BOX.h * s, 720);
        }
        // it: the tile tapped (its title and channel show while the video is prepared)
        // list: the row it was picked from; the videos after it play next when one ends (autoplay)
        const QUALITIES = ['auto', '720', '480', '360'];   // app.json's Video quality values, in the button's order
        // queue: the list's videos after the one playing (next first); prevs (10.1.0): those played before it, the nearest last
        let queue = [], prevs = [], nextAt = 0;
        // VPN build 0.3.20 - my queue (owner, 19.11.2026: pick the videos parked, then drive). The rail's Queue page: Pick videos
        // (then a tap on any tile adds it, again removes it), Play the queue, Clear; kept in data/queue.json. A video of it
        // that plays leaves it; played from it, the next of it follows (qMode), as the row's do otherwise.
        const QFILE = path.join(ctx.dataDir || '/tmp', 'queue.json'), Q_MAX = 50;
        let myQ = [], collect = false, clearArmed = 0, qMode = false;
        try { myQ = JSON.parse(fs.readFileSync(QFILE, 'utf8')).filter((r) => r && /^[\w-]{11}$/.test(r.id)).slice(0, Q_MAX); } catch (e) { /* none yet */ }
        const saveQ = () => { try { fs.writeFileSync(QFILE, JSON.stringify(myQ)); } catch (e) { log.warn('queue: ' + e); } };
        const inQ = (id) => myQ.findIndex((r) => r.id === id);
        function toggleQ(r) {
            const i = inQ(r.id);
            if (i >= 0) myQ.splice(i, 1);
            else if (myQ.length < Q_MAX) myQ.push({ id: r.id, title: r.title, channel: r.channel, duration_s: r.duration_s, meta: r.meta });
            saveQ(); dirty = true;
        }
        const nextUp = () => (qMode ? myQ[0] : queue[0]);
        const takeNext = () => (qMode ? myQ[0] : queue.shift());
        const playable = (r) => r && !r.act && /^[\w-]{11}$/.test(r.id);
        // step: Next / Previous / autoplay / Try again (what was played before is kept); else a video picked anew
        function play(id, it, list, fromQ, step) {
            show('player');
            qMode = !!fromQ;
            sleepHeld = false;
            if (inQ(id) >= 0) { myQ.splice(inQ(id), 1); saveQ(); }
            if (list) { const i = list.findIndex((r) => r.id === id); queue = list.slice(i + 1).filter(playable); prevs = list.slice(0, Math.max(0, i)).filter(playable); }
            else if (fromQ && !step) { queue = []; prevs = []; }
            else if (!step) prevs = [];
            nextAt = 0;
            if (model.id === id && model.active()) return;
            // driving (the picture is not shown): only the sound is fetched - a megabyte a minute instead of five to eight, no wait for the video
            model.play(id, rect(), settings.get('fill') !== false, it, { quality: settings.get('quality'), skip: sbSkip(), audio_only: noVideo() && settings.get('audio_drive') !== false });
        }
        // a sound-only play, the car parked: its video, asked for (not on its own: every red light would fetch it)
        const loadVideo = () => model.fullVideo(String(settings.get('quality') || 'auto'));
        // from render: ended with a next one -> 5 s to see what comes, then it plays (back to the list cancels)
        function autoNext() {
            if (model.state !== 'ended' || !nextUp() || mode !== 'player' || sleepEnd() || sleepHeld) { nextAt = 0; return null; }
            if (!nextAt) { nextAt = Date.now() + 5000; wake(); }
            if (Date.now() < nextAt) return nextUp();
            skipNext();
            return null;
        }
        // 10.1.0 (JustAnotherPU's 0.5.0, #18): Next and Previous - the podcast view's Next, autoplay, -10 s / +10 s held.
        // Next: the next video of the list it was picked from, or of my queue. Previous: back to the start when more
        // than 3 s in or nothing was played before it (as music players do), else the video before it (that one goes
        // back in front of the list, or of my queue)
        const current = () => model.item(model.id) || { id: model.id, title: model.title, channel: model.channel };
        function skipNext() {
            const r = nextUp();
            if (!r) return false;
            if (model.id) { prevs.push(current()); if (prevs.length > Q_MAX) prevs.shift(); }
            takeNext();
            play(r.id, r, null, qMode, true);
            return true;
        }
        function skipPrev() {
            if (!model.id) return false;
            if (model.elapsed > 3000 || !prevs.length) {
                if (model.state === 'playing' || model.state === 'paused') model.skip(-model.elapsed);
                else play(model.id, current(), null, qMode, true);              // ended or failed: from the start again
                return true;
            }
            const cur = current();
            if (!qMode) queue.unshift(cur);
            else if (inQ(cur.id) < 0) { myQ.unshift({ id: cur.id, title: cur.title, channel: cur.channel, duration_s: cur.duration_s, meta: cur.meta }); if (myQ.length > Q_MAX) myQ.pop(); saveQ(); }
            const r = prevs.pop();
            play(r.id, r, null, qMode, true);
            return true;
        }
        // VPN build 0.3.20 - the sleep timer (Settings): 15 / 30 / 60 min, or to the video's end; then a pause (no next video)
        const SLEEP = [0, 15, 30, 60, 'end'];
        let sleep = { v: 0, at: 0 }, sleepHeld = false;   // held: the timer stopped at a video's end - nothing follows it
        function nextSleep() {
            const v = SLEEP[(SLEEP.indexOf(sleep.v) + 1) % SLEEP.length];
            sleep = { v: v, at: typeof v === 'number' && v ? Date.now() + v * 60000 : 0 };
            dirty = true;
        }
        const sleepEnd = () => {   // to the video's end: it ended - the timer is done, nothing follows
            if (sleep.v !== 'end' || model.state !== 'ended') return false;
            sleep = { v: 0, at: 0 }; sleepHeld = true; model.toast = { text: tr('Sleep timer: stopped'), until: Date.now() + 8000 };
            return true;
        };
        function sleepTick() {
            if (!sleep.at || Date.now() < sleep.at) return;
            sleep = { v: 0, at: 0 };
            if (model.state === 'playing') model.toggle();
            model.toast = { text: tr('Sleep timer: paused'), until: Date.now() + 15000 };
            dirty = true;
        }
        const sleepLabel = () => (!sleep.v ? tr('off') : sleep.v === 'end' ? tr('to the video\'s end') : tr('%s min', Math.max(1, Math.ceil((sleep.at - Date.now()) / 60000))));
        let lastPlay = null, lastList = null, lastAcct = null;
        function labels() {
            const p = tr(model.state === 'playing' ? 'Pause' : 'Play');
            if (p !== lastPlay) { lastPlay = p; ui.text('BTN_PLAY', p); }
            const l = mode === 'player' ? NAMES[browse] : tr(model.active() ? 'Now playing' : 'Player');
            if (l !== lastList) { lastList = l; ui.text('BTN_LIST', l); }
            const a = tr(model.auth.state !== 'signed_in' ? 'Sign in' : signOutArmed ? 'Press again to sign out' : 'Sign out');
            if (a !== lastAcct) { lastAcct = a; ui.text('BTN_ACCOUNT', a); }
        }
        ui.onClick('BTN_PLAY', () => model.toggle());
        ui.onClick('BTN_RW', () => model.skip(-10000));
        ui.onClick('BTN_FF', () => model.skip(10000));
        ui.onClick('BTN_LIST', () => show(mode === 'player' ? browse : 'player'));
        if (ctx.onTab) ctx.onTab((i) => { if (TABS[i]) show(TABS[i]); });
        ui.onClick('BTN_FIND', () => ui.open('MAIN'));
        // where the kit runs the screen: no bar at all (the rail and the player's overlay do its jobs), so the
        // pages reach the screen's bottom; the HMI's own screen keeps all five
        if (ctx.hideButton) ['BTN_PLAY', 'BTN_RW', 'BTN_FF', 'BTN_LIST', 'BTN_FIND'].forEach((b) => ctx.hideButton(b, true));
        labels();

        /* ---------- the player's overlay (where the kit runs the screen): shown on a tap or the controller ---------- */
        // the knob turned on the progress bar: 10 s a detent, one seek once it rests 350 ms (the bar moves at once)
        let pend = 0, pendT = null;
        function turnSeek(d) {
            if (model.state !== 'playing' && model.state !== 'paused') return;
            pend += d * 10000; wake();
            clearTimeout(pendT);
            pendT = setTimeout(() => { const ms = pend; pend = 0; model.skip(ms); dirty = true; }, 350);
        }
        const shownAt = () => Math.max(0, Math.min(model.total > 0 ? model.total : Infinity, model.elapsed + pend));
        // preparing: its percentage, or the network lost and the daemon trying again
        // what the preparing is at (service 0.3.16 on): the stream lookup, the sound, the first seconds of the video
        const prepText = () => (model.retry ? tr('No connection - trying again (%s)...', model.retry)
            : model.stage === 'lookup' ? tr('Looking the video up on YouTube...')
                : tr({ audio: 'Loading the sound... %s %', video: 'Loading the video... %s %' }[model.stage] || 'Preparing... %s %', Math.round(model.pct || 0)));
        // a failed play: Try again (the same video, the queue kept)
        const again = () => { if (model.id) play(model.id, model.item(model.id), null, qMode, true); };
        /* ---------- SponsorBlock: per category Skip, a Skip button (ask) or Off (Settings) ---------- */
        const SB = [['sponsor', 'sponsor'], ['selfpromo', 'self-promotion'], ['interaction', 'subscribe reminder'], ['intro', 'intro'], ['outro', 'end cards'], ['music_offtopic', 'non-music part']];
        const sbMode = (cat) => settings.get('sb_' + cat) || 'off';
        const sbSkip = () => SB.map((c) => c[0]).filter((c) => sbMode(c) === 'skip');
        const sbName = (cat) => tr((SB.find((c) => c[0] === cat) || [0, 'segment'])[1]);
        const sbSegs = (ex) => ex.segments.filter((g) => sbMode(g[2]) !== 'off');
        const sbColor = (g) => (sbMode(g[2]) === 'ask' ? '#ffd400' : '#00d400');
        // the segment the clock is in whose category asks: its Skip button shows (and the overlay stays)
        function askSeg() {
            const ex = model.extras && model.extras.id === model.id ? model.extras : null, t = shownAt();
            if (!ex || (model.state !== 'playing' && model.state !== 'paused')) return null;
            return ex.segments.find((g) => sbMode(g[2]) === 'ask' && t >= g[0] && t < g[1] - 1000) || null;
        }
        const sbJump = (g) => () => model.skip(g[1] - shownAt());

        /* ---------- leaving the app (VPN build, setting "Pause when leaving the app"): none of its screens shown for
         * 2 s, it pauses; a video still being prepared then pauses once it starts. Played again from elsewhere (the
         * car's media controls) while away, it plays on: only the leaving pauses ---------- */
        let awayT = null, awayPrep = false, appHidden = false;
        // the HMI can keep a screen in the app's stack (so "visible") behind Home: the app's own hide counts too
        const oursShown = () => !appHidden && ['VIEW', 'MAIN'].some((n) => ui.isVisible(n));
        const leaveOn = () => settings.get('stop_on_leave') !== false;
        function leftCheck() {
            clearTimeout(awayT); awayT = null; awayPrep = false;
            if (oursShown() || !leaveOn()) return;
            awayT = setTimeout(() => {
                awayT = null;
                if (oursShown() || !leaveOn()) return;
                if (model.state === 'playing') { log.info('left the app: paused'); note('пауза'); model.toggle(); }
                else if (model.state === 'preparing') { note('пауза после подготовки'); awayPrep = true; }
                else note('не играло: ' + model.state);
            }, 2000);
        }
        function leftPlay() {
            if (!awayPrep || model.state === 'preparing') return;
            awayPrep = false;
            if (model.state === 'playing' && !oursShown() && leaveOn()) { log.info('left the app while preparing: paused'); model.toggle(); }
        }
        // Exit (the rail, the HMI menu): the video stops (the sound and the car's audio source released, nothing
        // plays on hidden) and the app's screens close. The process stays, as MainApp wants: opened again, the list
        function exit() {
            log.info('exit: stopped, screens closed');
            queue = []; nextAt = 0; awayPrep = false;
            model.stop();
            show(browse);
            ['MAIN', 'VIEW'].forEach((n) => Promise.resolve(ui.close(n)).catch((e) => log.warn('exit: close ' + n + ': ' + e)));
        }
        ui.onClick('BTN_EXIT', () => exit());
        ui.onVisible((name, v) => { note(name + (v ? '+' : '-')); if (v) appHidden = false; leftCheck(); });
        if (ctx.app && ctx.app.on) ctx.app.on('changeVisibility', (d) => {
            const v = !(d && d.visible === false);
            note('app' + (v ? '+' : '-'));
            appHidden = !v;
            leftCheck();
        });
        if (ui.onFocus) ui.onFocus((name, on) => note(name + (on ? ' фокус' : ' под окном')));

        /* ---------- diagnostics on the player (VPN build, while the car's problems are found without SSH): what the
         * picture, the leaving and the battery go by, one line under the title. Russian only, as the build ---------- */
        const seen = [];
        function note(s) { seen.push([Date.now(), s]); if (seen.length > 5) seen.shift(); dirty = true; }
        let prepFrom = 0;
        function diag() {
            if (settings.get('diag') !== true) return [];
            const t = Date.now(), sp = parked.speed(), age = parked.age();
            let file = 'нет';
            try { file = fs.statSync(VPATH).isFile() ? 'есть' : 'нет'; } catch (e) { /* none */ }
            const g = gpu(), lim = Number(settings.get('battery'));
            const sc = ['VIEW', 'MAIN', 'SETTINGS'].map((n) => n + (ui.isVisible(n) ? (ui.hasFocus && !ui.hasFocus(n) ? '(под окном)' : '+') : '-')).join(' ');
            const a = [
                'скорость ' + (sp === null ? 'нет' : Math.round(sp) + ' км/ч ' + Math.round(age / 1000) + ' с назад') + (parked.moving() ? ' (едем)' : ''),
                sc + (appHidden ? ' app-' : ''),
                'GPU ' + (g ? 'да' : 'нет') + ', файл видео ' + file + ', картинка ' + (videoShown ? 'да' : 'нет'),
                'АКБ ' + (soc === null ? '?' : soc + ' %') + (lim ? ' (пауза ниже ' + lim + ')' : ''),
                model.state === 'preparing' && prepFrom ? 'подготовка ' + Math.round((t - prepFrom) / 1000) + ' с' : model.state,
                'видео загружено ' + (model.fetched === null ? 'всё' : 'до ' + clock(model.fetched)) + (model.buffering ? ' (ждём)' : ''),
            ];
            const ev = 'события: ' + (seen.length ? seen.map((e) => Math.round((t - e[0]) / 1000) + ' с ' + e[1]).reverse().join(', ') : '-');
            return [a.slice(0, 3).join(' · '), a.slice(3).concat([ev]).join(' · ')];
        }
        setInterval(() => {
            if (model.state === 'preparing') { if (!prepFrom) prepFrom = Date.now(); } else prepFrom = 0;
            if (mode === 'player' && overlay()) dirty = true;     // the line's seconds
        }, 1000);

        /* ---------- the 12 V battery while parked: a warning 5 points above the setting's level, paused below it ---------- */
        let soc = null, socWarned = false;
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusBattery2: (v) => { const k = v && v.conditionBatteryChargingCondition; if (typeof k === 'number' && k > 0 && k <= 100) soc = k; },
        }, log, { pollMs: 10000 })).catch((e) => log.warn('battery: ' + e));
        function batteryGuard() {
            const lim = Number(settings.get('battery'));
            if (!lim || soc === null) return;
            if (soc >= lim + 5) socWarned = false;
            if (parked.moving() || model.state !== 'playing') return;          // driving charges it
            if (soc < lim) {
                model.toggle();
                note('АКБ ' + soc + ' %: пауза');
                model.toast = { text: tr('12 V battery at %s % - paused. Start the car to keep watching', soc), until: Date.now() + 15000, warn: true };
            } else if (soc < lim + 5 && !socWarned) {
                socWarned = true;
                model.toast = { text: tr('12 V battery at %s % - it pauses at %s %', soc, lim), until: Date.now() + 8000, warn: true };
            } else return;
            wake(); changed();
        }
        setInterval(() => { try { batteryGuard(); } catch (e) { log.error('battery', e); } }, 1000);
        let ovUntil = 0, qrUntil = 0;   // qrUntil: the On phone QR card shows until then
        function wake() { ovUntil = Date.now() + OVERLAY_MS; dirty = true; }
        // 10.1.0 (JustAnotherPU's 0.5.0, #18): -10 s / +10 s, a tap (finger or the controller's press) seeks 10 s; held
        // SKIP_HOLD_MS the button turns into previous / next video (it shows it), and letting go takes it. With nothing
        // to go on to, +10 s held stays +10 s. skipHold: {dir, armed, t} while held
        let skipHold = null;
        const skipHeld = (dir) => !!skipHold && skipHold.dir === dir && skipHold.armed;
        const skipBtn = (dir) => (down, on) => {
            if (down) {
                clearTimeout(skipHold && skipHold.t);
                const h = skipHold = { dir, armed: false, t: null };
                h.t = setTimeout(() => { if (skipHold === h && (dir < 0 || nextUp())) { h.armed = true; wake(); } }, SKIP_HOLD_MS);
                wake(); return;
            }
            const h = skipHold;
            skipHold = null;
            if (!h || h.dir !== dir) return;
            clearTimeout(h.t);
            if (on !== false) {
                if (!h.armed) model.skip(dir * 10000);
                else if (dir < 0) { log.info('held -10 s: previous'); skipPrev(); }
                else { log.info('held +10 s: next'); skipNext(); }
            }
            wake();
        };
        // it stays while there is no moving picture to look at
        // the sound and the picture waiting for the video still being fetched (a seek past it, a slow link): the overlay says so
        const loading = () => model.state === 'playing' && model.buffering && !noVideo();
        // 10.0.0: how long the wait is («ещё N с»; before: «0:46 из 0:38», which read as fetched past the point)
        const waitText = () => model.waitTo !== null && model.fetched !== null && model.waitTo > model.fetched
            ? tr('Loading the video: %s s more', Math.max(1, Math.ceil((model.waitTo - model.fetched) / 1000)))
            : tr('Loading the video up to here: %s of %s', clock(model.fetched || 0), clock(model.elapsed));
        const pinned = () => model.state !== 'playing' || !videoShown || noVideo() || !!askSeg() || loading() || !!skipHold;
        const overlay = () => pinned() || Date.now() < ovUntil || Date.now() < qrUntil;
        // a tap beside the controls (no target): hides them
        if (ctx.onTap) ctx.onTap(() => { if (mode === 'player' && !pinned() && overlay()) { ovUntil = 0; dirty = true; } });
        // the controller pushed left in the player: back to the list it came from; pushed left at a channel's
        // edge (the rail): back to Subscriptions. Both put the controller back on the tile it left from
        if (ctx.onBack) ctx.onBack((edge) => {
            if (mode === 'player') { goBack(browse); return true; }
            if (mode === 'channel' && edge) { goBack(chanFrom); return true; }
            return false;
        });

        /* ---------- video gate: on screen and parked; else off (sound plays on) ---------- */
        let ino = null, videoShown = false;
        const gpu = () => (ctx.display && ctx.display.gpu && ctx.display.gpu.native ? ctx.display.gpu : null);
        function sync() {
            const shown = ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW'));
            const want = mode === 'player' && shown && !noVideo();
            model.setWantVideo(want);
            // the file ytdec writes; a new one (ytdec restarted) is named to the renderer again
            let cur = null;
            if (want && (model.state === 'playing' || model.state === 'paused')) {
                try { const st = fs.statSync(VPATH); cur = st.isFile() ? st.ino : null; } catch (e) { cur = null; }
            }
            const g = gpu();
            if (g) {
                if (!cur || cur !== ino) g.dropVideo(VID);
                if (cur) g.video(VID, VPATH);
            }
            ino = cur;
            const on = !!(cur && g);
            if (on !== videoShown) { videoShown = on; dirty = true; }
        }
        setInterval(() => { try { sync(); } catch (e) { log.error('sync', e); } }, 250);
        ui.onVisible((name, v) => { if (name === 'VIEW') { sync(); dirty = true; } });
        if (ui.onFocus) ui.onFocus(() => sync());
        if (ctx.onLayout) ctx.onLayout(() => { dirty = true; });

        /* ---------- drawing ---------- */
        const fit = (cv, s, size, w, opts) => {
            s = String(s || '');
            if (cv.textWidth(s, size, opts) <= w) return s;
            let lo = 0, hi = s.length;
            while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cv.textWidth(s.slice(0, m) + '…', size, opts) <= w) lo = m; else hi = m - 1; }
            return s.slice(0, lo).replace(/\s+$/, '') + '…';     // (no trimEnd on the unit's Node 8)
        };
        const LIT = { literal: true }, LITB = { literal: true, font: 'bold' };
        const C = { bg: '#0b0f1e', card: '#1a2038', ph: '#232a46', text: '#f1f3ff', dim: '#a4abc8', red: '#ff3f8e', cyan: '#3ad6ff', amber: '#ffd36b' };   // red: the accent (neon pink)
        const browsing = () => mode !== 'player';

        // thumbs: a pool of picture ids by video, least recently drawn reused (the renderer holds 64 pictures an app)
        const pool = new Map(), free = Array.from({ length: POOL }, (_, i) => POOL0 + i);
        let frameNo = 0;
        function slot(id, th) {
            let e = pool.get(id);
            if (!e) {
                let pid = free.pop();
                if (pid === undefined) {
                    let old = null;
                    pool.forEach((x, k) => { if (x.t < frameNo && (!old || x.t < pool.get(old).t)) old = k; });
                    if (!old) return null;                 // all drawn in this frame already
                    pid = pool.get(old).pid; pool.delete(old);
                }
                pool.set(id, e = { pid, th: null, t: 0 });
            }
            if (e.th !== th) { e.th = th; setImage(e.pid, th.w, th.h, th.buf); }
            e.t = frameNo;
            return e.pid;
        }

        // a title in at most two lines of TW px (the second one ellipsised), cached by title
        const wraps = new Map();
        function wrap(cv, s) {
            let v = wraps.get(s);
            if (v) return v;
            const words = s.split(/\s+/).filter(Boolean);
            let l1 = '', i = 0;
            for (; i < words.length; i++) { const t = l1 ? l1 + ' ' + words[i] : words[i]; if (cv.textWidth(t, 24, LITB) > TW) break; l1 = t; }
            let rest = words.slice(i).join(' ');
            if (!l1 && rest) {                           // one word wider than the tile: cut it
                let n = rest.length;
                while (n > 1 && cv.textWidth(rest.slice(0, n), 24, LITB) > TW) n--;
                l1 = rest.slice(0, n); rest = rest.slice(n);
            }
            v = rest ? [l1, fit(cv, rest, 24, TW, LITB)] : [l1];
            if (wraps.size > 400) wraps.clear();
            wraps.set(s, v);
            return v;
        }
        if (ctx.onLayout) ctx.onLayout(() => wraps.clear());          // (text widths follow the scale)

        // a play triangle pointing right, centred on cx, cy, s px tall
        const tri = (cv, cx, cy, s, c) => cv.quad([[cx - s * 0.38, cy - s / 2], [cx + s * 0.5, cy], [cx - s * 0.38, cy + s / 2], [cx - s * 0.38, cy - s / 2]], c);
        // Try again: a circle arrow (cv.arc's ring, its head at the top)
        const retryGlyph = (cv, cx, cy, r, c) => { cv.arc(cx, cy, r - 5, r, 40, 340, c); cv.quad([[cx - 4, cy - r - 9], [cx + 10, cy - r + 2], [cx - 4, cy - r + 12], [cx - 4, cy - r - 9]], c); };
        // RideTube's mark: a cyan screen outline with the pink play mark in it
        const logo = (cv, cx, cy, w) => { cv.strokeRoundRect(cx - w / 2, cy - w * 0.33, w, w * 0.66, w * 0.16, Math.max(3, Math.round(w * 0.06)), C.cyan); tri(cv, cx + w * 0.04, cy, w * 0.32, C.red); };

        /* the left rail: Search, Home, Subscriptions, Watch later */
        const RAIL = [
            ['search', 'Search', (cv, x, y, c) => { cv.arc(x - 4, y - 4, 9, 12.5, 0, 360, c); cv.line(x + 4.5, y + 4.5, x + 14, y + 14, 4.5, c); }],
            ['home', 'Home', (cv, x, y, c, bg) => {
                cv.quad([[x, y - 18], [x + 19, y - 1], [x - 19, y - 1], [x, y - 18]], c);
                cv.fillRect(x - 13, y - 3, 26, 19, c); cv.fillRect(x - 4, y + 6, 8, 10, bg);
            }],
            ['subs', 'Subscriptions', (cv, x, y, c, bg) => {
                cv.roundRect(x - 11, y - 18, 22, 3, 1.5, c); cv.roundRect(x - 15, y - 12, 30, 3, 1.5, c);
                cv.roundRect(x - 18, y - 6, 36, 24, 5, c); tri(cv, x + 1, y + 6, 12, bg);
            }],
            ['wl', 'Watch later', (cv, x, y, c) => { cv.arc(x, y, 14, 17.5, 0, 360, c); cv.line(x, y + 1, x, y - 9, 3.5, c); cv.line(x, y, x + 7, y + 5, 3.5, c); }],
        ];
        // while something plays: back to the player (the bar's Now playing, where the kit runs the screen)
        const PLAYING = ['player', 'Playing', (cv, x, y, c) => { [10, 20, 14].forEach((h, k) => cv.roundRect(x - 15 + k * 11, y + 8 - h, 8, h + 8, 2, c)); }];
        // last: Settings (a gear) and Exit (a power mark), where the kit runs the screen (else the HMI menu's)
        const GEAR = ['settings', 'Settings', (cv, x, y, c, bg) => {
            for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; cv.line(x + Math.cos(a) * 10, y + Math.sin(a) * 10, x + Math.cos(a) * 19, y + Math.sin(a) * 19, 7, c); }
            cv.circle(x, y, 14, c); cv.circle(x, y, 6, bg);
        }];
        const QUEUE = ['queue', 'Queue', (cv, x, y, c) => {
            [-12, -2, 8].forEach((dy, k) => cv.roundRect(x - 18, y + dy, k === 2 ? 18 : 26, 4, 2, c));
            cv.roundRect(x + 4, y + 9, 16, 4, 2, c); cv.roundRect(x + 10, y + 3, 4, 16, 2, c);
        }];
        const EXIT = ['exit', 'Exit', (cv, x, y, c) => { cv.arc(x, y + 2, 13, 16.5, 35, 325, c); cv.line(x, y - 17, x, y - 1, 3.5, c); }];
        function drawRail(cv) {
            const sel = mode === 'results' ? 'search' : mode === 'channel' ? 'subs' : mode, bottom = H + (cv.own ? cv.extra : 0);
            const items = cv.own ? RAIL.concat([QUEUE], model.active() ? [PLAYING] : [], [GEAR, EXIT]) : RAIL;
            const pitch = Math.min(100, (bottom - 156) / (items.length - 1));   // (the page down to the screen's bottom where it reaches)
            // seven entries (Playing, Settings, Exit) on 600 px: closer, the lit one's card and the names smaller
            // eight (the Queue, 0.3.20) on 569 px: ~59 apart - the glyph higher, the name just above the next one's card
            const tight = pitch < 70;
            const bh = Math.min(84, Math.floor(pitch) - 2), fs = tight ? 15 : pitch < 84 ? 16 : 18, ty = tight ? Math.floor(pitch) - 42 : pitch < 84 ? 28 : 34;
            items.forEach(([m, name, glyph], i) => {
                const cx = 62, cy = 96 + Math.round(i * pitch), on = m === sel, bg = on ? '#2c2c2c' : C.bg, c = on ? '#ffffff' : C.dim;
                if (on) { cv.roundRect(18, cy - 38, 90, bh, 16, bg); cv.roundRect(18, cy - 14, 5, 28, 2.5, C.red); }
                glyph(cv, cx, cy - (tight ? 14 : 8), c, bg);
                cv.text(short(name === 'Subscriptions' ? 'Subs' : name), cx, cy + ty, fs, c, { literal: true, align: 'center', font: on ? 'bold' : 'label' });
                if (cv.own) cv.target(16, cy - 38, 92, bh, () => (m === 'search' ? ui.open('MAIN') : m === 'exit' ? exit() : m === 'settings' ? openSettings() : show(m)), 'rail:' + m, 16);
            });
        }

        /* a tile: the 16:9 thumb, its length, two lines of title, the channel and the tile's meta (views, age) */
        function drawTile(cv, r, x, y, key) {
            const cur = r.id === model.id && model.active();
            if (key === focusKey) cv.roundRect(x - 10, y - 10, TW + 20, TILE_H + 16, 18, C.card);
            const th = model.thumbs[r.id];
            if (!th) model.wantThumb(r.id);
            const pid = th && cv.place ? slot(r.id, th) : null;
            if (pid) cv.picture(pid, x, y, TW, TH, 12);
            else { cv.roundRect(x, y, TW, TH, 12, C.ph); cv.circle(x + TW / 2, y + TH / 2, 30, '#ffffff10'); tri(cv, x + TW / 2 + 2, y + TH / 2, 24, '#ffffff38'); }
            const p = model.pos[r.id];   // watched (here, else on the account): a bar along the thumbnail's foot
            const frac = p ? (p.done ? 1 : Math.min(1, p.ms / p.total)) : r.watched_pct > 0 ? r.watched_pct / 100 : 0;
            if (frac > 0) {
                const pw = Math.max(8, Math.round(TW * frac));
                cv.fillRect(x, y + TH - 5, TW, 5, '#ffffff55');
                cv.fillRect(x, y + TH - 5, pw, 5, C.red);
            }
            if (r.duration_s > 0) {
                const d = clock(r.duration_s * 1000), dw = cv.textWidth(d, 20, LITB) + 16;
                cv.roundRect(x + TW - 8 - dw, y + TH - 36, dw, 28, 6, '#000000cc');
                cv.text(d, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            }
            const qi = inQ(r.id);   // in my queue: its place, top left
            if (qi >= 0) {
                cv.circle(x + 26, y + 26, 20, C.red);
                cv.text(String(qi + 1), x + 26, y + 34, 22, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            }
            if (cur) {
                cv.strokeRoundRect(x - 2, y - 2, TW + 4, TH + 4, 14, 3, C.red);
                const pw = cv.textWidth(tr('NOW PLAYING'), 16, { literal: true, font: 'bold', spacing: 1 }) + 20;
                cv.roundRect(x + 10, y + 10, pw, 28, 6, C.red);
                cv.text(tr('NOW PLAYING'), x + 20, y + 30, 16, '#ffffff', { literal: true, font: 'bold', spacing: 1 });
            }
            const lines = wrap(cv, String(r.title || r.id));
            lines.forEach((l, k) => cv.text(l, x, y + TH + 32 + k * 30, 24, C.text, LITB));
            const my = y + TH + 32 + lines.length * 30 - 2;
            const meta = [r.channel].concat(Array.isArray(r.meta) ? r.meta : []).filter((m) => typeof m === 'string' && m).join(' · ');
            if (meta) cv.text(fit(cv, meta, 20, TW, LIT), x, my, 20, C.dim, LIT);
        }

        /* a channel: a round mark with its initial, its name, its @handle; or an action (r.act: Search channels, All) */
        const HUES = ['#c62828', '#ad1457', '#6a1b9a', '#283593', '#1565c0', '#00838f', '#2e7d32', '#9e9d24', '#ef6c00', '#4e342e'];
        function drawChan(cv, r, x, y, key) {
            if (key === focusKey) cv.roundRect(x - 10, y - 10, TW + 20, TILE_H + 16, 18, C.card);
            const cx = x + TW / 2, cy = y + TH / 2, name = String(r.title || r.id);
            let h = 0;
            for (const ch of r.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
            if (r.act) {
                cv.roundRect(x, y, TW, TH, 12, C.ph);
                r.glyph(cv, cx, cy, '#ffffff');
            } else {
                cv.circle(cx, cy, 78, HUES[h % HUES.length]);
                const ini = (Array.from(name).find((ch) => /[0-9]/.test(ch) || ch.toLowerCase() !== ch.toUpperCase()) || name.charAt(0) || '?').toUpperCase();   // (Node 8: no \p{L})
                cv.text(ini, cx, cy + 26, 72, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            }
            cv.text(fit(cv, name, 24, TW, LITB), cx, y + TH + 36, 24, C.text, { literal: true, font: 'bold', align: 'center' });
            if (r.sub || r.handle) cv.text(fit(cv, r.sub || r.handle, 20, TW, LIT), cx, y + TH + 66, 20, C.dim, { literal: true, align: 'center' });
        }
        const KEYS = (cv, cx, cy, c) => {                 // a keyboard
            cv.strokeRoundRect(cx - 46, cy - 30, 92, 60, 10, 4, c);
            for (let k = 0; k < 5; k++) { cv.roundRect(cx - 34 + k * 15, cy - 18, 9, 9, 2, c); cv.roundRect(cx - 34 + k * 15, cy - 3, 9, 9, 2, c); }
            cv.roundRect(cx - 24, cy + 12, 48, 8, 3, c);
        };
        const BLOCK = (cv, cx, cy, c) => { cv.arc(cx, cy, 30, 36, 0, 360, c); cv.line(cx - 22, cy + 22, cx + 22, cy - 22, 6, c); };   // hide
        const SHOW = (cv, cx, cy, c) => { cv.arc(cx, cy, 30, 36, 0, 360, c); cv.polyline([[cx - 15, cy], [cx - 4, cy + 12], [cx + 16, cy - 12]], 6, c); };
        const ALL = (cv, cx, cy, c) => { [-20, 0, 20].forEach((d) => cv.roundRect(cx - 34, cy + d - 4, 68, 8, 4, c)); };
        // the channels, filtered by chanQ (the keyboard: one letter = names starting with it, else names holding it)
        let chanQ = '';
        function findChannel() {
            spell(ctx.app, tr('Find a channel')).then((t) => {
                if (t === null || t === undefined) { ui.open('VIEW'); return; }
                chanQ = String(t).trim(); vs('subs').sy = 0; vs('subs').off = {}; dirty = true;
                show('subs'); ui.open('VIEW');
            }).catch((e) => log.error('speller', e));
        }
        let chanFrom = 'subs';
        function openChannel(c) { if (mode !== 'channel') chanFrom = mode; model.openChannel(c.id, c.title); show('channel'); vs('channel').sy = 0; vs('channel').off = {}; }
        function chanSections() {
            const ch = model.chans;
            if (!ch || (!ch.items.length && ch.loading)) return [{ title: tr('Channels'), sub: tr('Loading...'), items: [], chan: true }];
            if (!ch.items.length) return ch.error ? [{ title: tr('Channels'), sub: ch.error, items: [], chan: true }] : [];
            const find = { id: '::find', title: tr(chanQ ? 'Search again' : 'Search channels'), sub: tr('A letter, or a word'), act: findChannel, glyph: KEYS };
            if (!chanQ) return [{ title: tr('Channels'), sub: tr('%s subscriptions, A-Z', ch.items.length), items: [find].concat(ch.items), chan: true }];
            const hits = model.findChannels(chanQ);
            const all = { id: '::all', title: tr('All channels'), sub: tr('%s subscriptions', ch.items.length), act: () => { chanQ = ''; vs('subs').off = {}; dirty = true; }, glyph: ALL };
            return [{ title: tr(chanQ.length === 1 ? 'Channels starting with “%s”' : 'Channels matching “%s”', chanQ),
                sub: hits.length ? tr(hits.length === 1 ? '%s channel' : '%s channels', hits.length) : tr('none'), items: [find, all].concat(hits), chan: true, grid: true }];
        }
        function drawChannel(cv) {
            const c = model.chan;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (!c) return say(cv, tr('Pick a channel in Subscriptions'));
            if (!c.items.length) return say(cv, c.loading ? tr('Loading %s...', c.title || tr('the channel')) : c.error === 'feed offline' ? tr('The video service is not reachable - check the car\'s internet connection') : c.error || tr('No videos on this channel'), c.title || null);
            const hid = hidden.indexOf(c.title) >= 0;
            const tog = { id: '::hide', title: tr(hid ? 'Show this channel' : 'Hide this channel'), sub: tr(hid ? 'Hidden from Home, Subscriptions, Search' : 'From Home, Subscriptions and Search'),
                act: () => toggleHidden(c.title), glyph: hid ? SHOW : BLOCK };
            drawPage(cv, (c.shelves && c.shelves.length ? c.shelves : [{ title: tr('Videos'), items: c.items, grid: true }])
                .map((s, i) => (i === 0 ? Object.assign({}, s, { title: c.title + (s.title ? ' · ' + s.title : ''), items: [tog].concat(s.items) }) : s)));
        }

        // a shelf's arrow for touch: shifts it by four tiles. Its target goes before the tiles' (a tap on it is not
        // the tile under it), the drawing after them (returned: drawn by the caller once the tiles are)
        function chevron(cv, cx, cy, dir, run, key) {
            cv.target(cx - 32, cy - 32, 64, 64, run, key, 32);
            return () => {
                cv.circle(cx, cy, 32, '#00000099'); cv.circle(cx, cy, 29, key === focusKey ? '#ffffff' : '#303030');
                cv.polyline([[cx - 5 * dir, cy - 11], [cx + 6 * dir, cy], [cx - 5 * dir, cy + 11]], 4.5, key === focusKey ? '#0f0f0f' : '#ffffff');
            };
        }

        /*
         * A browsing page: rows of tiles, each a shelf (its own sideways offset, a title) or a grid's row of four.
         * sections [{ title, items, grid }]. Scrolls up and down (a finger, the controller); targets for the tiles
         * shown, one more past each edge of a shelf and the rows next to the ones shown (the controller moves
         * there, onPageFocus brings it into view). Keys: <mode letter>:<row>:<video id>.
         */
        const view = {};                                  // mode -> { sy, off: { row: first tile shown } }
        const vs = (m) => view[m] || (view[m] = { sy: 0, max: 0, off: {} });
        let laid = { mode: null, rows: [], viewH: 0, where: {} }, focusKey = null, dwell = null;
        function layout(sections) {
            const rows = [];
            let y = 10;
            sections.forEach((sc) => {
                const chunks = sc.grid ? [] : [sc.items];
                if (sc.grid) for (let i = 0; i < sc.items.length; i += PER_ROW) chunks.push(sc.items.slice(i, i + PER_ROW));
                chunks.forEach((items, k) => {
                    const title = k === 0 ? sc.title : null, h = (title ? HEAD_H : 0) + TILE_H + (sc.grid && k < chunks.length - 1 ? GRID_GAP : SHELF_GAP);
                    rows.push({ title, sub: k === 0 ? sc.sub : null, items, y, h, hs: !sc.grid && items.length > PER_ROW, chan: !!sc.chan });
                    y += h;
                });
            });
            return { rows, h: y };
        }
        function drawPage(cv, sections) {
            const st = vs(mode), bottom = H + (cv.own ? cv.extra : 0), viewH = bottom - TOP, L = layout(sections);
            st.max = Math.max(0, L.h - viewH);
            st.sy = Math.max(0, Math.min(st.max, st.sy));
            const where = {}, letter = mode[0];
            const ys = L.rows.map((r) => TOP + r.y - st.sy);
            const vis = L.rows.map((r, i) => ys[i] + r.h > TOP && ys[i] < bottom);
            const first = vis.indexOf(true), lastV = vis.lastIndexOf(true), after = [];
            cv.clip(RAIL_W, TOP, W - RAIL_W, bottom - TOP);
            L.rows.forEach((row, ri) => {
                if (ri < first - 1 || ri > lastV + 1) return;
                const y = ys[ri], shown = vis[ri], n = row.items.length, ty = y + (row.title ? HEAD_H : 0);
                if (row.title && shown) {
                    const tw = cv.text(fit(cv, row.title, 30, 1100, LITB), X0, y + 34, 30, '#ffffff', LITB);
                    if (row.sub) cv.text(row.sub, X0 + tw + 18, y + 34, 22, C.dim, LIT);
                }
                const max = row.hs ? n - PER_ROW : 0, off = Math.max(0, Math.min(max, st.off[ri] || 0));
                st.off[ri] = off;
                // touch: arrows where tiles are hidden (recorded first: a tap on one is not the tile under it)
                if (cv.own && shown && row.hs) {
                    if (off > 0) after.push(chevron(cv, X0 + 4, ty + TH / 2, -1, () => { st.off[ri] = Math.max(0, off - PER_ROW); dirty = true; }, letter + ':' + ri + ':<'));
                    if (off < max) {
                        after.push(() => { for (let k = 0; k < 6; k++) cv.fillRect(W - 108 + k * 16, ty - 10, 16, TILE_H + 16, [15, 15, 15, Math.round(255 * (0.3 + k * 0.14))]); });
                        after.push(chevron(cv, W - 48, ty + TH / 2, 1, () => { st.off[ri] = Math.min(max, off + PER_ROW); dirty = true; }, letter + ':' + ri + ':>'));
                    }
                }
                for (let i = Math.max(0, off - 1); i <= Math.min(n - 1, off + PER_ROW); i++) {
                    const r = row.items[i], x = X0 + (i - off) * PITCH, key = letter + ':' + ri + ':' + r.id;
                    if (shown && x + TW > RAIL_W && x < W) (row.chan || r.act ? drawChan : drawTile)(cv, r, x, ty, key);
                    const run = r.act ? () => r.act() : row.chan ? () => openChannel(r) : mode === 'queue' ? () => play(r.id, r, null, true)
                        : collect ? () => toggleQ(r) : () => play(r.id, r, row.items);
                    if (cv.own) { cv.target(x - 10, ty - 10, TW + 20, TILE_H + 16, run, key, 18); where[key] = { ri, i }; }
                }
            });
            after.forEach((fn) => fn());
            cv.noclip();
            laid = { mode, rows: L.rows, viewH, where };
            if (cv.own && st.max > 0) cv.scroll = true;
        }
        // the controller on a tile: its shelf turned and the page scrolled so that it shows whole
        if (ctx.onPageFocus) ctx.onPageFocus((key, how) => {
            if (key !== focusKey) dirty = true;
            focusKey = key;
            // resting ~1 s on a video: the daemon looks its streams up now, so a press plays ~2.5 s sooner
            clearTimeout(dwell);
            const vid = /^[a-z]+:\d+:([A-Za-z0-9_-]{11})$/.exec(key || '');
            if (vid) dwell = setTimeout(() => { if (focusKey === key) model.prefetch(vid[1]); }, 1000);
            if (key && key.indexOf('ov:') === 0) { wake(); return; }      // the controller in the player: its overlay
            if (how === 'pointer') return;                                 // the touchpad's pointer picks what shows: the page stays put
            const w = key && laid.mode === mode && laid.where[key];
            if (w) reveal(w.ri, w.i);
        });
        // tile i of row ri into view: its shelf turned, the page scrolled
        function reveal(ri, i) {
            const st = vs(mode), row = laid.rows[ri];
            if (row.hs) {
                const off = st.off[ri] || 0;
                if (i < off) st.off[ri] = i; else if (i > off + PER_ROW - 1) st.off[ri] = i - PER_ROW + 1;
            }
            const top = row.y - 8, bot = row.y + row.h;
            if (top < st.sy) st.sy = Math.max(0, top); else if (bot > st.sy + laid.viewH) st.sy = Math.min(st.max, bot - laid.viewH);
            dirty = true;
        }
        // the knob turned on a page of tiles: one tile a detent, along a shelf, then on to the next row's first
        // (back: the previous row's last); from nowhere (or the rail, a shelf's arrow) back onto the tile it was
        // on last on this page, else the first tile shown
        const knobLast = {};
        if (ctx.onKnob) ctx.onKnob((d, key) => {
            if (!browsing() || laid.mode !== mode || !laid.rows.length) return null;
            const letter = mode[0], rows = laid.rows, st = vs(mode), tile = (k) => /^[a-z]+:\d+:/.test(k || '') && !/:[<>]$/.test(k);
            const w = tile(key) && laid.where[key], last = knobLast[mode];
            let ri, i;
            if (!w && last && laid.where[last] && rows[laid.where[last].ri]) {
                ri = laid.where[last].ri; i = laid.where[last].i;
            } else if (!w || !rows[w.ri]) {
                ri = rows.findIndex((r) => r.y + r.h > st.sy + 8);
                if (ri < 0) ri = 0;
                i = rows[ri].hs ? st.off[ri] || 0 : 0;
            } else {
                ri = w.ri; i = w.i + d;
                while (i >= rows[ri].items.length && ri < rows.length - 1) { i -= rows[ri].items.length; ri++; }
                while (i < 0 && ri > 0) { ri--; i += rows[ri].items.length; }
                i = Math.max(0, Math.min(rows[ri].items.length - 1, i));
            }
            const r = rows[ri].items[i];
            if (!r) return null;
            const next = letter + ':' + ri + ':' + r.id;
            laid.where[next] = { ri, i };
            knobLast[mode] = next;
            reveal(ri, i);
            return next;
        });
        if (ctx.onScroll) ctx.onScroll((dy) => {
            if (!browsing()) return false;
            const st = vs(mode), y = Math.max(0, Math.min(st.max, st.sy + dy)), moved = y !== st.sy;
            st.sy = y;
            if (moved) dirty = true;
            return moved;
        });

        // a message in the middle of the page (RideTube's mark over it), a grey line under it
        const MID = (RAIL_W + W) / 2;
        function say(cv, msg, sub) {
            if (browsing()) logo(cv, MID, 200, 76);
            cv.text(fit(cv, msg, 34, 1360, LIT), browsing() ? MID : W / 2, 290, 34, '#ffffff', { literal: true, align: 'center' });
            if (sub) cv.text(fit(cv, sub, 24, 1360, LIT), browsing() ? MID : W / 2, 336, 24, C.dim, { literal: true, align: 'center' });
        }
        const OFF = tr('The RideTube service (jap-ridetube-d) is not running');
        // an app updated without its service: the new parts of playback would quietly not work - say so on every page
        const oldText = () => tr('Update the RideTube service in the MGU Store: %s on the car, this app needs %s', model.serviceOld() === 'old' ? tr('an older one') : model.serviceOld(), SERVICE_NEED);
        function oldService(cv) {
            const t = oldText();
            const w2 = Math.min(cv.textWidth(t, 24, LIT) + 48, W - X0 - 24), x = browsing() ? (RAIL_W + W - w2) / 2 : (W - w2) / 2;
            cv.roundRect(x, H - 72, w2, 52, 26, '#4a3a10');
            cv.text(fit(cv, t, 24, w2 - 48, LIT), x + 24, H - 38, 24, '#ffd27a', LIT);
        }
        // after a Store update (owner, 18.11.2026): say for 2 minutes from the first frame that the settings came back
        // from the bmw-vpn copy (green), or that there was none and they are the defaults (yellow, the service is there)
        let keepFrom = 0;
        function keepNote() {
            if (!keepFrom) keepFrom = Date.now();
            if (Date.now() - keepFrom > 120000) return null;
            if (settings.restored) return { text: settings.restoredN ? tr('Settings restored after the update: %s changed', settings.restoredN) : tr('Settings restored after the update'), ok: true };
            if (settings.fresh && settings.keep && fs.existsSync(settings.keep.pub)) return { text: tr('Default settings: no saved copy was found'), ok: false };
            return null;
        }
        function keepBanner(cv, n) {
            const w2 = Math.min(cv.textWidth(n.text, 24, LIT) + 48, W - X0 - 24), x = browsing() ? (RAIL_W + W - w2) / 2 : (W - w2) / 2;
            cv.roundRect(x, H - 72, w2, 52, 26, n.ok ? '#1f3d1f' : '#4a3a10');
            cv.text(fit(cv, n.text, 24, w2 - 48, LIT), x + 24, H - 38, 24, n.ok ? '#7ee07e' : '#ffd27a', LIT);
        }
        const PLUS = (cv, cx, cy, c) => { cv.roundRect(cx - 30, cy - 4, 60, 8, 4, c); cv.roundRect(cx - 4, cy - 30, 8, 60, 4, c); };
        const PLAYG = (cv, cx, cy, c) => tri(cv, cx + 6, cy, 40, c);
        const CLEAR = (cv, cx, cy, c) => { cv.line(cx - 24, cy - 24, cx + 24, cy + 24, 7, c); cv.line(cx - 24, cy + 24, cx + 24, cy - 24, 7, c); };
        function drawQueue(cv) {
            const now = Date.now(), acts = [{ id: '::pick', title: tr(collect ? 'Picking: on' : 'Pick videos'), sub: tr(collect ? 'Tap here when done' : 'Then tap videos on any page'),
                act: () => { collect = !collect; dirty = true; }, glyph: collect ? SHOW : PLUS }];
            if (myQ.length) {
                acts.push({ id: '::play', title: tr('Play the queue'), sub: tr('%s videos', myQ.length), act: () => { collect = false; play(myQ[0].id, myQ[0], null, true); }, glyph: PLAYG });
                acts.push({ id: '::clear', title: tr(clearArmed > now ? 'Press again to clear' : 'Clear the queue'), sub: '',
                    act: () => { if (clearArmed > Date.now()) { myQ = []; saveQ(); clearArmed = 0; } else { clearArmed = Date.now() + 4000; setTimeout(() => { dirty = true; }, 4100); } dirty = true; }, glyph: CLEAR });
            }
            const secs = [{ title: tr('My queue'), sub: myQ.length ? tr('%s videos', myQ.length) : tr('Pick videos parked, then drive: they play one after another'), items: acts }];
            if (myQ.length) secs.push({ title: tr('In the queue'), items: myQ, grid: true });
            drawPage(cv, secs);
        }
        function collectBanner(cv) {
            const t = tr('Picking for the queue: tap videos to add them · in the queue %s · done: Queue', myQ.length);
            keepBanner(cv, { text: t, ok: true });
        }
        const OFF2 = tr('Install the RideTube service (jap-ridetube-d) from the MGU Store');
        function drawResults(cv) {
            if (!model.connected) return say(cv, OFF, OFF2);
            if (model.searching) return say(cv, tr('Searching "%s"...', model.q));
            if (model.searchError) return say(cv, tr('Search: %s', model.searchError), tr('Try again from Search'));
            if (!model.results.length) return say(cv, model.q ? tr('Nothing found for "%s"', model.q) : tr('Search (bar button) to find videos'), model.q ? tr('Try other words') : null);
            drawPage(cv, [{ title: tr('Results for “%s”', model.q), items: shown(model.results), grid: true }]);
        }
        function drawFeed(cv, which) {
            const f = model.feeds[which], a = model.auth.state;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (a === 'unsupported') return say(cv, tr('Signing in needs a newer jap-ridetube-d tool on the car'));
            if (a !== 'signed_in') return drawSignIn(cv);
            const chans = which === 'subs' && model.chans && model.chans.items.length;   // the channels show without the videos
            if ((!f || !f.items.length) && !chans) {
                return say(cv, !f || f.loading ? tr('Loading %s...', NAMES[which]) : f.error === 'feed offline' ? tr('The video service is not reachable - check the car\'s internet connection')
                    : f.error ? NAMES[which] + ': ' + f.error : tr(which === 'wl' ? 'Nothing in Watch later' : 'No videos here yet'), which === 'wl' && f && !f.loading && !f.error ? tr('Videos you save for later show here') : null);
            }
            let secs;
            if (which === 'home') {
                const wl = model.feeds.wl;
                secs = (model.resume.length ? [{ title: tr('Continue watching'), items: model.resume }] : [])
                    .concat(f.shelves || [{ title: tr('Recommended'), items: f.items, grid: true }])
                    .concat(wl && wl.items.length ? [{ title: tr('Watch later'), items: wl.items.slice(0, SHELF_MAX) }] : []);
            } else secs = !f ? [] : f.shelves && which !== 'wl' ? f.shelves : [{ title: NAMES[which], sub: tr('%s videos', f.items.length) + (f.loading ? ' · ' + tr('Loading...') : ''), items: f.items, grid: true }];
            if (which === 'subs') secs = chanSections().concat(chanQ || !f || !f.items.length ? [] : secs);
            drawPage(cv, secs.map((sc) => (sc.chan ? sc : Object.assign({}, sc, { items: shown(sc.items) }))).filter((sc) => sc.chan || sc.items.length));
        }
        // not signed in: a QR code for the sign-in page, the code to enter there in big letters, on a card
        function drawSignIn(cv) {
            const a = model.auth;
            // a code expired or refused, or signed out: a new one only when asked (a tap, or Sign in in the menu)
            if (a.state === 'error' || a.state === 'signed_out') {
                say(cv, a.state === 'error' ? tr('Sign-in is not available (%s) - tap to try again', a.msg || tr('error'))
                    : tr(cv.own ? 'Tap here to get a sign-in code' : 'Sign in (menu) to get a sign-in code'),
                tr('Your Home, Subscriptions and Watch later, on the car'));
                if (cv.own) cv.target(MID - 520, 160, 1040, 200, () => model.authStart(true), 'signin', 16);
                return;
            }
            if (a.state !== 'code' || !a.code) return say(cv, tr('Getting a sign-in code...'));
            let url = /^https:\/\//.test(a.url || '') ? a.url : SIGNIN_URL, q;
            try { q = QR.encode(url); } catch (e) { url = SIGNIN_URL; q = QR.encode(url); }   // longer than a version 4 code holds
            const code = { literal: true, font: 'bold', spacing: 6 }, cwid = cv.textWidth(a.code, 54, code), hint = tr('Scan the code, or go to %s', url.replace(/^https:\/\/(www\.)?/, ''));
            const side = (q.length + 8) * 8, textW = Math.max(cwid + 56, cv.textWidth(hint, 26, LIT), 88 + cv.textWidth(tr('Sign in'), 44, LITB), 560);
            const cw = Math.min(1400, 44 + side + 80 + textW + 64), ch = 444, cx = Math.round(MID - cw / 2), cy = TOP + Math.max(14, Math.round((H + (cv.own ? cv.extra : 0) - TOP - ch) / 2)), dy = cy - 58;
            cv.roundRect(cx, cy, cw, ch, 24, C.card);
            const qx = cx + 44, qy = cy + Math.round((ch - side) / 2);
            cv.roundRect(qx - 6, qy - 6, side + 12, side + 12, 18, '#ffffff');
            QR.draw(cv, url, qx, qy, 8);
            const tx = qx + side + 80;
            logo(cv, tx + 34, 128 + dy, 68);
            cv.text(tr('Sign in'), tx + 88, 144 + dy, 44, '#ffffff', LITB);
            cv.text(tr('Enter this code on your phone'), tx, 214 + dy, 30, C.dim, LIT);
            cv.roundRect(tx, 238 + dy, cwid + 56, 96, 16, C.bg);
            cv.text(a.code, tx + 28, 308 + dy, 54, '#ffffff', code);
            cv.text(hint, tx, 392 + dy, 26, C.dim, LIT);
            cv.text(tr('The account stays on the car; this app never sees a password'), tx, 440 + dy, 20, '#717171', LIT);
        }
        /* ---------- Settings (the rail's gear): the video quality, how the videos come and a speed check, the switches
         * changed most; All settings opens the kit's sheet with the rest ---------- */
        // the player's Quality button: each press takes the next one, the video is fetched again only 2.5 s after the
        // last press (pressed past the one wanted, or back to where it was: no wait for nothing)
        let qTimer = null;
        function pickQuality(q) {
            settings.set('quality', q);
            clearTimeout(qTimer);
            qTimer = setTimeout(() => { qTimer = null; dirty = true; model.quality(String(settings.get('quality') || 'auto')); }, 2500);
            wake();
        }
        function openSettings() { show('settings'); model.netInfo(); }
        function allSettings() {
            const d = ctx.display;
            const sh = listSheet(settings, null, { version: ctx.spec && ctx.spec.version });
            sh.settings = true;
            if (!(d && d.openSheet && d.openSheet(sh))) ui.open('SETTINGS');
        }
        const QLABEL = { auto: 'Auto', 720: '720p', 480: '480p', 360: '360p' };
        const heightOf = (q) => (q === 'auto' ? (model.net && model.net.auto) || null : Number(q));
        const num = (v) => String(v).replace('.', ',');
        function chip(cv, key, x, y, w, label, on, fn) {
            const f = focusKey === key;
            if (f) cv.roundRect(x - 5, y - 5, w + 10, 74, 22, C.cyan);
            cv.roundRect(x, y, w, 64, 18, on ? '#ffffff' : C.card);
            cv.text(fit(cv, label, 26, w - 24, LITB), x + w / 2, y + 42, 26, on ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
            if (cv.own) cv.target(x - 5, y - 5, w + 10, 74, fn, key, 18);
        }
        // bytes as the page says them: under 1 MB, MB, GB with one decimal
        const size = (b) => (b < 1e6 ? tr('under 1 MB') : b < 1e9 ? tr('%s MB', Math.round(b / 1e6)) : tr('%s GB', num(Math.round(b / 1e8) / 10)));
        function drawSettings(cv) {
            if (!model.connected) return say(cv, OFF, OFF2);
            const n = model.net, q = String(settings.get('quality') || 'auto'), x = X0;
            const head = (t, y) => cv.text(t, x, y, 24, C.dim, LITB);
            // the quality: the next video's; the one playing again at it only when asked (the chip beside, then)
            head(tr('Video quality'), TOP + 30);
            QUALITIES.forEach((v, i) => chip(cv, 'set:q:' + v, x + i * 196, TOP + 44, 180, tr(QLABEL[v]), q === v, () => { settings.set('quality', v); dirty = true; }));
            const want = heightOf(q), nx = x + 4 * 196 + 10;
            if (model.active() && !model.audioOnly && model.height && want && want !== model.height) {
                chip(cv, 'set:apply', nx, TOP + 44, W - nx - 30, tr('This video at %sp too (loads it again)', want), false, () => { model.quality(q); show('player'); });
            } else {
                const auto = q === 'auto' && n && n.auto ? tr('Auto: %sp now (%s)', n.auto, n.auto === 720 ? tr('Wi-Fi') : tr('phone data')) : null;
                [auto, tr('The next video plays at it')].filter(Boolean).forEach((t, i, all) =>
                    cv.text(fit(cv, t, 22, W - nx - 30, LIT), nx, TOP + (all.length > 1 ? 70 + i * 30 : 84), 22, C.dim, LIT));
            }
            // how the videos come, a speed check, how fast the last video came; how much was fetched on the heading's right
            const y2 = TOP + 146;
            head(tr('Connection'), y2);
            if (n && n.traffic) cv.text(tr('Video and sound: today %s · 30 days %s', size(n.traffic.today), size(n.traffic.month)), W - 30, y2, 22, C.dim, { literal: true, align: 'right' });
            chip(cv, 'set:speed', x, y2 + 14, 340, n && n.running ? tr('Checking...') : tr('Check speed'), false, () => model.speedTest());
            const tx = x + 370, sp = n && n.speed;
            let l1 = tr('Shows how fast the videos can come'), l2 = '';
            if (n && n.running) { l1 = tr('Checking...'); l2 = tr('About 10 s; the download is not kept'); }
            else if (sp && sp.error) l1 = tr('The check failed: %s', tr(sp.error));
            else if (sp && typeof sp.mbps === 'number') {
                l1 = tr('Speed %s Mbit/s · response %s ms', num(sp.mbps), sp.pingMs);
                l2 = sp.mbps >= 5 ? tr('Enough for 720p') : sp.mbps >= 2.5 ? tr('Enough for 480p; 720p prepares longer') : tr('Slow: 360p is best');
            }
            cv.text(fit(cv, l1, 24, W - tx - 30, LIT), tx, y2 + 38, 24, sp && sp.error ? C.amber : '#ffffff', LIT);
            if (l2) cv.text(fit(cv, l2, 22, W - tx - 30, LIT), tx, y2 + 70, 22, C.dim, LIT);
            const way = !n ? '' : (n.via === 'vpn' ? tr('Videos come through the VPN') : tr('Videos come directly, without the VPN')) +
                (n.iface ? ' · ' + tr(/^wlan/.test(n.iface) ? 'internet over Wi-Fi' : 'internet over phone data') : '');
            if (way) cv.text(fit(cv, way, 22, W - x - 30, LIT), x, y2 + 116, 22, C.dim, LIT);
            if (n && n.video) {
                cv.text(fit(cv, tr('The last video%s came %s× faster than it plays (%s Mbit/s)', n.video.height ? ' (' + n.video.height + 'p)' : '', num(n.video.x), num(n.video.mbps)),
                    22, W - x - 30, LIT), x, y2 + 144, 22, n.video.x >= 1.5 ? C.dim : C.amber, LIT);
            }
            const pr = model.prep, sec = (ms) => num(Math.round(ms / 100) / 10);
            if (pr) {
                cv.text(fit(cv, pr.audioOnly ? tr('Last preparing: lookup %s s · sound %s s (sound only)', sec(pr.lookup), sec(pr.audio))
                    : tr('Last preparing: lookup %s s · sound %s s · video %s s%s', sec(pr.lookup), sec(pr.audio), sec(pr.video), pr.height ? ' (' + pr.height + 'p)' : ''), 22, W - x - 30, LIT), x, y2 + 172, 22, C.dim, LIT);
            }
            // the switches changed most (two rows), then the rest; the versions on the right of the heading
            const y3 = TOP + 354, lv = settings.get('stop_on_leave') !== false, fl = settings.get('fill') !== false, dg = settings.get('diag') === true, ad = settings.get('audio_drive') !== false;
            head(tr('Other'), y3);
            cv.text(tr('App %s · service %s', ctx.spec && ctx.spec.version, model.service && model.service !== 'old' ? model.service : '?'), W - 30, y3, 20, '#717171', { literal: true, align: 'right' });
            chip(cv, 'set:leave', x, y3 + 14, 350, tr('Pause on leaving: %s', tr(lv ? 'on' : 'off')), lv, () => { settings.set('stop_on_leave', settings.get('stop_on_leave') === false); dirty = true; });
            chip(cv, 'set:fill', x + 366, y3 + 14, 350, tr('Fill the screen: %s', tr(fl ? 'on' : 'off')), fl, () => { const on = settings.get('fill') === false; settings.set('fill', on); model.fill(on); dirty = true; });
            chip(cv, 'set:audio', x + 732, y3 + 14, 450, tr('Sound only while driving: %s', tr(ad ? 'on' : 'off')), ad, () => { settings.set('audio_drive', settings.get('audio_drive') === false); dirty = true; });
            chip(cv, 'set:diag', x, y3 + 88, 350, tr('Diagnostics: %s', tr(dg ? 'on' : 'off')), dg, () => { settings.set('diag', settings.get('diag') !== true); dirty = true; });
            chip(cv, 'set:all', x + 366, y3 + 88, 350, tr('All settings'), false, () => allSettings());
            chip(cv, 'set:sleep', x + 732, y3 + 88, 450, tr('Sleep timer: %s', sleepLabel()), !!sleep.v, () => nextSleep());
        }
        function drawPlayer(cv) {
            cv.fillRect(0, TOP, W, H - TOP, '#000000');
            cv.fillRect(BOX.x, BOX.y, BOX.w, BOX.h, '#000000');
            if (videoShown) cv.video(VID, BOX.x, BOX.y, BOX.w, BOX.h, 0);
            const cx = BOX.x + BOX.w / 2, cy = BOX.y + BOX.h / 2 - 10, bot = BOX.y + BOX.h;
            // the title and channel over a scrim at the top
            if (model.title) {
                cv.gradientRect(BOX.x, BOX.y, BOX.w, 130, [[0, '#000000d0'], [1, '#00000000']]);
                const it = model.item(model.id);
                cv.text(fit(cv, model.title, 30, BOX.w - 60, LITB), BOX.x + 30, BOX.y + 48, 30, '#ffffff', LITB);
                if (it && it.channel) cv.text(fit(cv, it.channel, 22, BOX.w - 60, LIT), BOX.x + 30, BOX.y + 82, 22, '#cccccc', LIT);
            }
            diag().forEach((l, i) => cv.text(fit(cv, l, 20, BOX.w - 60, LIT), BOX.x + 30, BOX.y + 112 + i * 26, 20, '#ffd27a', LIT));
            let mid = null;
            if (!model.connected) mid = OFF;
            else if (model.state === 'preparing') {
                const p = Math.max(0, Math.min(100, model.pct || 0));
                cv.circle(cx, cy - 20, 54, '#00000099');
                cv.arc(cx, cy - 20, 44, 52, 0, 360, '#ffffff26');
                if (p > 0) cv.arc(cx, cy - 20, 44, 52, 0, p * 3.6, C.red, { round: true });
                cv.text(Math.round(p) + '%', cx, cy - 10, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.text(prepText(), cx, cy + 82, 26, '#dddddd', { literal: true, align: 'center' });
            } else if (model.state === 'error') mid = tr('Error: %s', model.error || tr('playback stopped'));
            else if (!model.active()) mid = tr(model.state === 'ended' ? 'Finished' : 'Pick a video on Home or Search');
            else if (noVideo()) mid = tr('Video stops while driving - the sound plays on');
            else if (model.audioOnly) mid = tr('Sound only: this video was started while driving');
            else if (!cv.place || !gpu()) mid = tr('The picture needs the GPU renderer (mgu-render) - the sound plays');
            else if (!videoShown) mid = tr('Starting the picture...');
            else if (loading()) mid = waitText();
            if (model.state === 'paused' && !mid) { cv.circle(cx, cy, 60, '#000000a0'); cv.arc(cx, cy, 57, 60, 0, 360, '#ffffff50'); tri(cv, cx + 5, cy, 46, '#ffffff'); }
            if (mid) {
                if (model.state === 'paused') { cv.circle(cx, cy - 40, 46, '#000000a0'); tri(cv, cx + 4, cy - 40, 36, '#ffffff'); }
                cv.text(fit(cv, mid, 34, 1500, LIT), W / 2, BOX.y + BOX.h / 2 + (model.state === 'paused' ? 50 : 12), 34, '#ffffff', { literal: true, align: 'center' });
            }
            // the progress bar at the bottom: the track, the part played, the scrubber; the times under it
            if (model.total > 0 && model.active() && model.state !== 'preparing') {
                cv.gradientRect(BOX.x, bot - 120, BOX.w, 120, [[0, '#00000000'], [1, '#000000d8']]);
                const tx = BOX.x + 30, tw = BOX.w - 60, ty = bot - 62, k = Math.min(1, model.elapsed / model.total), fx = tx + Math.round(tw * k);
                cv.roundRect(tx, ty, tw, 6, 3, '#ffffff55');
                if (model.fetched !== null) cv.roundRect(tx, ty, Math.round(tw * Math.min(1, model.fetched / model.total)), 6, 3, '#ffffffaa');   // fetched
                cv.roundRect(tx, ty, fx - tx, 6, 3, C.red);
                cv.circle(fx, ty + 3, 9, C.red);
                cv.text(clock(model.elapsed), tx, bot - 20, 24, '#ffffff', LITB);
                cv.text(clock(model.total), tx + tw, bot - 20, 24, '#dddddd', { literal: true, font: 'bold', align: 'right' });
            }
        }
        /*
         * The player where the kit runs the screen: the video over the whole surface (no header, no bar), the
         * overlay over it, drawn in screen px / scale (sharp text) at the screen's origin. Its targets go back into
         * the page's px (dx, dy). Hidden, the same keys cover the whole screen and only show it again (the
         * controller stays on its key, so a turn or a press wakes it; a tap anywhere too).
         */
        const OVK = ['ov:back', 'ov:qr', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:bar'];
        // podcast mode (driving): artwork, title, chapter, the bar with chapter ticks and skipped segments, controls
        // a glove can hit (-10 s, play/pause, +10 s, next in the row), the next video, a skipped-sponsor notice
        function drawPodcast(cv, SW, SH, LX, tg, run, live) {
            cv.fillRect(0, 0, SW, SH, C.bg);
            const x0 = LX + 46, top = 40, ch = model.channel || (model.item(model.id) || {}).channel;
            cv.text('ТвойТюб', x0, top + 30, 34, '#ffffff', LITB);
            // sound only (0.3.17): this play was started while driving, its video was not fetched - parked, a button loads it
            const snd = model.audioOnly, moving = noVideo();
            const chip = tr(snd ? 'Sound only' : 'Podcast mode · driving'), cw = cv.textWidth(chip, 22, LIT) + 40;
            cv.roundRect(x0 + 170, top, cw, 40, 20, C.ph);
            cv.text(chip, x0 + 170 + cw / 2, top + 28, 22, C.dim, { literal: true, align: 'center' });
            if (snd && !moving && live) {
                const tt = tr('Load the video'), w2 = cv.textWidth(tt, 26, LITB) + 64, gx = SW - 60 - w2, gy = top - 10, f = focusKey === 'ov:getvideo';
                cv.roundRect(gx, gy, w2, 60, 30, f ? '#3ea6ff' : '#ffffff');
                cv.text(tt, gx + 32, gy + 40, 26, f ? '#ffffff' : C.bg, LITB);
                tg(gx, gy, w2, 60, run(loadVideo), 'ov:getvideo', 30);
            } else cv.text(tr(snd ? 'The video is not loaded while driving: less data' : 'Video returns when parked'), SW - 60, top + 28, 22, '#717171', { literal: true, align: 'right' });
            // laid out from the bottom: the notice / up-next row, the controls, the bar; the artwork takes what is left
            const cy = SH - 178, by = cy - 128, ay = top + 72, ah = Math.max(120, by - 56 - ay), aw = Math.round(ah * 16 / 9), ax = x0;
            const th = model.thumbs[model.id];
            if (!th) model.wantThumb(model.id);
            const pid = th && cv.place ? slot(model.id, th) : null;
            if (pid) cv.picture(pid, ax, ay, aw, ah, 24); else { cv.roundRect(ax, ay, aw, ah, 24, C.ph); tri(cv, ax + aw / 2 + 4, ay + ah / 2, 50, '#ffffff38'); }
            // title block
            const tx = ax + aw + 70, tw = SW - tx - 60;
            if (ch) cv.text(fit(cv, ch, 28, tw, LIT), tx, ay + 30, 28, C.dim, LIT);
            const words = String(model.title || model.id || '').split(/\s+/).filter(Boolean);
            let l1 = '', i = 0;
            for (; i < words.length; i++) { const t = l1 ? l1 + ' ' + words[i] : words[i]; if (l1 && cv.textWidth(t, 44, LITB) > tw) break; l1 = t; }
            [fit(cv, l1, 44, tw, LITB), fit(cv, words.slice(i).join(' '), 44, tw, LITB)].filter(Boolean).forEach((l, k) => cv.text(l, tx, ay + 84 + k * 52, 44, '#ffffff', LITB));
            const chap = model.chapter();
            if (chap) cv.text(fit(cv, chap, 28, tw, LIT), tx, ay + ah - 6, 28, '#3ea6ff', LIT);
            // the bar
            const bw = SW - x0 - 60, tot = model.total, ex = model.extras && model.extras.id === model.id ? model.extras : null;
            const at = (ms) => x0 + Math.round(bw * Math.min(1, tot ? ms / tot : 0));
            cv.roundRect(x0, by, bw, 10, 5, '#3f3f3f');
            if (tot > 0) {
                const el = shownAt(), bf = focusKey === 'ov:bar';
                cv.roundRect(x0, by, Math.max(10, at(el) - x0), 10, 5, C.red);
                if (ex) sbSegs(ex).forEach((g) => cv.fillRect(at(g[0]), by, Math.max(4, at(g[1]) - at(g[0])), 10, sbColor(g)));
                if (ex) ex.chapters.forEach((k) => { if (k[0] > 0) cv.fillRect(at(k[0]) - 2, by, 4, 10, C.bg); });
                if (bf) cv.circle(at(el), by + 5, 24, '#3ea6ff');
                cv.circle(at(el), by + 5, bf ? 18 : 14, C.red);
                tg(x0 - 10, by - 36, bw + 20, 80, run(() => model.toggle()), 'ov:bar', 0, turnSeek);
                cv.text(clock(el), x0, by + 50, 26, C.dim, LIT);
                cv.text('-' + clock(tot - el), x0 + bw, by + 50, 26, C.dim, { literal: true, align: 'right' });
            } else if (model.state === 'preparing') cv.text(prepText(), x0, by + 50, 26, C.dim, LIT);
            // controls
            const mid = x0 + bw / 2 + (queue.length ? 0 : 100);   // with Next: four buttons; without: three, centred
            const big = (key, x, r, light, fn, glyph, hold) => {
                const f = focusKey === key;
                cv.circle(x, cy, r, f ? '#3ea6ff' : light ? '#ffffff' : C.ph);
                glyph(light && !f ? C.bg : '#ffffff');
                tg(x - r - 10, cy - r - 10, 2 * r + 20, 2 * r + 20, run(fn), key, r + 10, undefined, hold);
            };
            // -10 s / +10 s; held, previous / next video (10.1.0), as the overlay's
            const skip = (key, x, dir) => big(key, x, 58, false, () => model.skip(dir * 10000), (c) => {
                if (!skipHeld(dir)) { cv.text(dir < 0 ? '-10' : '+10', x, cy + 14, 38, c, { literal: true, font: 'bold', align: 'center' }); return; }
                cv.quad([[x - 18 * dir, cy - 26], [x - 18 * dir, cy + 26], [x + 16 * dir, cy], [x - 18 * dir, cy - 26]], c);
                cv.fillRect(dir > 0 ? x + 17 : x - 26, cy - 26, 9, 52, c);
            }, skipBtn(dir));
            if (live) {
                skip('ov:rw', mid - 300, -1);
                big('ov:play', mid - 100, 72, true, () => model.toggle(), (c) => {
                    if (model.state === 'paused') tri(cv, mid - 92, cy, 60, c);
                    else { cv.roundRect(mid - 124, cy - 32, 16, 64, 4, c); cv.roundRect(mid - 92, cy - 32, 16, 64, 4, c); }
                });
                skip('ov:ff', mid + 100, 1);
            }
            else if (model.state === 'error' && model.id) big('ov:play', mid - 100, 72, true, again, (c) => retryGlyph(cv, mid - 100, cy, 30, c));
            if (nextUp()) {
                const nx = mid + 300;
                big('ov:next', nx, 58, false, () => skipNext(), (c) => {
                    cv.quad([[nx - 22, cy - 26], [nx - 22, cy + 26], [nx + 12, cy], [nx - 22, cy - 26]], c); cv.fillRect(nx + 14, cy - 26, 9, 52, c);
                });
                const up = tr(qMode ? 'Next in the queue  ·  %s' : 'Up next  ·  %s', String(nextUp().title || nextUp().id)), uw = Math.min(700, cv.textWidth(up, 26, LIT) + 50);
                cv.roundRect(SW - 60 - uw, SH - 96, uw, 64, 16, '#1c1c1c');
                cv.text(fit(cv, up, 26, uw - 50, LIT), SW - 60 - uw + 25, SH - 54, 26, '#dddddd', LIT);
            }
            const ask = askSeg();
            if (ask) {
                const tt = tr('Skip %s', sbName(ask[2])), w2 = cv.textWidth(tt, 30, LITB) + 80, f = focusKey === 'ov:sbskip';
                cv.roundRect(x0, SH - 100, w2, 72, 36, f ? '#3ea6ff' : '#ffffff');
                cv.text(tt, x0 + 40, SH - 52, 30, f ? '#ffffff' : C.bg, LITB);
                tg(x0, SH - 100, w2, 72, run(sbJump(ask)), 'ov:sbskip', 36);
            } else if (model.toast && Date.now() < model.toast.until) {
                const tt = model.toast.text, w2 = cv.textWidth(tt, 26, LIT) + 60, wn = model.toast.warn;
                cv.roundRect(x0, SH - 96, w2, 64, 32, wn ? '#4a3a10' : '#1f3d1f');
                cv.text(tt, x0 + 30, SH - 54, 26, wn ? '#ffd27a' : '#7ee07e', LIT);
            }
            if (model.state === 'error') cv.text(fit(cv, tr('Error: %s', model.error || tr('playback stopped')), 28, bw, LIT), x0, SH - 54, 28, '#ff6b6b', LIT);
        }
        function drawFull(cv) {
            const pl = cv.place, s = pl.scale, SW = pl.w / s, SH = pl.h / s, dx = pl.ox / s, dy = pl.oy / s;
            cv.chrome = null;              // no header or bar composed over it (display.js present)
            // read: the page stays placed as the browsing pages (reaching down), so oy, and the targets with it, hold
            void cv.extra;
            const tg = (x, y, w, h, run, key, r, turn, hold) => cv.target(x - dx, y - dy, w, h, run, key, r, turn, hold);
            cv.xf(1, 0, 0).fillRect(0, 0, pl.w, pl.h, '#000000');
            // driving, or a sound-only play (no picture to show): podcast mode (big controls, always shown)
            const pod = model.active() && (noVideo() || model.audioOnly);
            if (videoShown && !pod) cv.video(VID, 0, 0, pl.w, pl.h, 0);
            if (!overlay() && !pod) { cv.xf(); OVK.forEach((k) => tg(0, 0, SW, SH, wake, k, 0, k === 'ov:bar' ? turnSeek : undefined)); return; }
            cv.xf(s, 0, 0);
            const LX = HMI.left / s, act = model.active(), live = model.state === 'playing' || model.state === 'paused';
            const cx = SW / 2, cy = SH / 2 - 6, run = (fn) => () => { fn(); wake(); };
            if (pod) { drawPodcast(cv, SW, SH, LX, tg, run, live); hmiIcons(cv); return; }
            // a round control: dark, white when the controller is on it (its glyph dark then)
            const ctl = (key, x, y, r, fn, glyph, hold) => {
                const f = focusKey === key;
                cv.circle(x, y, r, f ? '#ffffff' : '#00000099');
                glyph(f ? '#0f0f0f' : '#ffffff');
                tg(x - r - 6, y - r - 6, 2 * r + 12, 2 * r + 12, run(fn), key, r + 6, undefined, hold);
            };
            // top: back to the list, the title and channel over a scrim
            cv.gradientRect(0, 0, SW, 160, [[0, '#000000d8'], [1, '#00000000']]);
            const bx = LX + 44, by = 52;
            ctl('ov:back', bx, by, 30, () => goBack(browse), (c) => cv.polyline([[bx + 5, by - 12], [bx - 7, by], [bx + 5, by + 12]], 5, c));
            const ch = model.channel || (model.item(model.id) || {}).channel;
            if (model.title) cv.text(fit(cv, model.title, 30, SW - LX - 160, LITB), LX + 96, by - 4, 30, '#ffffff', LITB);
            if (ch) cv.text(fit(cv, ch, 22, SW - LX - 300, LIT), LX + 96, by + 30, 22, '#cccccc', LIT);
            diag().forEach((l, i) => cv.text(fit(cv, l, 20, SW - LX - 140, LIT), LX + 96, by + 66 + i * 26, 20, '#ffd27a', LIT));
            // top right, On phone: a QR code of the video's public link at this second (nothing is kept on the car)
            if (model.id) {
                const px = SW - 150;
                ctl('ov:qr', px, by, 30, () => { qrUntil = qrUntil > Date.now() ? 0 : Date.now() + 30000; }, (c) => {
                    cv.strokeRoundRect(px - 10, by - 17, 20, 34, 4, 3, c); cv.fillRect(px - 4, by + 10, 8, 3, c);
                });
                cv.text(tr('On phone'), px - 42, by + 9, 24, '#ffffff', Object.assign({}, LIT, { align: 'right' }));
            }
            if (model.id && qrUntil > Date.now()) {
                const url = 'https://youtu.be/' + model.id + (model.elapsed > 5000 ? '?t=' + Math.floor(model.elapsed / 1000) : ''), mod = 8;
                const n = QR.encode(url).length, side = (n + 8) * mod, cw = side + 520, chh = side + 60, qx0 = cx - cw / 2, qy0 = cy - chh / 2;
                cv.roundRect(qx0, qy0, cw, chh, 24, '#212121f2');
                cv.roundRect(qx0 + 30 - 6, qy0 + 30 - 6, side + 12, side + 12, 18, '#ffffff');
                QR.draw(cv, url, qx0 + 30, qy0 + 30, mod);
                cv.text(tr('Continue on your phone'), qx0 + side + 80, qy0 + chh / 2 - 20, 34, '#ffffff', LITB);
                cv.text(tr('Scan with the camera to go on from %s', clock(model.elapsed)), qx0 + side + 80, qy0 + chh / 2 + 24, 22, '#cccccc', LIT);
                tg(qx0, qy0, cw, chh, () => { qrUntil = 0; wake(); }, 'ov:qrcard', 24);
                cv.xf();
                return;
            }
            // middle: -10 s, play / pause, +10 s; preparing: the ring with the percentage
            let mid = null;
            if (!model.connected) mid = OFF;
            else if (model.state === 'error') mid = tr('Error: %s', model.error || tr('playback stopped'));
            const up = upNext;
            if (up) {
                mid = tr('Up next in %s s: %s', Math.max(1, Math.ceil((nextAt - Date.now()) / 1000)), String(up.title || up.id));
                ctl('ov:play', cx, cy, 58, () => { nextAt = 1; }, (c) => tri(cv, cx + 5, cy, 46, c));
            } else if (!act && model.state !== 'error') mid = tr(model.state === 'ended' ? 'Finished' : 'Pick a video on Home or Search');
            else if (noVideo()) mid = tr('Video stops while driving - the sound plays on');
            else if (!gpu()) mid = tr('The picture needs the GPU renderer (mgu-render) - the sound plays');
            else if (live && !videoShown) mid = tr('Starting the picture...');
            else if (loading()) mid = waitText();
            if (model.state === 'preparing') {
                const p = Math.max(0, Math.min(100, model.pct || 0));
                cv.circle(cx, cy, 56, '#00000099');
                cv.arc(cx, cy, 44, 52, 0, 360, '#ffffff26');
                if (p > 0) cv.arc(cx, cy, 44, 52, 0, p * 3.6, C.red, { round: true });
                cv.text(Math.round(p) + '%', cx, cy + 10, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.text(prepText(), cx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
            } else if (live) {
                // -10 s / +10 s; held, previous / next video (10.1.0: the button shows it, letting go takes it)
                const skip = (key, x, dir) => ctl(key, x, cy, 42, () => model.skip(dir * 10000), (c) => {
                    if (skipHeld(dir)) {
                        cv.quad([[x - 14 * dir, cy - 20], [x - 14 * dir, cy + 20], [x + 12 * dir, cy], [x - 14 * dir, cy - 20]], c);
                        cv.fillRect(dir > 0 ? x + 13 : x - 20, cy - 20, 7, 40, c);
                        return;
                    }
                    cv.arc(x, cy, 19, 23.5, dir < 0 ? 0 : 60, dir < 0 ? 300 : 360, c);
                    cv.quad([[x - 1 * dir, cy - 29], [x + 9 * dir, cy - 21], [x - 1 * dir, cy - 13], [x - 1 * dir, cy - 29]], c);
                    cv.text('10', x, cy + 7, 18, c, { literal: true, font: 'bold', align: 'center' });
                }, skipBtn(dir));
                skip('ov:rw', cx - 210, -1);
                ctl('ov:play', cx, cy, 58, () => model.toggle(), (c) => {
                    if (model.state === 'paused') tri(cv, cx + 5, cy, 46, c);
                    else { cv.roundRect(cx - 17, cy - 22, 12, 44, 3, c); cv.roundRect(cx + 5, cy - 22, 12, 44, 3, c); }
                });
                skip('ov:ff', cx + 210, 1);
                // right: Video quality (a press takes the next one; the video starts again there) and zoom (fill crops)
                const qv = String(settings.get('quality') || 'auto'), fl = settings.get('fill') !== false, qx = SW - 330, zx = SW - 150;
                ctl('ov:q', qx, cy, 42, () => pickQuality(QUALITIES[(QUALITIES.indexOf(qv) + 1) % QUALITIES.length]),
                    (c) => cv.text(qv === 'auto' ? tr('Auto') : qv + 'p', qx, cy + 8, 22, c, { literal: true, font: 'bold', align: 'center' }));
                cv.text(qTimer ? tr('In a moment...') : tr('Quality'), qx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
                ctl('ov:zoom', zx, cy, 42, () => { settings.set('fill', !fl); model.fill(!fl); }, (c) => {
                    cv.strokeRoundRect(zx - 22, cy - 15, 44, 30, 4, 3, c);
                    if (fl) cv.fillRect(zx - 22, cy - 15, 44, 30, c); else cv.fillRect(zx - 12, cy - 15, 24, 30, c);
                });
                cv.text(tr(fl ? 'Unzoom' : 'Zoom'), zx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
            } else if (model.state === 'error' && model.id && model.connected) {
                ctl('ov:play', cx, cy, 58, again, (c) => retryGlyph(cv, cx, cy, 26, c));
                cv.text(tr('Try again'), cx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
            }
            if (mid) cv.text(fit(cv, mid, 30, SW - 2 * LX, LIT), cx, model.state === 'preparing' || live || up || (model.state === 'error' && model.id) ? cy + 150 : cy + 10, 30, '#ffffff', { literal: true, align: 'center' });
            // bottom: the progress bar (the track, the part played, the scrubber) and the times
            if (model.total > 0 && live) {
                cv.gradientRect(0, SH - 150, SW, 150, [[0, '#00000000'], [1, '#000000d8']]);
                const x0 = LX + 40, w = SW - x0 - 40, y = SH - 66, el = shownAt(), fx = x0 + Math.round(w * Math.min(1, el / model.total)), bf = focusKey === 'ov:bar';
                const at = (ms) => x0 + Math.round(w * Math.min(1, ms / model.total)), ex = model.extras && model.extras.id === model.id ? model.extras : null;
                cv.roundRect(x0, y, w, 6, 3, '#ffffff55');
                if (model.fetched !== null) cv.roundRect(x0, y, at(model.fetched) - x0, 6, 3, '#ffffffaa');   // fetched
                cv.roundRect(x0, y, fx - x0, 6, 3, C.red);
                if (ex) sbSegs(ex).forEach((g) => cv.fillRect(at(g[0]), y, Math.max(3, at(g[1]) - at(g[0])), 6, sbColor(g)));   // SponsorBlock: skipped green, asked yellow
                if (ex) ex.chapters.forEach((c) => { if (c[0] > 0) cv.fillRect(at(c[0]) - 2, y, 4, 6, '#000000'); });
                if (bf) cv.circle(fx, y + 3, 18, '#ffffff');
                cv.circle(fx, y + 3, bf ? 14 : 10, C.red);
                tg(x0 - 10, y - 34, w + 20, 70, run(() => model.toggle()), 'ov:bar', 0, turnSeek);
                const tt0 = clock(el) + ' / ' + clock(model.total), tw = cv.textWidth(tt0, 24, LITB), chap = model.chapter();
                cv.text(tt0, x0, SH - 22, 24, '#ffffff', LITB);
                if (chap) cv.text(fit(cv, '·  ' + chap, 24, w - tw - 20, LIT), x0 + tw + 14, SH - 22, 24, '#dddddd', LIT);
            }
            if (model.toast && Date.now() < model.toast.until && live) {
                const tt = model.toast.text, tw2 = cv.textWidth(tt, 24, LIT) + 48, wn = model.toast.warn;
                cv.roundRect(LX + 40, SH - 150, tw2, 50, 25, wn ? '#4a3a10e6' : '#1f3d1fe6');
                cv.text(tt, LX + 64, SH - 116, 24, wn ? '#ffd27a' : '#7ee07e', LIT);
            }
            const ask = live && askSeg();
            if (ask) {
                const tt = tr('Skip %s', sbName(ask[2])), w2 = cv.textWidth(tt, 28, LITB) + 70, sx = SW - 60 - w2, sy = SH - 168, f = focusKey === 'ov:sbskip';
                cv.roundRect(sx, sy, w2, 60, 30, f ? '#ffffff' : '#3a3a3ae6');
                cv.text(tt, sx + 35, sy + 40, 28, f ? '#0f0f0f' : '#ffffff', LITB);
                tg(sx, sy, w2, 60, run(sbJump(ask)), 'ov:sbskip', 30);
            }
            hmiIcons(cv);
        }
        // the HMI's home and back arrow column: its taps stay the HMI's, but no black hole over the video;
        // the same two icons where the HMI has them (screen px), on the scrim
        function hmiIcons(cv) {
            cv.xf(1, 0, 0);
            cv.circle(44, 42, 30, '#00000099');
            RAIL[1][2](cv, 44, 44, '#ffffff', '#1a1a1a');
            cv.circle(52, 398, 30, '#00000099');
            cv.polyline([[60, 384], [46, 398], [60, 412]], 5, '#ffffff');
            cv.xf();
        }
        let last = null, lastRev = -1, lastT = 0, upNext = null;

        /* ---------- the controller's touchpad (10.1.0, JustAnotherPU's 0.5.0; kit/touchpad.js): two fingers scroll the page,
         * as on an iPhone; one finger moves a pointer (a round dot), what is under it gets the controller, a tap plays it ---------- */
        // the pad sends fingers only in touch mode: on while our page shows where the kit runs the screen (not behind
        // the HMI's Home, not under its pop-up), off after - so the HMI's own use of the pad is never changed under it
        const padWanted = () => !appHidden && ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW')) && !!(last && last.own);
        const pad = new Touchpad((dy) => { if (ctx.scroll && ctx.scroll(dy)) dirty = true; },
            (dx, dy) => { if (ctx.pointer) ctx.pointer.move(dx, dy); }, () => { if (ctx.pointer) ctx.pointer.tap(); });
        const touchMode = ctx.signals.proxy && ctx.signals.set ? new TouchMode(ctx.signals, log) : null;
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.ControllerElements', '1', {
            ZBETouchFrontSide: (v) => {
                if (!padWanted()) { pad.reset(); return; }
                if (v && v.statusSystemModeFrontSide !== PAD_MODE && touchMode) touchMode.lost();
                pad.feed(v);
            },
        }, log)).catch((e) => log.warn('touchpad: ' + e));
        if (touchMode) {
            setInterval(() => { try { touchMode.want(padWanted()); } catch (e) { log.error('touch mode', e); } }, 500);
            if (ctx.app && ctx.app.on) ctx.app.on('shutdown', () => touchMode.want(false));
        }

        /* ---------- the volume (10.1.0, JustAnotherPU's 0.5.0): the car's audio manager tells each change; a pill over the
         * page shows it 2 s (the car's own volume pop-up is behind the video) ---------- */
        // vol: {v, dir (+1 up, -1 down, 0), muted, until}; sinkVol: the last volume of each sink (its first change has a direction too)
        let vol = null, volMax = VOL_MAX, volLogs = 0;
        const sinkVol = {}, sinkMute = {};
        function volShow(sink, v, muted) {
            const was = sinkVol[sink];
            if (typeof v === 'number') { sinkVol[sink] = v; volMax = Math.max(volMax, v); }
            const cur = sinkVol[sink];
            if (typeof cur !== 'number') return;
            if (volLogs < 20) { volLogs++; log.info('volume: sink ' + sink + ' ' + cur + (muted ? ' muted' : '') + ' (was ' + was + ')'); }
            vol = { v: cur, dir: typeof v === 'number' && typeof was === 'number' ? Math.sign(v - was) : 0, muted: !!muted, until: Date.now() + VOL_MS };
            dirty = true;
        }
        if (ctx.signals.proxy) Promise.resolve().then(() => ctx.signals.proxy('org.genivi.am.commandinterface.CommandControl', '1')).then((p) => {
            ctx.signals.call(p, 'getListMainSinks', {}).then((r) => {
                const l = (r && r.listMainSinks) || [];
                log.info('volume: sinks ' + l.map((k) => k.sinkID + ' ' + JSON.stringify(k.name) + ' ' + k.volume + ' ' + k.muteState).join(', '));
                l.forEach((k) => { if (typeof k.volume === 'number') sinkVol[k.sinkID] = k.volume; });
            }, (e) => log.warn('volume: sinks ' + e));
            ctx.signals.on(p, 'volumeChanged', (m) => { if (m) volShow(m.sinkID, m.volume, sinkMute[m.sinkID]); }, log);
            ctx.signals.on(p, 'sinkMuteStateChanged', (m) => {
                if (!m) return;
                sinkMute[m.sinkID] = m.muteState === 'MS_MUTED' || m.muteState === 1;
                volShow(m.sinkID, undefined, sinkMute[m.sinkID]);
            }, log);
        }).catch((e) => log.warn('volume: ' + e));
        // the pill: a speaker, the level as a bar and a number, an arrow up or down; top middle of the screen
        function drawVolume(cv) {
            if (!vol || Date.now() > vol.until) return;
            const full = !!(cv.own && cv.place && cv.place.full && mode === 'player');
            if (full) cv.xf(1, 0, 0); else cv.xf();
            const ww = full ? cv.place.w : W, w = 460, h = 84, x = ww / 2 - w / 2, y = full ? 28 : 14, my = y + h / 2;
            cv.roundRect(x, y, w, h, h / 2, '#1f1f1ff2');
            const sx = x + 50;
            cv.fillRect(sx - 18, my - 9, 11, 18, '#ffffff');
            cv.quad([[sx - 8, my - 9], [sx + 7, my - 22], [sx + 7, my + 22], [sx - 8, my + 9]], '#ffffff');
            if (vol.muted) {
                cv.polyline([[sx + 16, my - 10], [sx + 34, my + 10]], 4, C.red);
                cv.polyline([[sx + 34, my - 10], [sx + 16, my + 10]], 4, C.red);
            } else {
                cv.arc(sx + 8, my, 14, 18, 40, 140, '#ffffff');
                if (vol.v > volMax / 2) cv.arc(sx + 8, my, 24, 28, 40, 140, '#ffffff');
            }
            const bx = x + 110, bw = 230, k = vol.muted ? 0 : Math.max(0, Math.min(1, vol.v / volMax));
            cv.roundRect(bx, my - 6, bw, 12, 6, '#ffffff38');
            if (k > 0) cv.roundRect(bx, my - 6, Math.max(12, bw * k), 12, 6, C.red);
            const nx = x + w - 70;
            cv.text(vol.muted ? '-' : String(vol.v), nx, my + 12, 34, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            if (vol.dir) {
                const ax = x + w - 28, d = vol.dir > 0 ? -1 : 1;   // up: the point at the top
                cv.quad([[ax - 11, my - 7 * d], [ax + 11, my - 7 * d], [ax, my + 10 * d], [ax - 11, my - 7 * d]], vol.dir > 0 ? '#7ddc8a' : '#ffb35c');
            }
            cv.xf();
        }
        function render() {
            const now = Date.now();
            upNext = autoNext();
            // redraw on a change (and 4 times a second); unchanged, the same frame again keeps the layer alive (>= 1 message/s)
            if (!last || dirty || model.rev !== lastRev || now - lastT > 250) {
                dirty = false; lastRev = model.rev; lastT = now;
                const cv = ctx.canvas(W, H).clear(C.bg);
                frameNo++;
                if (mode === 'player' && cv.own && cv.place && cv.place.full) drawFull(cv);
                else {
                    if (browsing()) drawRail(cv);
                    if (mode === 'player') drawPlayer(cv); else if (mode === 'settings') drawSettings(cv); else if (mode === 'channel') drawChannel(cv); else if (mode === 'results') drawResults(cv); else if (mode === 'queue') drawQueue(cv); else drawFeed(cv, isFeed(mode) ? mode : 'home');
                    const kn = mode !== 'player' && keepNote();
                    if (model.serviceOld() && mode !== 'player') oldService(cv); else if (collect && mode !== 'player' && mode !== 'queue') collectBanner(cv); else if (kn) keepBanner(cv, kn);
                    // where the kit runs the screen the rail has the pages: the header shows just the name
                    if (cv.own) G.frame(cv, ctx.theme(), [], -1); else G.frame(cv, ctx.theme(), TABS.map((m) => NAMES[m]), TABS.indexOf(mode));
                }
                drawVolume(cv);
                last = cv;
            }
            return ui.image('VIEW_GFX', last);
        }
        ctx.loop('VIEW', 10, render);
        log.info('ridetube app started');
    },
});
