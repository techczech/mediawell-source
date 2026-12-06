'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

async function writeAtomicFile(filename, bytes, { prefix, sync = false, publishByLink, beforePublish }) {
  const temporary = path.join(path.dirname(filename), `${prefix}${randomBytes(12).toString('hex')}.tmp`);
  let ownedStage = false;
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    ownedStage = true;
    try {
      await file.writeFile(bytes);
      if (sync) await file.sync();
    } finally {
      await file.close();
    }
    if (beforePublish) await beforePublish();
    if (publishByLink) {
      // Publishing a hard link leaves the stage name for this writer to remove.
      await publishByLink(temporary, filename);
    } else {
      await fs.rename(temporary, filename);
      ownedStage = false;
    }
  } finally {
    if (ownedStage) await fs.rm(temporary, { force: true });
  }
}

module.exports = { writeAtomicFile };
