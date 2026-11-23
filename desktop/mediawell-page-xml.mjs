// Only main handles the path the person chose, and sends a bounded snapshot to the local engine.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { BrowseRefused } from './mediawell-browse.mjs';

const MAX_BYTES = 1024 * 1024;
const TOO_BIG = 'Choose a PAGE XML file of up to 1 MiB.';
const UNREADABLE = 'Choose one readable local PAGE XML file.';

export async function readPageXml(filename) {
  if (typeof filename !== 'string' || extname(filename).toLowerCase() !== '.xml') throw new BrowseRefused(UNREADABLE);
  try {
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) throw new BrowseRefused(UNREADABLE);
      if (before.size > MAX_BYTES) throw new BrowseRefused(TOO_BIG);
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (BigInt(used) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new BrowseRefused('The XML file changed while it was being read. Choose it again.');
      }
      return buffer.subarray(0, used).toString('base64');
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof BrowseRefused) throw error;
    throw new BrowseRefused(UNREADABLE);
  }
}
