const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../..');

test('base and role exports retain one existing lock and exact artifact hashes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'desktop-runtime/manifest-mediawell-runtime-groups.json')));
  assert.equal(manifest.lock_sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'desktop-runtime/uv.lock'))).digest('hex'));
  assert.deepEqual(manifest.target, {os:'darwin', architecture:'arm64', python_abi:'cp312', minimum_os:'14.0'});
  assert.equal(new Set(manifest.artifacts.map(a => a.filename)).size, manifest.artifacts.length);
  for (const [group, definition] of Object.entries(manifest.groups)) {
    const text = fs.readFileSync(path.join(root, `desktop-runtime/requirements-mediawell-${group.replaceAll('_', '-')}.txt`), 'utf8');
    const lines = text.trim().split('\n').slice(1);
    assert.equal(lines.length, definition.packages.length);
    for (const name of definition.packages) {
      const artifact = manifest.artifacts.find(a => a.name === name);
      assert.ok(artifact.groups.includes(group));
      assert.ok(lines.includes(`${name} @ ${artifact.source} --hash=sha256:${artifact.sha256}`));
      assert.ok(artifact.download_bytes > 0);
      assert.equal(artifact.installed_bytes, null);
    }
  }
  assert.ok(!manifest.groups.base.packages.some(n => ['torch','transformers','mlx','sentence-transformers','parakeet-mlx','python-multipart'].includes(n)));
  assert.equal(manifest.peak_setup_bytes, null);
});
