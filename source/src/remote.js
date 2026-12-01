// Direct links: one block cache feeds both the player and the subtitle reader,
// so embedded subtitles don't cost a second download.
import { vint, uint, ID, parseScale, parseTracks, parseBlock, parseFonts } from './mkv-common.js';

const BLOCK = 1 << 20, KEEP = 48, AHEAD = 3;

export class RemoteFile {
  constructor(url) {
    this.url = url; this.size = 0;
    this.blocks = new Map(); this.pending = new Map();
    this.abort = new AbortController();
    this.onblock = () => {};
  }
  // fails if the server forbids reading from other sites (CORS) or ignores ranges
  async open() {
    const res = await fetch(this.url, { headers: { Range: 'bytes=0-0' }, signal: this.abort.signal });
    if (res.status !== 206) { res.body?.cancel(); throw new Error('server does not support range requests'); }
    this.size = +(res.headers.get('content-range')?.split('/')[1] || 0);
    await res.arrayBuffer();
    if (!this.size) {
      const head = await fetch(this.url, { method: 'HEAD', signal: this.abort.signal });
      this.size = +head.headers.get('content-length');
    }
    if (!this.size) throw new Error('unknown file size');
  }
  block(i) {
    if (this.blocks.has(i)) {
      const b = this.blocks.get(i);
      this.blocks.delete(i); this.blocks.set(i, b); // keep recently used last
      return Promise.resolve(b);
    }
    if (!this.pending.has(i)) this.pending.set(i, this.download(i).finally(() => this.pending.delete(i)));
    return this.pending.get(i);
  }
  async download(i) {
    const range = `bytes=${i * BLOCK}-${Math.min(this.size, (i + 1) * BLOCK) - 1}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(this.url, { headers: { Range: range }, signal: this.abort.signal });
        if (res.status !== 206) throw new Error('HTTP ' + res.status);
        const data = new Uint8Array(await res.arrayBuffer());
        this.blocks.set(i, data);
        if (this.blocks.size > KEEP) this.blocks.delete(this.blocks.keys().next().value);
        this.onblock(i);
        return data;
      } catch (e) {
        if (this.abort.signal.aborted || attempt >= 4) throw e;
        await new Promise(r => setTimeout(r, attempt * 1000));
      }
    }
  }
  async read(start, end) {
    const out = new Uint8Array(end - start), first = Math.floor(start / BLOCK), last = Math.floor((end - 1) / BLOCK);
    for (let k = 1; k <= AHEAD; k++) if ((last + k) * BLOCK < this.size) this.block(last + k).catch(() => {});
    for (let i = first; i <= last; i++) {
      const b = await this.block(i), base = i * BLOCK;
      const from = Math.max(start, base), to = Math.min(end, base + b.length);
      out.set(b.subarray(from - base, to - base), from - start);
    }
    return out;
  }
  close() { this.abort.abort(); this.blocks.clear(); }
}

const CLUSTER = [0x1f, 0x43, 0xb6, 0x75];
const findCluster = b => {
  for (let i = b.indexOf(0x1f); i >= 0 && i <= b.length - 4; i = b.indexOf(0x1f, i + 1))
    if (CLUSTER.every((x, k) => b[i + k] === x)) return i;
  return -1;
};
const join = (a, b) => { const c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };
// elements that may legitimately follow each other once we are inside the clusters
const KNOWN = new Set([ID.time, ID.group, ID.simple, 0xa7, 0xab, 0xbf, 0xec, 0x5854, 0x1c53bb6b, 0x1254c367, 0x1043a770, 0x114d9b74, ID.attachments, ID.tracks, ID.info]);

export class RemoteSubtitles {
  constructor(file, { onTracks, onFonts, onCues }) {
    Object.assign(this, { file, onTracks, onFonts, onCues });
    this.map = new Map(); this.scale = 1e6; this.runs = []; this.seen = new Set(); this.done = new Set();
  }
  // tracks and fonts sit before the first cluster
  async readHeader() {
    let pos = 0;
    while (pos < this.file.size - 12) {
      const h = await this.file.read(pos, pos + 12);
      const id = vint(h, 0, true), size = vint(h, id.len), data = pos + id.len + size.len;
      if (id.value === ID.segment) { pos = data; continue; }
      if (id.value === ID.cluster || size.value < 0) break;
      const body = () => this.file.read(data, data + size.value);
      if (id.value === ID.info) this.scale = parseScale(await body(), this.scale);
      if (id.value === ID.tracks) this.onTracks(parseTracks(await body(), this.map));
      if (id.value === ID.attachments && this.map.size) this.onFonts(parseFonts(await body()));
      pos = data + size.value;
    }
    if (!this.map.size) return;
    this.file.onblock = i => this.pull(i);
    for (const i of [...this.file.blocks.keys()].sort((a, b) => a - b)) this.pull(i);
  }
  // each "run" parses consecutive blocks; a seek starts a new run
  pull(i) {
    if (this.done.has(i) && this.runs.some(r => r.next > i)) return;
    let run = this.runs.find(r => r.next === i);
    if (!run) {
      if (this.file.blocks.has(i - 1) && !this.done.has(i - 1)) return; // will be reached in order
      run = { next: i, rest: new Uint8Array(0), skip: 0, synced: false, time: 0 };
      this.runs.push(run);
      if (this.runs.length > 8) this.runs.shift();
    }
    const cues = [];
    while (this.file.blocks.has(run.next)) {
      this.done.add(run.next);
      try { this.parse(run, this.file.blocks.get(run.next), cues); }
      catch (e) { console.warn(e); run.synced = false; run.rest = new Uint8Array(0); run.skip = 0; }
      run.next++;
    }
    if (cues.length) this.onCues(cues);
  }
  parse(run, chunk, cues) {
    if (run.skip >= chunk.length) { run.skip -= chunk.length; return; }
    let b = join(run.rest, chunk.subarray(run.skip)), p = 0;
    run.skip = 0;
    for (;;) {
      if (!run.synced) {
        const at = findCluster(b.subarray(p));
        if (at < 0) { p = Math.max(p, b.length - 3); break; }
        p += at; run.synced = true;
      }
      if (b.length - p < 12) break;
      const id = vint(b, p, true), size = vint(b, p + id.len), head = id.len + size.len;
      if (id.value === ID.cluster || id.value === ID.segment) { p += head; continue; }
      if (!KNOWN.has(id.value) || size.value < 0 || size.value > 5e7) { run.synced = false; p++; continue; }
      const end = p + head + size.value;
      let wanted = id.value === ID.time || (id.value === ID.simple && this.map.has(vint(b, p + head).value));
      if (id.value === ID.group) {
        // peek at the block inside to see whether it belongs to a subtitle track
        const inner = vint(b, p + head, true), len = vint(b, p + head + inner.len);
        wanted = inner.value !== ID.block || this.map.has(vint(b, p + head + inner.len + len.len).value);
      }
      if (!wanted) {
        if (end > b.length) { run.skip = end - b.length; p = b.length; break; }
        p = end; continue;
      }
      if (end > b.length) break;
      const body = b.subarray(p + head, end);
      if (id.value === ID.time) run.time = uint(body);
      else if (id.value === ID.simple) this.add(cues, parseBlock(body, this.map, run.time, this.scale, null));
      else {
        let block, duration = null, q = 0;
        while (q < body.length) {
          const cid = vint(body, q, true), cs = vint(body, q + cid.len), at = q + cid.len + cs.len;
          if (cid.value === ID.block) block = body.subarray(at, at + cs.value);
          if (cid.value === ID.duration) duration = uint(body.subarray(at, at + cs.value));
          q = at + cs.value;
        }
        if (block) this.add(cues, parseBlock(block, this.map, run.time, this.scale, duration));
      }
      p = end;
    }
    run.rest = b.slice(p);
  }
  add(cues, cue) {
    if (!cue) return;
    const key = cue.track + '|' + cue.start + '|' + cue.text;
    if (!this.seen.has(key)) { this.seen.add(key); cues.push(cue); }
  }
}
