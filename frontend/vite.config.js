import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 3000,
    fs: { allow: ['.', '../shared'] },
    proxy: {
      '^/(library|songs|imports|sources|sessions|history|leaderboard|video|audio|health)(/|\\?|$)':
        process.env.VITE_PROXY_TARGET || 'http://127.0.0.1:8081',
    },
  },
});
