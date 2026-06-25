/// <reference types="vitest/config" />
import path from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import { playwright } from '@vitest/browser-playwright'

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
  test: {
    silent: 'passed-only',
    unstubEnvs: true,
    browser: {
      enabled: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
    coverage: {
      // include: ['src/**/*.{js,jsx,ts,tsx}'], // Uncomment to expand the report to all src/**/* so untested modules appear as 0% coverage.
      exclude: [
        'src/components/ui/**',
        'src/assets/**',
        'src/tanstack-table.d.ts',
        'src/routeTree.gen.ts',
        'src/test-utils/**',
        'src/routes/**',
      ],
    },
  },
})
