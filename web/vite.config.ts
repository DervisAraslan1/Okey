import { defineConfig } from 'vite';
export default defineConfig({
  server: { host: true, port: 5173, proxy: { '/ws': { target: 'ws://127.0.0.1:8787', ws: true } } },
  build: { target: 'es2020', outDir: 'dist', emptyOutDir: true },
});
