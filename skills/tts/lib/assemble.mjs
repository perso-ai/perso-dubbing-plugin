// Build the deliverable from the per-sentence audio. The server keeps each sentence as a 1.0× WAV and
// leaves speed and the pause after it to the client, so they are applied here: speed via ffmpeg atempo
// (only when it isn't 1.0), pauses as inserted silence, the joined PCM written as one WAV — then encoded to
// MP3 when ffmpeg is available. Without ffmpeg (and with every speed at 1.0) the WAV path needs nothing.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile, rename, unlink, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDir } from '../../dubbing/lib/tmp.mjs';
import { mediaUrl } from './tts_api.mjs';

const exec = promisify(execFile);
// rename across drives (temp dir → output folder) fails with EXDEV — copy then remove instead.
async function move(from, to) {
  try { await rename(from, to); } catch (e) { if (e?.code !== 'EXDEV') throw e; await copyFile(from, to); await unlink(from).catch(() => {}); }
}

export async function hasFfmpeg() {
  try { await exec('ffmpeg', ['-hide_banner', '-version'], { maxBuffer: 1 << 20 }); return true; } catch { return false; }
}

// Minimal RIFF/WAVE reader: PCM format + the data chunk.
function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'data' && (size === 0 || size === 0xffffffff || body + size > buf.length)) size = buf.length - body; // streamed WAV
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4), bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') { data = buf.subarray(body, body + size); break; }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV without fmt/data chunk');
  return { ...fmt, data };
}

function wavHeader({ channels, sampleRate, bitsPerSample }, dataBytes) {
  const h = Buffer.alloc(44);
  const blockAlign = channels * bitsPerSample / 8;
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * blockAlign, 28); h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(bitsPerSample, 34); h.write('data', 36, 'ascii'); h.writeUInt32LE(dataBytes, 40);
  return h;
}

async function fetchAudio(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { last = e; await new Promise((s) => setTimeout(s, 1000 * (i + 1))); }
  }
  throw new Error(`could not download sentence audio (${last?.message ?? 'error'})`);
}

const sameFmt = (a, b) => a.format === b.format && a.channels === b.channels && a.sampleRate === b.sampleRate && a.bitsPerSample === b.bitsPerSample;

// Re-render one piece through ffmpeg into the target PCM format, applying the speed (atempo 0.5–2.0 covers 0.6–1.4).
async function renderPiece(buf, speed, target, dir, i) {
  const src = join(dir, `in_${i}.wav`), dst = join(dir, `out_${i}.wav`);
  await writeFile(src, buf);
  const af = Math.abs(speed - 1) > 1e-6 ? ['-af', `atempo=${speed}`] : [];
  await exec('ffmpeg', ['-y', '-v', 'error', '-i', src, ...af, '-ar', String(target.sampleRate), '-ac', String(target.channels), '-c:a', `pcm_s${target.bitsPerSample}le`, dst], { maxBuffer: 1 << 20 });
  const out = parseWav(await readFile(dst));
  await Promise.all([unlink(src), unlink(dst)]).catch(() => {});
  return out;
}

/**
 * sentences: editor sentences in order (all COMPLETED). outPath ends in .mp3 or .wav.
 * Returns { path, durationMs, format } — format falls back to wav when MP3 was asked but ffmpeg is missing.
 */
export async function assemble(sentences, outPath, { onPiece } = {}) {
  const ffmpeg = await hasFfmpeg();
  const needsSpeed = sentences.some((s) => Math.abs((Number(s.speed) || 1) - 1) > 1e-6);
  if (needsSpeed && !ffmpeg) throw Object.assign(new Error('ffmpeg is needed to apply a sentence speed other than 1.0'), { code: 'ENOENT', path: 'ffmpeg' });
  const dir = await makeTempDir('tts-');
  const pcm = [];
  let target = null;
  let done = 0;
  // Download a few at a time; keep the order.
  const bufs = new Array(sentences.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, sentences.length) }, async () => {
    while (next < sentences.length) {
      const i = next++;
      bufs[i] = await fetchAudio(mediaUrl(sentences[i].audioUrl));
      onPiece?.(++done, sentences.length);
    }
  }));
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    const speed = Number(s.speed) || 1;
    let w = parseWav(bufs[i]);
    if (!target) target = { format: 1, channels: w.channels, sampleRate: w.sampleRate, bitsPerSample: w.bitsPerSample };
    if (Math.abs(speed - 1) > 1e-6 || w.format !== 1 || !sameFmt(w, target)) {
      if (!ffmpeg) throw Object.assign(new Error('ffmpeg is needed to join sentences recorded in different audio formats'), { code: 'ENOENT', path: 'ffmpeg' });
      w = await renderPiece(bufs[i], speed, target, dir, i);
    }
    pcm.push(w.data);
    const pause = Math.max(0, Number(s.pauseAfterMs) || 0);
    if (pause && i < sentences.length - 1) { // a pause belongs between sentences, not after the last one
      const blockAlign = target.channels * target.bitsPerSample / 8;
      pcm.push(Buffer.alloc(Math.round(target.sampleRate * pause / 1000) * blockAlign));
    }
  }
  const dataBytes = pcm.reduce((a, b) => a + b.length, 0);
  const durationMs = Math.round(dataBytes / (target.sampleRate * target.channels * target.bitsPerSample / 8) * 1000);
  const wantMp3 = /\.mp3$/i.test(outPath);
  const wavPath = wantMp3 ? join(dir, 'joined.wav') : outPath;
  const tmpOut = wantMp3 ? wavPath : `${outPath}.part`;
  await writeFile(tmpOut, Buffer.concat([wavHeader(target, dataBytes), ...pcm]));
  if (!wantMp3) { await move(tmpOut, outPath); return { path: outPath, durationMs, format: 'wav' }; }
  if (!ffmpeg) {
    const fallback = outPath.replace(/\.mp3$/i, '.wav');
    await move(wavPath, fallback);
    return { path: fallback, durationMs, format: 'wav', mp3Fallback: true };
  }
  const part = `${outPath}.part.mp3`;
  await exec('ffmpeg', ['-y', '-v', 'error', '-i', wavPath, '-c:a', 'libmp3lame', '-q:a', '2', part], { maxBuffer: 1 << 20 });
  await move(part, outPath);
  return { path: outPath, durationMs, format: 'mp3' };
}
