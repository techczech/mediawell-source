'use strict';
// A content identity for native libraries that survives code signing, used only for the
// native files the bundled basic engine's manifest names (docs/adr/decision-mediawell-
// bundled-native-integrity.md). Packaging re-signs nested Mach-O files: codesign replaces
// the signature blob at the end of the file and updates three size fields that describe
// it. Everything else must stay byte-identical to the staged file.
//
// Supported layout (anything else is 'unsupported'; callers then compare raw bytes only):
//   a thin 64-bit little-endian arm64 Mach-O (MH_EXECUTE, MH_DYLIB or MH_BUNDLE) whose
//   load commands are all of the known kinds below and lie wholly inside sizeofcmds;
//   exactly one LC_CODE_SIGNATURE and one __LINKEDIT segment; the signature blob is the
//   last thing in the file (dataoff 16-aligned, after the load commands, dataoff +
//   datasize = file length) and starts with an embedded-signature superblob header;
//   __LINKEDIT ends at the file end with vmsize = filesize rounded up to 16 KiB; every
//   other segment, section, relocation and link-edit table ends at or before dataoff.
// The identity is SHA-256 over a format tag and bytes [0, dataoff) with __LINKEDIT's
// vmsize and filesize and the signature's datasize read as zero. Those three fields are
// then fully determined by the file length, so the only bytes outside the identity are
// the signature region itself, which no load command may reference. Whether that
// signature is valid is the operating system's and codesign's concern, never this one.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const { createHash } = require('node:crypto');

const NATIVE_FORMAT = 'mediawell-macho-arm64-unsigned-content/1';
const MAX_NATIVE_BYTES = 128 * 1024 * 1024;
// Room a re-signed file may need beyond its covered bytes (code directories, entitlements,
// a future Developer ID certificate chain); bounds what a verifier reads.
const MAX_SIGNATURE_BYTES = 2 * 1024 * 1024;
const MAX_COMMANDS = 1024;
const PAGE = 0x4000;
const HASH = /^[a-f0-9]{64}$/;

const MH_MAGIC_64 = 0xfeedfacf, CPU_TYPE_ARM64 = 0x0100000c, CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const FILETYPES = new Set([0x2, 0x6, 0x8]);
// Any Mach-O or universal magic in either byte order: such a file is native, supported or not.
const NATIVE_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
const LC = { SYMTAB: 0x2, DYSYMTAB: 0xb, LOAD_DYLIB: 0xc, ID_DYLIB: 0xd, LOAD_DYLINKER: 0xe, SEGMENT_64: 0x19, UUID: 0x1b, CODE_SIGNATURE: 0x1d,
  FUNCTION_STARTS: 0x26, DATA_IN_CODE: 0x29, SOURCE_VERSION: 0x2a, BUILD_VERSION: 0x32, LOAD_WEAK_DYLIB: 0x80000018, RPATH: 0x8000001c,
  DYLD_INFO_ONLY: 0x80000022, MAIN: 0x80000028, DYLD_EXPORTS_TRIE: 0x80000033, DYLD_CHAINED_FIXUPS: 0x80000034 };
const LINKEDIT_DATA = new Set([LC.CODE_SIGNATURE, LC.FUNCTION_STARTS, LC.DATA_IN_CODE, LC.DYLD_EXPORTS_TRIE, LC.DYLD_CHAINED_FIXUPS]);
const DYLIB = new Set([LC.LOAD_DYLIB, LC.ID_DYLIB, LC.LOAD_WEAK_DYLIB]);
const ZEROFILL = new Set([0x1, 0xc, 0x12]);
const LINKEDIT_NAME = Buffer.concat([Buffer.from('__LINKEDIT'), Buffer.alloc(6)]);

const isNative = bytes => bytes.length >= 4 && (NATIVE_MAGICS.has(bytes.readUInt32LE(0)) || NATIVE_MAGICS.has(bytes.readUInt32BE(0)));

class Unsupported extends Error {}
const refuse = reason => { throw new Unsupported(reason); };

// null for a file that is not native at all; { unsupported } for a native file outside the
// supported layout (including any malformed one); otherwise { native: { format, sha256,
// covered } }. Reads only inside `bytes`; never throws for any input.
function nativeIdentity(bytes) {
  if (!Buffer.isBuffer(bytes) || !isNative(bytes)) return null;
  try { return { native: identify(bytes) }; }
  catch (error) { if (error instanceof Unsupported) return { unsupported: error.message }; return { unsupported: 'unreadable' }; }
}

function identify(bytes) {
  const length = bytes.length;
  if (length < 32 || length > MAX_NATIVE_BYTES) refuse('size');
  if (bytes.readUInt32LE(0) !== MH_MAGIC_64) refuse('format');
  if (bytes.readUInt32LE(4) !== CPU_TYPE_ARM64) refuse('architecture');
  if (!FILETYPES.has(bytes.readUInt32LE(12))) refuse('filetype');
  const ncmds = bytes.readUInt32LE(16), sizeofcmds = bytes.readUInt32LE(20);
  if (ncmds < 1 || ncmds > MAX_COMMANDS || sizeofcmds < 8 * ncmds || 32 + sizeofcmds > length) refuse('commands');
  const end = 32 + sizeofcmds, commands = [];
  let offset = 32;
  for (let n = 0; n < ncmds; n++) {
    if (offset + 8 > end) refuse('commands');
    const cmd = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || size % 8 || offset + size > end) refuse('commands');
    commands.push({ cmd, offset, size });
    offset += size;
  }
  if (offset !== end) refuse('commands');
  const u32 = at => bytes.readUInt32LE(at);
  // u64 fields as numbers; anything this large cannot describe a bounded file.
  const u64 = at => { const value = bytes.readBigUInt64LE(at); if (value > BigInt(MAX_NATIVE_BYTES) * 2n) refuse('range'); return Number(value); };

  const signatures = commands.filter(c => c.cmd === LC.CODE_SIGNATURE);
  if (signatures.length !== 1 || signatures[0].size !== 16) refuse('signature');
  const signature = signatures[0];
  const dataoff = u32(signature.offset + 8), datasize = u32(signature.offset + 12);
  if (dataoff % 16 || dataoff < end || datasize < 12 || dataoff + datasize !== length) refuse('signature');
  if (bytes.readUInt32BE(dataoff) !== CSMAGIC_EMBEDDED_SIGNATURE) refuse('signature');
  const blob = bytes.readUInt32BE(dataoff + 4);
  if (blob < 12 || blob > datasize) refuse('signature');
  // Every file range a load command names must end at or before the signature.
  const within = (start, count, unit = 1) => { if (start + count * unit > dataoff) refuse('range'); };

  let linkedit = null;
  const segments = [];
  for (const { cmd, offset: at, size } of commands) {
    if (cmd === LC.SEGMENT_64) {
      if (size < 72) refuse('segment');
      const nsects = u32(at + 64);
      if (size !== 72 + 80 * nsects) refuse('segment');
      // vmaddr and vmsize are covered bytes (a __PAGEZERO vmsize is 4 GiB); only file extents are read.
      const segment = { at, fileoff: u64(at + 40), filesize: u64(at + 48), nsects };
      if (bytes.subarray(at + 8, at + 24).equals(LINKEDIT_NAME)) { if (linkedit) refuse('segment'); linkedit = { ...segment, vmsize: bytes.readBigUInt64LE(at + 32) }; continue; }
      segments.push(segment);
      for (let s = 0; s < nsects; s++) {
        const section = at + 72 + 80 * s;
        if (!ZEROFILL.has(u32(section + 64) & 0xff)) within(u32(section + 48), u64(section + 40));
        within(u32(section + 56), u32(section + 60), 8);
      }
    } else if (LINKEDIT_DATA.has(cmd)) {
      if (size !== 16) refuse('command');
      if (cmd !== LC.CODE_SIGNATURE) within(u32(at + 8), u32(at + 12));
    } else if (cmd === LC.SYMTAB) {
      if (size !== 24) refuse('command');
      within(u32(at + 8), u32(at + 12), 16);
      within(u32(at + 16), u32(at + 20));
    } else if (cmd === LC.DYSYMTAB) {
      if (size !== 80) refuse('command');
      for (const [field, unit] of [[32, 8], [40, 56], [48, 4], [56, 4], [64, 8], [72, 8]]) within(u32(at + field), u32(at + field + 4), unit);
    } else if (cmd === LC.DYLD_INFO_ONLY) {
      if (size !== 48) refuse('command');
      for (let field = 8; field < 48; field += 8) within(u32(at + field), u32(at + field + 4));
    } else if (DYLIB.has(cmd)) {
      if (size < 24 || u32(at + 8) < 24 || u32(at + 8) >= size) refuse('command');
    } else if (cmd === LC.RPATH || cmd === LC.LOAD_DYLINKER) {
      if (size < 16 || u32(at + 8) < 12 || u32(at + 8) >= size) refuse('command');
    } else if (cmd === LC.UUID) {
      if (size !== 24) refuse('command');
    } else if (cmd === LC.SOURCE_VERSION) {
      if (size !== 16) refuse('command');
    } else if (cmd === LC.BUILD_VERSION) {
      if (size < 24 || size !== 24 + 8 * u32(at + 20)) refuse('command');
    } else if (cmd === LC.MAIN) {
      if (size !== 24 || u64(at + 8) >= dataoff) refuse('command');
    } else refuse('command 0x' + cmd.toString(16));
  }
  if (!linkedit || linkedit.nsects !== 0) refuse('linkedit');
  if (linkedit.fileoff > dataoff || linkedit.fileoff + linkedit.filesize !== length) refuse('linkedit');
  if (linkedit.vmsize !== BigInt(Math.ceil(linkedit.filesize / PAGE) * PAGE)) refuse('linkedit');
  for (const segment of segments) if (segment.fileoff + segment.filesize > linkedit.fileoff) refuse('range');

  // Bytes [0, dataoff) in order, with the three signature-derived size fields as zeros.
  const zeroed = [[linkedit.at + 32, 8], [linkedit.at + 48, 8], [signature.offset + 12, 4]].sort((a, b) => a[0] - b[0]);
  const hash = createHash('sha256').update(NATIVE_FORMAT + '\0');
  let cursor = 0;
  for (const [start, count] of zeroed) { hash.update(bytes.subarray(cursor, start)); hash.update(Buffer.alloc(count)); cursor = start + count; }
  hash.update(bytes.subarray(cursor, dataoff));
  return { format: NATIVE_FORMAT, sha256: hash.digest('hex'), covered: dataoff };
}

// A recorded native identity of the expected shape (staging writes exactly these keys).
const validNativeRecord = (record, bytes) => Boolean(record) && typeof record === 'object' && !Array.isArray(record)
  && Object.keys(record).sort().join(',') === 'covered,format,sha256' && record.format === NATIVE_FORMAT && HASH.test(record.sha256)
  && Number.isSafeInteger(record.covered) && record.covered >= 32 && record.covered < bytes && bytes <= MAX_NATIVE_BYTES;

// Whether `bytes` carry the recorded identity.
function matchesNative(bytes, record) {
  const found = nativeIdentity(bytes)?.native;
  return Boolean(found) && found.format === record.format && found.sha256 === record.sha256 && found.covered === record.covered;
}

// A whole regular file, read through one descriptor that never follows a link or blocks
// on a special file, refused when it is larger than `limit` or changes length while read.
async function readRegular(filename, limit) {
  const handle = await fs.open(filename, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW | fss.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Not a regular file.');
    if (stat.size > limit) throw Object.assign(new Error('Too large.'), { tooLarge: true });
    const buffer = Buffer.alloc(stat.size);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (!bytesRead) throw new Error('File shrank while read.');
      filled += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, filled)).bytesRead) throw new Error('File grew while read.');
    return buffer;
  } finally { await handle.close(); }
}

// Bytes a verifier reads for a recorded native file: its staged length or its covered
// bytes plus a bounded signature, whichever is larger.
const nativeReadLimit = (record, bytes) => Math.min(MAX_NATIVE_BYTES, Math.max(bytes, record.covered + MAX_SIGNATURE_BYTES));

module.exports = { NATIVE_FORMAT, MAX_NATIVE_BYTES, MAX_SIGNATURE_BYTES, nativeIdentity, matchesNative, validNativeRecord, readRegular, nativeReadLimit, isNative };
