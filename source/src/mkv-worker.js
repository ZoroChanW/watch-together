// Reads embedded subtitle tracks and font attachments out of a Matroska file
// without loading the whole file into memory.
import { vint, uint, ID, parseScale, parseTracks, parseBlock, parseFonts } from './mkv-common.js';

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
function header(pos) {
  const b = bytes(pos, Math.min(12, file.size - pos));
  const id = vint(b, 0, true), size = vint(b, id.len);
  return { id: id.value, size: size.value, data: pos + id.len + size.len };
}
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
    if (!tracks.has(vint(bytes(start, Math.min(size, 11)), 0).value)) return;
    fresh.push(parseBlock(bytes(start, size), tracks, clusterTime, scale, duration));
  }

  while (pos < file.size - 2) {
    const h = header(pos);
    // master elements we walk into (this also copes with unknown sizes)
    if (h.id === ID.segment || h.id === ID.cluster) { pos = h.data; continue; }
    if (h.size < 0) break;
    const end = h.data + h.size;
    if (h.id === ID.info) {
      scale = parseScale(bytes(h.data, h.size), scale);
    } else if (h.id === ID.tracks) {
      postMessage({ type: 'tracks', tracks: parseTracks(bytes(h.data, h.size).slice(), tracks) });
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
      postMessage({ type: 'fonts', fonts: parseFonts(bytes(h.data, h.size).slice()) });
    }
    pos = end;
    if (Date.now() - last > 1500) flush(false);
  }
  flush(true);
}
