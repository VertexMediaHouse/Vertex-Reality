import { defineConfig, loadEnv, type Connect, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { handleAdminApi } from './src/server/adminApi.ts'

// Node request in, fetch-style Response out: the same handler the Cloudflare Worker runs.
const adminApi: Connect.NextHandleFunction = async (req, res, next) => {
  if (!req.url?.startsWith('/api/admin/')) return next()
  let body = ''
  for await (const chunk of req) body += chunk
  const r = await handleAdminApi(new Request(new URL(req.url, 'http://localhost'), {
    method: req.method,
    headers: { authorization: req.headers.authorization ?? '' },
    body: body || undefined,
  }), loadEnv('', process.cwd(), ''))
  res.writeHead(r.status, Object.fromEntries(r.headers))
  res.end(await r.text())
}

const adminApiPlugin = (): Plugin => ({
  name: 'admin-api-middleware',
  configureServer: s => { s.middlewares.use(adminApi) },
  configurePreviewServer: s => { s.middlewares.use(adminApi) },
})

export default defineConfig({
  server: {
    host: true,
    allowedHosts: true,
  },
  preview: {
    host: true,
    allowedHosts: ['rice-raises-even-acknowledged.trycloudflare.com'],
  },
  plugins: [react(), tailwindcss(), adminApiPlugin()],
})