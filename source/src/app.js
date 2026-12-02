import { connectRelay, connectDirect } from './net.js';
import { openMedia, MsePlayer } from './engine.js';
import { RemoteFile, RemoteSubtitles } from './remote.js';
import { Subtitles, langName } from './subs.js';

const $ = id => document.getElementById(id);
const v = $('v');
const icon = (el, name) => el.querySelector('i').className = 'bi bi-' + name;
// everyone else in the room: id -> { meta, busy, latency, lastSeen }
const peers = new Map();
let net = null, hostId = '', isHost = false, room = '', ready = false;
const anyPeer = f => [...peers.values()].some(f);
const latency = () => isHost ? Math.max(0, ...[...peers.values()].map(p => p.latency || 0)) : peers.get(hostId)?.latency || 0;
// shared playback state: position t was true at local time "at"
let state = { v: 0, paused: true, t: 0, at: performance.now() };

const say = s => $('status').textContent = $('homeMsg').textContent = s;
// link: the leader's current direct link; locked: only the leader controls playback
let link = '', locked = false;
const expected = () => state.paused || state.hold ? state.t : state.t + (performance.now() - state.at) / 1000;
const online = on => { $('pill').classList.toggle('on', on); $('peerState').textContent = on ? 'متصل' : 'آفلاین'; document.body.classList.toggle('connected', on); };
// guests talk to the host only; the host talks to everyone (or one person)
const send = (m, to) => net?.send(m, to || (isHost ? undefined : hostId));
const snapshot = type => ({ type, v: state.v, paused: state.paused, hold: !!state.hold, t: expected() });
const partner = () => !!net && anyPeer(p => p.meta); // someone else is here and has a file

function apply(force) {
  if (!ready) return;
  const target = Math.min(expected(), v.duration || 0);
  // never chase the clock while this side is still loading
  if (!force && (v.seeking || v.readyState < 3)) return;
  const drift = target - v.currentTime;
  if (force || Math.abs(drift) > (state.paused ? 0.05 : 2)) { v.currentTime = target; v.playbackRate = 1; }
  else if (!state.paused) v.playbackRate = Math.abs(drift) > 0.35 ? 1 + Math.sign(drift) * 0.05 : Math.abs(drift) < 0.1 ? 1 : v.playbackRate;
  if (state.paused || state.hold || target >= v.duration) { v.pause(); $('unlock').hidden = true; }
  else if (v.paused) v.play().then(() => $('unlock').hidden = true)
    .catch(e => { if (e.name === 'NotAllowedError') $('unlock').hidden = false; });
}

// a local user action: change the shared state, then tell the other side
function act(paused, t, automatic) {
  if (!ready) return;
  if (!automatic && locked && !isHost && net) return toast('کنترل پخش فعلاً دست لیدر اتاق است.');
  t = Math.max(0, Math.min(t, v.duration));
  if (!paused && (busy || peerBusy)) { paused = true; toast('صبر کنید تا زیرنویس هر دو طرف آماده شود.'); }
  state = { v: state.v + 1, paused, hold: !paused && partner(), t, at: performance.now() };
  apply(true);
  send(snapshot('state'));
}
const toggle = () => act(!state.paused && !v.ended ? true : false, v.ended ? 0 : v.currentTime);
// short ripple on the side we jumped towards
function flash(id) { const el = $(id); el.classList.remove('go'); void el.offsetWidth; el.classList.add('go'); }
const skip = s => { if (!ready) return; if (locked && !isHost && net) return act(); flash(s < 0 ? 'flashBack' : 'flashFwd'); act(state.paused, v.currentTime + s); };

// "busy" = this side is still preparing the file or its subtitles; nobody plays meanwhile
let busy = false, peerBusy = false, progress = 0;
// the host tells everybody whether anybody (itself included) is still preparing
function shareWait() {
  if (!isHost) return;
  peerBusy = anyPeer(p => p.busy);
  send({ type: 'wait', on: peerBusy || busy });
}
function holdAll() {
  state = { v: state.v + 1, paused: true, hold: false, t: expected(), at: performance.now() };
  send(snapshot('state'));
  apply(true);
}
function setBusy(on) {
  if (busy === on) return renderWait();
  busy = on;
  send({ type: 'busy', busy }); shareWait();
  if (on && !state.paused) holdAll();
  renderWait();
}
// ---------- start together ----------
// After play or seek both sides buffer first. The guest reports "ready",
// the host (once ready too) says "go" and starts one network delay later.
function buffered() {
  if (!fileChosen) return true; // nothing to wait for on this side
  if (!ready || v.seeking || v.readyState < 3) return false;
  if (v.readyState === 4) return true;
  const t = v.currentTime, b = v.buffered;
  for (let i = 0; i < b.length; i++)
    if (t >= b.start(i) - 0.5 && t < b.end(i)) return b.end(i) >= Math.min(t + 3, v.duration - 0.5);
  return false;
}
function release() {
  if (!state.hold) return;
  state = { ...state, hold: false, at: performance.now() };
  apply(false);
  renderWait();
}
function go() {
  const current = state;
  current.going = true;
  send({ type: 'go', v: current.v });
  setTimeout(() => state === current && release(), Math.min(latency(), 1) * 1000);
}
let holdSince = 0;
setInterval(() => {
  if (!state.hold) { if (holdSince) { holdSince = 0; renderWait(); } return; }
  holdSince ||= Date.now();
  if (!net || (isHost && !peers.size)) return release();
  if (buffered() && !state.going) {
    // keep reporting until the leader answers: a single lost or early "ready" must not freeze the room
    if (!isHost && Date.now() - (state.reportAt || 0) > 1000) { state.reportAt = Date.now(); send({ type: 'ready', v: state.v, t: state.t }); }
    if (isHost && (!partner() || [...peers].every(([id, p]) => !p.meta || p.busy || state.ready?.has(id)))) go();
  }
  // safety net: never stay frozen for ever because of a missed message
  if (!isHost && buffered() && Date.now() - holdSince > 12000) release();
  renderWait();
}, 100);

function renderWait() {
  const loading = busy || peerBusy;
  // a quick sync stays invisible; the pill appears only if it takes a moment
  const syncing = !loading && state.hold && holdSince && Date.now() - holdSince > 400;
  $('wait').hidden = !(loading || syncing);
  $('wait').classList.toggle('small', !!syncing);
  if (syncing) {
    $('waitText').textContent = buffered() ? 'منتظر بافر طرف مقابل…' : 'در حال بافر…';
    $('skipWait').hidden = Date.now() - holdSince < 15000;
    return;
  }
  $('waitText').textContent = busy
    ? 'در حال آماده‌سازی زیرنویس' + (progress ? ` ${Math.round(progress * 100)}٪` : '…')
    : 'منتظر آماده شدن طرف مقابل…';
  $('skipWait').hidden = !busy || !ready;
}
function onData(from, m) {
  const p = peers.get(from);
  if (p) p.lastSeen = Date.now();
  // only the host decides what is playing
  const fromHost = from === hostId;
  if (m.type === 'chat') {
    const t = String(m.t || '').slice(0, 500), n = String(m.n || '').slice(0, 20);
    if (!t) return;
    chatAdd(n || (fromHost ? 'لیدر' : 'مهمان'), t, false, fromHost || !!m.l);
    if (isHost) peers.forEach((_, id) => id !== from && send({ type: 'chat', n, t, l: m.l ? 1 : 0 }, id));
    return;
  }
  if (m.type === 'busy') { if (p && isHost) { p.busy = !!m.busy; if (p.busy && !state.paused) holdAll(); shareWait(); renderWait(); } return; }
  if (m.type === 'wait') { if (!isHost && fromHost) { peerBusy = !!m.on; if (peerBusy && !state.paused) holdAll(); renderWait(); } return; }
  if (m.type === 'lock') { if (!isHost && fromHost) { locked = !!m.on; renderRole(); } return; }
  if (m.type === 'source') return isHost || !fromHost ? undefined : followLeader(m.url);
  if (m.type === 'ping') return send({ type: 'pong', s: m.s }, from);
  if (m.type === 'pong') { if (p) p.latency = (performance.now() - m.s) / 2000; return; }
  if (m.type === 'ready') {
    if (!isHost || m.v !== state.v) return;
    if (state.hold) { if (Math.abs(m.t - state.t) < 0.5) (state.ready ||= new Set()).add(from); }
    else if (!state.paused) send({ type: 'go', v: state.v, t: expected() }, from); // this guest missed our go: say it again
    return;
  }
  if (m.type === 'go') { if (fromHost && m.v === state.v) { if (m.t != null && state.hold) state = { ...state, t: m.t + latency() }; release(); } return; }
  if (m.type === 'meta') { if (p) { p.meta = m.duration ? m : null; checkFiles(); } return; }
  if (m.type !== 'state' && m.type !== 'beat') return;
  if (!isHost && !fromHost) return;
  // simultaneous actions get the same version number: the host's one wins
  const newer = isHost ? m.v > state.v : m.v >= state.v;
  if (m.type === 'beat' ? (isHost || m.v < state.v) : !newer) return;
  if (m.type === 'beat' && (m.hold || state.hold)) return;
  state = { v: m.v, paused: m.paused, hold: m.hold, t: m.t + (m.paused || m.hold ? 0 : latency()), at: performance.now() };
  if (isHost) send(snapshot('state')); // pass a guest's action on to everybody
  if ((busy || peerBusy) && !state.paused) return holdAll();
  apply(m.type === 'state');
}

const count = () => peers.size + 1;
function roomStatus() {
  $('chatCount').textContent = count() > 1 ? count() + ' نفر' : '';
  say(isHost ? (peers.size ? `${count()} نفر در اتاق هستید.` : 'کد اتاق: ' + room + ' — منتظر دیگران…') : `${count()} نفر در اتاق هستید.`);
}
// a person showed up (or was already there when we arrived): tell them what they need to know
function addPeer(id, host) {
  if (id === net.id || peers.has(id)) { if (peers.has(id) && host) hostId = id; return; }
  peers.set(id, { lastSeen: Date.now(), latency: 0, meta: null, busy: false });
  if (host) hostId = id;
  online(true);
  roomStatus();
  if (isHost || host) send({ type: 'ping', s: performance.now() }, id);
  if (isHost) { send(snapshot('state'), id); send({ type: 'lock', on: locked }, id); send({ type: 'source', url: link }, id); send({ type: 'wait', on: peerBusy || busy }, id); }
  if (isHost || host) { sendMeta(id); send({ type: 'busy', busy }, id); }
  renderRole();
}
function dropPeer(id) {
  if (!peers.delete(id)) return;
  checkFiles(); release(); shareWait(); renderWait();
  if (id === hostId) {
    hostId = ''; locked = false; peerBusy = false;
    if (ready) act(true, v.currentTime, true);
    say('لیدر اتاق خارج شد. اگر برگردد خودکار وصل می‌شوی.');
  } else if (ready && !state.paused && !peers.size && isHost) { /* keep playing alone */ }
  if (isHost || id !== hostId) roomStatus();
  renderRole();
}
let mode = 'relay'; // chosen on the home page; the invitation link carries it
const handlers = () => ({
  onOpen: ({ id, host, people }) => {
    isHost = host; online(true);
    location.hash = (mode === 'direct' ? 'p-' : '') + room;
    showWatch(); renderRole();
    $('copy').hidden = !host; $('invite').hidden = true;
    for (const person of people) addPeer(person.id, person.host);
    if (!host && !hostId) say('لیدر هنوز وصل نیست…');
    else roomStatus();
    if (host && !peers.size) say('کد اتاق: ' + room + ' — منتظر دیگران…');
  },
  onReopen: ({ people }) => {
    // the connection came back after a drop: forget who left meanwhile, greet who is new
    const here = new Set(people.map(x => x.id));
    for (const id of [...peers.keys()]) if (!here.has(id)) dropPeer(id);
    for (const person of people) addPeer(person.id, person.host);
    online(true); say('دوباره وصل شدی.');
  },
  onPause: () => { online(false); say('اتصال قطع شد؛ در حال اتصال دوباره…'); },
  onJoin: ({ id, host }) => addPeer(id, host),
  onLeave: ({ id }) => dropPeer(id),
  onMessage: onData,
  onRefused: reason => {
    net?.close(); net = null;
    // joining: the code doesn't say which kind of room it is, so try the other kind before giving up
    if (!isHost && (reason === 'no-room' || reason === 'unreachable') && !triedModes.has(mode === 'direct' ? 'relay' : 'direct')) {
      firstReason = reason; mode = mode === 'direct' ? 'relay' : 'direct'; showMode(); return start(false, room, true);
    }
    // after trying both kinds, report the more useful of the two failures
    if (!isHost && firstReason) { if (firstReason === 'no-room' && reason !== 'room-full') reason = 'no-room'; else if (reason !== 'no-room' && reason !== 'room-full') reason = 'both'; }
    firstReason = ''; peers.clear(); online(false); renderRole();
    const retry = isHost && reason === 'unreachable' && mode === 'relay';
    say({ 'no-room': 'اتاقی با این کد پیدا نشد یا لیدرش وصل نیست.', 'room-full': 'اتاق پر است.', 'room-taken': 'این کد اتاق همین الان استفاده می‌شود.',
      unreachable: 'به رله وصل نشد (شاید این اینترنت آن را نمی‌پذیرد).', both: 'اتصال برقرار نشد؛ هم رله و هم اتصال مستقیم را امتحان کردم. اینترنتت را چک کن.' }[reason] || 'خطای اتصال: ' + reason);
    $('create').disabled = $('join').disabled = false;
    $('fallback').hidden = !retry;
  },
  onClose: () => { say('اتصال به اتاق از دست رفت. صفحه را دوباره باز کن.'); online(false); }
});

const triedModes = new Set();
let firstReason = '';
function start(host, code, again) {
  if (!again) { triedModes.clear(); firstReason = ''; }
  triedModes.add(mode);
  room = code; peers.clear(); hostId = ''; isHost = host;
  $('create').disabled = $('join').disabled = true; $('fallback').hidden = true;
  say('در حال اتصال…');
  net = (mode === 'direct' ? connectDirect(code, host, handlers(), window.PEER_OPTIONS || {}) : connectRelay(code, host, handlers(), window.RELAY_URL));
}

// ---------- pages and roles ----------
function showWatch() { document.body.classList.add('watching'); $('home').hidden = true; $('watch').hidden = false; }
function renderRole() {
  const role = !net ? 'solo' : isHost ? 'leader' : 'guest';
  $('role').textContent = { solo: 'تنها', leader: 'لیدر اتاق', guest: 'مهمان' }[role];
  $('role').className = role;
  $('lockRow').hidden = role !== 'leader';
  $('invite').hidden = role !== 'solo';
  $('copy').hidden = role !== 'leader';
  document.body.classList.toggle('no-control', role === 'guest' && locked);
  // during a link session only the leader changes what is playing
  $('openFile').hidden = role === 'guest' && !!link;
  $('dropWait').hidden = role !== 'guest';
}
// invitation: #code (relay) or #p-code (direct)
const invite = /^#(p-)?([a-z0-9]+)$/i.exec(location.hash);
const newRoom = () => start(true, Math.random().toString(36).slice(2, 8).padEnd(6, '0'));
// connection type: relay (default, many people) or direct (two people, no server)
try { if (!invite) mode = localStorage.getItem('net') === 'direct' ? 'direct' : 'relay'; } catch {}
const showMode = () => document.querySelectorAll('[data-net]').forEach(b => b.classList.toggle('active', b.dataset.net === mode));
document.querySelectorAll('[data-net]').forEach(b => b.onclick = () => { mode = b.dataset.net; try { localStorage.setItem('net', mode); } catch {} showMode(); });
showMode();
$('fallback').onclick = () => { mode = 'direct'; showMode(); $('fallback').hidden = true; start(isHost, room); };
$('create').onclick = () => { showWatch(); newRoom(); };
$('invite').onclick = newRoom;
$('solo').onclick = () => { showWatch(); renderRole(); say('تنها تماشا می‌کنی. هر وقت خواستی می‌توانی دوستت را دعوت کنی.'); };
$('leave').onclick = $('home-link').onclick = e => {
  e.preventDefault();
  if (!document.body.classList.contains('watching')) return;
  net?.close(); location.href = location.pathname;
};
$('lock').onchange = () => { locked = $('lock').checked; send({ type: 'lock', on: locked }); };
$('code').onkeydown = e => { if (e.key === 'Enter') $('join').click(); };
$('join').onclick = () => { const raw = $('code').value.trim().toLowerCase(), c = raw.replace(/^p-/, ''); if (!c) return; if (raw.startsWith('p-')) mode = 'direct'; showMode(); start(false, c); };
$('copy').onclick = () => navigator.clipboard.writeText(location.href)
  .then(() => $('copy').querySelector('span').textContent = 'کپی شد', () => prompt('لینک:', location.href));
if (invite) { mode = invite[1] ? 'direct' : 'relay'; $('code').value = invite[2].toLowerCase(); }
if (invite) { say('به یک اتاق دعوت شده‌ای؛ دکمه «ورود» را بزن.'); document.body.classList.add('invited'); }

// ---------- loading the local file ----------
const subs = new Subtitles(v, $('subs'));
let remote = null, fileChosen = false, resync = false, fileSize = 0, url = '', media = null, mse = null, audioIndex = 0, generation = 0;
const controls = ['play', 'back', 'fwd', 'seek'];
const enable = on => controls.forEach(id => $(id).disabled = !on);

let toastTimer;
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4000);
}
function fail(e) {
  ready = false; enable(false); $('spinner').hidden = true;
  $('warn').textContent = e?.message || 'پخش این فایل ممکن نشد.';
}

// f is a File from this device, or { url, name } for a direct link
async function loadSource(f) {
  const gen = ++generation;
  const isLink = !(f instanceof Blob);
  fileChosen = true; ready = false; enable(false); fileSize = f.size || 0;
  remote?.close(); remote = null; v.pause();
  mse?.destroy(); mse = null; media?.input.dispose(); media = null;
  subs.reset(); subs.setDelay(0); $('delay').textContent = '0.0s'; $('scan').textContent = '';
  if (url) URL.revokeObjectURL(url);
  url = '';
  v.removeAttribute('src'); v.load();
  $('warn').textContent = ''; $('fname').textContent = f.name;
  $('drop').hidden = true; $('dropClose').hidden = false; $('spinner').hidden = false;
  let isMatroska = /\.(mkv|webm)$/i.test(f.name);
  renderInfo();
  progress = 0; setBusy(true);
  let videoDone = false, subsDone = !isMatroska || isLink;
  const settle = () => { if (gen === generation && videoDone && subsDone) setBusy(false); else renderWait(); };
  try {
    let opened = null;
    let input = f;
    if (isLink) {
      // MP4 links play natively; reading inside a file needs the server's permission
      input = null;
      if (!/\.(mp4|m4v)$/i.test(f.name)) {
        const r = remote = new RemoteFile(f.url);
        try { await r.open(); input = r; fileSize = r.size; }
        catch (e) { console.warn(e); if (gen === generation) toast('سرور این لینک اجازه خواندن فایل را نمی‌دهد؛ پخش ساده بدون انتخاب صدا و زیرنویس داخلی.'); }
      }
    }
    if (input) try { opened = await openMedia(input); } catch (e) { console.warn(e); }
    if (gen !== generation) return;
    media = opened;
    // the browser may not read inside this file (no CORS): ask the host's own subtitle extractor
    if (isLink && !input) serverSubtitles(item0(f), gen);
    if (isLink && media) isMatroska = /matroska|webm/i.test((await media.input.getFormat()).name);
    if (isLink && media && isMatroska) {
      const alive = fn => x => { if (gen === generation) fn(x); };
      await new RemoteSubtitles(remote, { onTracks: alive(t => subs.addTracks(t)), onFonts: alive(x => subs.addFonts(x)), onCues: alive(c => subs.addCues(c)) })
        .readHeader().catch(e => console.warn(e));
      if (gen !== generation) return;
    }
    if (!isLink && isMatroska) subs.loadEmbedded(f, (p, done) => {
      if (gen !== generation) return;
      progress = p; subsDone = subsDone || done;
      $('scan').textContent = done ? '' : `(در حال خواندن ${Math.round(p * 100)}٪)`;
      settle();
    });
    // MP4 with one audio track plays fine natively; everything else goes through the remuxer
    if (media && ((isMatroska && !/\.webm$/i.test(f.name)) || media.audios.length > 1)) {
      const preferred = media.audios.findIndex(a => a.isDefault);
      audioIndex = Math.max(0, preferred);
      mse = new MsePlayer(v, media, fail);
      mse.compat = $('compat').checked;
      await mse.load(audioIndex, Math.max(0, Math.min(expected(), media.duration - 1)));
      audioWarning();
    } else if (isLink) v.src = f.url;
    else v.src = url = URL.createObjectURL(f);
  } catch (e) { console.error(e); fail(e); }
  if (gen !== generation) return;
  videoDone = true; settle();
  renderAudio();
  renderInfo();
}
function audioWarning() {
  if (mse?.audioFailed) toast('صدای این ترک در این مرورگر قابل پخش نیست (مثلاً DTS). ترک دیگری انتخاب کن.');
}
async function chooseAudio(i) {
  if (!mse || i === audioIndex) return;
  audioIndex = i; ready = false; resync = true;
  $('spinner').hidden = false;
  renderAudio();
  try { await mse.setAudio(i, expected()); audioWarning(); renderInfo(); } catch (e) { fail(e); }
}
// Some hosts extract subtitles themselves: GET /api/subtitle.php?file=<path>&action=extract&track=N&format=ass
// Whether this works depends on the host allowing our site (CORS); failures are silent.
function item0(f) { return f; }
async function serverSubtitles(f, gen) {
  let u;
  try { u = new URL(f.url); } catch { return; }
  if (!/\.mkv$/i.test(u.pathname)) return;
  let found = 0;
  for (let track = 0; track < 12; track++) {
    try {
      const api = `${u.origin}/api/subtitle.php?file=${encodeURIComponent(decodeURIComponent(u.pathname)).replace(/%20/g, '+')}&action=extract&track=${track}&format=ass`;
      const res = await fetch(api);
      const text = res.ok ? await res.text() : '';
      if (gen !== generation || !/\[Events\]/i.test(text)) break;
      subs.addText(`زیرنویس سرور ${track + 1}`, text, 'ass');
      found++;
    } catch (e) { console.warn('server subtitles', e); break; }
  }
  if (gen === generation && found) toast(`${found} زیرنویس از خود سرور گرفته شد.`);
}

// ---------- choosing what to play ----------
function parseLink(value) {
  let u;
  try { u = new URL(value.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  let name = u.pathname.split('/').pop() || u.hostname;
  try { name = decodeURIComponent(name); } catch {}
  return { url: u.href, name, host: u.hostname };
}
// drop whatever is loaded and go back to the chooser
function unload() {
  generation++; fileChosen = false; ready = false; enable(false); setBusy(false);
  mse?.destroy(); mse = null; media?.input.dispose(); media = null; remote?.close(); remote = null;
  subs.reset(); v.removeAttribute('src'); v.load();
  $('warn').textContent = ''; $('fname').textContent = ''; $('spinner').hidden = true;
  $('drop').hidden = false; $('dropClose').hidden = true;
  send({ type: 'meta', duration: null });
}
// the leader (or a solo viewer) starts something new from the beginning
function newSource() {
  state = { v: state.v + 1, paused: true, hold: false, t: 0, at: performance.now() };
  peers.forEach(p => p.meta = null);
  send(snapshot('state'));
  send({ type: 'source', url: link });
}
function playLink(value) {
  const item = parseLink(value);
  if (!item) return toast('یک لینک کامل و درست وارد کن (https://…).');
  if (location.protocol === 'https:' && item.url.startsWith('http:')) {
    item.url = item.url.replace('http:', 'https:');
    item.upgraded = true;
    toast('مرورگر http را روی این سایت نمی‌پذیرد؛ نسخه https همین لینک امتحان می‌شود.');
  }
  link = item.url;
  if (isHost || !net) newSource();
  loadSource(item);
}
function followLeader(address) {
  const item = address ? parseLink(address) : null;
  if (!item) {
    if (link) { link = ''; unload(); toast('لیدر منبع را عوض کرد؛ فایل خودت را انتخاب کن.'); }
    return renderRole();
  }
  if (item.url === link) return;
  link = item.url; peers.forEach(p => p.meta = null);
  renderRole();
  toast('در حال باز کردن لینک لیدر از ' + item.host);
  loadSource(item);
}
$('file').onchange = e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (isHost || !net) { const had = link; link = ''; if (had) newSource(); }
  loadSource(f);
};
$('linkForm').onsubmit = e => { e.preventDefault(); playLink($('link').value); };
document.querySelectorAll('[data-source]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-source]').forEach(o => { o.classList.toggle('active', o === b); $(o.dataset.source).hidden = o !== b; });
});
$('openFile').onclick = () => { $('drop').hidden = !$('drop').hidden; };
$('dropClose').onclick = () => $('drop').hidden = true;
v.onloadedmetadata = () => {
  ready = true;
  $('seek').max = v.duration;
  enable(true);
  sendMeta(); checkFiles(); apply(true);
  if (resync) { resync = false; act(state.paused, expected(), true); }
};
v.onerror = () => {
  if (!v.getAttribute('src')) return;
  fail({ message: link.startsWith('https:') && $('link').value.trim().startsWith('http:') ? 'این سرور فقط http دارد و مرورگر اجازه پخش آن را روی این سایت نمی‌دهد. فایل را دانلود کن و از «فایل دستگاه» باز کن.' : link ? 'این لینک باز نشد: سرور اجازه نمی‌دهد، لینک منقضی شده یا فرمت پشتیبانی نمی‌شود.' : 'مرورگر نتوانست این فایل را پخش کند (کدک پشتیبانی نمی‌شود).' });
  setBusy(false);
};
v.onwaiting = v.onseeking = () => $('spinner').hidden = false;
v.oncanplay = v.onplaying = v.onseeked = () => $('spinner').hidden = v.readyState >= 2;
function sendMeta(to) { if (ready) send({ type: 'meta', duration: v.duration, size: fileSize }, to); }
function checkFiles() {
  const other = id => peers.get(id)?.meta;
  const differs = (isHost ? [...peers.values()].map(p => p.meta) : [other(hostId)]).some(m => m && Math.abs(m.duration - v.duration) > 1.5);
  if (ready) $('warn').textContent = differs ? 'طول فایل‌ها فرق دارد؛ احتمالاً نسخه‌ها یکی نیستند.' : '';
}

$('skipWait').onclick = () => {
  if (busy) { subs.live = true; subs.refresh(); return setBusy(false); }
  if (isHost) send({ type: 'go', v: state.v });
  release();
};
// if one side runs out of data mid-playback, both stop and restart together
let stallTimer, lastStall = 0;
v.addEventListener('waiting', () => {
  clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    if (state.paused || state.hold || v.seeking || v.readyState >= 3 || !partner() || Date.now() - lastStall < 5000) return;
    lastStall = Date.now();
    act(false, v.currentTime, true);
  }, 800);
});

// technical details, useful when a particular file misbehaves
async function renderInfo() {
  if (!media) return $('info').textContent = v.getAttribute('src') ? 'mode: native' : '';
  const a = media.audios[mse ? audioIndex : 0];
  const parts = [`video: ${await media.video.getCodecParameterString()}`];
  if (a) parts.push(`audio: ${await a.track.getCodecParameterString()} ${await a.track.getSampleRate()}Hz ${await a.track.getNumberOfChannels()}ch`);
  if (link) parts.push('source: link');
  parts.push(!mse ? 'mode: native' : !mse.plan ? 'mode: no audio' : mse.plan.copy ? 'mode: copy' : `mode: transcode → ${mse.plan.codec}`);
  $('info').textContent = parts.join('\n');
}
try { $('compat').checked = localStorage.getItem('compat') === '1'; } catch {}
$('compat').onchange = async () => {
  try { localStorage.setItem('compat', $('compat').checked ? '1' : '0'); } catch {}
  if (!mse) return;
  mse.compat = $('compat').checked; ready = false; resync = true;
  try { await mse.setAudio(audioIndex, expected()); audioWarning(); renderInfo(); } catch (e) { fail(e); }
};

// ---------- audio and subtitle menus ----------
function item(label, detail, active, onclick, disabled) {
  const b = document.createElement('button');
  const name = document.createElement('span'), extra = document.createElement('small');
  name.textContent = label; extra.textContent = detail || '';
  b.append(name, extra);
  b.className = active ? 'active' : ''; b.onclick = onclick; b.disabled = !!disabled;
  return b;
}
function renderAudio() {
  const list = mse ? media.audios : [];
  $('audioList').replaceChildren(...(list.length
    ? list.map((a, i) => item(a.name || langName(a.lang), `${a.name ? langName(a.lang) + ' · ' : ''}${(a.codec || '?').toUpperCase()}`, i === audioIndex, () => chooseAudio(i)))
    : [item('صدای اصلی فایل', '', true, null)]));
}
subs.onchange = () => {
  $('subList').replaceChildren(
    item('خاموش', '', !subs.active, () => subs.select(null)),
    ...subs.tracks.map(t => item(t.name || langName(t.lang),
      t.external ? 'فایل خارجی' : t.kind === 'image' ? 'تصویری، پشتیبانی نمی‌شود' : `${t.name ? langName(t.lang) + ' · ' : ''}${t.kind === 'ass' ? 'ASS' : 'SRT'}`,
      t === subs.active, () => subs.select(t.id), t.kind === 'image')));
};
subs.onchange(); renderAudio();
$('subFile').onchange = e => {
  const f = e.target.files[0];
  if (f) subs.addFile(f).then(() => toast('زیرنویس اضافه شد'));
  e.target.value = '';
};
let delay = 0;
document.querySelectorAll('[data-delay]').forEach(b => b.onclick = () => {
  delay = Math.round((subs.delay + +b.dataset.delay) * 10) / 10;
  subs.setDelay(delay);
  $('delay').textContent = (delay > 0 ? '+' : '') + delay.toFixed(1) + 's';
});
// subtitle look is remembered per device
const looks = { subSize: ['--sub-size', ''], subPos: ['--sub-pos', '%'], subColor: ['--sub-color', ''], subBg: ['--sub-bg', ''] };
for (const [id, [prop, unit]] of Object.entries(looks)) {
  queueMicrotask(() => $(id).dispatchEvent(new Event('input', { bubbles: true })));
  const set = () => $('player').style.setProperty(prop, $(id).value + unit);
  try { $(id).value = localStorage.getItem(id) ?? $(id).value; } catch {}
  $(id).oninput = () => { set(); try { localStorage.setItem(id, $(id).value); } catch {} };
  set();
}
const sheet = open => { $('sheet').hidden = !open; poke(); };
document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-tab]').forEach(o => {
    o.classList.toggle('active', o === b); $(o.dataset.tab).hidden = o !== b;
  });
});
$('gear').onclick = () => sheet($('sheet').hidden);
$('closeSheet').onclick = () => sheet(false);

// ---------- controls ----------
$('play').onclick = toggle;
$('back').onclick = () => skip(-10);
$('fwd').onclick = () => skip(10);
let dragging = false;
// the filled part of a slider is painted from CSS variables
const fill = el => el.style.setProperty('--p', 100 * (el.value - (el.min || 0)) / ((el.max || 100) - (el.min || 0) || 1) + '%');
document.addEventListener('input', e => { if (e.target.type === 'range') fill(e.target); });
$('seek').oninput = () => { dragging = true; poke(); };
$('seek').onchange = e => { dragging = false; act(state.paused, +e.target.value); };
$('unlock').onclick = () => apply(true);

// show controls, then hide them again while the video is running
let hideTimer;
function poke() {
  $('player').classList.add('show');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!state.paused && $('sheet').hidden && !dragging) $('player').classList.remove('show');
  }, 3000);
}
let lastTap = 0;
v.addEventListener('pointerup', e => {
  if (!$('sheet').hidden) return sheet(false);
  if (e.pointerType === 'mouse') { toggle(); return poke(); }
  // touch: double tap on a side skips 10s, single tap shows or hides the controls
  const x = e.offsetX / v.clientWidth, now = Date.now();
  if (now - lastTap < 300 && (x < 0.35 || x > 0.65)) {
    skip(x < 0.5 ? -10 : 10); poke();
  } else if ($('player').classList.contains('show') && !state.paused) $('player').classList.remove('show');
  else poke();
  lastTap = now;
});
$('stage').addEventListener('pointermove', e => { if (e.pointerType === 'mouse') poke(); });
$('stage').addEventListener('pointerdown', e => { if (e.target !== v) poke(); });

// volume is local only: nothing here is ever sent
v.volume = 0.5;
if (v.volume !== 0.5) $('vol').hidden = true; // iOS: only the hardware buttons set volume
else v.volume = 1;
$('vol').oninput = e => { v.volume = +e.target.value; v.muted = false; };
$('mute').onclick = () => v.muted = !v.muted;
v.onvolumechange = () => icon($('mute'), v.muted || !v.volume ? 'volume-mute' : 'volume-up');

const isFull = () => document.fullscreenElement || $('player').classList.contains('fake-full');
function fullIcon() { icon($('full'), isFull() ? 'fullscreen-exit' : 'fullscreen'); subs.repaint(); }
async function toggleFull() {
  const p = $('player');
  if (document.fullscreenElement) await document.exitFullscreen();
  else if (p.classList.contains('fake-full')) { p.classList.remove('fake-full'); document.body.classList.remove('locked'); }
  else if (p.requestFullscreen) {
    await p.requestFullscreen();
    screen.orientation?.lock?.('landscape').catch(() => {});
  } else { p.classList.add('fake-full'); document.body.classList.add('locked'); } // iPhone
  fullIcon();
}
$('full').onclick = toggleFull;
document.addEventListener('fullscreenchange', fullIcon);
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || (e.target.tagName === 'BUTTON' && e.code === 'Space')) return;
  if (e.code === 'Space') { e.preventDefault(); toggle(); }
  if (e.code === 'ArrowRight') skip(10);
  if (e.code === 'ArrowLeft') skip(-10);
  if (e.code === 'KeyF') toggleFull();
  if (e.code === 'KeyM') v.muted = !v.muted;
  if (e.code === 'KeyC') sheet($('sheet').hidden);
  if (e.code === 'Escape') sheet(false);
  poke();
});

const fmt = s => { s = Math.floor(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
let wasPaused = true;
setInterval(() => {
  if (!dragging) $('seek').value = v.currentTime;
  $('time').textContent = fmt(v.currentTime) + ' / ' + fmt(v.duration);
  let end = 0;
  for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) end = Math.max(end, v.buffered.end(i));
  $('seek').style.setProperty('--b', 100 * end / (v.duration || 1) + '%');
  fill($('seek')); fill($('vol'));
  const paused = state.paused || v.ended;
  icon($('play'), paused ? 'play-fill' : 'pause-fill');
  if (paused !== wasPaused) { wasPaused = paused; poke(); }
}, 250);
addEventListener('pagehide', () => net?.close());
// heartbeat: host keeps the guest from drifting
setInterval(() => {
  // somebody silent for a long time has gone away without saying so
  for (const [id, p] of peers) if ((isHost || id === hostId) && Date.now() - p.lastSeen > 25000) dropPeer(id);
  send({ type: 'ping', s: performance.now() });
  if (isHost && ready) {
    if (!state.paused && !state.hold && !v.paused && !v.seeking && v.readyState >= 3) state = { ...state, t: v.currentTime, at: performance.now() };
    send(snapshot('beat'));
  }
}, 2000);

// ---- chat ----
let unread = 0, popTimer = 0;
const hhmm = () => new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
function badges() {
  document.querySelectorAll('.badge').forEach(b => { b.hidden = !unread; b.textContent = unread > 9 ? '9+' : unread; });
}
function chatAdd(name, text, mine, leader) {
  const log = $('chatLog'), near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  $('chatEmpty')?.remove();
  const d = document.createElement('div'); d.className = 'msg' + (mine ? ' mine' : '');
  const h = document.createElement('div'); h.className = 'who';
  const n = document.createElement('b'); n.dir = 'auto'; n.textContent = name;
  if (leader) n.classList.add('lead');
  const t = document.createElement('time'); t.textContent = hhmm();
  h.append(n, t);
  const s = document.createElement('p'); s.dir = 'auto'; s.textContent = text; // dir=auto: Persian and English lines each align the right way
  d.append(h, s); log.append(d);
  while (log.children.length > 200) log.firstChild.remove();
  if (near || mine) log.scrollTop = log.scrollHeight;
  if (mine) return;
  if ($('chat').hidden) {
    unread++; badges();
    if (isFull()) { // chat closed in full screen: show the message briefly, like a live-stream chat
      const pop = $('chatPop'); pop.textContent = name + ': ' + text; pop.hidden = false;
      clearTimeout(popTimer); popTimer = setTimeout(() => pop.hidden = true, 4500);
    }
  }
}
function chatToggle(on) {
  $('chat').hidden = !on;
  $('player').classList.toggle('chat-open', on);
  if (on) {
    unread = 0; badges(); $('chatPop').hidden = true;
    $('chatLog').scrollTop = 1e9;
    if (!matchMedia('(pointer:coarse)').matches) $('chatText').focus();
  }
  subs.repaint?.();
}
$('chatBtn').onclick = $('chatFs').onclick = () => chatToggle($('chat').hidden);
$('chatClose').onclick = () => chatToggle(false);
document.addEventListener('keydown', e => { if (e.code === 'KeyT' && !/INPUT|TEXTAREA/.test(e.target.tagName) && !e.ctrlKey && !e.metaKey) { e.preventDefault(); chatToggle($('chat').hidden); } });
try { $('chatName').value = localStorage.getItem('chatName') || ''; } catch {}
$('chatName').onchange = () => { try { localStorage.setItem('chatName', $('chatName').value.trim()); } catch {} };
$('chatForm').onsubmit = e => {
  e.preventDefault();
  const t = $('chatText').value.trim();
  if (!t) return;
  if (!net) return chatAdd('سیستم', 'برای چت باید در یک اتاق باشی.', false);
  const n = $('chatName').value.trim() || (isHost ? 'لیدر' : 'مهمان');
  $('chatText').value = '';
  chatAdd('من', t, true);
  send({ type: 'chat', n, t, l: isHost ? 1 : 0 });
  $('chatText').focus();
};
