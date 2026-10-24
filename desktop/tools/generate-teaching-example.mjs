#!/usr/bin/env node
// Regenerates the bundled synthetic MediaWell teaching example offline.
// Inputs are the self-authored scripts and drawing instructions below; tools are
// the developer's installed ffmpeg and espeak-ng. Nothing is downloaded. The
// committed bytes in desktop/teaching-example/ are canonical; a different tool
// version may produce equivalent media with different hashes, so regenerate
// only deliberately and review the manifest diff.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.resolve(process.argv[2] || path.join(root, 'desktop/teaching-example'));
const scratch = path.join(root, '.build/teaching-example-generation');

export const scripts = {
  audio: 'This is a synthetic teaching recording made for MediaWell. It is not a real interview. In this invented briefing, the harbour master says that the green lighthouse guides boats past the northern rocks, and that the night ferry leaves at nine. Search for the green lighthouse to find this sentence.',
  video: 'This synthetic video shows a green lighthouse beside a navy harbour. A yellow beam moves across the sky. MediaWell transcribes speech and samples frames from video, so you can search for what was said and for what was shown.',
};
const scene = (width, height) => [
  `drawbox=x=0:y=${Math.round(height * 0.74)}:w=${width}:h=${height}:color=0xf3ead3:t=fill`,
  `drawbox=x=${Math.round(width * 0.62)}:y=${Math.round(height * 0.33)}:w=${Math.round(width * 0.05)}:h=${Math.round(height * 0.41)}:color=0x2f7d4f:t=fill`,
  `drawbox=x=${Math.round(width * 0.612)}:y=${Math.round(height * 0.28)}:w=${Math.round(width * 0.066)}:h=${Math.round(height * 0.05)}:color=0xf2c94c:t=fill`,
  `drawbox=x=${Math.round(width * 0.2)}:y=${Math.round(height * 0.62)}:w=${Math.round(width * 0.12)}:h=${Math.round(height * 0.05)}:color=0xc0392b:t=fill`,
];
const bitexact = ['-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact', '-map_metadata', '-1'];

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message || result.stderr.slice(-800)}`);
  return result.stdout + result.stderr;
}

async function main() {
  await fs.rm(scratch, { recursive: true, force: true });
  await fs.mkdir(scratch, { recursive: true });
  await fs.mkdir(output, { recursive: true });
  try {
    const speech = {};
    for (const [id, text] of Object.entries(scripts)) {
      speech[id] = path.join(scratch, `${id}.wav`);
      run('espeak-ng', ['-v', 'en-gb', '-s', '150', '-w', speech[id], text]);
    }
    const files = {
      audio: 'synthetic-harbour-briefing.m4a',
      video: 'synthetic-lighthouse-walkthrough.mp4',
      image: 'synthetic-harbour-map.png',
    };
    run('ffmpeg', ['-y', '-loglevel', 'error', '-i', speech.audio, '-ac', '1', '-ar', '22050', '-c:a', 'aac', '-b:a', '48k', ...bitexact, path.join(output, files.audio)]);
    const beam = 'drawbox=x=\'20+mod(t*28\\,240)\':y=40:w=70:h=6:color=0xf2c94c:t=fill';
    // A fixed frame count (not -shortest) keeps the muxed length deterministic.
    const seconds = Math.ceil(Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', speech.video])));
    run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x1d2b53:s=480x270:r=10:d=${seconds}`, '-i', speech.video,
      '-filter_complex', `[0:v]${[...scene(480, 270), beam].join(',')},format=yuv420p[v];[1:a]apad=whole_dur=${seconds}[a]`, '-map', '[v]', '-map', '[a]', '-frames:v', String(seconds * 10),
      '-c:v', 'libx264', '-threads', '1', '-preset', 'medium', '-crf', '30', '-c:a', 'aac', '-ac', '1', '-ar', '22050', '-b:a', '48k', ...bitexact, path.join(output, files.video)]);
    run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x1d2b53:s=800x500', '-vf', [...scene(800, 500), 'drawbox=x=520:y=70:w=110:h=8:color=0xf2c94c:t=fill'].join(','), '-frames:v', '1', ...bitexact, path.join(output, files.image)]);
    const entries = [];
    for (const [kind, name] of Object.entries(files)) {
      const bytes = await fs.readFile(path.join(output, name));
      entries.push({ name, kind, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    const manifest = {
      format: 'mediawell-teaching-example/1',
      label: 'Synthetic teaching example',
      licence: 'CC0-1.0',
      notice: 'Invented, synthetic teaching material authored for MediaWell. No real people, recordings or places.',
      generator: { script: 'desktop/tools/generate-teaching-example.mjs', ffmpeg: run('ffmpeg', ['-hide_banner', '-version']).split('\n')[0], espeak: run('espeak-ng', ['--version']).split('Data at')[0].trim() },
      scripts,
      files: entries,
    };
    await fs.writeFile(path.join(output, 'manifest-teaching-example.json'), JSON.stringify(manifest, null, 2) + '\n');
    process.stdout.write(JSON.stringify(entries) + '\n');
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
