/// <reference types="vitest/config" />
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin, type ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'
import { localProxyHeaders } from './server/http/localProxy'
import tailwindcss from '@tailwindcss/vite'
import { DEV_LOCALHOST_TOKEN, readDotEnvValue, resolveBindHost } from './server/http/bind'
import { formatBuildMetaContent, resolveBuildInfo } from './server/http/buildInfo'

// The 挥手研究 console (huishou-research.html -> src/huishouResearchMain.tsx) is
// a private strategy entry, gitignored in the public repo. Only register it as a
// build input when the file is actually present, so a clean public checkout
// still builds. `process.cwd()` is the Vite root here (no `root` override).
const buildInput: Record<string, string> = { main: 'index.html' }
if (existsSync(resolve(process.cwd(), 'huishou-research.html'))) {
  buildInput.huishouResearch = 'huishou-research.html'
}

// Use the IPv4 loopback explicitly on Windows. localhost may resolve to
// ::1 while Express is listening on IPv4, surfacing as Failed to fetch.
const apiTarget = process.env.VITE_API_TARGET ?? 'http://127.0.0.1:3002'

function localApiToken(): string {
  const fromFile = readDotEnvValue(resolve(process.cwd(), 'server/.env'), 'WAX_WANE_API_TOKEN')
  return (process.env.WAX_WANE_API_TOKEN ?? fromFile ?? '').trim() || DEV_LOCALHOST_TOKEN
}

function localBindHost(): string {
  const fromFile = readDotEnvValue(resolve(process.cwd(), 'server/.env'), 'WAX_WANE_BIND')
  return resolveBindHost(process.env.WAX_WANE_BIND ?? fromFile)
}

// The token stays in the dev server. It is never written into the client bundle.
function apiProxy(token: string): ProxyOptions {
  return {
    target: apiTarget,
    configure: (proxy) => {
      proxy.on('proxyReq', (proxyReq, req) => {
        const headers = localProxyHeaders(req.socket.remoteAddress, req.headers, apiTarget, token)
        for (const [name, value] of Object.entries(headers)) proxyReq.setHeader(name, value)
      })
    },
  }
}

function waxWaneBuildInfoPlugin(): Plugin {
  const info = resolveBuildInfo({ cwd: process.cwd() })
  return {
    name: 'wax-wane-build-info',
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: {
            name: 'wax-wane-build',
            content: formatBuildMetaContent(info),
          },
          injectTo: 'head',
        },
      ]
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'build-info.json',
        source: `${JSON.stringify(info, null, 2)}\n`,
      })
    },
  }
}

export default defineConfig(() => {
  const host = localBindHost()
  const token = localApiToken()
  const proxy = apiProxy(token)
  return {
  plugins: [react(), tailwindcss(), waxWaneBuildInfoPlugin()],
  resolve: {
    alias: {
      '@': '/src',
    },
  },
  server: {
    host,
    port: 3000,
    fs: {
      deny: [
        '.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/server/data/**',
        '**/docs/{n,v13-research,妖股形态}/**', '**/server/knowledge/teacher/**',
        '**/skills/analyze-huishou-trading/**',
      ],
    },
    headers: {
      // Avoid a corrupted/304'd Vite module leaving the dev app blank.
      'Cache-Control': 'no-store',
    },
    proxy: {
      '/api': proxy,
    },
  },
  preview: {
    host,
    proxy: {
      '/api': proxy,
    },
  },
  build: {
    rollupOptions: {
      input: buildInput,
      output: {
        // Split rarely-changing vendor code into cacheable chunks so app-code
        // changes don't invalidate the whole bundle. xlsx is excluded here:
        // it is dynamically imported in engine/csvParser.ts and code-splits on its own.
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/')
          if (!normalized.includes('node_modules')) return undefined
          // Let rollup keep xlsx in its own lazy chunk (dynamic import target);
          // assigning it a manual chunk would pull it back into the eager bundle.
          if (normalized.includes('node_modules/xlsx/')) return undefined
          if (
            /node_modules\/(react|react-dom|scheduler|react-router|react-router-dom)\//.test(
              normalized,
            )
          ) {
            return 'react-vendor'
          }
          if (/node_modules\/(recharts|victory-vendor|d3-[^/]+|recharts-scale)\//.test(normalized)) {
            return 'charts'
          }
          if (normalized.includes('node_modules/phosphor-react/')) {
            return 'icons'
          }
          return 'vendor'
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Frontend tests live in src/ and run under jsdom. Server tests
    // (server/**/*.test.ts) use their own Node runner, so scope vitest to src/.
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
  },
  }
})
