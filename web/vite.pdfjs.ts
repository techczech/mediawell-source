// PDF.js's worker and data files, copied beside the build as `pdfjs/`: fonts for PDFs that do not embed theirs, character
// maps, colour profiles and image decoders. web/dist is what the engine serves and what the desktop package stages,
// so the reader finds them same-origin and offline.
import { cpSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Plugin } from 'vite';

export function pdfjsAssets(): Plugin {
  let out = '';
  return {
    name: 'pdfjs-assets', apply: 'build',
    configResolved(config) { out = path.resolve(config.root, config.build.outDir); },
    closeBundle() {
      const from = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
      for (const folder of ['standard_fonts', 'cmaps', 'iccs', 'wasm']) cpSync(path.join(from, folder), path.join(out, 'pdfjs', folder), { recursive: true });
      for (const file of ['LICENSE', 'build/pdf.worker.min.mjs']) cpSync(path.join(from, file), path.join(out, 'pdfjs', path.basename(file)));
    },
  };
}
