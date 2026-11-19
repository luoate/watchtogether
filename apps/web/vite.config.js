import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    // The Worker is the only server. Run it locally with `npm run dev:api` and
    // proxy /api so the browser sees one origin, exactly like production.
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  // The shared package is plain ESM source in the workspace; let Vite
  // transform it instead of trying to pre-bundle it.
  optimizeDeps: {
    exclude: ['@wt/shared'],
  },
});
