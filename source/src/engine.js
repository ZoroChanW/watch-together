// Plays containers the browser can't handle itself (MKV, multiple audio tracks):
// remux the chosen tracks into fragmented MP4 on the fly and feed Media Source.
import { Input, ALL_FORMATS, BlobSource, CustomSource, EncodedPacketSink, AudioSampleSink, AudioSampleSource,
  Output, Mp4OutputFormat, StreamTarget, EncodedVideoPacketSource, EncodedAudioPacketSource,
  canEncodeAudio } from 'mediabunny';
import { registerAc3Decoder } from '@mediabunny/ac3';
registerAc3Decoder();

const MS = () => window.ManagedMediaSource || window.MediaSource;
const AHEAD = 25, BEHIND = 15;

// source: a File, or a RemoteFile for direct links
export async function openMedia(source) {
  const input = new Input({ formats: ALL_FORMATS, source: source instanceof Blob ? new BlobSource(source)
    : new CustomSource({ getSize: () => source.size, read: (a, b) => source.read(a, b), prefetchProfile: 'network' }) });
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error('ویدیویی داخل فایل پیدا نشد.');
  const audios = [];
  for (const t of await input.getAudioTracks()) {
    audios.push({ track: t, lang: await t.getLanguageCode(), name: await t.getName(),
      codec: await t.getCodec(), isDefault: (await t.getDisposition()).default });
  }
  return { input, video, audios, duration: await input.getDurationFromMetadata() || await input.computeDuration() };
}


// how to deliver an audio track: copy it as is, or transcode, or give up
async function planAudio(a, compat) {
  if (!a || !a.codec) return null;
  const config = await a.track.getDecoderConfig();
  const str = await a.track.getCodecParameterString();
  // HE-AAC (and "compatible mode") is re-encoded: copying it often stutters in MSE
  const heAac = a.codec === 'aac' && (/40\.(5|29)$/.test(str) || config?.sampleRate <= 24000);
  if (!compat && !heAac && config && str && MS().isTypeSupported(`audio/mp4; codecs="${str}"`)) return { copy: true, config, str };
  if (!(await a.track.canDecode())) return null;
  for (const [codec, s] of [['aac', 'mp4a.40.2'], ['opus', 'opus']]) {
    if (MS().isTypeSupported(`audio/mp4; codecs="${s}"`) &&
        await canEncodeAudio(codec, { numberOfChannels: 2, sampleRate: 48000, bitrate: 192000 }))
      return { copy: false, codec, str: s };
  }
  return null;
}

// exact length of one compressed audio frame, measured from the first packets
async function frameDuration(track, config) {
  const sink = new EncodedPacketSink(track);
  let first = await sink.getFirstPacket(), p = first, n = 0;
  while (p && n < 100) { const q = await sink.getNextPacket(p); if (!q) break; p = q; n++; }
  if (n < 20 || !config?.sampleRate) return null;
  const samples = (p.timestamp - first.timestamp) / n * config.sampleRate;
  const known = [960, 1024, 1152, 1536, 1920, 2048, 4096].find(k => Math.abs(k - samples) / k < 0.004);
  return known ? known / config.sampleRate : null;
}

export class MsePlayer {
  constructor(el, media, onError) {
    this.el = el; this.media = media; this.onError = onError;
    this.job = 0; this.audio = 0; this.start = 0;
    this.onSeeking = () => { if (!this.isBuffered(el.currentTime)) this.restart(el.currentTime); };
  }
  async load(audioIndex, at = 0) {
    if (!MS()) throw new Error('این مرورگر از پخش MKV پشتیبانی نمی‌کند. مرورگر را آپدیت کن.');
    const { video } = this.media;
    this.videoStr = await video.getCodecParameterString();
    this.videoConfig = await video.getDecoderConfig();
    if (!this.videoStr || !MS().isTypeSupported(`video/mp4; codecs="${this.videoStr}"`))
      throw new Error(`این دستگاه کدک تصویر این فایل را پخش نمی‌کند (${(await video.getCodec()) || 'ناشناخته'}). نسخه H.264 هشت‌بیتی را امتحان کن.`);
    await this.setAudio(audioIndex, at);
  }
  async setAudio(index, at) {
    this.job++;
    const a = this.media.audios[index];
    let plan = await planAudio(a, this.compat);
    // if re-encoding isn't possible here, copying is still better than silence
    if (!plan) plan = await planAudio(a, false);
    if (plan?.copy) plan.frame = await frameDuration(a.track, plan.config);
    this.audio = index; this.plan = plan;
    this.audioFailed = this.media.audios.length > 0 && !plan;
    this.teardown();
    const ms = this.ms = new (MS())();
    this.el.disableRemotePlayback = true;
    this.url = URL.createObjectURL(ms);
    const opened = new Promise(r => ms.addEventListener('sourceopen', r, { once: true }));
    this.el.src = this.url;
    await opened;
    const codecs = [this.videoStr, plan && plan.str].filter(Boolean).join(', ');
    this.sb = ms.addSourceBuffer(`video/mp4; codecs="${codecs}"`);
    ms.duration = this.media.duration;
    this.el.addEventListener('seeking', this.onSeeking);
    this.el.currentTime = at;
    this.restart(at);
  }
  isBuffered(t) {
    const b = this.sb && this.sb.buffered;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.1 && t < b.end(i) - 0.1) return true;
    // the running job is about to reach this point
    return !b.length && Math.abs(t - this.start) < 0.5;
  }
  restart(at) {
    this.start = at;
    const job = ++this.job;
    this.pipe(job, at).catch(e => { if (job === this.job) { console.error(e); this.onError(e); } });
  }
  // SourceBuffer operations must run one at a time
  op(fn) {
    const run = async () => {
      const sb = this.sb;
      fn(sb);
      if (sb.updating) await new Promise(r => sb.addEventListener('updateend', r, { once: true }));
    };
    return this.queue = (this.queue || Promise.resolve()).then(run, run);
  }
  evict(keep) {
    const b = this.sb.buffered;
    if (b.length && b.start(0) < this.el.currentTime - keep)
      return this.op(sb => sb.remove(0, this.el.currentTime - keep));
  }
  async append(job, data) {
    for (let tries = 0; job === this.job; tries++) {
      try { await this.op(sb => { if (job === this.job) sb.appendBuffer(data); }); return; }
      catch (e) {
        if (e.name !== 'QuotaExceededError' || tries > 40) throw e;
        await this.evict(2);
        await new Promise(r => setTimeout(r, 500));
      }
    }
  }
  async throttle(job) {
    // wait while enough is already buffered ahead of the playhead
    while (job === this.job) {
      const t = this.el.currentTime, b = this.sb.buffered;
      let end = t;
      for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.5 && t <= b.end(i)) end = b.end(i);
      if (end - t < AHEAD) return;
      await new Promise(r => setTimeout(r, 300));
    }
  }
  async pipe(job, at) {
    await this.op(sb => { if (this.ms.readyState === 'open') sb.abort(); });
    await this.op(sb => sb.buffered.length && sb.remove(0, Infinity));
    if (job !== this.job) return;
    const { video, audios } = this.media;
    const vSink = new EncodedPacketSink(video);
    const key = await vSink.getKeyPacket(at, { verifyKeyPackets: true }) || await vSink.getFirstPacket();
    const from = Math.max(0, key.timestamp);

    const target = new StreamTarget(new WritableStream({
      write: async chunk => {
        if (job !== this.job) return;
        await this.append(job, chunk.data);
        await this.evict(BEHIND);
        await this.throttle(job);
      }
    }));
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 }), target });
    const vSrc = new EncodedVideoPacketSource(await video.getCodec());
    output.addVideoTrack(vSrc);

    const plan = this.plan, a = audios[this.audio];
    let aSrc, aIter;
    if (plan) {
      if (plan.copy) {
        aSrc = new EncodedAudioPacketSource(a.codec);
        const sink = new EncodedPacketSink(a.track);
        aIter = sink.packets(await sink.getPacket(from) || await sink.getFirstPacket());
      } else {
        aSrc = new AudioSampleSource({ codec: plan.codec, bitrate: 192000, transform: { numberOfChannels: 2, sampleRate: 48000 } });
        aIter = new AudioSampleSink(a.track).samples(from);
      }
      output.addAudioTrack(aSrc);
    }
    await output.start();

    const vIter = vSink.packets(key);
    let v = await vIter.next(), s = aIter ? await aIter.next() : { done: true };
    let vFirst = true, aFirst = true;
    let next = null; // where the following audio frame should start
    while ((!v.done || !s.done) && job === this.job) {
      if (!v.done && (s.done || v.value.timestamp <= s.value.timestamp)) {
        if (v.value.timestamp >= 0) {
          await vSrc.add(v.value, vFirst ? { decoderConfig: this.videoConfig } : undefined);
          vFirst = false;
        }
        v = await vIter.next();
      } else {
        let x = s.value;
        // MKV rounds timestamps to 1ms; put audio back on a gapless grid
        if (next !== null && Math.abs(x.timestamp - next) < 0.005) {
          if (plan.copy) x = x.clone({ timestamp: next }); else x.setTimestamp(next);
        }
        if (plan.copy && plan.frame) x = x.clone({ duration: plan.frame });
        next = x.timestamp + x.duration;
        if (x.timestamp >= 0) {
          if (plan.copy) { await aSrc.add(x, aFirst ? { decoderConfig: plan.config } : undefined); aFirst = false; }
          else await aSrc.add(x);
        }
        if (!plan.copy) x.close();
        s = await aIter.next();
      }
    }
    if (plan && !plan.copy && !s.done) s.value.close();
    if (job !== this.job) { await output.cancel(); await vIter.return(); if (aIter) await aIter.return(); return; }
    await output.finalize();
    await this.queue;
    if (job === this.job && this.ms.readyState === 'open') this.ms.endOfStream();
  }
  teardown() {
    this.el.removeEventListener('seeking', this.onSeeking);
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null; this.sb = null; this.queue = null;
  }
  destroy() { this.job++; this.teardown(); }
}
