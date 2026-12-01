// Matroska pieces shared by the local-file scanner and the streaming scanner
import { unzlibSync } from 'fflate';

export function vint(b, i, keepMarker) {
  const first = b[i];
  let len = 1, mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  let value = keepMarker ? first : first & (mask - 1), unknown = !keepMarker && value === mask - 1;
  for (let k = 1; k < len; k++) { value = value * 256 + b[i + k]; if (b[i + k] !== 255) unknown = false; }
  return { value: unknown ? -1 : value, len };
}
export function* children(b) {
  for (let i = 0; i < b.length;) {
    const id = vint(b, i, true), size = vint(b, i + id.len);
    const start = i + id.len + size.len;
    if (size.value < 0) return;
    yield [id.value, b.subarray(start, start + size.value)];
    i = start + size.value;
  }
}
export const uint = b => b.reduce((n, x) => n * 256 + x, 0);
export const text = b => new TextDecoder().decode(b).replace(/\0+$/, '');

export const ID = { ebml: 0x1a45dfa3, segment: 0x18538067, info: 0x1549a966, scale: 0x2ad7b1, tracks: 0x1654ae6b, entry: 0xae,
  cluster: 0x1f43b675, time: 0xe7, group: 0xa0, block: 0xa1, simple: 0xa3, duration: 0x9b,
  attachments: 0x1941a469, attached: 0x61a7 };

export const parseScale = (b, fallback) => { for (const [id, d] of children(b)) if (id === ID.scale) return uint(d); return fallback; };

// returns all subtitle tracks; readable ones are also put into `map` by track number
export function parseTracks(b, map) {
  const list = [];
  for (const [id, d] of children(b)) {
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
    if (t.kind !== 'image') map.set(t.number, t);
    list.push(t);
  }
  return list;
}

// block = the payload of a (Simple)Block element
export function parseBlock(block, map, clusterTime, scale, duration) {
  const n = vint(block, 0);
  const track = map.get(n.value);
  if (!track) return null;
  const rel = (block[n.len] << 24 >> 16) | block[n.len + 1];
  let data = block.subarray(n.len + 3);
  if (track.prefix) { const joined = new Uint8Array(track.prefix.length + data.length); joined.set(track.prefix); joined.set(data, track.prefix.length); data = joined; }
  else if (track.zlib) data = unzlibSync(data);
  const t = (clusterTime + rel) * scale / 1e9;
  return { track: n.value, start: t, end: duration == null ? t + 4 : t + duration * scale / 1e9, text: text(data) };
}

export function parseFonts(b) {
  const fonts = [];
  for (const [id, d] of children(b)) {
    if (id !== ID.attached) continue;
    let name = '', data;
    for (const [k, x] of children(d)) { if (k === 0x466e) name = text(x); if (k === 0x465c) data = x; }
    if (data && /\.(ttf|otf|ttc|woff2?)$/i.test(name)) fonts.push(data.slice());
  }
  return fonts;
}
