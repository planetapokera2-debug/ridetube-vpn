'use strict';

// RideTube (apps/jap_ridetube): the control-socket client and the playback state against a fake jap-ridetube-d daemon on a
// temporary Unix socket; then, when dist/jap_ridetube is built, one results and one player frame through the stubbed
// head unit into a renderer stream (pictures as message 10, the video as 13 + op 19), the feed tabs, the sign-in
// page and signing out; where the kit runs the screen: the rail and the bar, Home's shelves (arrows, the controller
// bringing any tile into view, thumbs asked for the drawn tiles only, the picture pool). No SDK or car needed:
//   node kit/tools/test_ridetube.js

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Ctl, Model, clock } = require('../../apps/jap_ridetube/yt');

const quiet = { info() {}, warn() {}, error(m, e) { throw e || new Error(m); } };
// an error in a handler or a timer (an app's log.error throws here) fails the run, not only a hang
process.on('unhandledRejection', (e) => { console.error('FAIL unhandled', e); process.exit(1); });
process.on('uncaughtException', (e) => { console.error('FAIL uncaught', e); process.exit(1); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// the test's folders (the renderer stream there grows to tens of MB): removed when it ends, either way
const tmps = [];
function tmp(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmps.push(d); return d; }
function rmTree(p) {        // (Node 8: no fs.rmSync)
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmTree(path.join(p, n))); try { fs.rmdirSync(p); } catch (e) { /* busy */ } } else try { fs.unlinkSync(p); } catch (e) { /* gone */ }
}
process.on('exit', () => tmps.forEach(rmTree));

async function until(fn, ms, what) {
    const end = Date.now() + (ms || 3000);
    while (!fn()) { if (Date.now() > end) throw new Error('timed out: ' + what); await sleep(10); }
}

// the daemon got obj as its last command (the socket delivers a moment later)
async function lastIs(d, obj, msg) {
    try { await until(() => JSON.stringify(d.got.filter((m) => m.cmd === obj.cmd).slice(-1)[0]) === JSON.stringify(obj), 2000, msg); } catch (e) {
        assert.deepStrictEqual(d.got.filter((m) => m.cmd === obj.cmd).slice(-1)[0], obj, msg);
    }
}

function fakeDaemon(sock) {
    const d = { got: [], conn: null, conns: 0 };
    d.server = net.createServer((c) => {
        d.conn = c; d.conns++;
        let buf = '';
        c.setEncoding('utf8');
        c.on('data', (x) => {
            buf += x;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { d.got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
        });
        c.on('error', () => {});
    });
    d.send = (o) => d.conn.write(JSON.stringify(o) + '\n');
    d.cmds = (cmd) => d.got.filter((m) => m.cmd === cmd);
    return new Promise((r) => d.server.listen(sock, () => r(d)));
}

async function clientAndModel() {
    const dir = tmp('yt-');
    const sock = path.join(dir, 'ctl.sock');
    const d = await fakeDaemon(sock);
    const ctl = new Ctl(sock, quiet);
    const m = new Model((o) => ctl.send(o));
    ctl.on('up', () => m.setConnected(true)).on('down', () => m.setConnected(false)).on('msg', (x) => m.onMsg(x));
    ctl.connect();
    await until(() => d.cmds('status').length, 2000, 'status on connect');
    assert.ok(m.connected, 'connected');
    await until(() => d.cmds('auth_status').length, 2000, 'auth_status on connect');
    assert.deepStrictEqual(d.got.slice(0, 2), [{ cmd: 'status' }, { cmd: 'auth_status' }], 'on connect: status, then the account (no library: nothing is kept on the car)');

    // first results: no thumb asked on its own (the screens ask for the tiles they draw: wantThumb), each asked once
    assert.ok(m.search('first'));
    d.send({ ev: 'results', q: 'first', items: [{ id: 'lib1', title: 'First' }, { bad: 1 }] });
    await until(() => m.results.length === 1, 2000, 'first results (the bad item dropped)');
    await sleep(50);
    assert.strictEqual(d.cmds('thumb').length, 0, 'no thumb asked before a screen draws one');
    assert.ok(m.wantThumb('lib1') && !m.wantThumb('lib1') && !m.wantThumb('nope'), 'asked once; an unknown id never');
    await lastIs(d, { cmd: 'thumb', id: 'lib1' });
    d.send({ ev: 'thumb', id: 'lib1', w: 160, h: 90, rgba: Buffer.alloc(57600, 9).toString('base64') });
    await until(() => m.thumbs.lib1, 2000, 'thumb stored');
    assert.deepStrictEqual([m.thumbs.lib1.w, m.thumbs.lib1.h, m.thumbs.lib1.buf.length, m.pending.size], [160, 90, 57600, 0], '160x90 kept, no longer pending');
    assert.ok(!m.wantThumb('lib1'), 'held: not asked again');
    d.got.length = 0;

    // proxy offline: the daemon's error ends the search
    assert.ok(m.search('offline test'));
    d.send({ ev: 'error', msg: 'search offline' });
    await until(() => !m.searching, 2000, 'offline error');
    assert.strictEqual(m.searchError, 'search offline', 'the daemon text shown on the search screen');
    // no answer at all: the app gives up on its own
    m.search('silent');
    assert.ok(m.searching && !m.checkSearch(Date.now(), 8000), 'still waiting at first');
    assert.ok(m.checkSearch(Date.now() + 9000, 8000) && !m.searching && /No answer/.test(m.searchError), 'no answer in 8 s: an error');
    d.got.length = 0;

    // search -> results (thumbs asked by the screen, see wantThumb)
    assert.ok(m.search('  cats  '));
    await lastIs(d, { cmd: 'search', q: 'cats' }, 'trimmed query');
    assert.ok(m.searching);
    d.send({ ev: 'results', q: 'dogs', items: [{ id: 'zzz' }] });
    await sleep(50);
    assert.ok(!m.results.some((r) => r.id === 'zzz'), "an older search's results are ignored");
    const items = [{ id: 'aaa', title: 'Cat video', channel: 'Cats', duration_s: 83 }, { id: 'bbb', title: 'More cats', channel: 'C', duration_s: 3723 }, { title: 'no id' }];
    d.send({ ev: 'results', q: 'cats', items });
    await until(() => m.results.length === 2, 2000, 'results');
    assert.strictEqual(m.searchError, null, 'results clear the last search error');
    assert.ok(!m.searching && m.results.length === 2);
    assert.ok(m.wantThumb('aaa') && m.wantThumb('bbb'));
    await until(() => d.cmds('thumb').length === 2, 2000, 'thumb requests');
    // a thumb: 160x90 (0.1.5 daemon, a line of 76.8 kB) or 320x180 (0.1.6, 307 kB) RGBA base64; anything else dropped
    d.send({ ev: 'thumb', id: 'aaa', w: 160, h: 90, rgba: Buffer.alloc(160 * 90 * 4, 200).toString('base64') });
    d.send({ ev: 'thumb', id: 'bbb', w: 160, h: 90, rgba: Buffer.alloc(10).toString('base64') });
    d.send({ ev: 'thumb', id: 'bbb', w: 200, h: 72, rgba: Buffer.alloc(57600).toString('base64') });
    d.send({ ev: 'thumb', id: 'nope', w: 160, h: 90, rgba: Buffer.alloc(160 * 90 * 4).toString('base64') });
    await until(() => m.thumbs.aaa, 2000, 'thumb');
    await sleep(30);
    assert.strictEqual(m.thumbs.aaa.buf.length, 57600);
    assert.ok(!m.thumbs.bbb && !m.thumbs.nope, 'wrong size or unknown id dropped');
    assert.ok(!m.wantThumb('bbb'), 'a bad thumb is not asked again in a loop');
    d.send({ ev: 'thumb', id: 'bbb', w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 7).toString('base64') });
    await until(() => m.thumbs.bbb, 2000, '320x180 thumb');
    assert.deepStrictEqual([m.thumbs.bbb.w, m.thumbs.bbb.h, m.pending.size], [320, 180, 0], '320x180 kept');

    // play -> preparing -> playing; buttons
    m.play('aaa', '1836x504', false);
    await lastIs(d, { cmd: 'play', id: 'aaa', rect: '1836x504', fill: false });
    assert.strictEqual(m.state, 'preparing');
    assert.ok(m.active(), 'preparing holds the app active');
    assert.strictEqual(m.toggle(), false, 'no pause while preparing');
    d.send({ ev: 'state', state: 'preparing', pct: 42, id: 'aaa', title: 'Cat video' });
    await until(() => m.pct === 42, 2000, 'pct');
    m.setWantVideo(true);
    await lastIs(d, { cmd: 'video', on: true }, 'player shown, parked: video on');
    const nVideo = d.cmds('video').length;
    d.send({ ev: 'state', state: 'playing', pct: 100, id: 'aaa', title: 'Cat video' });
    d.send({ ev: 'time', elapsed: 5000, total: 60000 });
    await until(() => m.elapsed === 5000, 2000, 'time');
    await until(() => d.cmds('video').length > nVideo, 2000, 'video again');
    assert.deepStrictEqual(d.cmds('video').slice(nVideo), [{ cmd: 'video', on: true }], 'playback start: video state told again');
    m.toggle();
    await lastIs(d, { cmd: 'pause' });
    d.send({ ev: 'state', state: 'paused', id: 'aaa', title: 'Cat video' });
    await until(() => m.state === 'paused', 2000, 'paused');
    m.toggle();
    await lastIs(d, { cmd: 'resume' });
    m.skip(-10000);
    await lastIs(d, { cmd: 'seek', ms: 0 }, '-10 s clamps at 0');
    m.elapsed = 55000; m.skip(10000);
    await lastIs(d, { cmd: 'seek', ms: 59000 }, '+10 s clamps 1 s before the end');
    m.setWantVideo(false);
    await lastIs(d, { cmd: 'video', on: false }, 'driving or hidden: video off');
    await sleep(50);
    const n = d.got.length;
    m.setWantVideo(false);
    await sleep(50);
    assert.strictEqual(d.got.length, n, 'no repeat while unchanged');
    d.send({ ev: 'error', msg: 'proxy down' });
    await until(() => m.error === 'proxy down', 2000, 'error');
    d.send({ ev: 'state', state: 'idle' });
    await until(() => m.state === 'idle', 2000, 'idle');
    assert.ok(!m.active() && m.error === null && m.elapsed === 0);
    assert.strictEqual(m.stop(), false, 'nothing to stop');

    // the account: a code asked once, signed in, a feed (at most 20, thumbs asked), no answer, signed out
    d.got.length = 0;
    assert.strictEqual(m.authStart(), false, 'no code asked before the daemon said signed out');
    d.send({ ev: 'auth', state: 'signed_out' });
    await until(() => m.auth.state === 'signed_out', 2000, 'signed out');
    assert.ok(m.authStart() && m.auth.state === 'asking' && !m.authStart(), 'asked once');
    await lastIs(d, { cmd: 'auth' });
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF-GHIJ', url: 'https://www.google.com/device', expires: 1800 });
    await until(() => m.auth.code === 'ABC-DEF-GHIJ', 2000, 'code');
    assert.strictEqual(m.feed('home'), false, 'no feed while signed out');
    d.send({ ev: 'auth', state: 'error', msg: 'timeout' });
    await until(() => m.auth.state === 'error', 2000, 'auth error');
    assert.ok(!m.authStart() && m.authStart(true), 'after an error only a retry asks again');
    d.send({ ev: 'auth', state: 'signed_in' });
    await until(() => m.auth.state === 'signed_in', 2000, 'signed in');
    d.got.length = 0;
    assert.ok(m.feed('subs') && !m.feed('subs') && m.feeds.subs.loading, 'one feed request at a time');
    await lastIs(d, { cmd: 'feed', which: 'subs' });
    const many = Array.from({ length: 25 }, (_, i) => ({ id: 'sub' + i, title: 'Sub ' + i, channel: 'C', duration_s: 60, meta: ['1K views', '2 days ago'] }));
    d.send({ ev: 'feed', which: 'subs', items: many.concat([{ bad: 1 }]) });
    await until(() => m.feeds.subs.items.length, 2000, 'feed');
    assert.ok(m.feeds.subs.items.length === 20 && !m.feeds.subs.loading && m.feeds.subs.error === null, 'at most 20');
    assert.strictEqual(m.feeds.subs.shelves, null, 'no shelves (an older daemon): none');
    assert.deepStrictEqual(m.feeds.subs.items[0].meta, ['1K views', '2 days ago'], 'meta kept');
    await sleep(30);
    assert.strictEqual(d.cmds('thumb').length, 0, 'a feed asks no thumbs on its own');
    // shelves: at most 8 of at most 12 videos, empty ones dropped, [] = none; their videos are known (thumbs, titles)
    const shelf = (k, n) => ({ title: 'Shelf ' + k, items: Array.from({ length: n }, (_, i) => ({ id: 's' + k + '_' + i, title: 'T' + k + '.' + i })) });
    d.send({ ev: 'feed', which: 'subs', items: many, shelves: [shelf(0, 15), { title: 'empty', items: [] }, 'bad'].concat(Array.from({ length: 9 }, (_, k) => shelf(k + 1, 3))) });
    await until(() => m.feeds.subs.shelves, 2000, 'shelves');
    assert.deepStrictEqual(m.feeds.subs.shelves.map((x) => x.items.length), [12, 3, 3, 3, 3, 3, 3, 3], 'shelves capped');
    assert.strictEqual(m.feeds.subs.shelves[0].title, 'Shelf 0');
    assert.ok(m.item('s1_2') && m.item('s1_2').title === 'T1.2' && m.wantThumb('s1_2'), 'a shelf video is known');
    d.send({ ev: 'feed', which: 'subs', items: many, shelves: [] });
    await until(() => m.feeds.subs.shelves === null, 2000, 'shelves [] = none');
    assert.ok(!m.pending.has('s1_2'), 'its video gone: no longer pending');
    d.send({ ev: 'thumb', id: 'sub3', w: 160, h: 90, rgba: Buffer.alloc(57600, 1).toString('base64') });
    await until(() => m.thumbs.sub3, 2000, 'feed thumb kept');
    m.play('sub3', '1280x720', false);
    assert.strictEqual(m.title, 'Sub 3', 'a feed item plays with its title');
    // the tile tapped: its title and channel, kept while the daemon says only the id; its own title then wins
    m.play('zzz', '1280x720', false, { id: 'zzz', title: 'Tapped tile', channel: 'Its channel' });
    d.send({ ev: 'state', state: 'preparing', pct: 5, id: 'zzz', title: 'zzz' });
    await until(() => m.pct === 5, 2000, 'preparing zzz');
    assert.deepStrictEqual([m.title, m.channel], ['Tapped tile', 'Its channel'], 'the id is not shown as the title');
    d.send({ ev: 'state', state: 'playing', id: 'zzz', title: 'Real title' });
    await until(() => m.state === 'playing', 2000, 'playing zzz');
    assert.strictEqual(m.title, 'Real title', "the daemon's own title");
    d.send({ ev: 'state', state: 'playing', id: 'sub4', title: 'sub4' });
    await until(() => m.id === 'sub4', 2000, 'another video');
    assert.deepStrictEqual([m.title, m.channel], ['Sub 4', 'C'], "another video (the daemon's, only its id said): title and channel from the list");
    d.send({ ev: 'state', state: 'idle' });
    m.feed('wl');
    assert.ok(!m.checkFeeds(Date.now(), 15000) && m.checkFeeds(Date.now() + 16000, 15000) && /No answer/.test(m.feeds.wl.error), 'no answer in 15 s: an error');
    m.feeds.wl.loading = false;
    m.feed('wl');
    d.send({ ev: 'feed', which: 'wl', error: 'feed offline' });
    await until(() => m.feeds.wl.error === 'feed offline', 2000, 'feed error');
    assert.strictEqual(m.error, null, 'a feed error is not a playback error');
    d.got.length = 0;
    assert.ok(m.signOut());
    await lastIs(d, { cmd: 'sign_out' });
    d.send({ ev: 'auth', state: 'signed_out' });
    await until(() => m.auth.state === 'signed_out', 2000, 'signed out again');
    assert.deepStrictEqual(m.feeds, {}, 'signed out: the feeds are gone');
    assert.ok(!m.thumbs.sub3, 'and their thumbs');
    // an older daemon: no sign-in, and nothing shown as an error
    d.send({ ev: 'error', msg: 'unknown cmd auth_status' });
    await until(() => m.auth.state === 'unsupported', 2000, 'unsupported');
    assert.strictEqual(m.error, null);

    // a bad line is skipped, the next one read
    d.conn.write('not json\n{"ev":"time","elapsed":1,"total":2}\n');
    await until(() => m.total === 2, 2000, 'line after a bad one');

    // the daemon goes away and comes back: reconnect within 2 s, status asked again
    const statuses = d.cmds('status').length;
    m.onMsg({ ev: 'results', q: m.q, items: [{ id: 'lib2', title: 'Second' }] });
    assert.ok(m.wantThumb('lib2'), 'lib2 asked');
    d.conn.destroy();
    await until(() => !m.connected, 2000, 'down');
    assert.strictEqual(m.send({ cmd: 'status' }), false, 'commands dropped while down');
    assert.strictEqual(m.pending.size, 0, 'down: what was asked is asked again once back');
    await until(() => d.conns === 2, 3500, 'reconnect');
    await until(() => d.cmds('status').length === statuses + 1, 2000, 'status after reconnect');
    ctl.close();
    d.server.close();
    assert.strictEqual(clock(83000), '1:23');
    assert.strictEqual(clock(3723000), '1:02:03');
    console.log('ok   ctl client + state machine');
}

// renderer stream: message types, picture ids drawn (op 18, native form: id in word 6), whether video 1 is drawn (op 19)
function scan(s) {
    const r = { types: [], pics: [], all: [], frames: [], op19: false, vrect: null, xf: false };
    for (let o = 0; o + 8 <= s.length;) {
        const t = s.readUInt32LE(o), len = s.readUInt32LE(o + 4);
        r.types.push(t);
        if (t === 7) { r.pics = []; r.frames.push(r.pics); r.vrect = null; }   // vrect: the last frame's
        if (t === 7) for (let i = o + 8; i + 28 <= o + 8 + len; i += 4) {
            const w = s.readUInt32LE(i);
            if (w === 19 && s.readUInt32LE(i + 24) === 1) { r.op19 = true; r.vrect = [4, 8, 12, 16].map((k) => s.readFloatLE(i + k)); }
            if (w === 18 && s.readUInt32LE(i + 24) > 0 && s.readUInt32LE(i + 24) < 4096) { r.pics.push(s.readUInt32LE(i + 24)); r.all.push(s.readUInt32LE(i + 24)); }
        }
        o += 8 + len;
    }
    return r;
}

// the app itself, drawn into a renderer stream (preview path of kit/tools/hu-stub.js)
async function appFrames() {
    const stage = path.join(__dirname, '..', '..', 'dist', 'jap_ridetube');
    if (!fs.existsSync(path.join(stage, 'source', 'javascript', 'app.js'))) { console.log('skip app frames (python3 kit/tools/build.py jap_ridetube first)'); return; }
    const dir = tmp('yt-app-');
    const sock = path.join(dir, 'ctl.sock'), file = path.join(dir, 'stream.bin');
    const d = await fakeDaemon(sock);
    process.env.MGU_YT_SOCKET = sock;
    process.env.MGU_RENDERD_FILE = file;
    const vfile = process.env.MGU_YT_VIDEO = path.join(dir, 'mgu-video-ridetube');
    const { headUnit } = require('./hu-stub');
    const hu = headUnit(stage, { dataDir: dir, fresh: true, image: () => Promise.resolve(), log: quiet });
    const disp = hu.display;
    // parked: the car reads 0 km/h (the video gate counts no speed as moving)
    let speedH = null;
    let batH = null;
    // 10.1.0: the controller's touchpad and touch mode (FrontCCU set), the audio manager's sinks and volume events (CommandControl)
    const car = { padH: null, sets: [], ev: {}, sinks: [{ sinkID: 1, name: 'Main', volume: 12, muteState: 'MS_UNMUTED' }] };
    hu.ctx.signals = {
        watch: async (i, n, h) => { if (h && h.statusCarSpeed2) { speedH = h.statusCarSpeed2; speedH({ speedVehicleCentreOfGravity: 0 }); } if (h && h.statusBattery2) batH = h.statusBattery2; if (h && h.ZBETouchFrontSide) car.padH = h.ZBETouchFrontSide; return {}; },
        proxy: async (i) => ({ i }),
        set: async (p, f, v) => { car.sets.push(p.i + '.' + f + '=' + v.controlTouchActiveFrontSide); },
        call: async (p, m) => (m === 'getListMainSinks' ? { listMainSinks: car.sinks, amError: 'E_OK' } : Promise.reject(new Error('no ' + m))),
        on: async (p, name, fn) => { car.ev[name] = fn; },
    };
    hu.ctx.scroll = (dy) => disp.scrollPage(dy);
    hu.ctx.pointer = { move: (dx, dy) => disp.pointerMove(dx, dy), tap: () => disp.pointerTap() };
    // (the stub's ctx predates these: as kit/mgu.js)
    hu.ctx.hideButton = (id, hide) => disp.hideButton(id, hide);
    hu.ctx.onPageFocus = (fn) => { disp.onPageFocus = fn; };
    hu.ctx.onKnob = (fn) => { disp.onKnob = fn; };
    // (this stub raises no visibility events: leaving the app is played by these two)
    const visFns = [], isVis = hu.ui.isVisible;
    let away = false;
    hu.ui.onVisible = (fn) => visFns.push(fn);
    hu.ui.isVisible = (n) => !away && isVis(n);
    const leave = () => { away = true; visFns.forEach((fn) => fn('VIEW', false)); };
    const back = () => { away = false; visFns.forEach((fn) => fn('VIEW', true)); };
    hu.ctx.focus = (k) => disp.focusPage(k);
    hu.ctx.app = new (require('events').EventEmitter)();   // (the SDK's app: changeVisibility)
    // the HMI's keyboard (speller use case): the driver types spellText, then OK
    let spellText = 'тест', spells = 0;
    hu.ctx.app.getUseCaseFactory = async () => ({
        create: async () => {
            let fn = null;
            const proxy = {
                init: async () => {}, waitUntilAvailable: async () => {},
                notify: { subscribe: async (f) => { fn = f; return 1; }, unsubscribe: async () => {} },
                interactionState: { getValue: async () => 'READY' },
                start: async () => {
                    spells++;
                    setTimeout(() => fn({ interactionParameters: new Map([[102, spellText]]) }), 20);
                    setTimeout(() => fn({ interactionParameters: new Map([[102, spellText], [105, 1]]) }), 40);
                },
            };
            return { proxy, token: 't' };
        },
    });
    const Rec = require(path.join(hu.kitDir, 'record')).Recorder, said = [];
    const recText = Rec.prototype.text;
    Rec.prototype.text = function (str) { said.push(String(str)); return recText.apply(this, arguments); };
    hu.start();
    await until(() => d.cmds('auth_status').length, 3000, 'app connects and asks for the account');
    const POOL = (id) => id >= 8 && id < 64;
    const frame = () => scan(fs.readFileSync(file));
    // first screen: Home, signed out: the sign-in card, no tiles; never a library (nothing is kept on the car)
    await hu.ui.open('VIEW');
    await hu.loopFn();
    await sleep(100);
    assert.strictEqual(d.cmds('thumb').length, 0, 'no tiles, no thumbs');
    assert.strictEqual(d.cmds('library').length, 0, 'no library asked');
    // an app updated without its service: a line on the page says which one to update (state events say the version, 0.3.13 on)
    const OLDS = 'Update the RideTube service in the MGU Store: an older one on the car, this app needs 10.1.0';
    d.send({ ev: 'state', state: 'idle' });
    await sleep(100); said.length = 0; await hu.loopFn();
    assert.ok(said.indexOf(OLDS) >= 0, 'an older service: ' + said.join('|'));
    d.send({ ev: 'state', state: 'idle', version: '0.3.16' });
    await sleep(100); said.length = 0; await hu.loopFn();
    assert.ok(said.some((x) => /: 0\.3\.16 on the car, this app needs 10\.1\.0$/.test(x)), '0.3.16: ' + said.join('|'));
    d.send({ ev: 'state', state: 'idle', version: '0.4.8' });          // the original author's service (JustAnotherPU)
    await sleep(100); said.length = 0; await hu.loopFn();
    assert.ok(said.some((x) => /: 0\.4\.8 on the car, this app needs 10\.1\.0$/.test(x)), 'the original\'s 0.4.8: ' + said.join('|'));
    d.send({ ev: 'state', state: 'idle', version: '10.1.0' });
    await sleep(100); said.length = 0; await hu.loopFn();
    assert.ok(!said.some((x) => /Update the RideTube service/.test(x)), 'the one it needs: no line');
    console.log('ok   an older service (or one that does not say its version): the page says to update it');
    // after a Store update: the settings came back from the bmw-vpn copy - a green line says so (2 min from the first frame)
    const st = hu.ctx.settings;
    st.restored = true; st.restoredN = 3;
    await sleep(300); said.length = 0; await hu.loopFn();   // (an unchanged screen is redrawn 4 times a second)
    assert.ok(said.indexOf('Settings restored after the update: 3 changed') >= 0, 'restored: ' + said.join('|'));
    st.restored = false; st.fresh = true; st.keep = { pub: dir };
    await sleep(300); said.length = 0; await hu.loopFn();   // (an unchanged screen is redrawn 4 times a second)
    assert.ok(said.indexOf('Default settings: no saved copy was found') >= 0, 'no copy: ' + said.join('|'));
    st.keep = { pub: path.join(dir, 'none') };
    await sleep(300); said.length = 0; await hu.loopFn();   // (an unchanged screen is redrawn 4 times a second)
    assert.ok(!said.some((x) => /^Default settings/.test(x)), 'no bmw-vpn service: nothing to say');
    st.fresh = false;
    console.log('ok   after a Store update: the page says the settings were restored (or are the defaults)');
    // recent search -> results with a 320x180 thumb
    hu.handlers.BTN_S1();
    await until(() => d.cmds('search').length, 2000, 'search');
    assert.deepStrictEqual(d.cmds('search')[0], { cmd: 'search', q: 'Music' }, 'first suggestion');
    d.send({ ev: 'results', q: 'Music', items: [{ id: 'aaa', title: 'Song', channel: 'Band', duration_s: 200, meta: ['5 views'] }] });
    await sleep(100);
    await hu.loopFn();
    await until(() => d.cmds('thumb').some((x) => x.id === 'aaa'), 2000, 'results thumb asked');
    d.send({ ev: 'thumb', id: 'aaa', w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 255).toString('base64') });
    await sleep(100);
    await hu.loopFn();
    assert.ok(frame().pics.some(POOL), 'results frame draws its 320x180 thumb');
    // offline search: the error, drawn, no hang
    hu.handlers.BTN_S2();
    await until(() => d.cmds('search').length === 2, 2000, 'second search');
    d.send({ ev: 'error', msg: 'search offline' });
    await sleep(100);
    await hu.loopFn();
    // player: video file there -> VIDEO + op 19
    fs.writeFileSync(vfile, '');
    hu.handlers.BTN_NOW();
    d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' });
    d.send({ ev: 'time', elapsed: 1000, total: 200000 });
    await sleep(400);              // the 250 ms gate
    await hu.loopFn();
    const f = frame();
    assert.ok(f.types.indexOf(10) >= 0, 'the thumbnails uploaded as pictures (10)');
    assert.ok(f.types.indexOf(13) >= 0, 'VIDEO (13) names the decoder file');
    assert.ok(f.op19, 'player frame draws video 1 (op 19)');
    const plays = d.cmds('video');
    assert.deepStrictEqual(plays.slice(-1)[0], { cmd: 'video', on: true }, 'player shown and parked: video on');
    // where the kit runs the screen (a renderer that routes touch, full-screen layout): no bar; the player covers the
    // whole screen with its overlay (targets ov:*), a tap beside them hides it, any tap or the controller shows it
    disp.gpu.touch = true; disp._place();
    await hu.loopFn();
    const own = disp.own();
    const bar = () => disp.buttons().map((b) => b.id);
    const pl = disp.place;
    const keys = () => disp.pageTargets.map((x) => x.key);
    // hu.loopFn(); RT_SHOTS=<dir>: the page it draws also as <name>.png, and with redo (sends what made it again) in
    // Russian as <name>-ru.png (a look at a layout without the car). flat: the full-screen player, drawn in screen
    // pixels under xf() (which the software replay skips): recorded without the transform, at its logical size
    const shot = async (name, redo, flat) => {
        if (!process.env.RT_SHOTS) return hu.loopFn();
        const { play, Recorder: Rec } = require(path.join(hu.kitDir, 'record')), { Canvas } = require(path.join(hu.kitDir, 'canvas'));
        const grab = async (file) => {
            const op = disp.present, oxf = Rec.prototype.xf;
            let got = null;
            disp.present = function (n, cv) { got = cv; return op.apply(this, arguments); };
            if (flat) Rec.prototype.xf = function () { return oxf.call(this, 0, 0, 0); };
            try { await hu.loopFn(); } finally { disp.present = op; Rec.prototype.xf = oxf; }
            if (!got) return;
            const c = flat ? new Canvas(Math.round(disp.place.w / disp.place.scale), Math.round(disp.place.h / disp.place.scale)) : new Canvas(got.w, got.h + (got.extra || 0));
            play(got.words().slice(), c);
            fs.writeFileSync(path.join(process.env.RT_SHOTS, file + '.png'), c.png());
        };
        await grab(name);
        if (!redo) return undefined;
        const dict = require(path.join(stage, 'source', 'javascript', 'tr.js')).dict(), ru = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'apps', 'jap_ridetube', 'locale-ru.json'), 'utf8'));
        Object.assign(dict, ru); redo(); await sleep(100);
        await grab(name + '-ru');
        Object.keys(ru).forEach((k) => delete dict[k]); redo(); await sleep(100);
        return hu.loopFn();
    };
    if (own && pl && pl.full) {
        assert.deepStrictEqual(bar(), [], 'no bar where the kit runs the screen');
        assert.ok(pl.extra > 0, 'so the page reaches the screen bottom: extra ' + pl.extra);
        assert.deepStrictEqual(frame().vrect, [0, 0, pl.w, pl.h], 'the player: the video over the whole screen at once');
        assert.deepStrictEqual(keys(), ['ov:back', 'ov:qr', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:bar'], 'the overlay controls');
        // Quality: each press the next one (the setting at once), the video fetched again once, 2.5 s after the last
        // press (0.3.16: pressed past the one wanted, no wait for each); zoom: whole picture (default, 0.3.6) -> fill
        const nQ = d.cmds('quality').length;
        for (const want of ['720', '480']) {
            disp.pageTargets.find((t) => t.key === 'ov:q').run();
            await hu.loopFn();
            assert.strictEqual(hu.ctx.settings.get('quality'), want);
        }
        await sleep(1500);
        assert.strictEqual(d.cmds('quality').length, nQ, 'not yet: pressed 1.5 s ago');
        await until(() => d.cmds('quality').length > nQ, 3000, 'Quality: fetched again after the last press');
        await sleep(300);
        assert.deepStrictEqual(d.cmds('quality').slice(nQ), [{ cmd: 'quality', quality: '480' }], 'once, at the last one chosen');
        speedH({ speedVehicleCentreOfGravity: 0 });          // (the speed read 4 s ago is stale by now: parked again)
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'ov:zoom').run();
        await lastIs(d, { cmd: 'fill', on: true }, 'Zoom: fill the screen');
        assert.strictEqual(hu.ctx.settings.get('fill'), true);
        hu.ctx.settings.set('quality', 'auto'); hu.ctx.settings.set('fill', false);
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'ov:qr').run();
        await hu.loopFn();
        assert.deepStrictEqual(keys(), ['ov:back', 'ov:qr', 'ov:qrcard'], 'On phone: the QR card over the controls');
        disp.pageTargets.find((t) => t.key === 'ov:qrcard').run();
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await lastIs(d, { cmd: 'pause' }, 'play / pause on the overlay');
        disp.pageTargets.find((t) => t.key === 'ov:ff').run();
        await lastIs(d, { cmd: 'seek', ms: 11000 }, '+10 s on the overlay');
        // the knob on the progress bar: 10 s a detent, one seek when it rests (through the kit's controller path)
        const nSeek = d.cmds('seek').length;
        disp.focusKey = 'tgt:ov:bar';
        const knob = (k) => disp._ccu({ frontRotaryEncoderOperation: k, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        knob(100); knob(102); knob(101);                    // +2 then -1 detents
        assert.strictEqual(disp.focusKey, 'tgt:ov:bar', 'turning on the bar stays on it');
        await sleep(500);
        assert.strictEqual(d.cmds('seek').length, nSeek + 1, 'one seek for the three detents');
        await lastIs(d, { cmd: 'seek', ms: 21000 }, 'the knob on the bar: +10 s net');
        // SponsorBlock "ask" (end cards by default): a Skip button while the clock is in one, the overlay kept
        d.send({ ev: 'extras', id: 'aaa', chapters: [], segments: [[15000, 60000, 'outro']] });
        await sleep(100); await hu.loopFn();
        assert.ok(keys().indexOf('ov:sbskip') >= 0, 'Skip end cards: ' + keys());
        disp.pageTargets.find((t) => t.key === 'ov:sbskip').run();
        await lastIs(d, { cmd: 'seek', ms: 60000 }, 'Skip jumps to its end');
        d.send({ ev: 'extras', id: 'aaa', chapters: [], segments: [] });
        // the 12 V battery: off by default (VPN build: a running engine reads under 65 % too), so 62 % plays on
        assert.strictEqual(hu.ctx.settings.get('battery'), '0', 'battery pause off by default');
        const nPause = d.cmds('pause').length;
        batH({ conditionBatteryChargingCondition: 62 });
        await sleep(1500);
        assert.strictEqual(d.cmds('pause').length, nPause, 'off: no pause at 62 %');
        // switched on (65 %), under it while parked and playing: paused, with why
        hu.ctx.settings.set('battery', '65');
        await until(() => d.cmds('pause').length > nPause, 2500, 'low 12 V battery pauses');
        batH({ conditionBatteryChargingCondition: 90 });
        hu.ctx.settings.set('battery', '0');
        await hu.loopFn();
        console.log('ok   SponsorBlock Skip button (ask), 12 V battery guard');
        // leaving the app (VPN build, Pause when leaving the app: on by default): none of its screens for 2 s pauses;
        // back within 2 s, or the setting off, it plays on
        assert.strictEqual(hu.ctx.settings.get('stop_on_leave'), true, 'pause when leaving: on by default');
        const nLeave = d.cmds('pause').length;
        leave(); await sleep(800); back(); await sleep(1700);
        assert.strictEqual(d.cmds('pause').length, nLeave, 'back within 2 s: plays on');
        hu.ctx.settings.set('stop_on_leave', false);
        leave(); await sleep(2300); back();
        assert.strictEqual(d.cmds('pause').length, nLeave, 'the setting off: plays on');
        hu.ctx.settings.set('stop_on_leave', true);
        leave();
        await until(() => d.cmds('pause').length > nLeave, 3000, 'left the app: paused');
        back(); speedH({ speedVehicleCentreOfGravity: 0 });   // (the speed read 5 s ago is stale by now: parked again)
        await sleep(300); await hu.loopFn();
        console.log('ok   pause when leaving the app (2 s), not when back in time or with the setting off');
        // the app's own hide (changeVisibility) while the HMI keeps VIEW listed (behind Home): it pauses too
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' });
        await sleep(100);
        const nHide = d.cmds('pause').length;
        hu.ctx.app.emit('changeVisibility', { visible: false });
        await until(() => d.cmds('pause').length > nHide, 3000, 'the app hidden, VIEW still listed: paused');
        hu.ctx.app.emit('changeVisibility', { visible: true });
        back(); speedH({ speedVehicleCentreOfGravity: 0 });
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' });
        await sleep(2300);
        assert.strictEqual(d.cmds('pause').length, nHide + 1, 'shown again: plays on');
        console.log('ok   the app\'s own hide pauses too (a screen the HMI keeps listed behind Home)');
        // waiting for the video (service 0.3.12: a seek past the video fetched): the overlay stays and says how far
        speedH({ speedVehicleCentreOfGravity: 0 });
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song', buffering: true });
        d.send({ ev: 'time', elapsed: 40000, total: 200000, fetched: 12000 });
        await sleep(300);
        disp.onTap(800, 300);                                     // a tap beside the controls: no hiding while waiting
        said.length = 0; await hu.loopFn();
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:play').w < 300, 'waiting: the overlay stays');
        assert.ok(said.indexOf('Loading the video up to here: 0:12 of 0:40') >= 0, said.join('|'));
        // 10.0.0: the service says where it waits to - «ещё N с» (the photo: «0:46 из 0:38» read as fetched past it)
        d.send({ ev: 'time', elapsed: 38000, total: 2224000, fetched: 46000, wait_to: 48000 });
        await sleep(100); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('Loading the video: 2 s more') >= 0, said.join('|'));
        // the link too slow for 720p: the service steps down, the page says so (10 s)
        d.send({ ev: 'stepdown', id: 'aaa', from: 720, to: 480, x: 0.9 });
        await sleep(100); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('The link is too slow for 720p: 480p for the rest of this video') >= 0, said.join('|'));
        d.send({ ev: 'time', elapsed: 40000, total: 200000, fetched: 12000 });
        assert.ok(!said.some((x) => /^скорость 0 км\/ч/.test(x)), 'the diagnostics: off by default (0.3.17)');
        hu.ctx.settings.set('diag', true);
        await sleep(50); said.length = 0; await hu.loopFn();
        assert.ok(said.some((x) => /^скорость 0 км\/ч/.test(x)) && said.some((x) => /видео загружено до 0:12 \(ждём\)/.test(x)), 'the diagnostics lines (the setting on): ' + said.join('|'));
        hu.ctx.settings.set('diag', false);
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await lastIs(d, { cmd: 'pause' }, 'pause while waiting');
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song', buffering: false });
        d.send({ ev: 'time', elapsed: 40000, total: 200000 });
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('Loading the video up to here: 0:12 of 0:40') < 0, 'fetched: the notice gone');
        assert.ok(!said.some((x) => /видео загружено/.test(x)), 'the diagnostics off again: ' + said.join('|'));
        console.log('ok   waiting for the video: the overlay stays and says how far; play/pause; the diagnostics');
        disp.onTap(800, 300);
        await hu.loopFn();
        const hid = disp.pageTargets;
        assert.ok(hid.length === 8 && hid.every((t) => t.w > 1000 && t.h > 500), 'a tap beside them: hidden, each key the whole screen');
        assert.deepStrictEqual(frame().vrect, [0, 0, pl.w, pl.h], 'the video stays whole');
        const pauses = d.cmds('pause').length;
        hid.find((t) => t.key === 'ov:play').run();       // (as the controller pressed on its key, or a tap)
        await hu.loopFn();
        assert.strictEqual(d.cmds('pause').length, pauses, 'hidden, a press only shows the overlay');
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:play').w < 300, 'shown again');
        disp.onTap(800, 300);
        await hu.loopFn();
        disp.onPageFocus('ov:rw');                           // the knob turned
        await hu.loopFn();
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:rw').w < 300, 'the controller shows it');
        console.log('ok   full-screen player: overlay controls, hides on a tap, a tap or the controller shows it');
        // driving: podcast mode - no picture, the big controls always there (no overlay to wake)
        speedH({ speedVehicleCentreOfGravity: 50 * 64 });
        const seeks = d.cmds('seek').length;
        await sleep(300); await hu.loopFn();                 // (an unchanged model redraws within 250 ms)
        assert.ok(!frame().vrect, 'no video while driving');
        // Video while driving on (a car coded for video in motion): switched on while moving, it waits for a stop;
        // switched on while parked, the picture stays while moving
        hu.ctx.settings.set('video_driving', true);
        await sleep(300); await hu.loopFn();
        assert.ok(!frame().vrect, 'Video while driving switched on while moving: no picture until parked');
        speedH({ speedVehicleCentreOfGravity: 0 });
        await sleep(300); await hu.loopFn();
        speedH({ speedVehicleCentreOfGravity: 50 * 64 });
        await sleep(300); await hu.loopFn();
        assert.ok(frame().vrect, 'Video while driving: video while moving');
        assert.deepStrictEqual(d.cmds('video').slice(-1)[0], { cmd: 'video', on: true }, 'Video while driving: video on');
        hu.ctx.settings.set('video_driving', false);
        await sleep(300); await hu.loopFn();
        assert.ok(!frame().vrect, 'setting off: no video while driving again');
        console.log('ok   Video while driving setting keeps the picture while moving');
        ['ov:rw', 'ov:play', 'ov:ff'].forEach((k) => assert.ok(disp.pageTargets.some((t) => t.key === k && t.w > 120 && t.w < 300), 'podcast control ' + k + ': ' + keys()));
        disp.pageTargets.find((t) => t.key === 'ov:ff').run();
        await until(() => d.cmds('seek').length > seeks, 2000, 'a podcast +10 s');
        assert.ok(disp.pageTargets.some((t) => t.key === 'ov:bar' && t.turn), 'podcast: the knob seeks on the bar');
        // a failed play while driving: Try again in the middle (the same video)
        d.send({ ev: 'state', state: 'error', id: 'aaa', title: 'Song' }); d.send({ ev: 'error', msg: 'fetch: boom' });
        await sleep(300); await hu.loopFn();
        const nPlay = d.cmds('play').length;
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await until(() => d.cmds('play').length > nPlay, 2000, 'Try again plays it again');
        assert.strictEqual(d.cmds('play').slice(-1)[0].id, 'aaa');
        assert.strictEqual(d.cmds('play').slice(-1)[0].quality, 'auto', 'the Video quality setting goes with each play');
        assert.deepStrictEqual(d.cmds('play').slice(-1)[0].skip, ['sponsor', 'selfpromo', 'interaction', 'intro'], 'and the SponsorBlock categories skipped');
        // sound only (0.3.18): a play started while driving asks for the sound alone; the setting off: the video too
        assert.strictEqual(d.cmds('play').slice(-1)[0].audio_only, true, 'started while driving: only the sound is asked for');
        hu.ctx.settings.set('audio_drive', false);
        d.send({ ev: 'state', state: 'error', id: 'aaa', title: 'Song' }); d.send({ ev: 'error', msg: 'fetch: boom' });
        await sleep(300); await hu.loopFn();
        const nPlay2 = d.cmds('play').length;
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await until(() => d.cmds('play').length > nPlay2, 2000, 'Try again, the setting off');
        assert.strictEqual(d.cmds('play').slice(-1)[0].audio_only, false, 'Sound only while driving off: the video is fetched as before');
        hu.ctx.settings.set('audio_drive', true);
        // the daemon plays it as sound only: moving, the header says why there is no picture and offers nothing
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song', audio_only: true }); d.send({ ev: 'time', elapsed: 21000, total: 200000 });
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(keys().indexOf('ov:getvideo') < 0, 'moving: no Load the video: ' + keys());
        assert.ok(said.indexOf('Sound only') >= 0 && said.indexOf('The video is not loaded while driving: less data') >= 0, 'the header while moving: ' + said.join('|'));
        // parked: podcast mode stays (there is no picture to show), now with Load the video
        speedH({ speedVehicleCentreOfGravity: 0 });
        const sndState = () => { d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song', audio_only: true }); d.send({ ev: 'time', elapsed: 21000, total: 200000 }); };
        await sleep(300); said.length = 0; await shot('sound-only', sndState, true);
        assert.ok(!frame().vrect, 'sound only: no picture when parked either');
        ['ov:rw', 'ov:play', 'ov:ff', 'ov:getvideo'].forEach((k) => assert.ok(keys().indexOf(k) >= 0, 'parked, sound only: ' + k + ' in ' + keys()));
        assert.ok(said.indexOf('Load the video') >= 0 && said.indexOf('Sound only') >= 0, said.join('|'));
        hu.ctx.settings.set('quality', '480');
        disp.pageTargets.find((t) => t.key === 'ov:getvideo').run();
        await lastIs(d, { cmd: 'fullvideo', quality: '480' }, 'Load the video: asked at the quality set');
        hu.ctx.settings.set('quality', 'auto');
        // the daemon prepares the video (not sound only any more): the usual player, no button
        d.send({ ev: 'state', state: 'preparing', id: 'aaa', title: 'Song', pct: 10, stage: 'audio', audio_only: false });
        await sleep(300); await hu.loopFn();
        assert.ok(keys().indexOf('ov:getvideo') < 0, 'preparing the video: the button is gone: ' + keys());
        console.log('ok   sound only: a play started while driving asks for the sound alone; parked, Load the video');
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' }); d.send({ ev: 'time', elapsed: 21000, total: 200000 });
        speedH({ speedVehicleCentreOfGravity: 0 });
        await sleep(300); await hu.loopFn();
        console.log('ok   podcast mode while driving: no picture, big controls, knob seek, Try again');
    } else console.log('skip full-screen player (the stub has no full-screen placement)');
    // back to the list (the overlay's back, or the bar's list button where the HMI runs the screen): DROP_VIDEO
    if (own) disp.pageTargets.find((t) => t.key === 'ov:back').run(); else hu.handlers.BTN_LIST();
    await sleep(50);
    assert.ok(frame().types.indexOf(14) >= 0, 'leaving the player sends DROP_VIDEO');
    await lastIs(d, { cmd: 'video', on: false }, 'and tells the daemon video off');
    if (own) {
        await hu.loopFn();
        assert.ok(keys().indexOf('rail:player') >= 0, 'browsing while a video plays: Playing on the rail: ' + keys());
        assert.ok(disp.onBack(false) === false && disp.onBack(true) === false, 'browsing: the controller pushed left is the kit\'s (leaves the app at the edge)');
        disp.pageTargets.find((t) => t.key === 'rail:player').run();
        await hu.loopFn();
        assert.ok(keys().indexOf('ov:play') >= 0, 'the rail\'s Playing opens the player');
        assert.ok(disp.onBack(false) === true, 'the controller pushed left in the player: taken');
        await hu.loopFn();
        assert.ok(keys().indexOf('rail:player') >= 0, 'and back on the list');
        d.send({ ev: 'state', state: 'idle' });
        await sleep(100);
        assert.deepStrictEqual(bar(), [], 'nothing playing: no bar either');
        d.send({ ev: 'results', q: d.cmds('search').slice(-1)[0].q, items: [{ id: 'lib1', title: 'First', channel: 'Me', duration_s: 60 }, { id: 'lib2', title: 'Second' }] });
        await sleep(100);
        hu.handlers.BTN_RESULTS();           // (the search's results page)
        await hu.loopFn();
        const ks = keys();
        assert.deepStrictEqual(ks.slice(0, 4), ['rail:search', 'rail:home', 'rail:subs', 'rail:wl'], 'the rail first: ' + ks);
        assert.ok(ks.indexOf('rail:library') < 0, 'no Library');
        assert.ok(ks.indexOf('rail:player') < 0, 'nothing playing: no Playing');
        assert.ok(ks.indexOf('r:0:lib1') > 3 && ks.indexOf('r:0:lib2') > 3, 'then the tiles: ' + ks);
        // the controller on a tile, pressed: the player; pushed left: back on that tile
        disp.onPageFocus('r:0:lib1');
        disp.pageTargets.find((t) => t.key === 'r:0:lib1').run();
        await hu.loopFn();
        assert.ok(keys().indexOf('ov:back') >= 0, 'the tile opens the player');
        assert.ok(disp.onBack(false) === true);
        await hu.loopFn();
        assert.strictEqual(disp.focusKey, 'tgt:r:0:lib1', 'the controller back on the tile it left from');
        console.log('ok   no bar, rail (Playing while a video plays), back from the player onto the tile');
        // 10.0.0 (owner, 21.11.2026: «выхожу из видео, но не выхожу из программы, звук продолжает идти»): leaving the
        // player for a page of the app pauses it (Pause on leaving, on by default); back in the player it plays on; one
        // still preparing pauses once it starts; the setting off: it plays on
        const cmdsOf = (k) => d.cmds(k).length;
        const intoPlayer = async () => { disp.pageTargets.find((t) => t.key === 'r:0:lib1').run(); await hu.loopFn(); assert.ok(keys().indexOf('ov:back') >= 0, 'in the player'); };
        await intoPlayer();
        d.send({ ev: 'state', state: 'playing', id: 'lib1', title: 'First' }); await sleep(100);
        let p0 = cmdsOf('pause'), r0 = cmdsOf('resume');
        assert.ok(disp.onBack(false) === true); await hu.loopFn(); await sleep(150);
        assert.strictEqual(cmdsOf('pause'), p0 + 1, 'left the player: paused');
        d.send({ ev: 'state', state: 'paused', id: 'lib1', title: 'First' }); await sleep(100); await hu.loopFn();
        assert.ok(keys().indexOf('rail:player') >= 0, 'paused: Playing on the rail');
        disp.pageTargets.find((t) => t.key === 'rail:player').run(); await hu.loopFn(); await sleep(150);
        assert.strictEqual(cmdsOf('resume'), r0 + 1, 'back in the player: plays on');
        d.send({ ev: 'state', state: 'playing', id: 'lib1', title: 'First' }); await sleep(100);
        // the overlay's back arrow too
        p0 = cmdsOf('pause');
        disp.pageTargets.find((t) => t.key === 'ov:back').run(); await hu.loopFn(); await sleep(150);
        assert.strictEqual(cmdsOf('pause'), p0 + 1, 'the back arrow: paused');
        d.send({ ev: 'state', state: 'paused', id: 'lib1', title: 'First' }); await sleep(100);
        // paused by the owner before leaving: back in the player it stays paused
        r0 = cmdsOf('resume');
        hu.handlers.BTN_LIST(); await hu.loopFn(); await sleep(150);
        assert.strictEqual(cmdsOf('resume'), r0 + 1, 'Playing from the HMI menu: plays on');
        d.send({ ev: 'state', state: 'paused', id: 'lib1', title: 'First' }); await sleep(100);
        assert.ok(disp.onBack(false) === true); await hu.loopFn();
        r0 = cmdsOf('resume');
        disp.pageTargets.find((t) => t.key === 'rail:player').run(); await hu.loopFn(); await sleep(150);
        assert.strictEqual(cmdsOf('resume'), r0, 'paused before leaving: stays paused');
        assert.ok(disp.onBack(false) === true); await hu.loopFn();
        // still preparing when left: paused once it starts (and only then)
        d.send({ ev: 'state', state: 'idle' }); await sleep(100); await hu.loopFn();
        await intoPlayer();
        assert.strictEqual(hu.ctx.settings.get('stop_on_leave'), true);
        p0 = cmdsOf('pause');
        assert.ok(disp.onBack(false) === true); await hu.loopFn(); await sleep(150);
        assert.strictEqual(cmdsOf('pause'), p0, 'preparing: nothing to pause yet');
        d.send({ ev: 'state', state: 'playing', id: 'lib1', title: 'First' }); await sleep(200);
        assert.strictEqual(cmdsOf('pause'), p0 + 1, 'started while away from the player: paused');
        // the setting off: leaving the player plays on
        hu.ctx.settings.set('stop_on_leave', false);
        await intoPlayer();
        d.send({ ev: 'state', state: 'playing', id: 'lib1', title: 'First' }); await sleep(100);
        p0 = cmdsOf('pause');
        assert.ok(disp.onBack(false) === true); await hu.loopFn();
        d.send({ ev: 'state', state: 'playing', id: 'lib1', title: 'First' }); await sleep(200);
        assert.strictEqual(cmdsOf('pause'), p0, 'Pause on leaving off: plays on');
        hu.ctx.settings.set('stop_on_leave', true);
        d.send({ ev: 'state', state: 'idle' }); await sleep(100); await hu.loopFn();
        console.log('ok   leaving the player pauses (back arrow, pushed left), back in it plays on; preparing: once it starts; the setting off: plays on');
        // every HMI button, then every target of the results and of the player, each pressed once: nothing throws
        // (an app error throws here: quiet.error), each screen still draws
        const press = async (fn) => { await Promise.race([Promise.resolve().then(fn), sleep(1500)]); await sleep(30); await hu.loopFn(); };
        const hmi = Object.keys(hu.handlers).filter((n) => n !== 'BTN_ACCOUNT');   // (signing out: its own test)
        for (const n of hmi) await press(() => hu.handlers[n]({ row: 0, value: 0 }));
        // Search (the HMI menu): the keyboard opens, the typed words are searched
        const nS = d.cmds('search').length;
        spellText = 'автобус на гусеницах';
        await press(() => hu.handlers.BTN_SEARCH());
        await until(() => d.cmds('search').length > nS, 2000, 'Search: the typed words searched');
        assert.ok(spells > 0, 'the keyboard opened');
        assert.deepStrictEqual(d.cmds('search').slice(-1)[0], { cmd: 'search', q: 'автобус на гусеницах' });
        const sweep = async (open, what) => {
            await open(); const all = keys();
            assert.ok(all.length > 3, what + ': ' + all);
            for (const k of all) {
                await open();
                const tg = disp.pageTargets.find((x) => x.key === k);
                if (tg) await press(() => tg.run());
            }
            return all;
        };
        d.send({ ev: 'results', q: 'x', items: [{ id: 'lib1', title: 'First', channel: 'Me', duration_s: 60 }, { id: 'lib2', title: 'Second' }] });
        await sleep(100);
        const rk = await sweep(async () => { await press(() => hu.handlers.BTN_RESULTS()); }, 'results');
        const pk = await sweep(async () => {
            d.send({ ev: 'state', state: 'playing', id: 'lib1', title: 'First' }); d.send({ ev: 'time', elapsed: 5000, total: 60000 });
            await sleep(50); await press(() => hu.handlers.BTN_NOW()); disp.onPageFocus('ov:play'); await hu.loopFn();
        }, 'player');
        assert.ok(pk.indexOf('ov:play') >= 0 && pk.indexOf('ov:bar') >= 0, 'player targets: ' + pk);
        d.send({ ev: 'state', state: 'idle' }); await sleep(100); await hu.loopFn();
        console.log('ok   every HMI button (' + hmi.length + '), every target of the results (' + rk.length + ') and the player (' + pk.length + ') pressed: no error');
    }
    console.log('ok   app frames (Home signed out, results, offline search, player through the renderer stream)');

    // the feed tabs: signed out, Home asks for a code and shows the sign-in page (QR + code); signed in, the feed
    const { Recorder } = require(path.join(hu.kitDir, 'record'));
    const texts = [], rects = [];
    const ot = Recorder.prototype.text, of = Recorder.prototype.fillRect;
    Recorder.prototype.text = function (str) { texts.push(String(str)); return ot.apply(this, arguments); };
    Recorder.prototype.fillRect = function (x, y, w, h, c) { rects.push({ w, h, c }); return of.apply(this, arguments); };
    const drawn = async () => { texts.length = 0; rects.length = 0; await hu.loopFn(); };
    d.send({ ev: 'auth', state: 'signed_out' });
    await sleep(100);
    assert.strictEqual(d.cmds('auth').length, 0, 'signed out on the results: no code asked');
    disp.onTab(0);
    await until(() => d.cmds('auth').length === 1, 2000, 'Home, signed out: a sign-in code asked');
    await drawn();
    assert.ok(texts.indexOf('Getting a sign-in code...') >= 0, texts.join('|'));
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF-GHIJ', url: 'https://www.google.com/device', expires: 1800 });
    await sleep(100);
    await drawn();
    assert.ok(texts.indexOf('ABC-DEF-GHIJ') >= 0 && texts.indexOf('Enter this code on your phone') >= 0, texts.join('|'));
    assert.ok(rects.some((r) => r.w === 296 && r.h === 296 && r.c === '#ffffff'), 'the QR code on its white square (29 + 8 modules of 8 px)');
    assert.ok(rects.filter((r) => r.c === '#000000' && r.h === 8).length > 100, 'its dark modules');
    // a url longer than the QR holds: the fixed sign-in URL instead, never a throw
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF-GHIJ', url: 'https://www.google.com/device?' + 'x'.repeat(80), expires: 1700 });
    await sleep(100);
    await drawn();
    assert.ok(texts.indexOf('Scan the code, or go to google.com/device') >= 0 && rects.some((r) => r.w === 296 && r.c === '#ffffff'), 'long url: the fixed one');
    disp.onTab(1);
    await sleep(100);
    assert.strictEqual(d.cmds('auth').length, 1, 'another feed tab: the code shown, not asked again');
    d.send({ ev: 'auth', state: 'signed_in' });
    await until(() => d.cmds('feed').length === 1, 2000, 'signed in on Subscriptions: its feed asked');
    assert.deepStrictEqual(d.cmds('feed')[0], { cmd: 'feed', which: 'subs' });
    await drawn();
    assert.ok(texts.indexOf('Loading Subscriptions...') >= 0, texts.join('|'));
    // an older daemon: a flat list, no shelves -> a grid of four a row; thumbs asked for the tiles drawn only
    const thumbs0 = d.cmds('thumb').length;
    d.send({ ev: 'feed', which: 'subs', items: Array.from({ length: 24 }, (_, i) => ({ id: 'f' + i, title: 'Feed ' + i, channel: 'Ch', duration_s: 90 })) });
    await sleep(100);
    await drawn();
    await sleep(100);
    const asked = d.cmds('thumb').slice(thumbs0).map((x) => x.id);
    assert.ok(asked.length >= 4 && asked.length <= 12 && asked.indexOf('f0') >= 0 && asked.indexOf('f19') < 0, 'only the drawn tiles asked: ' + asked);
    d.send({ ev: 'thumb', id: 'f0', w: 160, h: 90, rgba: Buffer.alloc(57600, 77).toString('base64') });
    await sleep(100);
    await drawn();
    assert.ok(frame().pics.some(POOL), 'feed frame draws a pooled picture');
    assert.ok(texts.indexOf('Feed 0') >= 0 && texts.indexOf('Feed 1') >= 0, 'the first row: Feed 0 and Feed 1 side by side');
    if (own) {
        assert.ok(disp.onScroll(5000), 'the feed scrolls');
        await drawn();
        const keys = disp.pageTargets.map((x) => x.key);
        assert.ok(keys.some((k) => /^s:\d+:f19$/.test(k)) && !keys.some((k) => /^s:\d+:f0$/.test(k)), 'scrolled to the end: the last row, not the first: ' + keys.join(','));
        assert.ok(!disp.onScroll(100), 'at the end');
        disp.pageTargets.find((x) => /^s:\d+:f19$/.test(x.key)).run();
        await until(() => d.cmds('play').some((x) => x.id === 'f19' && x.fill === false && /^\d+x\d+$/.test(x.rect)), 2000, 'a feed tile plays its video');
        console.log('ok   feed scrolls (kit runs the screen) and a tile plays');
        d.send({ ev: 'state', state: 'idle' });
        hu.handlers.BTN_LIST();             // (back to the list)
    } else console.log('skip feed scrolling (the stub does not run the screen)');
    // sign out: pressed twice; the daemon says signed out, the feed tab asks for a new code
    disp.onTab(1);
    await until(() => d.cmds('feed').length === 2, 2000, 'back on Subscriptions: reloaded');
    hu.handlers.BTN_ACCOUNT();
    await sleep(50);
    assert.strictEqual(d.cmds('sign_out').length, 0, 'one press does not sign out');
    hu.handlers.BTN_ACCOUNT();
    await until(() => d.cmds('sign_out').length === 1, 2000, 'second press signs out');
    d.send({ ev: 'auth', state: 'signed_out' });
    await sleep(150);
    assert.strictEqual(d.cmds('auth').length, 1, 'signed out (or a code expired) on a feed tab: no new device flow on its own');
    await drawn();
    if (own) {
        assert.ok(texts.indexOf('Tap here to get a sign-in code') >= 0, texts.join('|'));
        disp.pageTargets.find((x) => x.key === 'signin').run();
        await until(() => d.cmds('auth').length === 2, 2000, 'the tap asks for a code');
    } else {
        hu.handlers.BTN_ACCOUNT();
        await until(() => d.cmds('auth').length === 2, 2000, 'Sign in in the menu asks for a code');
    }
    // an expired code (daemon: signed_out) while the page shows: also no new flow on its own
    d.send({ ev: 'auth', state: 'code', code: 'NEW-COD-EEEE', url: 'https://www.google.com/device', expires: 1800 });
    d.send({ ev: 'auth', state: 'signed_out' });
    await sleep(150);
    assert.strictEqual(d.cmds('auth').length, 2, 'code expired: not asked again until a tap');
    disp.onTab(0);
    await until(() => d.cmds('auth').length === 3, 2000, 'opening a feed tab asks again');
    console.log('ok   feed tabs (sign-in page with QR and code, feed tiles, sign out)');

    // Home with the account's shelves (daemon 0.1.6): the shelves, Watch later (asked with Home)
    if (own) {
        const SH = 8, N = 12, vids = [];
        const shelves = Array.from({ length: SH }, (_, k) => ({ title: 'Shelf ' + k, items: Array.from({ length: N }, (_, i) => { const v = { id: 'h' + k + '_' + i, title: 'Video ' + k + '.' + i, channel: 'C', duration_s: 4053, meta: ['1K views'] }; vids.push(v); return v; }) }));
        const feeds0 = d.cmds('feed').length;
        d.send({ ev: 'auth', state: 'signed_in' });
        await until(() => d.cmds('feed').length === feeds0 + 2, 2000, 'Home asks for its feed and Watch later');
        assert.deepStrictEqual(d.cmds('feed').slice(feeds0).map((x) => x.which), ['home', 'wl']);
        d.send({ ev: 'feed', which: 'home', items: vids.slice(0, 20), shelves });
        d.send({ ev: 'feed', which: 'wl', items: [{ id: 'w1', title: 'Later', channel: 'C' }], shelves: [] });
        // the daemon answers every thumb asked (a 320x180 one), as the screens draw
        let served = d.cmds('thumb').length;
        const serve = async () => {
            await sleep(25);
            d.cmds('thumb').slice(served).forEach((x) => d.send({ ev: 'thumb', id: x.id, w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 60).toString('base64') }));
            served = d.cmds('thumb').length;
            await sleep(25);
        };
        await sleep(100);
        await drawn(); await serve(); await drawn();
        assert.ok(texts.indexOf('Shelf 0') >= 0, 'titled shelves: ' + texts.slice(0, 20).join('|'));
        const at = (re) => disp.pageTargets.find((x) => re.test(x.key));
        const view = { x0: 0, x1: 1600, y0: 38, y1: 520 + (disp.place.extra || 0) };
        const inView = (t) => t.x >= view.x0 && t.x + t.w <= view.x1 && t.y >= view.y0 - 12 && t.y + t.h <= view.y1 + 12;
        // the chevron: Shelf 0 (row 0) turned by four
        const inX = (t) => t && t.x >= view.x0 && t.x + t.w <= view.x1;
        assert.ok(!inX(at(/^h:0:h0_4$/)), 'the 5th tile not whole at first');
        at(/^h:0:>$/).run();
        await drawn();
        assert.ok(inX(at(/^h:0:h0_4$/)) && at(/^h:0:<$/) && !at(/^h:0:h0_2$/), 'the arrow turned the shelf by four (and the back arrow shows)');
        at(/^h:0:<$/).run();
        await drawn();
        // the controller through every video of every shelf, as turning the knob would: each brought into view
        const ids = new Set();
        for (const v of vids) {
            const t = at(new RegExp('^h:\\d+:' + v.id + '$'));
            assert.ok(t, 'a target for ' + v.id + ' next to the one before: ' + disp.pageTargets.map((x) => x.key));
            disp._focus({ k: 'tgt:' + t.key, tgt: t });
            await drawn(); await serve(); await drawn();
            const t2 = disp.pageTargets.find((x) => x.key === t.key);
            assert.ok(t2 && inView(t2), v.id + ' brought into view: ' + JSON.stringify(t2));
            const pics = frame().pics;
            assert.ok(pics.every(POOL) && new Set(pics).size === pics.length && pics.length <= 56, 'pictures from the pool, each once: ' + pics);
            ids.add(v.id);
        }
        const all = new Set(frame().all);
        assert.ok([...all].every(POOL) && all.size <= 56 && ids.size > 56, 'over ' + ids.size + ' videos drawn, ' + all.size + ' picture ids reused: ' + [...all].sort((a, b) => a - b));
        assert.ok(disp.pageTargets.some((x) => /^h:\d+:w1$/.test(x.key)), 'Watch later is the last shelf');
        console.log('ok   Home shelves: arrows, the controller scrolls any tile into view, the picture pool (' + all.size + ' ids)');
        // the knob turned (VPN build): one tile a detent along a shelf, then on to the next shelf's first; back too
        disp.onScroll(-1e6); disp._focus(null); await drawn();
        let kc = 1000;
        const turn = async (n) => {
            disp._ccu({ frontRotaryEncoderOperation: kc, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
            kc += n;
            disp._ccu({ frontRotaryEncoderOperation: kc, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
            await drawn(); await serve(); await drawn();
        };
        const onTile = (key) => {
            assert.strictEqual(disp.focusKey, 'tgt:' + key, 'the knob on ' + key);
            const t = disp.pageTargets.find((x) => x.key === key);
            assert.ok(t && inView(t), key + ' in view: ' + JSON.stringify(t));
        };
        // from nowhere: the first tile shown (Shelf 0 is still turned to its end by the walk above)
        await turn(1);
        const first = /^tgt:h:0:h0_(\d+)$/.exec(disp.focusKey);
        assert.ok(first, 'the first turn onto Shelf 0: ' + disp.focusKey);
        onTile('h:0:h0_' + first[1]);
        await turn(-Number(first[1])); onTile('h:0:h0_0');
        for (let i = 1; i < N; i++) { await turn(1); onTile('h:0:h0_' + i); }
        await turn(1); onTile('h:1:h1_0');
        await turn(-1); onTile('h:0:h0_11');
        await turn(3); onTile('h:1:h1_2');
        // pushed left onto the rail, then turned: back on the tile it was on
        disp._focus({ k: 'tgt:rail:home', tgt: at(/^rail:home$/) });
        await turn(1); onTile('h:1:h1_2');
        await turn(-2); onTile('h:1:h1_0');
        const plays = d.cmds('play').length;
        disp._ccu({ frontRotaryEncoderOperation: kc, frontRotaryEncoderPushButton: 1, frontRotaryEncoderDeflection: 0 });
        await until(() => d.cmds('play').length > plays, 2000, 'a press on the tile the knob is on plays it');
        assert.strictEqual(d.cmds('play').slice(-1)[0].id, 'h1_0');
        disp._ccu({ frontRotaryEncoderOperation: kc, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        disp.onBack(false); await drawn();
        console.log('ok   the knob turns through the tiles one by one (shelf, next shelf, back), a press plays');
        // 10.1.0 (JustAnotherPU's 0.5.0): the controller's touchpad - touch mode on while the page shows; two fingers up:
        // the page goes up with them (natural, as on an iPhone), down: it comes back; one finger, a hovering hand (Z1 = 2)
        // or a resting one: no scroll
        {
            await until(() => car.sets.indexOf('de.bmw.infotainment.controlelements.FrontCCU.ccsControlTouchCCU=TOUCH_AKTIV') >= 0, 2000, 'touch mode on while the app shows');
            assert.ok(car.padH, 'the touchpad watched');
            disp.onScroll(-1e6); disp._focus(null); await drawn(); await serve(); await drawn();
            const t3 = () => disp.pageTargets.find((t) => /^h:2:/.test(t.key));
            const pad = (y1, y2, z) => car.padH({ statusSystemModeFrontSide: 3, touchCoordinatesX1FrontSide: 200, touchCoordinatesY1FrontSide: y1, touchCcoordinatesX2FrontSide: y2 ? 280 : 0, touchCoordinatesY2FrontSide: y2 || 0, touchCoordinatesZ1FrontSide: z || 0 });
            const lift = () => car.padH({ statusSystemModeFrontSide: 3 });
            const stroke = async (a, b, two, z) => { for (let k = 0; k <= 10; k++) { const y = a + (b - a) * k / 10; pad(y, two ? y + 4 : 0, z); } lift(); await drawn(); await sleep(300); await drawn(); };
            const yA = t3().y;
            await stroke(100, 300, false);
            assert.strictEqual(t3().y, yA, 'one finger on the pad: no scroll');
            await stroke(100, 300, true, 2);
            assert.strictEqual(t3().y, yA, 'a hovering hand (Z1 = 2): no scroll');
            await stroke(100, 300, true);
            assert.ok(t3().y < yA - 100, 'two fingers up: the tiles went up (' + yA + ' -> ' + t3().y + ')');
            const yB = t3().y;
            await stroke(300, 200, true);
            assert.ok(t3().y > yB + 50, 'two fingers down: they came back down (' + yB + ' -> ' + t3().y + ')');
            const yC = t3().y;
            await stroke(200, 203, true);
            assert.strictEqual(t3().y, yC, 'a resting hand (3 units): no scroll');
            // one finger, slowly: the pointer moves, what is under it gets the controller, the page stays put;
            // a short tap on the pad plays the tile it is on; a turn of the knob hides it
            const one = async (x, y) => { car.padH({ statusSystemModeFrontSide: 3, touchCoordinatesX1FrontSide: x, touchCoordinatesY1FrontSide: y, touchCoordinatesZ1FrontSide: 0 }); await sleep(20); };
            const visible = (q) => { const r = disp._rectOf(q); return r && /^tgt:h:\d+:h\d+_\d+$/.test(q.k) && r.x >= 150 && r.x + r.w * 2.2 < disp.place.w && r.y >= 100 && r.y + r.h < disp.place.h; };
            const from = disp._ring().find(visible);
            assert.ok(from, 'a whole tile on screen with one to its right');
            disp.ptr = null; disp._focus(from); await drawn(); await sleep(100); await drawn();
            await one(200, 200); await sleep(250);
            for (let k = 1; k <= 10; k++) await one(200 + k * 10, 200);   // right, 0.5 pad unit/ms: about one tile
            lift(); await drawn(); await sleep(80); await drawn();
            assert.ok(disp.ptrShown(), 'one finger: the pointer shows');
            const fk = disp.focusKey, pr = disp.ptr, atq = disp._ring().find((q) => q.k === fk), ar = atq && disp._rectOf(atq);
            assert.ok(ar && pr.x >= ar.x && pr.x < ar.x + ar.w && pr.y >= ar.y && pr.y < ar.y + ar.h, 'the controller is on what the pointer is on: ' + fk + ' ' + JSON.stringify(pr));
            assert.ok(fk !== from.k && fk.split(':')[2] === from.k.split(':')[2], 'moved right along the row: ' + from.k + ' -> ' + fk);
            assert.strictEqual(t3().y, yC, 'the pointer moved: the page did not');
            const tile = /^tgt:h:\d+:(h\d+_\d+)$/.exec(fk || '');
            assert.ok(tile, 'the pointer landed on a video: ' + fk);
            const nPlay = d.cmds('play').length;
            await one(300, 300); lift();
            await until(() => d.cmds('play').length > nPlay, 2000, 'a tap on the pad plays the video under the pointer');
            assert.strictEqual(d.cmds('play').slice(-1)[0].id, tile[1], 'the one under the pointer');
            hu.handlers.BTN_HOME(); await drawn();
            await one(200, 200); await sleep(250); for (let k = 1; k <= 5; k++) await one(200 + k * 4, 200);
            lift(); await drawn();
            assert.ok(disp.ptrShown(), 'the pointer back');
            await turn(1);
            assert.ok(!disp.ptrShown(), 'a turn of the knob: the pointer goes');
            // the app hidden behind the HMI's Home: touch mode off (the HMI's own use of the pad untouched); back: on again
            const nSets = car.sets.length;
            hu.ctx.app.emit('changeVisibility', { visible: false });
            await until(() => car.sets.slice(nSets).indexOf('de.bmw.infotainment.controlelements.FrontCCU.ccsControlTouchCCU=TOUCH_NICHT_AKTIV') >= 0, 2000, 'hidden: touch mode off');
            hu.ctx.app.emit('changeVisibility', { visible: true });
            await until(() => car.sets.slice(nSets).lastIndexOf('de.bmw.infotainment.controlelements.FrontCCU.ccsControlTouchCCU=TOUCH_AKTIV') > 0, 2000, 'shown again: touch mode on');
        }
        console.log('ok   the touchpad: touch mode while shown (off behind Home), two fingers scroll, one moves a pointer, a tap plays');
        // 10.1.0: the volume (the audio manager's events) - a pill with the level and up / down, 2 s
        {
            await until(() => car.ev.volumeChanged && car.ev.sinkMuteStateChanged, 2000, 'volumeChanged, sinkMuteStateChanged subscribed');
            const pill = async () => { await sleep(30); await drawn(); return texts.slice(); };
            car.ev.volumeChanged({ sinkID: 1, volume: 13 });
            assert.ok((await pill()).indexOf('13') >= 0, 'volume up: the pill shows 13');
            car.ev.volumeChanged({ sinkID: 1, volume: 11 });
            assert.ok((await pill()).indexOf('11') >= 0, 'volume down: the pill shows 11');
            car.ev.sinkMuteStateChanged({ sinkID: 1, muteState: 'MS_MUTED' });
            const m = await pill();
            assert.ok(m.indexOf('-') >= 0 && m.indexOf('11') < 0, 'muted: no level');
            await sleep(2100);
            assert.ok((await pill()).indexOf('-') < 0, 'gone 2 s later');
        }
        console.log('ok   the volume: a pill with the level, up / down and muted, 2 s');
        // the rail: Subscriptions
        at(/^rail:subs$/).run();
        await until(() => d.cmds('feed').slice(-1)[0].which === 'subs', 2000, 'the rail opens Subscriptions');
        await until(() => d.cmds('channels').length, 2000, 'and asks for the channels');
        d.send({ ev: 'channels', items: [{ id: 'UCdemo000000000000000001', title: 'Demo Detailing', handle: '@demo' }, { id: 'UCdemo000000000000000002', title: 'Élise Atelier', handle: '@elise' }] });
        for (let k = 0; k < 100 && !disp.pageTargets.some((x) => x.key === 's:0:UCdemo000000000000000002'); k++) { await sleep(20); await hu.loopFn(); }
        assert.ok(disp.pageTargets.some((x) => x.key === 's:0:UCdemo000000000000000002'), 'the channels row: ' + disp.pageTargets.map((x) => x.key).slice(0, 12));
        assert.ok(disp.pageTargets.some((x) => x.key === 's:0:::find'), 'Search channels first');
        disp.onPageFocus('s:0:UCdemo000000000000000002');
        disp.pageTargets.find((x) => x.key === 's:0:UCdemo000000000000000002').run();
        await lastIs(d, { cmd: 'channel', id: 'UCdemo000000000000000002' }, 'a channel opens its page');
        assert.ok(disp.onBack(false) === false, 'on a channel, pushed left moves along the page first');
        assert.ok(disp.onBack(true) === true, 'pushed left at its edge: back');
        await hu.loopFn();
        assert.ok(disp.pageTargets.some((x) => x.key === 's:0:UCdemo000000000000000002'), 'back on Subscriptions');
        assert.strictEqual(disp.focusKey, 'tgt:s:0:UCdemo000000000000000002', 'on the channel it opened');
        console.log('ok   Subscriptions: the channels row (Search channels, then A-Z); a channel opens its page, back at its edge');
        // a channel's page: Hide this channel first; hidden, its videos leave Subscriptions (members-only ones too, a setting)
        d.send({ ev: 'feed', which: 'subs', items: [{ id: 'HHHHHHHHHH1', title: 'From Elise', channel: 'Élise Atelier', duration_s: 90 },
            { id: 'HHHHHHHHHH2', title: 'Perk', channel: 'Other', duration_s: 90, members: true }, { id: 'HHHHHHHHHH3', title: 'Free', channel: 'Other', duration_s: 90 }], shelves: [] });
        disp.onPageFocus('s:0:UCdemo000000000000000002');
        disp.pageTargets.find((x) => x.key === 's:0:UCdemo000000000000000002').run();
        d.send({ ev: 'channel', id: 'UCdemo000000000000000002', items: [{ id: 'HHHHHHHHHH1', title: 'From Elise', channel: 'Élise Atelier', duration_s: 90 }] });
        await sleep(100); await hu.loopFn();
        const hide = disp.pageTargets.find((x) => /^c:0:::hide$/.test(x.key));
        assert.ok(hide, 'Hide this channel on its page: ' + disp.pageTargets.map((x) => x.key));
        assert.ok(disp.pageTargets.some((x) => x.key === 'c:0:HHHHHHHHHH1'), 'its videos still on its own page');
        hide.run();
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'hidden.json'), 'utf8')), ['Élise Atelier'], 'kept in hidden.json');
        disp.onBack(true); await hu.loopFn();
        const subKeys = disp.pageTargets.map((x) => x.key).filter((k) => /HHHHHHHHHH/.test(k));
        assert.deepStrictEqual(subKeys.map((k) => k.slice(-1)), ['3'], 'Subscriptions: the hidden channel\'s and the members-only videos gone: ' + subKeys);
        disp.onPageFocus('s:0:UCdemo000000000000000002');
        disp.pageTargets.find((x) => x.key === 's:0:UCdemo000000000000000002').run();
        await hu.loopFn();
        disp.pageTargets.find((x) => /^c:0:::hide$/.test(x.key)).run();          // Show this channel
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'hidden.json'), 'utf8')), [], 'shown again');
        disp.onBack(true); await hu.loopFn();
        console.log('ok   Hide this channel (its page), hidden from Subscriptions; members-only videos hidden by default');
        // the controller resting ~1 s on a known video: its stream lookup asked once; a pass over one: nothing
        const rq = d.cmds('search').slice(-1)[0].q;
        d.send({ ev: 'results', q: rq, items: [{ id: 'ABCDEFGHIJK', title: 'Saved' }, { id: 'ZYXWVUTSRQP', title: 'Other' }] });
        await sleep(100);
        disp.onPageFocus('r:0:ZYXWVUTSRQP');
        await sleep(300);
        disp.onPageFocus('r:0:ABCDEFGHIJK');
        await sleep(1300);
        assert.deepStrictEqual(d.cmds('prefetch'), [{ cmd: 'prefetch', id: 'ABCDEFGHIJK' }], 'only the rested-on one');
        console.log('ok   prefetch: a video the controller rests on 1 s is looked up ahead');
        // autoplay: a tile played from a row; when it ends, the next one in that row plays after 5 s
        hu.handlers.BTN_RESULTS();
        let tile = null;
        for (let k = 0; k < 100 && !(tile = at(/^r:\d+:ABCDEFGHIJK$/)); k++) { await sleep(20); await hu.loopFn(); }
        assert.ok(tile, 'the result on its page: ' + disp.pageTargets.map((x) => x.key).slice(0, 10));
        tile.run();
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'ABCDEFGHIJK', 2000, 'played');
        d.send({ ev: 'state', state: 'playing', id: 'ABCDEFGHIJK' });
        d.send({ ev: 'state', state: 'ended', id: 'ABCDEFGHIJK' });
        await sleep(100); await hu.loopFn();
        assert.ok(!d.cmds('play').some((x) => x.id === 'ZYXWVUTSRQP'), 'not at once');
        for (let k = 0; k < 40 && !d.cmds('play').some((x) => x.id === 'ZYXWVUTSRQP'); k++) { await sleep(200); await hu.loopFn(); }
        assert.ok(d.cmds('play').some((x) => x.id === 'ZYXWVUTSRQP'), 'the next one in the row plays');
        console.log('ok   autoplay: the next video in the row, 5 s after the end');
        // Settings: the rail's gear; asks how the videos come; a quality chip changes only the setting (the next video),
        // This video too fetches it again; Check speed; the switches; the net event drawn
        d.send({ ev: 'state', state: 'playing', id: 'ZYXWVUTSRQP', height: 480, version: '10.1.0' });
        hu.ctx.settings.set('quality', 'auto');
        hu.handlers.BTN_RESULTS();
        await sleep(100); await hu.loopFn();
        const rk0 = keys().filter((k) => /^rail:/.test(k));
        assert.deepStrictEqual(rk0.slice(-2), ['rail:settings', 'rail:exit'], 'Settings, then Exit, last on the rail: ' + rk0);
        const nNet = d.cmds('netinfo').length;
        disp.pageTargets.find((t) => t.key === 'rail:settings').run();
        await until(() => d.cmds('netinfo').length > nNet, 2000, 'Settings asks how the videos come');
        const net1 = { ev: 'net', via: 'vpn', iface: 'wwan0', auto: 480, video: { mbps: 3.2, x: 2.5, height: 480 }, speed: null, running: false,
            prep: { lookup: 6200, audio: 2950, video: 1040, height: 480 }, traffic: { today: 123456789, month: 3456789012, since: '2026-11-01' } };
        d.send(net1);
        await sleep(100); said.length = 0; await shot('settings', () => d.send(net1));
        const sk = keys();
        ['set:q:auto', 'set:q:720', 'set:q:480', 'set:q:360', 'set:speed', 'set:leave', 'set:fill', 'set:audio', 'set:diag', 'set:all'].forEach((k) => assert.ok(sk.indexOf(k) >= 0, k + ': ' + sk));
        assert.ok(said.indexOf('Video and sound: today 123 MB · 30 days 3,5 GB') >= 0, 'how much was fetched: ' + said.join('|'));
        const bottom = Math.max.apply(null, disp.pageTargets.filter((t) => /^set:/.test(t.key)).map((t) => t.y + t.h));
        const pageBottom = 520 + ((disp.place && disp.place.extra) || 0);       // (the page reaches below its 520 where the kit runs the screen)
        assert.ok(bottom <= pageBottom, 'every switch within the page: the lowest ends at ' + bottom + ', the page at ' + pageBottom);
        disp.pageTargets.find((t) => t.key === 'set:audio').run();
        assert.strictEqual(hu.ctx.settings.get('audio_drive'), false, 'Sound only while driving switched off');
        disp.pageTargets.find((t) => t.key === 'set:audio').run();
        assert.strictEqual(hu.ctx.settings.get('audio_drive'), true, 'and on again');
        assert.ok(sk.indexOf('set:apply') < 0, 'auto is 480p now, as the video: nothing to apply');
        assert.ok(said.some((x) => /Videos come through the VPN/.test(x)), 'the way: ' + said.join('|'));
        assert.ok(said.some((x) => /2,5× faster than it plays \(3,2 Mbit\/s\)/.test(x)), 'the last video\'s rate: ' + said.join('|'));
        assert.ok(said.indexOf('Last preparing: lookup 6,2 s · sound 3 s · video 1 s (480p)') >= 0, 'the last preparing\'s parts: ' + said.join('|'));
        disp.pageTargets.find((t) => t.key === 'set:diag').run();
        assert.strictEqual(hu.ctx.settings.get('diag'), true, 'Diagnostics switched on');
        disp.pageTargets.find((t) => t.key === 'set:diag').run();
        assert.strictEqual(hu.ctx.settings.get('diag'), false);
        const nQ2 = d.cmds('quality').length;
        disp.pageTargets.find((t) => t.key === 'set:q:720').run();
        await sleep(100); await hu.loopFn();
        assert.strictEqual(hu.ctx.settings.get('quality'), '720');
        await sleep(2800);
        assert.strictEqual(d.cmds('quality').length, nQ2, 'a chip: the next video only, no fetch now');
        speedH({ speedVehicleCentreOfGravity: 0 });
        assert.ok(keys().indexOf('set:apply') >= 0, 'the video is 480p: This video too offered');
        disp.pageTargets.find((t) => t.key === 'set:apply').run();
        await lastIs(d, { cmd: 'quality', quality: '720' }, 'This video too: fetched again at 720p');
        await hu.loopFn();
        assert.ok(keys().indexOf('ov:back') >= 0, 'and the player shown: ' + keys());
        disp.pageTargets.find((t) => t.key === 'ov:back').run();
        await hu.loopFn();
        assert.ok(keys().indexOf('set:speed') >= 0, 'back to Settings');
        const nSp = d.cmds('speedtest').length;
        disp.pageTargets.find((t) => t.key === 'set:speed').run();
        await until(() => d.cmds('speedtest').length > nSp, 2000, 'Check speed');
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'set:speed').run();
        await sleep(100);
        assert.strictEqual(d.cmds('speedtest').length, nSp + 1, 'running: not asked twice');
        const net2 = { ev: 'net', via: 'vpn', iface: 'wwan0', auto: 480, video: { mbps: 3.2, x: 2.5, height: 720 }, speed: { pingMs: 140, mbps: 7.4, mb: 7 }, running: false };
        d.send(net2);
        await sleep(100); said.length = 0; await shot('settings-speed', () => d.send(net2));
        assert.ok(said.some((x) => /Speed 7,4 Mbit\/s · response 140 ms/.test(x)) && said.indexOf('Enough for 720p') >= 0, said.join('|'));
        d.send({ ev: 'net', via: 'direct', iface: 'wlan0', auto: 720, speed: { error: 'no answer' }, running: false });
        await sleep(100); said.length = 0; await hu.loopFn();
        assert.ok(said.some((x) => /The check failed: no answer/.test(x)) && said.some((x) => /without the VPN · internet over Wi-Fi/.test(x)), said.join('|'));
        const lv0 = hu.ctx.settings.get('stop_on_leave') !== false;
        disp.pageTargets.find((t) => t.key === 'set:leave').run();
        assert.strictEqual(hu.ctx.settings.get('stop_on_leave') !== false, !lv0, 'Pause on leaving switched');
        disp.pageTargets.find((t) => t.key === 'set:leave').run();
        const nFill = d.cmds('fill').length, fl0 = hu.ctx.settings.get('fill') !== false;
        disp.pageTargets.find((t) => t.key === 'set:fill').run();
        await until(() => d.cmds('fill').length > nFill, 2000, 'Fill the screen: the playing video too');
        assert.strictEqual(hu.ctx.settings.get('fill') !== false, !fl0);
        hu.ctx.settings.set('fill', fl0);
        disp.pageTargets.find((t) => t.key === 'set:all').run();
        await sleep(50);
        assert.ok(disp.sheet && disp.sheet.settings, 'All settings: the settings sheet');
        disp.closeSheet();
        hu.ctx.settings.set('quality', 'auto');
        console.log('ok   Settings page: quality for the next video (this one only when asked), the way and the speed check, the switches');
        // My queue (0.3.20): the rail's Queue; Pick videos, then a tap on a tile adds it (its place on it), again removes it - no play;
        // Play the queue plays the first, the next of it follows at the end; a played one leaves it; Clear takes two presses; kept
        const tap = (k) => { const t = disp.pageTargets.find((x) => x.key === k); assert.ok(t, k + ': ' + keys()); return t.run(); };
        const qfile = path.join(dir, 'queue.json'), qids = () => JSON.parse(fs.readFileSync(qfile, 'utf8')).map((r) => r.id);
        d.send({ ev: 'state', state: 'idle', version: '10.1.0' });
        d.send({ ev: 'results', q: d.cmds('search').slice(-1)[0].q, items: ['QQQQQQQQQQ1', 'QQQQQQQQQQ2', 'QQQQQQQQQQ3'].map((id) => ({ id: id, title: 'Song ' + id.slice(-1), channel: 'Band', duration_s: 200 })) });
        hu.handlers.BTN_RESULTS();
        await sleep(100); await hu.loopFn();
        assert.ok(keys().indexOf('rail:queue') >= 0, 'Queue on the rail: ' + keys().filter((k) => /^rail:/.test(k)));
        tap('rail:queue');
        await sleep(100); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('My queue') >= 0 && keys().indexOf('q:0:::play') < 0, 'empty: no Play: ' + said.join('|'));
        tap('q:0:::pick');
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('Picking: on') >= 0, 'Pick videos: on: ' + said.join('|'));
        hu.handlers.BTN_RESULTS();
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.some((x) => /^Picking for the queue: tap videos to add them · in the queue 0/.test(x)), 'the banner on the other pages: ' + said.join('|'));
        const nPlayQ = d.cmds('play').length;
        ['QQQQQQQQQQ1', 'QQQQQQQQQQ3', 'QQQQQQQQQQ2'].forEach((id) => tap('r:0:' + id));
        tap('r:0:QQQQQQQQQQ2');                                         // again: out
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.strictEqual(d.cmds('play').length, nPlayQ, 'picking: a tap adds, plays nothing');
        await shot('queue-picking', () => {});
        assert.deepStrictEqual(qids(), ['QQQQQQQQQQ1', 'QQQQQQQQQQ3'], 'kept in data/queue.json, the second tap removed one');
        assert.ok(said.indexOf('1') >= 0 && said.indexOf('2') >= 0, 'their places on the tiles: ' + said.join('|'));
        tap('rail:queue');
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(keys().indexOf('q:1:QQQQQQQQQQ1') >= 0 && keys().indexOf('q:1:QQQQQQQQQQ3') >= 0, 'the queue\'s videos: ' + keys());
        await shot('queue', () => {});
        tap('q:0:::play');
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'QQQQQQQQQQ1', 2000, 'Play the queue: its first');
        assert.deepStrictEqual(qids(), ['QQQQQQQQQQ3'], 'the one playing left the queue');
        d.send({ ev: 'state', state: 'playing', id: 'QQQQQQQQQQ1' });
        await sleep(100); await hu.loopFn();
        d.send({ ev: 'state', state: 'ended', id: 'QQQQQQQQQQ1' });
        await sleep(100); await hu.loopFn();
        if (keys().indexOf('ov:qrcard') >= 0) { tap('ov:qrcard'); await sleep(100); await hu.loopFn(); }   // (the phone card a test before left open)
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.some((x) => /^Up next in \d s: Song 3$/.test(x)), 'the queue\'s next counted down: ' + said.join('|'));
        for (let k = 0; k < 40 && (d.cmds('play').slice(-1)[0] || {}).id !== 'QQQQQQQQQQ3'; k++) { await sleep(200); await hu.loopFn(); }
        assert.strictEqual((d.cmds('play').slice(-1)[0] || {}).id, 'QQQQQQQQQQ3', 'at the end: the queue\'s next');
        assert.deepStrictEqual(qids(), [], 'and the queue is empty');
        // Clear: picked again (Play the queue turned picking off), two presses
        hu.handlers.BTN_RESULTS(); await sleep(300); await hu.loopFn();
        tap('rail:queue'); await sleep(300); await hu.loopFn();
        tap('q:0:::pick');
        hu.handlers.BTN_RESULTS(); await sleep(300); await hu.loopFn();
        tap('r:0:QQQQQQQQQQ2');
        tap('rail:queue'); await sleep(300); await hu.loopFn();
        tap('q:0:::pick');                                              // picking off
        await sleep(300); await hu.loopFn();
        tap('q:0:::clear'); await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('Press again to clear') >= 0 && qids().length === 1, 'one press: asks again');
        tap('q:0:::clear'); await sleep(300); await hu.loopFn();
        assert.deepStrictEqual(qids(), [], 'two: cleared');
        hu.handlers.BTN_RESULTS(); await sleep(100); await hu.loopFn();
        const nP2 = d.cmds('play').length;
        tap('r:0:QQQQQQQQQQ2');
        await until(() => d.cmds('play').length > nP2, 2000, 'picking off: a tap plays again');
        console.log('ok   my queue: pick on any page (a tap adds, again removes), play it in order, Clear twice, kept in data/');
        // 10.1.0 (JustAnotherPU's 0.5.0, #18): -10 s / +10 s held - previous / next video, with a finger and with the
        // controller's press; quick ones still seek; with nothing after it, +10 s held stays +10 s
        if (disp.place && disp.place.full) {
            const plays = () => d.cmds('play').map((x) => x.id);
            let drive = 0;                                       // the speed read afresh each time (an old one counts as moving)
            const on = async (id, ms) => { speedH({ speedVehicleCentreOfGravity: drive }); d.send({ ev: 'state', state: 'playing', id: id }); d.send({ ev: 'time', elapsed: ms, total: 200000 }); await sleep(60); await hu.loopFn(); };
            const btn = (k) => disp.pageTargets.find((t) => t.key === k && t.w < 300);
            const showK = async (k) => { disp.onPageFocus(k); await sleep(60); await hu.loopFn(); };
            const finger = async (k, ms, during) => {
                await showK(k);
                const b = btn(k); assert.ok(b, k + ': ' + keys());
                const x = b.x + b.w / 2, y = b.y + b.h / 2;
                disp._touch(1, x, y); await sleep(ms); said.length = 0; await hu.loopFn();
                if (during) during();
                disp._touch(3, x, y); await sleep(80); await hu.loopFn();
            };
            const press = (pb) => disp._ccu({ frontRotaryEncoderOperation: disp.ccuLast ? disp.ccuLast.k : 500, frontRotaryEncoderPushButton: pb, frontRotaryEncoderDeflection: 0 });
            const tens = () => said.filter((x) => x === '10').length;
            await until(() => plays().slice(-1)[0] === 'QQQQQQQQQQ2', 2000, 'the second of the three played from the results');
            await on('QQQQQQQQQQ2', 500);
            const n0 = plays().length, s0 = d.cmds('seek').length;
            await finger('ov:rw', 700, () => assert.strictEqual(tens(), 1, 'held: -10 s shows previous (its 10 gone): ' + said.join('|')));
            await until(() => plays().length > n0, 2000, 'let go: previous');
            assert.deepStrictEqual(plays().slice(n0), ['QQQQQQQQQQ1'], 'held -10 s 0.5 s in: the video before');
            await on('QQQQQQQQQQ1', 500);
            disp.focusKey = 'tgt:ov:ff'; await showK('ov:ff');
            press(1); await sleep(400); await hu.loopFn();
            assert.strictEqual(plays().length, n0 + 1, 'the controller still pressed: nothing yet');
            await sleep(300); said.length = 0; await hu.loopFn();
            assert.strictEqual(tens(), 1, 'held: +10 s shows next');
            press(0); await sleep(80); await hu.loopFn();
            assert.deepStrictEqual(plays().slice(n0), ['QQQQQQQQQQ1', 'QQQQQQQQQQ2'], 'held +10 s (the controller): the next one, the one left');
            assert.strictEqual(d.cmds('seek').length, s0, 'held: no seek');
            await on('QQQQQQQQQQ2', 20000);
            await finger('ov:rw', 100);
            await lastIs(d, { cmd: 'seek', ms: 10000 }, 'a quick tap: -10 s');
            disp.focusKey = 'tgt:ov:ff';
            press(1); await sleep(100); press(0); await sleep(80); await hu.loopFn();
            await lastIs(d, { cmd: 'seek', ms: 20000 }, 'a quick press of the controller: +10 s (from the -10 s)');
            assert.strictEqual(plays().length, n0 + 2, 'quick ones: no other video');
            await on('QQQQQQQQQQ2', 5000);
            await finger('ov:rw', 700);
            await lastIs(d, { cmd: 'seek', ms: 0 }, 'held -10 s 5 s in: back to its start');
            assert.strictEqual(plays().length, n0 + 2, 'and no other video');
            await on('QQQQQQQQQQ2', 500);
            await finger('ov:ff', 700);
            await until(() => plays().length > n0 + 2, 2000, 'held +10 s: next');
            assert.strictEqual(plays().slice(-1)[0], 'QQQQQQQQQQ3', 'the last of the three');
            await on('QQQQQQQQQQ3', 30000);
            await finger('ov:ff', 700, () => assert.strictEqual(tens(), 2, 'nothing after it: held +10 s still shows 10'));
            await lastIs(d, { cmd: 'seek', ms: 40000 }, 'nothing after it: let go, +10 s');
            assert.strictEqual(plays().length, n0 + 3, 'and no other video');
            await on('QQQQQQQQQQ3', 500);
            await finger('ov:rw', 700);
            await until(() => plays().length > n0 + 3, 2000, 'held -10 s again');
            assert.strictEqual(plays().slice(-1)[0], 'QQQQQQQQQQ2', 'previous: back through the list');
            // the finger slid off before letting go: nothing
            await on('QQQQQQQQQQ2', 20000);
            await showK('ov:rw');
            { const b = btn('ov:rw'), x = b.x + b.w / 2, y = b.y + b.h / 2, n1 = plays().length, s1 = d.cmds('seek').length;
              disp._touch(1, x, y); await sleep(100); disp._touch(2, x + 200, y); disp._touch(3, x + 200, y); await sleep(80); await hu.loopFn();
              assert.deepStrictEqual([plays().length, d.cmds('seek').length], [n1, s1], 'slid off: no seek, no other video'); }
            // podcast mode (driving): the big -10 s held, previous too
            drive = 50 * 64;
            await on('QQQQQQQQQQ2', 500);
            assert.ok(btn('ov:rw') && btn('ov:rw').w > 120, 'podcast controls: ' + keys());
            const n2 = plays().length;
            await finger('ov:rw', 700, () => assert.strictEqual(said.indexOf('-10'), -1, 'podcast: held -10 s shows previous: ' + said.join('|')));
            await until(() => plays().length > n2, 2000, 'podcast: held -10 s');
            assert.strictEqual(plays().slice(-1)[0], 'QQQQQQQQQQ1', 'podcast: previous');
            drive = 0;
            await on('QQQQQQQQQQ1', 500);
            // (as the test after it expects: the second played from the results)
            hu.handlers.BTN_RESULTS(); await sleep(100); await hu.loopFn();
            const n3 = plays().length;
            tap('r:0:QQQQQQQQQQ2');
            await until(() => plays().length > n3, 2000, 'the second again');
        }
        console.log('ok   -10 s / +10 s held: previous / next video (finger, controller, podcast view); quick ones seek; nothing next: +10 s');
        // the sleep timer (Settings): off -> 15 -> 30 -> 60 min -> to the video's end -> off; at its time a pause; to the end: nothing follows
        d.send({ ev: 'state', state: 'playing', id: 'QQQQQQQQQQ2' });
        tap('rail:settings'); await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('Sleep timer: off') >= 0, said.join('|'));
        const labelsS = [];
        for (let k = 0; k < 5; k++) { tap('set:sleep'); await sleep(300); said.length = 0; await hu.loopFn(); labelsS.push(said.find((x) => /^Sleep timer: /.test(x))); }
        assert.deepStrictEqual(labelsS, ['Sleep timer: 15 min', 'Sleep timer: 30 min', 'Sleep timer: 60 min', 'Sleep timer: to the video\'s end', 'Sleep timer: off']);
        tap('set:sleep');                                               // 15 min
        const realNow = Date.now, nPz = d.cmds('pause').length;
        Date.now = () => realNow() + 16 * 60000;
        try { await until(() => d.cmds('pause').length > nPz, 2500, 'the timer\'s time: a pause'); } finally { Date.now = realNow; }
        await sleep(300); said.length = 0; await hu.loopFn();
        assert.ok(said.indexOf('Sleep timer: off') >= 0, 'done: off again');
        for (let k = 0; k < 4; k++) tap('set:sleep');                   // to the video's end
        hu.handlers.BTN_RESULTS(); await sleep(100); await hu.loopFn();
        tap('r:0:QQQQQQQQQQ1');                                         // the row: QQQQQQQQQQ2 would follow
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'QQQQQQQQQQ1', 2000, 'played');
        d.send({ ev: 'state', state: 'playing', id: 'QQQQQQQQQQ1' });
        d.send({ ev: 'state', state: 'ended', id: 'QQQQQQQQQQ1' });
        const nP3 = d.cmds('play').length;
        for (let k = 0; k < 30; k++) { await sleep(200); await hu.loopFn(); }
        assert.strictEqual(d.cmds('play').length, nP3, 'to the video\'s end: the next does not start: ' + JSON.stringify(d.cmds('play').slice(-2)));
        console.log('ok   sleep timer: the chip cycles, a pause at its time, to the end: nothing follows');
        // Exit: the last on the rail and in the HMI menu; the video stops (the daemon releases the sound), the screens close
        d.send({ ev: 'state', state: 'playing', id: 'ZYXWVUTSRQP' });
        hu.handlers.BTN_RESULTS();
        await sleep(100); await hu.loopFn();
        const rk = keys().filter((k) => /^rail:/.test(k));
        assert.strictEqual(rk[rk.length - 1], 'rail:exit', 'Exit last on the rail: ' + rk);
        const nStop = d.cmds('stop').length, closed = [], oc = hu.ui.close;
        hu.ui.close = async (n) => { closed.push(n); return oc(n); };
        disp.pageTargets.find((t) => t.key === 'rail:exit').run();
        await until(() => d.cmds('stop').length > nStop, 2000, 'Exit stops the video');
        await sleep(50);
        assert.deepStrictEqual(closed, ['MAIN', 'VIEW'], 'and closes the app\'s screens');
        d.send({ ev: 'state', state: 'idle' });
        await sleep(100);
        assert.ok(hu.handlers.BTN_EXIT, 'Exit in the HMI menu too');
        closed.length = 0;
        hu.handlers.BTN_EXIT();
        await sleep(50);
        assert.deepStrictEqual(closed, ['MAIN', 'VIEW'], 'the menu\'s Exit closes them as well');
        hu.ui.close = oc;
        console.log('ok   Exit (rail, HMI menu): stops the video, closes the screens');
    }
    Recorder.prototype.text = ot; Recorder.prototype.fillRect = of;
    d.server.close();
}

function extrasModel() {
    const m = new Model(() => true);
    m.onMsg({ ev: 'positions', items: [{ id: 'AAAAAAAAAAA', ms: 60000, total: 600000, done: false, title: 'Half' }, { id: 'BBBBBBBBBBB', ms: 590000, total: 600000, done: true, title: 'Seen' },
        { id: 'CCCCCCCCCCC', ms: 5000, total: 600000, done: false, title: 'Barely' }, { id: 'bad' }] });
    assert.deepStrictEqual(m.resume.map((r) => r.id), ['AAAAAAAAAAA'], 'Continue watching: started, not finished');
    assert.deepStrictEqual(Object.keys(m.pos).sort(), ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC'], 'every position for the bars');
    assert.ok(m._known('AAAAAAAAAAA'), 'its thumb can be asked');
    m.onMsg({ ev: 'state', state: 'playing', id: 'AAAAAAAAAAA', title: 'Half' });
    m.onMsg({ ev: 'extras', id: 'AAAAAAAAAAA', chapters: [[0, 'Intro'], [30000, 'Main'], 'x'], segments: [[10000, 20000, 'sponsor'], [5, 1]] });
    assert.strictEqual(m.extras.chapters.length, 2); assert.strictEqual(m.extras.segments.length, 1);
    m.onMsg({ ev: 'time', elapsed: 31000, total: 600000 });
    assert.strictEqual(m.chapter(), 'Main');
    m.onMsg({ ev: 'skipped', category: 'sponsor', ms: 10000 });
    assert.strictEqual(m.toast.text, 'Skipped sponsor · 0:10');
    m.onMsg({ ev: 'state', state: 'preparing', id: 'DDDDDDDDDDD' });
    m.onMsg({ ev: 'retry', id: 'DDDDDDDDDDD', n: 2, msg: 'boom' });
    assert.strictEqual(m.retry, 2, 'the network lost: trying again (2)');
    m.onMsg({ ev: 'state', state: 'playing', id: 'DDDDDDDDDDD' });
    assert.strictEqual(m.retry, 0, 'playing: no more retry note');
    m.onMsg({ ev: 'time', elapsed: 40000, total: 600000, fetched: 12000 });
    m.onMsg({ ev: 'state', state: 'playing', id: 'DDDDDDDDDDD', buffering: true });
    assert.ok(m.fetched === 12000 && m.buffering === true, 'the video fetched so far, waiting for it');
    m.onMsg({ ev: 'time', elapsed: 41000, total: 600000 });
    m.onMsg({ ev: 'state', state: 'playing', id: 'DDDDDDDDDDD' });
    assert.ok(m.fetched === null && m.buffering === false, 'all of it (or an older service): nothing to show');
    console.log('ok   extras: Continue watching, positions, chapters, the skipped toast');
}

// VPN build: the Store installs an update afresh (data/ empty); the kit's settings keep a copy with bmw-vpn (1.1.4 on)
function settingsKeep() {
    const src = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'mgu.js'), 'utf8');
    const cut = src.match(/class Settings[\s\S]*?\n}\n/)[0];
    const lg = { info() {}, warn() {}, error() {} };
    const mk = (dataDir) => new Function('fs', 'path', 'DATA_DIR', 'log', cut + '\nreturn Settings;')(fs, path, dataDir, lg);
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'apps', 'jap_ridetube', 'app.json'), 'utf8')).settings;
    const q = schema.find((x) => x.key === 'quality');
    assert.ok(q && q.options && q.options.length > 1, 'a quality setting to keep');
    const other = q.options.map((o) => o[0]).find((v) => v !== q.default);
    const t = tmp('yt-keep-'), ctl = path.join(t, 'ctl'), pub = path.join(t, 'pub');
    fs.mkdirSync(ctl); fs.mkdirSync(pub);
    const keep = { id: 'jap_ridetube', ctl, pub }, kf = path.join(ctl, 'keep-jap_ridetube@' + process.getuid() + '.json');
    const d1 = path.join(t, 'oap_1'); fs.mkdirSync(d1);
    const a = new (mk(d1))(schema, keep);
    a.set('quality', other);
    const k = JSON.parse(fs.readFileSync(kf, 'utf8'));
    assert.strictEqual(k.quality, other, 'the copy for the service');
    assert.strictEqual(fs.statSync(kf).mode & 0o777, 0o644, 'readable by the service');
    fs.writeFileSync(path.join(pub, 'jap_ridetube.json'), fs.readFileSync(kf)); fs.unlinkSync(kf);   // (the service's keep_sync)
    const d2 = path.join(t, 'oap_2'); fs.mkdirSync(d2);
    const b = new (mk(d2))(schema, keep);
    assert.ok(b.restored && b.get('quality') === other, 'an update (data/ empty): taken back');
    assert.ok(b.fresh && b.restoredN === 1, 'one setting of the owner\'s own came back: ' + b.restoredN);
    schema.filter((x) => x.reset).forEach((x) => assert.strictEqual(b.get(x.key), x.default, x.key + ': its reset mark kept, so not reset again'));
    fs.writeFileSync(path.join(pub, 'jap_ridetube.json'), JSON.stringify({ quality: q.default }));
    const c = new (mk(d2))(schema, keep);
    assert.ok(!c.restored && !c.fresh && c.get('quality') === other, 'its own settings win over the copy');
    const d3 = path.join(t, 'oap_3'); fs.mkdirSync(d3);
    const e = new (mk(d3))(schema, { id: 'jap_ridetube', ctl: path.join(t, 'none'), pub: path.join(t, 'none') });
    e.set('quality', other);
    assert.strictEqual(e.get('quality'), other, 'no service: local only, as before');
    console.log('ok   settings survive a Store update: a copy with bmw-vpn, taken back once by a fresh install');
}

function serviceVersion() {
    const m = new Model(() => true);
    m.setConnected(true);
    assert.strictEqual(m.serviceOld(), null, 'not said yet: no warning');
    m.onMsg({ ev: 'state', state: 'idle' });
    assert.strictEqual(m.serviceOld(), 'old', 'a state event without a version: an older service');
    [['0.3.12', '0.3.12'], ['0.3.19', '0.3.19'], ['0.4.8', '0.4.8'], ['0.5.1', '0.5.1'], ['9.9.9', '9.9.9'], ['10.0.0', '10.0.0'], ['10.0.1', '10.0.1'], ['10.1.0', null], ['10.1.1', null], ['11.0.0', null], ['0.2.99', '0.2.99']].forEach(([v, want]) => {
        m.onMsg({ ev: 'state', state: 'idle', version: v });
        assert.strictEqual(m.serviceOld(), want, v);
    });
    m.setConnected(false);
    assert.strictEqual(m.serviceOld(), null, 'not connected: the other notice');
    console.log('ok   the service version: older than 10.1.0 (ours; 10.0.0, the original\'s 0.4/0.5, or not said) is old');
}

function channelSearch() {
    const m = new Model(() => true);
    m.auth.state = 'signed_in';
    m.loadChannels();
    m.onMsg({ ev: 'channels', items: [{ id: 'UCdemo000000000000000001', title: 'Demo Detailing', handle: '@demo_detailing' },
        { id: 'UCdemo000000000000000002', title: 'Élise Atelier', handle: '@eliseatelier' }, { id: 'UCdemo000000000000000003', title: 'Arcadia', handle: '@arcadia' }, { id: 'bad', title: 'x' }] });
    const ids = (q) => m.findChannels(q).map((c) => c.title);
    assert.deepStrictEqual(ids(''), ['Demo Detailing', 'Élise Atelier', 'Arcadia'], 'all, a bad id dropped');
    assert.deepStrictEqual(ids('e'), ['Élise Atelier'], 'one letter: names starting with it, accents aside');
    assert.deepStrictEqual(ids('A'), ['Arcadia'], 'case aside');
    assert.deepStrictEqual(ids('atelier'), ['Élise Atelier'], 'a word: names holding it');
    assert.deepStrictEqual(ids('ar'), ['Arcadia'], 'two letters: held, not only at the start');
    assert.deepStrictEqual(ids('demo_d'), ['Demo Detailing'], 'the @handle too');
    console.log('ok   channel search: a letter = the names starting with it, a word = the names (or handles) holding it');
}

// 10.1.0: Watch later whole - its first page shows (partial: still loading, longer to wait), then the whole list; the rest
// late: what was read stays, no error; Home asks its first page only, not after a whole read lately; the whole list asked
// while Home's first page loads follows it
function watchLaterModel() {
    const sent = [], m = new Model((o) => { sent.push(o); return true; });
    m.setConnected(true); m.auth.state = 'signed_in';
    const vids = (n) => Array.from({ length: n }, (_, i) => ({ id: 'W' + String(i).padStart(10, '0'), title: 'Later ' + i, channel: 'C' }));
    assert.ok(m.feed('wl', true));
    assert.deepStrictEqual(sent.slice(-1)[0], { cmd: 'feed', which: 'wl', first: true }, 'Home: the first page only');
    assert.ok(!m.feed('wl'), 'the whole list asked while it loads: not sent now');
    m.onMsg({ ev: 'feed', which: 'wl', items: vids(15), shelves: [] });
    assert.deepStrictEqual(sent.slice(-1)[0], { cmd: 'feed', which: 'wl' }, 'then it follows');
    const f = m.feeds.wl;
    m.onMsg({ ev: 'feed', which: 'wl', items: vids(15), shelves: [], partial: true });
    assert.ok(f.loading && f.items.length === 15, 'the first page shows, still loading');
    const t0 = f.t;
    assert.ok(!m.checkFeeds(t0 + 20000, 15000), 'the rest: longer than a feed to wait (20 s)');
    m.onMsg({ ev: 'feed', which: 'wl', items: vids(300), shelves: [] });
    assert.ok(!f.loading && !f.error && f.items.length === 300, 'the whole list: 300, more than a feed\'s 20');
    assert.ok(!m.feed('wl', true), 'read whole lately: Home asks nothing');
    f.whole = Date.now() - 700000;
    assert.ok(m.feed('wl', true), '10 min later it does');
    m.onMsg({ ev: 'feed', which: 'wl', items: vids(15), shelves: [] });
    m.feed('wl');
    m.onMsg({ ev: 'feed', which: 'wl', items: vids(15), shelves: [], partial: true });
    assert.ok(m.checkFeeds(f.t + 90000, 15000), 'the rest 90 s late: it stops');
    assert.ok(!f.loading && !f.error && f.items.length === 15, 'what was read stays, no error');
    m.onMsg({ ev: 'feed', which: 'wl', items: vids(1200), shelves: [] });
    assert.strictEqual(f.items.length, 1000, '1000 at most');
    m.feed('home');
    m.onMsg({ ev: 'feed', which: 'home', items: vids(50), shelves: [] });
    assert.strictEqual(m.feeds.home.items.length, 20, 'Home\'s flat list: 20 as before');
    console.log('ok   Watch later whole: the first page at once, then all (up to 1000); late: what was read stays; Home asks the first page');
}

clientAndModel().then(appFrames).then(channelSearch).then(extrasModel).then(settingsKeep).then(serviceVersion).then(watchLaterModel).then(() => process.exit(0), (e) => { console.error('FAIL', e); process.exit(1); });
