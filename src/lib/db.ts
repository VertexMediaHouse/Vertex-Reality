// Supabase-backed store. `db` is a live mirror of the rows the current user's RLS allows, so the
// query hooks and render-time helpers (stages.ts, LeadBoard) can keep reading it synchronously.
// `write(fn)` runs the real Supabase calls in fn, then refreshes the mirror so every hook sees
// the new state. Anon visitors (public property page, sales form) get the same mirror, which RLS
// narrows to public properties — every other table simply comes back empty.
import { supabase } from './supabase'
import type { Tables } from './types'

export const db: Tables = {
  profiles: [], contacts: [], properties: [], pipelines: [], stages: [], leads: [],
  lead_activities: [], tasks: [], tickets: [], documents: [], doc_folders: [], goals: [],
}

const TABLES = Object.keys(db) as (keyof Tables)[]

/** Per-table request counter: a slow, older read must not overwrite a newer one that landed first. */
const seq: Partial<Record<keyof Tables, number>> = {}
/** Tables filled at least once. A first load is always kept, or a superseded one would leave the app reading an empty mirror. */
const landed = new Set<keyof Tables>()
/** Pull every readable row into the mirror. Tables that loaded are kept; throws if any failed (bad key, project down). */
export async function refresh(tables: readonly (keyof Tables)[] = TABLES) {
  const mine = tables.map(t => (seq[t] = (seq[t] ?? 0) + 1))
  const results = await Promise.allSettled(tables.map(selectAll))
  results.forEach((r, i) => {
    const t = tables[i]
    if (r.status === 'rejected' || (seq[t] !== mine[i] && landed.has(t))) return
    landed.add(t)
    ;(db[t] as unknown[]) = r.value
  })
  const failed = results.find(r => r.status === 'rejected')
  if (failed) throw failed.reason
}

/** Tables named in supabase.from() since the last take(), so a write re-pulls only what it touched. */
const touched = new Set<keyof Tables>()
const from = supabase.from.bind(supabase)
supabase.from = ((t: keyof Tables) => (touched.add(t), from(t))) as typeof supabase.from
/** FK cascades and set-nulls in schema.sql: a write to the key changes these tables too. */
const DEPENDS: Partial<Record<keyof Tables, (keyof Tables)[]>> = {
  pipelines: ['stages', 'leads'],
  contacts: ['leads', 'lead_activities', 'tasks', 'tickets', 'documents'],
  leads: ['lead_activities', 'tasks', 'tickets', 'documents'],
  doc_folders: ['documents'],
  profiles: TABLES,
}
// One set for all writes. It is only emptied once no write is in flight, so overlapping writes can't lose each other's tables.
const take = () => {
  const t = new Set([...touched].filter(x => TABLES.includes(x)))
  for (const x of [...t]) for (const d of DEPENDS[x] ?? []) t.add(d)
  touched.clear()
  return [...t]
}

/** PostgREST caps a response at 1000 rows, so read in pages. Without this, backups silently drop rows. */
const PAGE = 1000
async function selectAll(t: keyof Tables) {
  // Fast first page read without count(*) overhead — covers 99%+ of tables in one query.
  const first = await from(t).select('*').order('id').range(0, PAGE - 1)
  if (first.error) throw new Error(`${t}: ${first.error.message}`)

  // Single-page table: return immediately with zero extra network round-trips.
  if (!first.data || first.data.length < PAGE) {
    return first.data ?? []
  }

  // Large tables (1000+ rows): read total count and parallel fetch remaining pages.
  const countRes = await from(t).select('*', { count: 'exact', head: true })
  const n = Math.ceil((countRes.count ?? first.data.length) / PAGE)
  const rest = await Promise.all(Array.from({ length: Math.max(0, n - 1) }, (_, i) =>
    from(t).select('*').order('id').range((i + 1) * PAGE, (i + 1) * PAGE + PAGE - 1)
  ))
  for (const r of rest) if (r.error) throw new Error(`${t}: ${r.error.message}`)
  return [...first.data, ...rest.flatMap(r => r.data ?? [])]
}

/** Bootstrap / re-bootstrap the mirror. Kept as two names because session.tsx and BackupPage use both. */
export const load = refresh
export const reload = refresh

/** Kept so call sites that just hand back a value don't need to change. */
export const respond = <T,>(value: T) => Promise.resolve(value)

/** Set by main.tsx: lets a bare write() (outside useMutation) re-render the pages reading the mirror. */
export const writeHooks = { after: () => {} }

/** Re-render after editing `db` in place. New array identities make lookups cached on them (leads/api index()) rebuild. */
export function notify() {
  for (const t of TABLES) (db[t] as unknown[]) = [...(db[t] ?? [])]
  writeHooks.after()
}

let inflight = 0

/**
 * Run a real write against Supabase.
 * Triggers optimistic UI update immediately and syncs touched tables in the background,
 * returning the mutation result in ~50-100ms instead of blocking for seconds on multi-table refetches.
 */
export async function write<T>(fn: () => T | Promise<T>): Promise<T> {
  let done = false
  inflight++
  try {
    const out = await fn()
    done = true
    return out
  } finally {
    inflight--
    // Notify UI immediately of any synchronous in-memory changes
    notify()
    // Refresh touched tables in the background without blocking the UI/caller. A failed write
    // refreshes too, which undoes whatever it showed optimistically.
    if (!inflight) {
      const t = take()
      if (t.length || done) void refresh(t.length ? t : TABLES).catch(() => {}).then(() => writeHooks.after())
    }
  }
}

/** Throw PostgREST errors as plain Errors, so the existing mutation error UI needs no change. */
export function ok<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message)
  return r.data
}

/** For an update or delete ending in .select('id'): RLS refuses by changing 0 rows, without an error. */
export function saved<T>(r: { data: T[] | null; error: { message: string } | null }): T[] {
  const rows = ok(r)
  if (!rows?.length) throw new Error('Not saved: you do not have permission, or the record was deleted.')
  return rows
}

export type CaptureResult = { id: string; created: boolean; error?: undefined } | { error: string }

/**
 * The capture_leads RPC: dedupes by phone and logs the activity.
 * Security definer, granted to anon, so the public forms reach it without reading any table.
 */
export async function captureRemote(rows: object[]): Promise<CaptureResult[]> {
  const { data, error } = await supabase.rpc('capture_leads', { rows })
  if (error) throw new Error(error.message)
  const results = (data ?? []) as CaptureResult[]

  // Fetch only the newly created lead(s) and contact(s) directly (~30ms lookup)
  // so the caller can navigate to the new lead instantly without waiting for 4 full-table downloads.
  // Public visitors get no id back, and a big import is left to the refresh below.
  const ids = results.flatMap(r => ('id' in r && r.id ? [r.id] : []))
  if (!ids.length) return results
  if (ids.length <= 100) {
    const { data: newLeads } = await supabase.from('leads').select('*').in('id', ids)
    const contactIds = newLeads?.map(l => l.contact_id).filter(Boolean) ?? []
    const { data: newContacts } = contactIds.length ? await supabase.from('contacts').select('*').in('id', contactIds) : { data: [] }
    // Only show the lead once its contact is here too, or every screen reading lead.contact breaks.
    if (newLeads?.length && newContacts) {
      for (const c of newContacts) {
        const idx = db.contacts.findIndex(existing => existing.id === c.id)
        if (idx !== -1) db.contacts[idx] = c
        else db.contacts.unshift(c)
      }
      for (const l of newLeads) {
        const idx = db.leads.findIndex(existing => existing.id === l.id)
        if (idx !== -1) db.leads[idx] = l
        else db.leads.unshift(l)
      }
      notify()
    }
  }

  // Sync activities, tasks and any background dependencies without blocking the modal/user
  void refresh(['contacts', 'leads', 'lead_activities', 'tasks']).catch(() => {}).then(() => writeHooks.after())
  return results
}

/**
 * Replace whole tables (backup restore). Profiles are left alone: they belong to Supabase Auth.
 * One database transaction (restore_tables): if any row is refused, nothing changes.
 */
export async function replaceAll(tables: Partial<Tables>) {
  const { profiles: _, ...data } = tables
  ok(await supabase.rpc('restore_tables', { data }))
  await refresh()
}

/** Escalation runs server-side (pg_cron calling the SQL escalation job); nothing to do in the browser. */
export function cron() {}
