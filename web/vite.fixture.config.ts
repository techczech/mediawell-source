import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { pdfjsAssets } from './vite.pdfjs';
export default defineConfig({ base: './', plugins: [react(), tailwindcss(), pdfjsAssets()], build: { outDir: process.env.MW_FIXTURE_OUT || '/tmp/mwfixture', emptyOutDir: true, rollupOptions: { input: ['src/vault-screens.test.html', 'src/document-screens.test.html', 'src/models-screens.test.html', 'src/process-failures.test.html', 'src/process-running.test.html', 'src/process-complete.test.html', 'src/settings-storage.test.html'] } } });
