'use strict';
// What the CLI's document verbs need inside app.asar. The builder's entry for PDF.js is a glob, which the inspector can
// only check for what happens to be present, so the required set comes from the installed pinned distribution: its
// library, and every file of its character maps, image decoders and colour profiles.
const fs = require('node:fs');
const path = require('node:path');

const PACKAGE = 'node_modules/pdfjs-dist';

function requiredPdfjsFiles(root) {
  const installed = JSON.parse(fs.readFileSync(path.join(root, PACKAGE, 'package.json'), 'utf8')).version;
  const pinned = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies['pdfjs-dist'];
  if (installed !== pinned) throw new Error(`PDF.js ${installed} is installed; ${pinned} is pinned.`);
  const folders = ['cmaps', 'wasm', 'iccs'].flatMap(folder => {
    const names = fs.readdirSync(path.join(root, PACKAGE, folder), { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => `${folder}/${entry.name}`);
    if (!names.length) throw new Error(`The installed PDF.js has no ${folder}.`);
    return names;
  });
  return ['package.json', 'LICENSE', 'legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs', ...folders].map(file => `${PACKAGE}/${file}`);
}

const missingPdfjsFiles = (root, files) => { const present = new Set(files); return requiredPdfjsFiles(root).filter(file => !present.has(file)); };

module.exports = { requiredPdfjsFiles, missingPdfjsFiles };
