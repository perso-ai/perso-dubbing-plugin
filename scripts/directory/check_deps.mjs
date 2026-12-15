#!/usr/bin/env node
// Check local requirements without installing software or accepting agreements.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function ensureFfmpeg() {
  for (const bin of ['ffmpeg', 'ffprobe']) {
    if (spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 }).status !== 0) {
      throw new Error(`${bin} is unavailable. Install FFmpeg from https://ffmpeg.org/download.html and check PATH.`);
    }
  }
  return true;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { ensureFfmpeg(); console.log('ffmpeg/ffprobe OK'); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
