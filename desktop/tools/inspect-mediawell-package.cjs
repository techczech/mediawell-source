'use strict';
// Inspects a real packaged MultiWell.app and its ZIP/DMG: bundle identity, version and
// icon, the ASAR file list against the builder allowlist, staged engine/runtime files
// (package-integrity.cjs),
// notices, the synthetic seed, forbidden content and the code signature (ad-hoc, or
// Developer ID with MULTIWELL_EXPECT_SIGNATURE=developer-id). Writes a
// JSON report (no private data exists in the package to report). The packaged bundled
// base is also verified in full by the app's own RuntimeEnvironments.bundledBase.
//   node desktop/tools/inspect-mediawell-package.cjs /absolute/path/MultiWell.app [--out .build/…/report.json]
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const asar = require('@electron/asar');
const { compareResources } = require('./package-integrity.cjs');
const { RuntimeEnvironments } = require('../mediawell-runtime-environments.cjs');

const ROOT = path.resolve(__dirname, '../..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fileSha = async file => sha(await fs.readFile(file));
const FORBIDDEN = /(?:^|\/)(?:\.data|\.venv|node_modules\/\.cache|__pycache__|\.git|\.env(?:\..*)?|credentials?|models--[^/]+|keys)(?:\/|$)|\.(?:sqlite3?|pyc|key|safetensors|gguf)$/i;

async function walk(root, relative = '') {
  const files = [];
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const rel = path.join(relative, entry.name);
    if (entry.isSymbolicLink()) {
      const real = await fs.realpath(path.join(root, rel));
      files.push({ rel, link: true, escapes: !real.startsWith(root + path.sep) });
    } else if (entry.isDirectory()) files.push(...await walk(root, rel));
    else files.push({ rel });
  }
  return files;
}

async function inspect(bundle) {
  const report = { bundle: path.basename(bundle), checks: {} };
  const check = (name, ok, detail) => { report.checks[name] = { ok: !!ok, ...(detail === undefined ? {} : { detail }) }; if (!ok) report.failed = true; };
  const pkg = require(path.join(ROOT, 'package.json'));
  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }));
  report.info = Object.fromEntries(['CFBundleIdentifier', 'CFBundleName', 'CFBundleDisplayName', 'CFBundleExecutable', 'CFBundleShortVersionString', 'CFBundleVersion', 'CFBundleIconFile', 'LSMinimumSystemVersion', 'NSHumanReadableCopyright'].map(k => [k, plist[k]]));
  check('identity', plist.CFBundleIdentifier === 'uk.org.mediawell.desktop' && plist.CFBundleName === 'MultiWell' && plist.CFBundleDisplayName === 'MultiWell' && plist.CFBundleExecutable === 'MultiWell');
  check('version', plist.CFBundleShortVersionString === pkg.version && plist.CFBundleVersion === pkg.version, pkg.version);
  const resources = path.join(bundle, 'Contents/Resources');
  const icon = await fileSha(path.join(resources, plist.CFBundleIconFile));
  const provenance = JSON.parse(await fs.readFile(path.join(ROOT, 'desktop/packaging/provenance-mediawell-icon.json'), 'utf8'));
  check('icon', icon === provenance.files['icon.icns'], icon);
  // ASAR: exactly the builder allowlist (with framework package contents) and no extras.
  const archive = path.join(resources, 'app.asar');
  const listed = asar.listPackage(archive).map(p => p.replace(/^\//, ''));
  const files = listed.filter(p => { try { return !asar.statFile(archive, p).files; } catch { return false; } });
  const config = require(path.join(ROOT, 'desktop/archive-builder.cjs'));
  const explicit = config.files.filter(f => !f.includes('*'));
  const missing = [...explicit.filter(f => !files.includes(f)), ...require('./pdfjs-package-files.cjs').missingPdfjsFiles(ROOT, files)];
  const extra = files.filter(f => !explicit.includes(f) && !/^node_modules\/(?:@app-patterns\/(?:commands|settings|settings-electron|settings-react)|pdfjs-dist|sanitize-html|htmlparser2|domelementtype|domhandler|domutils|dom-serializer|entities|escape-string-regexp|is-plain-object|launder|dayjs|parse-srcset|postcss|nanoid|picocolors|source-map-js)\//.test(f));
  check('asar-allowlist', !missing.length && !extra.length, { files: files.length, missing, extra });
  const asarDigests = {};
  for (const f of explicit) {
    const inside = asar.extractFile(archive, f);
    asarDigests[f] = sha(inside);
    if (f !== 'package.json' && sha(await fs.readFile(path.join(ROOT, f))) !== asarDigests[f]) check(`asar-source:${f}`, false);
  }
  const packaged = JSON.parse(asar.extractFile(archive, 'package.json'));
  check('asar-package-version', packaged.version === pkg.version && packaged.productName === 'MultiWell');
  // Framework files equal the verified installed release contents.
  const framework = files.filter(f => f.startsWith('node_modules/@app-patterns/') || f.startsWith('node_modules/pdfjs-dist/'));
  // electron-builder rewrites dependency package.json files; their identity must still match.
  let frameworkMismatch = 0, manifestsRewritten = 0;
  for (const f of framework) {
    const inside = asar.extractFile(archive, f), source = await fs.readFile(path.join(ROOT, f));
    if (sha(inside) === sha(source)) continue;
    if (f.endsWith('/package.json')) {
      const [a, b] = [JSON.parse(inside), JSON.parse(source)];
      if (a.name === b.name && a.version === b.version && JSON.stringify(a.exports) === JSON.stringify(b.exports)) { manifestsRewritten++; continue; }
    }
    frameworkMismatch++;
  }
  check('framework-files', framework.length > 0 && !frameworkMismatch, { files: framework.length, mismatched: frameworkMismatch, manifestsRewrittenByBuilder: manifestsRewritten });
  // Resources: staged engine and runtime byte for byte, seed and notices, nothing private.
  const tree = await walk(resources);
  const bad = [];
  for (const f of tree) if (FORBIDDEN.test(f.rel) || f.escapes || (f.rel.endsWith('.pem') && (await fs.readFile(path.join(resources, f.rel), 'utf8')).includes('PRIVATE KEY'))) bad.push(f);
  check('no-private-content', !bad.length, bad.slice(0, 10).map(f => f.rel));
  // Engine and runtime: both directions against the staged tree under the builder's own
  // filters, links by target, regular files byte for byte, Mach-O files byte for byte
  // outside the ad-hoc signature the builder re-applies; runtime files also against the
  // runtime manifest's recorded hashes.
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'desktop/resources/runtime/manifest-runtime.json'), 'utf8'));
  const baseManifest = JSON.parse(await fs.readFile(path.join(ROOT, 'desktop/resources/runtime/base-engine/manifest-base-engine.json'), 'utf8'));
  for (const part of ['engine', 'runtime']) {
    const filter = config.extraResources.find(item => item.to === part).filter;
    const result = await compareResources({ packaged: path.join(resources, part), staged: path.join(ROOT, 'desktop/resources', part), patterns: filter, manifest: part === 'runtime' ? manifest.files : null,
      native: part === 'runtime' ? { prefix: 'base-engine/', files: baseManifest.files } : null });
    check(`staged-${part}`, result.ok, { compared: result.compared, machoEqualOutsideSignature: result.resigned, baseNativeMatchingRecordedIdentity: result.nativeVerified,
      missing: result.missing.slice(0, 10), extra: result.extra.slice(0, 10), differing: result.differing.slice(0, 10), manifestMismatch: result.manifestMismatch.slice(0, 10) });
  }
  // The app's own startup check of the packaged basic engine, every file read in full.
  const base = await new RuntimeEnvironments({ resources, support: path.join(ROOT, '.build/inspect-no-support') }).bundledBase({ full: true });
  check('bundled-base', base && base.problem === null, { problem: base ? base.problem : 'missing', nativeRecords: Object.values(baseManifest.files).filter(f => f.native).length });
  const release = JSON.parse(await fs.readFile(path.join(resources, 'engine/release-mediawell.json'), 'utf8'));
  check('engine-release', release.product === 'MultiWell' && release.version === pkg.version && release.contains_private_data === false, release);
  const packagedManifest = JSON.parse(await fs.readFile(path.join(resources, 'runtime/manifest-runtime.json'), 'utf8'));
  check('runtime-manifest', JSON.stringify(packagedManifest) === JSON.stringify(manifest));
  report.runtime = { python: manifest.python_version, build: manifest.python_build, python_archive_sha256: manifest.python_archive_sha256, uv: manifest.uv_version, ffmpeg: manifest.ffmpeg_version, ffmpeg_source_sha256: manifest.ffmpeg_source_sha256, files: Object.keys(manifest.files).length };
  check('runtime-pins', manifest.python_version === '3.12.12' && /^uv 0\.9\.5/.test(manifest.uv_version) && manifest.ffmpeg_version === '8.0.1');
  const seed = (await fs.readdir(path.join(resources, 'teaching-example'))).sort();
  check('synthetic-seed-only', JSON.stringify(seed) === JSON.stringify(['README.md', 'manifest-teaching-example.json', 'synthetic-harbour-briefing.m4a', 'synthetic-harbour-map.png', 'synthetic-lighthouse-walkthrough.mp4']), seed);
  // The newspaper example ships exactly what its manifest lists, plus the manifest and README.
  const newspaperManifest = JSON.parse(await fs.readFile(path.join(resources, 'newspaper-example/manifest-newspaper-example.json'), 'utf8'));
  const newspaper = (await fs.readdir(path.join(resources, 'newspaper-example'))).sort();
  check('newspaper-example-only', JSON.stringify(newspaper) === JSON.stringify([...newspaperManifest.files.map(file => file.name), 'README.md', 'manifest-newspaper-example.json'].sort()) && newspaperManifest.files.length === 44, newspaper.length);
  const notices = (await fs.readdir(path.join(resources, 'runtime/notices'))).sort();
  const licences = (await fs.readdir(path.join(resources, 'archive-licences'))).sort();
  check('notices', ['ffmpeg-COPYING.LGPLv2.1', 'ffmpeg-LICENSE.md', 'python-LICENSE.txt', 'uv-LICENSE-MIT', 'uv-LICENSE-APACHE'].every(n => notices.includes(n)) && ['electron-LICENSE', 'electron-LICENSES.chromium.html', 'notice-archive-desktop.md', 'manifest-mediawell-app-patterns.json'].every(n => licences.includes(n)), { notices, licences });
  const appUpdate = await fs.readFile(path.join(resources, 'app-update.yml'), 'utf8').catch(() => null);
  report.updateFeedFile = appUpdate === null ? 'absent' : 'present (electron-builder metadata; no updater code reads it)';
  report.defaultAppAsar = await fs.stat(path.join(resources, 'default_app.asar')).then(() => 'present', () => 'absent');
  try { execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'pipe' }); check('codesign-verify', true); }
  catch (error) { check('codesign-verify', false, String(error.stderr).slice(0, 300)); }
  const details = execFileSync('/bin/sh', ['-c', 'codesign -dv "$1" 2>&1', 'sh', bundle], { encoding: 'utf8' });
  report.signature = details.split('\n').filter(l => /^(Identifier|Format|Signature|TeamIdentifier|CodeDirectory)/.test(l));
  if (process.env.MULTIWELL_EXPECT_SIGNATURE === 'developer-id') {
    // Release builds (archive-builder-release.cjs): Developer ID for the one team, hardened runtime.
    const full = execFileSync('/bin/sh', ['-c', 'codesign -dvvv "$1" 2>&1', 'sh', bundle], { encoding: 'utf8' });
    const team = process.env.MULTIWELL_SIGNING_IDENTITY?.match(/\(([A-Z0-9]{10})\)$/)?.[1];
    check('developer-id-hardened', Boolean(team) &&
      /^Authority=Developer ID Application: /m.test(full) &&
      full.includes('(' + team + ')') && full.includes('TeamIdentifier=' + team + '\n') &&
      /flags=0x[0-9a-f]*\(runtime\)/.test(full));
  } else check('ad-hoc-not-developer-id', /Signature=adhoc/.test(details) && /TeamIdentifier=not set/.test(details));
  report.gatekeeper = execFileSync('/bin/sh', ['-c', 'spctl -a -vv -t exec "$1" 2>&1 || true', 'sh', bundle], { encoding: 'utf8' }).trim().split('\n').slice(0, 2);
  const release_dir = path.dirname(path.dirname(bundle));
  report.artefacts = {};
  for (const name of (await fs.readdir(release_dir)).filter(n => /^MediaWell-.*\.(?:zip|dmg)$/.test(n))) {
    const stat = await fs.stat(path.join(release_dir, name));
    report.artefacts[name] = { bytes: stat.size, sha256: await fileSha(path.join(release_dir, name)) };
  }
  report.asarSha256 = await fileSha(archive);
  report.asarDigests = asarDigests;
  return report;
}

(async () => {
  const [bundle, flag, target] = process.argv.slice(2);
  if (!bundle || !path.isAbsolute(bundle) || !bundle.endsWith('.app')) throw new Error('Give the absolute path of MultiWell.app.');
  if (flag !== undefined && (flag !== '--out' || !target)) throw new Error('Usage: inspect-mediawell-package.cjs <MultiWell.app> [--out <report.json under .build>]');
  const out = target ? path.resolve(target) : path.join(ROOT, '.build/preview-delivery/logs', 'inspect-package.json');
  if (!out.startsWith(path.join(ROOT, '.build') + path.sep)) throw new Error('Reports are written under the repository .build folder.');
  const report = await inspect(bundle);
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ ok: !report.failed, checks: Object.fromEntries(Object.entries(report.checks).map(([k, v]) => [k, v.ok])), report: path.relative(ROOT, out) }) + '\n');
  if (report.failed) process.exitCode = 1;
})().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
