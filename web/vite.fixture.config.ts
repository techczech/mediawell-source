import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
export default defineConfig({ base: './', plugins: [react(), tailwindcss()], build: { outDir: '/tmp/mwfixture', emptyOutDir: true, rollupOptions: { input: 'src/vault-screens.test.html' } } });
