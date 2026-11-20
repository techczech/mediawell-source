'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
async function main() {
  const evidence = path.join(root, '.build/mediawell-locked-views');
  await fs.mkdir(evidence, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(root, '.build/mw-views-'));
  let child;
  try {
    const { build } = await import('../../web/node_modules/esbuild/lib/main.js');
    await build({ entryPoints: [path.join(root, 'web/src/mediawell-views.test.tsx')], outfile: path.join(scratch, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', minify: true, define: { 'process.env.NODE_ENV': '"production"' }, conditions: ['browser', 'style'] });
    await fs.writeFile(path.join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
    for (const [name, args] of [
      ['synthetic-video.webm', ['-f', 'lavfi', '-i', 'color=c=0x16334a:s=480x320:d=8', '-c:v', 'libvpx', '-an']],
      ['synthetic-audio.wav', ['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '8', '-c:a', 'pcm_s16le']],
      ['synthetic-image.jpg', ['-f', 'lavfi', '-i', 'color=c=0x286758:s=480x320', '-frames:v', '1', '-c:v', 'mjpeg']],
    ]) {
      const result = spawnSync('/opt/homebrew/bin/ffmpeg', ['-nostdin', '-loglevel', 'error', ...args, path.join(scratch, name)], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error('Synthetic media preparation failed: ' + result.stderr);
    }
    child = spawn(require('electron'), [path.join(root, 'desktop/tests/mediawell-views.electron.cjs')], { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '', MEDIAWELL_VIEWS_TEST_ROOT: scratch }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 90_000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(timeout));
    process.stdout.write(output);
    if (code !== 0 || !output.includes('MEDIAWELL_VIEWS_TEST ')) throw new Error('Hidden views test failed: ' + code + '\n' + errors);
  } finally { if (child && child.exitCode === null) child.kill('SIGKILL'); await fs.rm(scratch, { recursive: true, force: true }); }
}
main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
