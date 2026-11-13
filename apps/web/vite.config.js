import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
  },
  // The shared package is plain ESM source in the workspace; let Vite
  // transform it instead of trying to pre-bundle it.
  optimizeDeps: {
    exclude: ['@wt/shared'],
  },
});
