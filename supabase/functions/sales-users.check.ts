// Run with `npm run check`. Supabase is stubbed at fetch, so nothing leaves this machine.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Load the Edge Function in Node: resolve npm: imports from node_modules and capture its Deno.serve handler.
registerHooks({ resolve: (s, ctx, next) => next(s.replace(/^npm:(@supabase\/supabase-js)@[\d.]+/, '$1'), ctx) })
let handle!: (req: Request) => Promise<Response>
const env: Record<string, string> = { SUPABASE_URL: 'https://stub.invalid', SUPABASE_SECRET_KEYS: '{"default":"k"}' }
Object.assign(globalThis, { Deno: { env: { get: (k: string) => env[k] }, serve: (h: typeof handle) => { handle = h } } })
await import('./sales-users/index.ts')

const ID = '11111111-1111-4111-8111-111111111111'
let caller = { id: ID, role: 'owner', active: true, must_change_password: false }
let targetRole = 'sales'
let writes: string[] = []

globalThis.fetch = async (input, init) => {
  const { pathname, search } = new URL(input instanceof Request ? input.url : input)
  const method = init?.method ?? 'GET'
  if (method !== 'GET') writes.push(`${method} ${pathname}${pathname === '/rest/v1/leads' ? search : ''}`)
  if (pathname === '/auth/v1/user') return Response.json({ id: ID })
  if (pathname === '/auth/v1/admin/users' && method === 'GET') return Response.json({ users: [{ id: ID, email: 'o@x' }] })
  if (pathname.startsWith('/auth/v1/admin/users')) return Response.json({ id: ID })
  if (method !== 'GET') return new Response(null, { status: 204 })
  if (pathname === '/rest/v1/profiles') {
    if (search.includes('must_change_password')) return Response.json(caller)
    return Response.json(search.includes('select=role') ? { role: targetRole } : [{ ...caller, full_name: 'O', phone: '' }])
  }
  if (pathname === '/rest/v1/leads') return Response.json([{ assigned_to: ID, status: 'pl-1-won' }, { assigned_to: ID, status: 'pl-1-new' }])
  return Response.json([])
}

const call = async (method: string, path = '', body?: object, token = 't') => {
  writes = []
  const r = await handle(new Request(`https://site.invalid/sales-users${path}`, {
    method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body && JSON.stringify(body),
  }))
  return { status: r.status, body: await r.json() as any }
}

// Only an active manager with their own password gets in, and a refused call writes nothing.
for (const bad of [{ role: 'sales' }, { active: false }, { must_change_password: true }]) {
  const good = caller
  caller = { ...caller, ...bad }
  for (const [m, p] of [['GET', ''], ['POST', ''], ['PATCH', `/${ID}`], ['DELETE', `/${ID}`]])
    assert.equal((await call(m, p)).status, 403)
  assert.deepEqual(writes, [])
  caller = good
}
assert.equal((await call('GET', '', undefined, '')).status, 403)

const list = await call('GET')
assert.equal(list.status, 200)
assert.equal(list.body.users[0].assigned_leads_count, 2)
assert.equal(list.body.users[0].conversion_rate, 50)

assert.equal((await call('POST', '', { name: 'S' })).status, 400)
assert.equal((await call('POST', '', { name: 'S', email: 's@x', password: 'p' })).status, 201)
assert.deepEqual(writes, ['POST /auth/v1/admin/users', 'PATCH /rest/v1/profiles'])

// Deactivating also bans the login, frees the open leads only and hands pending tasks to the caller.
assert.equal((await call('DELETE', `/${ID}`)).status, 200)
assert.equal(writes.length, 4)
assert.deepEqual([writes[0], writes[1], writes[3]], ['PATCH /rest/v1/profiles', `PUT /auth/v1/admin/users/${ID}`, 'PATCH /rest/v1/tasks'])
assert.equal(decodeURIComponent(writes[2]), `PATCH /rest/v1/leads?assigned_to=eq.${ID}&status=not.like.%-won&status=not.like.%-lost`)

// Managers cannot be edited through this endpoint.
targetRole = 'owner'
assert.equal((await call('PATCH', `/${ID}`, { password: 'x' })).status, 403)
assert.deepEqual(writes, [])

// Browser preflight carries no token and must allow the methods the Team page uses.
const pre = await handle(new Request('https://site.invalid/sales-users', { method: 'OPTIONS' }))
assert.equal(pre.status, 200)
assert.match(pre.headers.get('access-control-allow-methods')!, /PATCH.*DELETE/)
assert.match(pre.headers.get('access-control-allow-headers')!, /authorization.*apikey/)

// Legacy projects have only the service_role variable; with no key at all it fails closed.
delete env.SUPABASE_SECRET_KEYS
assert.equal((await call('GET')).status, 500)
env.SUPABASE_SERVICE_ROLE_KEY = 'k'
assert.equal((await call('GET')).status, 200)

console.log('sales-users function ok')
