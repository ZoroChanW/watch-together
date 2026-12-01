// Reads embedded subtitle tracks and font attachments out of a Matroska file
// without loading the whole file into memory.
import { unzlibSync } from 'fflate';

const reader = new FileReaderSync();
let file, buf = new Uint8Array(0), bufStart = 0;
const WINDOW = 8 << 20;
function bytes(pos, len) {
  if (pos < bufStart || pos + len > bufStart + buf.length) {
    bufStart = pos;
    buf = new Uint8Array(reader.readAsArrayBuffer(file.slice(pos, pos + Math.max(len, WINDOW))));
  }
  return buf.subarray(pos - bufStart, pos - bufStart + len);
}
function vint(b, i, keepMarker) {
  const first = b[i];
  let len = 1, mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  let value = keepMarker ? first : first & (mask - 1), unknown = !keepMarker && value === mask - 1;
  for (let k = 1; k < len; k++) { value = value * 256 + b[i + k]; if (b[i + k] !== 255) unknown = false; }
  return { value: unknown ? -1 : value, len };
}
function header(pos) {
  const b = bytes(pos, Math.min(12, file.size - pos));
  const id = vint(b, 0, true), size = vint(b, id.len);
  return { id: id.value, size: size.value, data: pos + id.len + size.len };
}
function* children(b) {
  for (let i = 0; i < b.length;) {
    const id = vint(b, i, true), size = vint(b, i + id.len);
    const start = i + id.len + size.len;
    if (size.value < 0) return;
    yield [id.value, b.subarray(start, start + size.value)];
    i = start + size.value;
  }
}
const uint = b => b.reduce((n, x) => n * 256 + x, 0);
const text = b => new TextDecoder().decode(b).replace(/\0+$/, '');

const ID = { segment: 0x18538067, info: 0x1549a966, scale: 0x2ad7b1, tracks: 0x1654ae6b, entry: 0xae,
  cluster: 0x1f43b675, time: 0xe7, group: 0xa0, block: 0xa1, simple: 0xa3, duration: 0x9b,
  attachments: 0x1941a469, attached: 0x61a7 };

onmessage = e => {
  try { scan(e.data); } catch (err) { postMessage({ type: 'error', message: String(err) }); }
};

function scan(f) {
  file = f;
  const tracks = new Map();
  let scale = 1e6, clusterTime = 0, pos = 0, fresh = [], last = Date.now();
  const flush = (done) => {
    postMessage({ type: 'cues', cues: fresh, progress: done ? 1 : pos / file.size, done });
    fresh = []; last = Date.now();
  };
  const first = header(0);
  if (first.id !== 0x1a45dfa3) return postMessage({ type: 'cues', cues: [], done: true, progress: 1 });
  pos = first.data + first.size;

  function addBlock(start, size, duration) {
    const head = bytes(start, Math.min(size, 11));
    const n = vint(head, 0);
    const track = tracks.get(n.value);
    if (!track) return;
    const rel = (head[n.len] << 24 >> 16) | head[n.len + 1];
    let data = bytes(start + n.len + 3, size - n.len - 3);
    if (track.prefix) { const joined = new Uint8Array(track.prefix.length + data.length); joined.set(track.prefix); joined.set(data, track.prefix.length); data = joined; }
    else if (track.zlib) data = unzlibSync(data);
    const t = (clusterTime + rel) * scale / 1e9;
    fresh.push({ track: n.value, start: t, end: duration == null ? t + 4 : t + duration * scale / 1e9, text: text(data) });
  }

  while (pos < file.size - 2) {
    const h = header(pos);
    // master elements we walk into (this also copes with unknown sizes)
    if (h.id === ID.segment || h.id === ID.cluster) { pos = h.data; continue; }
    if (h.size < 0) break;
    const end = h.data + h.size;
    if (h.id === ID.info) {
      for (const [id, d] of children(bytes(h.data, h.size))) if (id === ID.scale) scale = uint(d);
    } else if (h.id === ID.tracks) {
      const list = [];
      for (const [id, d] of children(bytes(h.data, h.size).slice())) {
        if (id !== ID.entry) continue;
        const t = { lang: 'eng', name: '', isDefault: true, header: '' };
        let type;
        for (const [k, x] of children(d)) {
          if (k === 0xd7) t.number = uint(x);
          if (k === 0x83) type = uint(x);
          if (k === 0x86) t.codec = text(x);
          if (k === 0x22b59c) t.lang = text(x);
          if (k === 0x22b59d) t.bcp = text(x);
          if (k === 0x536e) t.name = text(x);
          if (k === 0x88) t.isDefault = !!uint(x);
          if (k === 0x55aa) t.forced = !!uint(x);
          if (k === 0x63a2) t.private = x;
          if (k === 0x6d80) for (const [, enc] of children(x)) for (const [c, comp] of children(enc)) if (c === 0x5034) {
            let algo = 0, settings = null;
            for (const [p, val] of children(comp)) { if (p === 0x4254) algo = uint(val); if (p === 0x4255) settings = val.slice(); }
            if (algo === 0) t.zlib = true; else if (algo === 3) t.prefix = settings;
          }
        }
        if (type !== 0x11) continue;
        let priv = t.private;
        if (priv && t.zlib) priv = unzlibSync(priv);
        if (priv) t.header = text(priv);
        t.kind = /S_TEXT\/(ASS|SSA)|^S_(ASS|SSA)$/.test(t.codec) ? 'ass' : /S_TEXT\/(UTF8|WEBVTT|ASCII)/.test(t.codec) ? 'text' : 'image';
        delete t.private;
        if (t.kind !== 'image') tracks.set(t.number, t);
        list.push(t);
      }
      postMessage({ type: 'tracks', tracks: list });
      if (!tracks.size) break; // no readable subtitles: nothing to wait for
    } else if (h.id === ID.time) {
      clusterTime = uint(bytes(h.data, h.size));
    } else if (h.id === ID.simple && tracks.size) {
      addBlock(h.data, h.size, null);
    } else if (h.id === ID.group && tracks.size) {
      let p = h.data, block, duration = null;
      while (p < end) {
        const c = header(p);
        if (c.id === ID.block) block = c;
        if (c.id === ID.duration) duration = uint(bytes(c.data, c.size));
        p = c.data + c.size;
      }
      if (block) addBlock(block.data, block.size, duration);
    } else if (h.id === ID.attachments) {
      const fonts = [];
      for (const [id, d] of children(bytes(h.data, h.size).slice())) {
        if (id !== ID.attached) continue;
        let name = '', data;
        for (const [k, x] of children(d)) { if (k === 0x466e) name = text(x); if (k === 0x465c) data = x; }
        if (data && /\.(ttf|otf|ttc|woff2?)$/i.test(name)) fonts.push(data.slice());
      }
      postMessage({ type: 'fonts', fonts });
    }
    pos = end;
    if (Date.now() - last > 1500) flush(false);
  }
  flush(true);
}
