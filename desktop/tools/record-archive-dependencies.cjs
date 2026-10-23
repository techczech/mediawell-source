'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function record() {
  const root = path.resolve(__dirname, '../..');
  const lock = require(path.join(root, 'package-lock.json'));
  const manifest = require(path.join(root, 'package.json'));
  const now = new Date();
  const minimumAgeDays = 7;
  const jobs = Object.entries(lock.packages).filter(([name]) => name.startsWith('node_modules/'));
  const names = new Map();
  const output = [];
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < jobs.length) {
      const [location, pkg] = jobs[next++];
      const name = location.split('node_modules/').at(-1);
      if (pkg.resolved?.startsWith('file:vendor/app-patterns/')) {
        const release = require(path.join(root, 'vendor/app-patterns/manifest-mediawell-app-patterns.json')).packages[name];
        const bytes = await fs.readFile(path.join(root, pkg.resolved.slice(5)));
        const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
        if (!release || release.commitDirty || release.integrity !== integrity || pkg.integrity !== integrity || release.version !== pkg.version) throw new Error('Vendored framework integrity mismatch.');
        output.push({ name, version: pkg.version, location, source: 'vendored-framework', releaseCommit: release.commit, integrity });
        continue;
      }
      if (!names.has(name)) names.set(name, (async () => {
        const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(`Cannot verify npm release ${name} (${response.status}).`);
        return response.json();
      })());
      const metadata = await names.get(name);
      const published = metadata.time?.[pkg.version];
      if (!published || now - new Date(published) < minimumAgeDays * 86400000) throw new Error(`${name}@${pkg.version} is younger than seven days or lacks release evidence.`);
      if (metadata.versions[pkg.version].dist.integrity !== pkg.integrity) throw new Error(`Registry integrity mismatch: ${name}@${pkg.version}`);
      output.push({ name, version: pkg.version, published, location, source: `https://registry.npmjs.org/${name}`, integrity: pkg.integrity });
    }
  }));
  output.sort((a, b) => a.location.localeCompare(b.location));
  await fs.writeFile(path.join(root, 'desktop/packaging/report-archive-dependencies.json'), `${JSON.stringify({ checkedAt: now.toISOString(), minimumAgeDays, source: 'https://registry.npmjs.org/', packages: output }, null, 2)}\n`);
  for (const [name, version] of Object.entries(manifest.devDependencies)) {
    if (!output.some(pkg => pkg.name === name && pkg.version === version)) throw new Error(`Missing direct dependency evidence for ${name}.`);
  }
  process.stdout.write(`Verified integrity for ${output.length} resolved packages: ${output.filter(pkg => pkg.source !== 'vendored-framework').length} registry releases meet the seven-day age minimum; ${output.filter(pkg => pkg.source === 'vendored-framework').length} framework releases match the pinned manifest.\n`);
}

if (require.main === module) record().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
module.exports = { record };
