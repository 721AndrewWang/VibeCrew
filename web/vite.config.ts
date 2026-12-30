import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));
const api = `http://localhost:${process.env.CREW_PORT || 4321}`;

export default defineConfig({
  root,
  plugins: [react()],
  // highlight.js is reached only through a worker, which the dev server's scan at start does not follow: found later,
  // it would have the page reloaded at the first code block.
  optimizeDeps: { include: ['highlight.js/lib/common'] },
  server: {
    port: 5173,
    // No page of another port (a previewed dev server) reads Crew's API through this proxy.
    cors: false,
    proxy: {
      // Crew's API wants its access token (server/security.ts): the cookie the server's Local link sets for localhost comes along (cookies don't
      // tell ports apart). The proxy adds none itself: every process here could then use the API through it.
      '/api': api,
      '/ws': { target: api.replace('http', 'ws'), ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 3000,
  },
});
