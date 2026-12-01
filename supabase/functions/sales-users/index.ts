// Sales-user management: a Supabase Edge Function named "sales-users". Single file, so it can be pasted into
// the dashboard editor. Supabase injects the URL and keys; there is nothing to configure.
// Lead assignment is not here: it is the assign_leads() SQL function, called straight from the browser.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { corsHeaders } from 'npm:@supabase/supabase-js@2.119.0/cors'

declare const Deno: { env: { get(k: string): string | undefined }; serve(h: (req: Request) => Promise<Response>): void }

const MANAGER_ROLES = ['owner', 'admin', 'manager']
const BAN_FOREVER = '876000h'

function getSupabaseAdmin() {
  // New projects get named sb_secret_ keys as JSON; the legacy service_role variable is the fallback.
  const keys: Record<string, string> = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}')
  const url = Deno.env.get('SUPABASE_URL')
  const key = keys.default ?? Object.values(keys)[0] ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) throw new Error('Supabase URL or Service Role Key missing in server environment')
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
}

async function parseBody(req: Request): Promise<any> {
  const data = await req.text()
  return data ? JSON.parse(data) : {}
}

const sendJson = (status: number, body: unknown) => Response.json(body, { status, headers: { ...corsHeaders, 'Cache-Control': 'no-store' } })

/** The caller's profile if their bearer token is valid and they are an active manager; otherwise null. */
async function authorize(sb: SupabaseClient, req: Request) {
  const token = req.headers.get('authorization')?.replace(/^Bearer /, '')
  if (!token) return null
  const { data } = await sb.auth.getUser(token)
  if (!data.user) return null
  const { data: p } = await sb.from('profiles').select('id, role, active, must_change_password').eq('id', data.user.id).single()
  return p && p.active && !p.must_change_password && MANAGER_ROLES.includes(p.role) ? p : null
}

/**
 * Deactivating bans the login, frees the rep's open leads back to the unassigned pool (won and lost
 * leads keep their owner for reports) and hands their pending tasks to the manager doing it.
 */
async function setActive(sb: SupabaseClient, id: string, active: boolean, callerId: string) {
  const { error } = await sb.auth.admin.updateUserById(id, { ban_duration: active ? 'none' : BAN_FOREVER })
  if (error) throw error
  if (!active) {
    const { error: e } = await sb.from('leads').update({ assigned_to: null }).eq('assigned_to', id)
      .not('status', 'like', '%-won').not('status', 'like', '%-lost')
    if (e) throw e
    const { error: t } = await sb.from('tasks').update({ assigned_to: callerId }).eq('assigned_to', id).eq('status', 'pending')
    if (t) throw t
  }
}

/** Every row's owner and status. PostgREST caps one response at 1000 rows. */
async function owners(sb: SupabaseClient, table: 'leads' | 'tasks') {
  const rows: { assigned_to: string | null; status: string }[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select('assigned_to, status').range(from, from + 999)
    if (error) throw error
    rows.push(...data)
    if (data.length < 1000) return rows
  }
}

Deno.serve(async req => {
  const path = new URL(req.url).pathname.replace(/^.*\/sales-users/, '') // '' or '/<user id>'
  const { method } = req
  if (method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const sb = getSupabaseAdmin()
    const caller = await authorize(sb, req)
    if (!caller) return sendJson(403, { error: 'Managers only' })

    if (path === '' && method === 'GET') {
      // ponytail: one page of 1000 auth users; loop on `page` if the team ever gets that big.
      const { data: authData, error: authErr } = await sb.auth.admin.listUsers({ perPage: 1000 })
      if (authErr) throw authErr
      const [{ data: profiles }, leads, tasks] = await Promise.all([
        sb.from('profiles').select('*'),
        owners(sb, 'leads'),
        owners(sb, 'tasks'),
      ])

      const users = authData.users.flatMap(u => {
        const p = profiles?.find(x => x.id === u.id)
        if (!p) return []
        const assigned = leads.filter(l => l.assigned_to === u.id)
        const won = assigned.filter(l => l.status.endsWith('-won')).length
        return [{
          id: u.id,
          email: u.email,
          full_name: p.full_name,
          phone: p.phone,
          role: p.role,
          active: p.active,
          is_sales: p.role === 'sales',
          last_login: u.last_sign_in_at || null,
          created_at: u.created_at,
          force_password_change: p.must_change_password,
          assigned_leads_count: assigned.length,
          open_tasks_count: tasks.filter(t => t.assigned_to === u.id && t.status === 'pending').length,
          won_deals: won,
          conversion_rate: assigned.length ? Math.round((won / assigned.length) * 100) : 0,
        }]
      })
      return sendJson(200, { users })
    }

    if (path === '' && method === 'POST') {
      const { name, email, password, phone = '', active = true, force_password_change = true } = await parseBody(req)
      if (!email || !password || !name) return sendJson(400, { error: 'Name, email, and password are required' })

      const { data: created, error: createErr } = await sb.auth.admin.createUser({
        email: email.trim().toLowerCase(),
        password,
        email_confirm: true,
        user_metadata: { full_name: name.trim(), phone: phone.trim() },
      })
      if (createErr) throw createErr
      const id = created.user.id

      // handle_new_user made an inactive sales row; this sets what the admin asked for.
      const { error: profErr } = await sb.from('profiles').update({
        full_name: name.trim(), phone: phone.trim(), role: 'sales', active: !!active,
        must_change_password: !!force_password_change, created_by: caller.id,
      }).eq('id', id)
      if (profErr) throw profErr
      if (!active) await setActive(sb, id, false, caller.id)

      return sendJson(201, { user: { id, email, full_name: name, phone, role: 'sales', active, force_password_change } })
    }

    const idMatch = path.match(/^\/([0-9a-f-]{36})$/)
    if (!idMatch) return sendJson(404, { error: 'Endpoint not found' })
    const id = idMatch[1]
    const { data: target } = await sb.from('profiles').select('role').eq('id', id).single()
    if (target?.role !== 'sales') return sendJson(403, { error: 'Only sales users can be managed here' })

    if (method === 'PATCH') {
      const { name, phone, active, password, force_password_change } = await parseBody(req)
      // Password first: its trigger clears must_change_password, the profile update below sets it again.
      if (password) {
        const { error } = await sb.auth.admin.updateUserById(id, { password })
        if (error) throw error
      }
      const prof: Record<string, unknown> = {}
      if (name !== undefined) prof.full_name = name
      if (phone !== undefined) prof.phone = phone
      if (active !== undefined) prof.active = !!active
      if (force_password_change !== undefined) prof.must_change_password = !!force_password_change
      if (Object.keys(prof).length) {
        const { error } = await sb.from('profiles').update(prof).eq('id', id)
        if (error) throw error
      }
      if (active !== undefined) await setActive(sb, id, !!active, caller.id)
      return sendJson(200, { success: true, id })
    }

    if (method === 'DELETE') {
      const { error } = await sb.from('profiles').update({ active: false }).eq('id', id)
      if (error) throw error
      await setActive(sb, id, false, caller.id)
      return sendJson(200, { success: true, id, soft_deleted: true })
    }

    return sendJson(404, { error: 'Endpoint not found' })
  } catch (err: any) {
    console.error('Admin API error:', err)
    return sendJson(500, { error: err.message || 'Internal server error' })
  }
})
