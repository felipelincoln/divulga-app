import path from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
    }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    proxy: {
      // The front calls the relative path `/trpc`; here we redirect it to the API
      // (apps/api on :3000), avoiding CORS in dev.
      '/trpc': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      // SSE: live streams (session QR, balance, blast status). The client's
      // EventSource opens a relative `/stream/...`; the proxy forwards it to the
      // API. http-proxy streams by default; we disable any timeout so the
      // long-lived connection isn't dropped.
      '/stream': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        // no timeout: the SSE channel stays open (heartbeat every 25s).
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
})
