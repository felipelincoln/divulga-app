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
      // O front chama o caminho relativo `/trpc`; aqui redirecionamos p/ a API
      // (apps/api em :3000), evitando CORS no dev.
      '/trpc': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      // SSE: streams ao vivo (QR de sessão, saldo, status de disparo). O
      // EventSource do client abre `/stream/...` relativo; o proxy encaminha p/
      // a API. http-proxy faz streaming por padrão; desligamos qualquer timeout
      // para não derrubar a conexão de longa duração.
      '/stream': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        // sem timeout: o canal SSE fica aberto (heartbeat a cada 25s).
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
