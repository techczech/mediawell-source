import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { pdfjsAssets } from './vite.pdfjs';
export default defineConfig({ plugins: [react(), tailwindcss(), pdfjsAssets()] });
