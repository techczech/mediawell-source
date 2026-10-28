'use strict';
// The signature-independent native identity (desktop/mediawell-native-identity.cjs) on
// APFS clones of real staged base-engine libraries, re-signed ad hoc here with
// electron-builder's own default entitlements. Corrupted copies are only parsed, never
// loaded or run. Synthetic folders under .build; the staged tree itself is only read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { nativeIdentity, matchesNative, validNativeRecord, readRegular, nativeReadLimit, NATIVE_FORMAT, MAX_SIGNATURE_BYTES } = require('../mediawell-native-identity.cjs');

const ROOT = path.resolve(__dirname, '../..');
const BASE = path.join(ROOT, 'desktop/resources/runtime/base-engine');
// One linker-signed extension (re-signing changes its length) and one library whose
// existing signature re-signing reproduces exactly.
const LINKER_SIGNED = 'site-packages/yaml/_yaml.cpython-312-darwin.so', ADHOC = 'site-packages/PIL/.dylibs/libXau.6.dylib';
const ENTITLEMENTS = path.join(ROOT, 'node_modules/@electron/osx-sign/entitlements/default.darwin.plist');
const available = [LINKER_SIGNED, ADHOC].every(rel => fss.existsSync(path.join(BASE, rel))) && fss.existsSync(ENTITLEMENTS);
const skip = !available && 'staged base engine absent';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function folder(t) {
  await fs.mkdir(path.join(ROOT, '.build'), { recursive: true });
  const dir = await fs.mkdtemp(path.join(ROOT, '.build/native-identity-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const clone = (rel, dir) => { const to = path.join(dir, path.basename(rel)); execFileSync('/bin/cp', ['-c', path.join(BASE, rel), to]); return to; };
// As electron-builder signs nested code with an ad-hoc identity (no network timestamp).
const resign = file => execFileSync('/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', '--entitlements', ENTITLEMENTS, file], { stdio: 'pipe' });

// Offsets of the structures the mutations below aim at (test-side walk of trusted input).
function layout(bytes) {
  const out = { segments: {}, commands: [] };
  let at = 32;
  for (let n = 0; n < bytes.readUInt32LE(16); n++) {
    const cmd = bytes.readUInt32LE(at), size = bytes.readUInt32LE(at + 4);
    out.commands.push({ cmd, at, size });
    if (cmd === 0x19) {
      const name = bytes.toString('latin1', at + 8, at + 24).replace(/\0+$/, '');
      out.segments[name] = { at, fileoff: Number(bytes.readBigUInt64LE(at + 40)), filesize: Number(bytes.readBigUInt64LE(at + 48)), nsects: bytes.readUInt32LE(at + 64) };
    }
    if (cmd === 0x1d) Object.assign(out, { signature: at, dataoff: bytes.readUInt32LE(at + 8), datasize: bytes.readUInt32LE(at + 12) });
    if (cmd === 0x2) out.symtab = at;
    if (cmd === 0x1b) out.uuid = at;
    if (cmd === 0xc && out.dylib === undefined) out.dylib = at;
    at += size;
  }
  out.end = at;
  const text = out.segments.__TEXT;
  out.textSection = text.at + 72; // first section header of __TEXT (normally __text)
  return out;
}
const identityOf = bytes => nativeIdentity(bytes)?.native;
const unsupported = bytes => nativeIdentity(bytes)?.unsupported;

test('staged native bytes keep their identity when re-signed ad hoc; their raw bytes do not', { skip }, async t => {
  const dir = await folder(t);
  for (const rel of [LINKER_SIGNED, ADHOC]) {
    const file = clone(rel, dir), before = await fs.readFile(file);
    const identity = identityOf(before);
    assert.ok(identity, rel);
    assert.equal(identity.format, NATIVE_FORMAT);
    assert.equal(identity.covered, layout(before).dataoff);
    assert.notEqual(identity.sha256, sha(before), 'not the raw hash');
    resign(file);
    const after = await fs.readFile(file);
    assert.deepEqual(identityOf(after), identity, rel);
    assert.ok(matchesNative(after, identity));
    if (rel === LINKER_SIGNED) {
      assert.notEqual(sha(after), sha(before), 'the re-signed file differs byte for byte');
      assert.notEqual(after.length, before.length, 'and in length');
      assert.ok(after.subarray(0, identity.covered).compare(before.subarray(0, identity.covered)) !== 0, 'the three size fields changed');
    }
  }
});

test('changed code, data, header or covered load command bytes change the identity, re-signed or not', { skip }, async t => {
  const dir = await folder(t);
  const original = await fs.readFile(path.join(BASE, LINKER_SIGNED));
  const identity = identityOf(original), map = layout(original);
  const text = original.readUInt32LE(map.textSection + 48), textSize = Number(original.readBigUInt64LE(map.textSection + 40));
  const data = map.segments.__DATA || map.segments.__DATA_CONST;
  const stroff = original.readUInt32LE(map.symtab + 16), strsize = original.readUInt32LE(map.symtab + 20);
  const mutations = {
    code: b => { b[text + (textSize >> 1)] ^= 0x01; },
    data: b => { b[data.fileoff + (data.filesize >> 1)] ^= 0x01; },
    'header flags': b => { b[24] ^= 0x01; },
    'load command uuid': b => { b[map.uuid + 8] ^= 0x01; },
    'library name': b => { b[map.dylib + b.readUInt32LE(map.dylib + 8)] ^= 0x01; },
    'link-edit string table': b => { b[stroff + strsize - 2] ^= 0x01; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const bytes = Buffer.from(original);
    mutate(bytes);
    assert.notEqual(identityOf(bytes)?.sha256 ?? 'none', identity.sha256, name + ' (unsigned)');
    const file = path.join(dir, name.replace(/\W+/g, '-') + '.so');
    await fs.writeFile(file, bytes);
    resign(file);
    const signed = await fs.readFile(file);
    assert.equal(matchesNative(signed, identity), false, name + ' (re-signed)');
  }
});

test('every single-byte change in the header and load commands changes or refuses the identity', { skip }, async () => {
  for (const rel of [ADHOC, LINKER_SIGNED]) {
    const original = await fs.readFile(path.join(BASE, rel));
    const identity = identityOf(original), end = layout(original).end;
    const step = rel === ADHOC ? 1 : 5;
    for (let at = 0; at < end; at += step) {
      const bytes = Buffer.from(original);
      bytes[at] ^= 0x80;
      const found = nativeIdentity(bytes);
      assert.ok(!found?.native || found.native.sha256 !== identity.sha256, `${rel} byte ${at}`);
      assert.notEqual(found?.unsupported, 'unreadable', `${rel} byte ${at} read outside its checks`);
    }
  }
});

test('appended bytes, truncation, forged offsets and duplicate or unknown commands are refused', { skip }, async () => {
  const original = await fs.readFile(path.join(BASE, LINKER_SIGNED));
  const identity = identityOf(original), map = layout(original);
  const edit = mutate => { const b = Buffer.from(original); mutate(b); return b; };
  const linkedit = map.segments.__LINKEDIT;
  // Bytes after the declared signature, with or without the signature size raised.
  const appended = Buffer.concat([original, Buffer.alloc(16, 0x90)]);
  assert.equal(unsupported(appended), 'signature');
  const raisedSize = Buffer.from(appended); raisedSize.writeUInt32LE(map.datasize + 16, map.signature + 12);
  assert.equal(unsupported(raisedSize), 'linkedit', '__LINKEDIT must end where the file ends');
  // The declared signature region itself is outside the identity: growing it consistently
  // keeps the identity (verifiers bound how far it may grow; codesign/the OS judge it).
  const grown = Buffer.from(raisedSize);
  grown.writeBigUInt64LE(BigInt(linkedit.filesize + 16), linkedit.at + 48);
  grown.writeBigUInt64LE(BigInt(Math.ceil((linkedit.filesize + 16) / 0x4000) * 0x4000), linkedit.at + 32);
  assert.deepEqual(identityOf(grown), identity);
  // A signature moved earlier to swallow covered bytes changes the covered extent.
  const swallowed = edit(b => { b.writeUInt32LE(map.dataoff - 16, map.signature + 8); b.writeUInt32LE(map.datasize + 16, map.signature + 12); });
  assert.ok(!identityOf(swallowed) || identityOf(swallowed).sha256 !== identity.sha256);
  // Tables or sections pointing into the signature region would be read but not covered.
  assert.equal(unsupported(edit(b => b.writeUInt32LE(map.dataoff + 8, map.symtab + 16))), 'range');
  assert.equal(unsupported(edit(b => b.writeUInt32LE(map.dataoff, map.textSection + 48))), 'range');
  // A second code signature or __LINKEDIT, an unknown command, malformed command sizes.
  const sourceVersion = map.commands.find(c => c.cmd === 0x2a);
  assert.equal(unsupported(edit(b => b.writeUInt32LE(0x1d, sourceVersion.at))), 'signature');
  const otherSegment = map.commands.find(c => c.cmd === 0x19 && c.at !== linkedit.at && c.at !== map.segments.__TEXT.at);
  assert.equal(unsupported(edit(b => b.write('__LINKEDIT\0\0\0\0\0\0', otherSegment.at + 8, 'latin1'))), 'segment');
  assert.equal(unsupported(edit(b => b.writeUInt32LE(0x7f, sourceVersion.at))), 'command 0x7f');
  for (const size of [0, 7, 12, 0xfffffff8]) assert.equal(unsupported(edit(b => b.writeUInt32LE(size, sourceVersion.at + 4))), 'commands', 'cmdsize ' + size);
  assert.equal(unsupported(edit(b => b.writeUInt32LE(0xffffffff, 16))), 'commands');
  assert.equal(unsupported(edit(b => b.writeUInt32LE(0xffffffff, 20))), 'commands');
  assert.equal(unsupported(edit(b => b.writeUInt32BE(0xfade0c02, map.dataoff))), 'signature');
  assert.equal(unsupported(edit(b => b.writeUInt32BE(0xffffffff, map.dataoff + 4))), 'signature');
  // Truncation anywhere: never an identity, never an exception.
  for (const length of [4, 8, 31, 32, 33, map.end - 1, map.end, map.dataoff - 1, map.dataoff, map.dataoff + 8, original.length - 1]) {
    const found = nativeIdentity(original.subarray(0, length));
    assert.ok(found && !found.native && found.unsupported !== 'unreadable', 'length ' + length);
  }
});

test('other formats and architectures get no identity', { skip }, async () => {
  const original = await fs.readFile(path.join(BASE, ADHOC));
  const edit = (at, value) => { const b = Buffer.from(original); b.writeUInt32LE(value, at); return b; };
  assert.equal(nativeIdentity(Buffer.from('print("not native")\n')), null);
  assert.equal(nativeIdentity(Buffer.alloc(3)), null);
  assert.equal(nativeIdentity('not a buffer'), null);
  const fat = Buffer.alloc(64); fat.writeUInt32BE(0xcafebabe, 0); fat.writeUInt32BE(1, 4);
  assert.equal(unsupported(fat), 'format');
  assert.equal(unsupported(edit(0, 0xfeedface)), 'format', '32-bit');
  assert.equal(unsupported(Buffer.concat([Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), original.subarray(4)])), 'format', 'big-endian');
  assert.equal(unsupported(edit(4, 0x01000007)), 'architecture', 'x86_64');
  assert.equal(unsupported(edit(12, 0x1)), 'filetype', 'object file');
});

test('random corruption never throws or reads outside the buffer', { skip }, async () => {
  const original = await fs.readFile(path.join(BASE, ADHOC));
  const identity = identityOf(original), end = layout(original).end;
  let seed = 0x5eed;
  const random = n => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
  for (let round = 0; round < 3000; round++) {
    const bytes = Buffer.from(original);
    for (let k = 1 + random(8); k > 0; k--) bytes[random(end + 64)] = random(256);
    const cut = random(4) === 0 ? random(bytes.length) : bytes.length;
    const found = nativeIdentity(bytes.subarray(0, cut));
    assert.notEqual(found?.unsupported, 'unreadable', 'round ' + round);
    // The same identity only where the corruption happened to rewrite the same values.
    if (found?.native && found.native.sha256 === identity.sha256) assert.ok(bytes.subarray(0, identity.covered).equals(original.subarray(0, identity.covered)), 'round ' + round);
  }
});

test('native files are read through one descriptor: no links, no blocking special files, bounded size', async t => {
  const dir = await folder(t);
  const file = path.join(dir, 'regular.bin');
  await fs.writeFile(file, Buffer.alloc(1000, 7));
  assert.equal((await readRegular(file, 1000)).length, 1000);
  await assert.rejects(readRegular(file, 999), error => error.tooLarge === true);
  await fs.symlink(file, path.join(dir, 'link.bin'));
  await assert.rejects(readRegular(path.join(dir, 'link.bin'), 1000), error => error.code === 'ELOOP');
  execFileSync('/usr/bin/mkfifo', [path.join(dir, 'pipe.bin')]);
  const started = Date.now();
  await assert.rejects(readRegular(path.join(dir, 'pipe.bin'), 1000), /regular/);
  assert.ok(Date.now() - started < 2000, 'a FIFO without a writer does not block');
});

test('only a native record of the exact recorded shape is valid', () => {
  const record = { format: NATIVE_FORMAT, sha256: 'a'.repeat(64), covered: 4096 };
  assert.equal(validNativeRecord(record, 8192), true);
  for (const bad of [null, true, [], { ...record, format: 'other/1' }, { ...record, sha256: 'A'.repeat(64) }, { ...record, covered: 8192 }, { ...record, covered: 16 }, { ...record, covered: 1.5 }, { ...record, extra: 1 }, { format: record.format, sha256: record.sha256 }]) {
    assert.equal(validNativeRecord(bad, 8192), false, JSON.stringify(bad));
  }
  assert.equal(nativeReadLimit(record, 8192), 4096 + MAX_SIGNATURE_BYTES);
});
