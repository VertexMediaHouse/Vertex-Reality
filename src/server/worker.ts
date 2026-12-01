// Cloudflare Worker entry (see wrangler.jsonc). Serves the built app and the admin API.
import { handleAdminApi, type AdminEnv } from './adminApi.ts'

interface Env extends AdminEnv { ASSETS: { fetch(req: Request): Promise<Response> } }

export default {
  fetch: (req: Request, env: Env) =>
    new URL(req.url).pathname.startsWith('/api/admin/') ? handleAdminApi(req, env) : env.ASSETS.fetch(req),
}
