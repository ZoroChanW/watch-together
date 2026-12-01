// Subtitle handling: plain text subs are drawn in our own overlay (restylable),
// ASS/SSA goes through libass (JASSUB) so anime styling survives.
import JASSUB from 'jassub';

const asset = p => new URL('./' + p, document.baseURI).href;
const LANGS = { jpn: 'ja', eng: 'en', per: 'fa', fas: 'fa', ara: 'ar', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr', spa: 'es', ita: 'it', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', tur: 'tr', por: 'pt' };
export function langName(code) {
  if (!code || code === 'und') return 'نامشخص';
  try { return new Intl.DisplayNames(['fa'], { type: 'language' }).of(LANGS[code] || code); } catch { return code; }
}

export function decodeText(buffer) {
  const b = new Uint8Array(buffer);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch { return new TextDecoder('windows-1256').decode(b); } // old Persian/Arabic SRT files
}

export function parseSrt(src) {
  const cues = [];
  const time = s => s.trim().split(/\s+/)[0].replace(',', '.').split(':').reduce((n, x) => n * 60 + parseFloat(x), 0);
  for (const block of src.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    cues.push({ start: time(a), end: time(z), text: lines.slice(i + 1).join('\n') });
  }
  return cues;
}
const clean = s => s.replace(/<[^>]*>|\{\\[^}]*\}/g, '').trim();

const stamp = s => {
  const cs = Math.round(s * 100);
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
// Matroska stores ASS events as "ReadOrder,Layer,Style,...,Text" with times outside
function buildAss(track) {
  let head = track.header.trim();
  if (!/\[Events\]/i.test(head)) head += '\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text';
  const lines = track.cues.map(c => {
    const p = c.text.split(',');
    return { order: +p[0], line: `Dialogue: ${p[1]},${stamp(c.start)},${stamp(c.end)},${p.slice(2).join(',')}` };
  }).sort((a, b) => a.order - b.order);
  return head + '\n' + lines.map(l => l.line).join('\n') + '\n';
}

export class Subtitles {
  constructor(video, overlay) {
    this.video = video; this.overlay = overlay;
    this.tracks = []; this.active = null; this.fonts = []; this.delay = 0; this.shown = '';
    this.onchange = () => {};
    this.live = false; // true: show cues while the file is still being read
    const tick = () => { this.draw(); requestAnimationFrame(tick); };
    tick();
  }
  reset() { this.live = false; this.select(null); this.worker?.terminate(); this.tracks = []; this.fonts = []; this.onchange(); }
  loadEmbedded(file, onProgress) {
    const w = this.worker = new Worker(asset('mkv-worker.js'));
    w.onmessage = ({ data }) => {
      if (data.type === 'tracks') {
        this.addTracks(data.tracks);
      } else if (data.type === 'fonts') {
        this.addFonts(data.fonts);
      } else if (data.type === 'cues') {
        for (const c of data.cues) this.tracks.find(t => t.number === c.track)?.cues.push(c);
        if (data.done) this.prepare().finally(() => w === this.worker && onProgress(1, true));
        else {
          if (this.live && data.cues.some(c => c.track === this.active?.number)) this.refresh();
          onProgress(data.progress, false);
        }
      } else if (data.type === 'error') { console.error(data.message); onProgress(1, true); }
    };
    w.onerror = () => onProgress(1, true);
    w.postMessage(file);
  }
  // resolves once the selected subtitle can actually be drawn
  prepare() {
    return Promise.race([this.refresh(), new Promise(r => setTimeout(r, 15000))]).catch(console.error);
  }
  addTracks(list) {
    for (const t of list) this.tracks.push({ ...t, id: 'mkv' + t.number, cues: [], lang: t.bcp || t.lang });
    this.onchange();
    // prefer Persian, then whatever the file marks as default
    const usable = this.tracks.filter(t => t.kind !== 'image');
    const pick = usable.find(t => /^(fa|per|fas)/.test(t.lang)) || usable.find(t => t.isDefault) || usable[0];
    if (pick && !this.active) this.select(pick.id);
  }
  addFonts(fonts) {
    this.fonts.push(...fonts);
    if (this.active?.kind === 'ass') this.mountAss();
  }
  // cues arriving while a link is streaming
  addCues(cues) {
    for (const c of cues) this.tracks.find(t => t.number === c.track)?.cues.push(c);
    if (this.active?.kind !== 'ass' || this.timer || !cues.some(c => c.track === this.active.number)) return;
    this.timer = setTimeout(() => { this.timer = 0; this.refresh(); }, 500);
  }
  // subtitle text that came from somewhere else (e.g. a server-side extractor)
  addText(name, src, kind) {
    const t = { id: 'srv' + this.tracks.length + Date.now(), name, lang: '', kind, external: true,
      content: kind === 'ass' ? src : null, cues: kind === 'text' ? parseSrt(src) : [] };
    this.tracks.push(t);
    if (!this.active) this.select(t.id);
    this.onchange();
  }
  async addFile(file) {
    const src = decodeText(await file.arrayBuffer());
    const kind = /\.(ass|ssa)$/i.test(file.name) ? 'ass' : 'text';
    const t = { id: 'ext' + Date.now(), name: file.name, lang: '', kind, external: true,
      content: kind === 'ass' ? src : null, cues: kind === 'text' ? parseSrt(src) : [] };
    this.tracks.push(t);
    this.select(t.id);
    this.onchange();
  }
  select(id) {
    this.active = this.tracks.find(t => t.id === id) || null;
    this.ass?.destroy(); this.ass = null;
    this.shown = ''; this.overlay.replaceChildren();
    if (this.active?.kind === 'ass') this.mountAss();
    this.onchange();
  }
  content() { return this.active.content || buildAss(this.active); }
  mountAss() {
    this.ass?.destroy();
    this.ass = new JASSUB({
      video: this.video, subContent: this.content(), timeOffset: -this.delay,
      workerUrl: asset('jassub-worker.js'), wasmUrl: asset('jassub/jassub-worker.wasm'),
      modernWasmUrl: asset('jassub/jassub-worker-modern.wasm'), wasmWorkerUrl: asset('jassub/jassub-worker.js'),
      modernWasmWorkerUrl: asset('jassub/jassub-worker-modern.js'),
      fonts: this.fonts.map(f => f.slice()),
      availableFonts: { vazirmatn: asset('fonts/Vazirmatn-Regular.woff2'), 'liberation sans': asset('jassub/default.woff2') },
      defaultFont: 'vazirmatn', queryFonts: false
    });
    this.ass.ready.then(() => this.repaint()).catch(console.error);
  }
  async refresh() {
    if (this.active?.kind !== 'ass' || !this.ass) return;
    const ass = this.ass;
    await ass.ready;
    if (ass !== this.ass) return;
    await ass.renderer.setTrack(this.content());
    this.repaint();
  }
  repaint() { if (this.ass?._lastDemandTime) this.ass.resize(true).catch(() => {}); }
  setDelay(d) { this.delay = d; if (this.ass) { this.ass.timeOffset = -d; this.repaint(); } }
  draw() {
    const a = this.active;
    let text = '';
    if (a?.kind === 'text') {
      const t = this.video.currentTime - this.delay;
      text = a.cues.filter(c => t >= c.start && t < c.end).map(c => clean(c.text)).join('\n');
    }
    if (text === this.shown) return;
    this.shown = text;
    this.overlay.replaceChildren(...(text ? text.split('\n') : []).map(line => {
      const p = document.createElement('p'), s = document.createElement('span');
      s.textContent = line; s.dir = 'auto'; p.append(s);
      return p;
    }));
  }
}
