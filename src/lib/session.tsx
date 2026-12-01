// Real Supabase Auth. The signed-in user is their `profiles` row, which the on_auth_user_created
// trigger creates on sign-up (the first account becomes the owner).
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation } from 'react-router'
import { supabase } from './supabase'
import { db, refresh } from './db'
import { inSalesArea, isManager } from './rules'
import type { Profile } from './types'

interface Ctx {
  user: Profile | null
  actualUser: Profile | null
  isImpersonating: boolean
  startImpersonating: (target: Partial<Profile> & { id: string }) => void
  stopImpersonating: () => void
  /** Signed in but no active profile row (deactivated). */
  blocked: boolean
  mustChangePassword: boolean
  changePassword: (newPassword: string) => Promise<string | null>
  signIn: (email: string, password: string) => Promise<string | null>
  signOut: () => void
}
const SessionCtx = createContext<Ctx | null>(null)
const IMPERSONATE_KEY = 'vertex_reality_impersonated_user'

export const useProfiles = () =>
  useQuery({ queryKey: ['profiles'], queryFn: () => Promise.resolve(db.profiles), initialData: () => db.profiles })

export function SessionProvider({ children }: { children: ReactNode }) {
  const [userId, setUserId] = useState<string | null>(null)
  // Only the id is stored; the profile is looked up fresh, and only a manager may impersonate.
  const [impersonatedId, setImpersonatedId] = useState<string | null>(() => {
    try { return sessionStorage.getItem(IMPERSONATE_KEY) } catch { return null }
  })
  // The mirror has to be filled before the first render: the public pages and stages.ts read `db`
  // synchronously, with no hook to suspend on.
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  /** Whose data is in the mirror. A token refresh for the same person does not need a full reload. */
  const loadedFor = useRef<string | null | undefined>(undefined)
  const [profiles, setProfiles] = useState<Profile[]>(db.profiles)
  const qc = useQueryClient()
  const { pathname } = useLocation()

  useEffect(() => {
    let live = true
    const sync = async (id: string | null) => {
      // A failed refresh (project unreachable) must not leave the app stuck on a blank screen.
      const failure = await refresh().then(() => null, e => e as Error)
      if (failure) console.error('Supabase load failed:', failure)
      if (!id) {
        // Visitors get listings without internal specs (brokerage). Until that migration runs, the table read above stands.
        const pub = await supabase.rpc('public_properties')
        if (!pub.error && Array.isArray(pub.data)) db.properties = pub.data
      }
      if (!live) return
      loadedFor.current = failure ? undefined : id
      // Signed in but nothing loaded is a connection problem, not a blocked account.
      setFailed(!!id && !!failure && !db.profiles.length)
      setProfiles([...db.profiles])
      setUserId(id)
      if (!id) clearImpersonation()

      setReady(true)
    }
    supabase.auth.getSession().then(async ({ error }) => {
      // A stale saved session (revoked, password changed, user deleted) makes the token refresh 400.
      // Drop it locally so the next load starts clean at the login screen instead of retrying it.
      if (error) await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
    })
    // Fires INITIAL_SESSION on subscribe, signed in or not, so this does the first load too.
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) { if (loadedFor.current !== session.user.id) void sync(session.user.id) }
      else { qc.clear(); void sync(null) }
    })
    return () => { live = false; sub.subscription.unsubscribe() }
  }, [qc])

  // Leads arrive from outside this tab (public form), so re-pull the mirror whenever the tab regains focus.
  useEffect(() => {
    const onFocus = () => {
      // Switching tabs fires both events at once; one reload is enough.
      if (document.visibilityState !== 'visible' || Date.now() - last < 5000) return
      last = Date.now()
      refresh().catch(() => {}).then(() => { setProfiles([...db.profiles]); void qc.invalidateQueries() })
    }
    let last = 0
    document.addEventListener('visibilitychange', onFocus)
    window.addEventListener('focus', onFocus)
    return () => { document.removeEventListener('visibilitychange', onFocus); window.removeEventListener('focus', onFocus) }
  }, [qc])

  const actualUser = profiles.find(p => p.id === userId && p.active) ?? null
  // The database enforces this flag too (my_role() is NULL until the password changes).
  const mustChangePassword = !!actualUser?.must_change_password
  // Tied to the URL, so leaving the sales area any way (Back, a link, a typed address) restores the real user.
  const impersonatedUser = actualUser && isManager(actualUser) && inSalesArea(pathname)
    ? profiles.find(p => p.id === impersonatedId && p.active && p.role === 'sales') ?? null
    : null
  const effectiveUser = impersonatedUser ?? actualUser

  const clearImpersonation = () => {
    setImpersonatedId(null)
    try { sessionStorage.removeItem(IMPERSONATE_KEY) } catch { /* storage blocked */ }
  }

  const startImpersonating = (target: { id: string }) => {
    setImpersonatedId(target.id)
    try { sessionStorage.setItem(IMPERSONATE_KEY, target.id) } catch { /* storage blocked */ }
    void qc.invalidateQueries()
  }

  const stopImpersonating = () => {
    clearImpersonation()
    void qc.invalidateQueries()
  }

  const changePassword = async (newPassword: string) => {
    const { error } = await supabase.auth.updateUser({ password: newPassword })
    if (error) return error.message
    // A trigger on auth.users cleared must_change_password; re-pull so the profile (and RLS data) catch up.
    await refresh().catch(() => {})
    setProfiles([...db.profiles])
    void qc.invalidateQueries()
    return null
  }

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
    return error ? error.message : null
  }

  const signOut = () => {
    clearImpersonation()
    void supabase.auth.signOut()
  }

  if (!ready) return <p role="status" className="p-10 text-center text-sm text-slate-500">Loading…</p>
  if (failed)
    return (
      <div role="alert" className="p-10 text-center text-sm text-slate-600">
        <p>Could not load your data. Check your connection and try again.</p>
        <button type="button" onClick={() => location.reload()} className="mt-3 font-semibold text-slate-900 underline">Try again</button>
      </div>
    )

  return (
    <SessionCtx.Provider
      value={{
        user: effectiveUser,
        actualUser,
        isImpersonating: !!impersonatedUser,
        startImpersonating,
        stopImpersonating,
        blocked: !!userId && !actualUser,
        mustChangePassword,
        changePassword,
        signIn,
        signOut,
      }}
    >
      {children}
    </SessionCtx.Provider>
  )
}

export const useSession = () => useContext(SessionCtx)!

/** Only valid under <RequireAuth>. */
export const useUser = () => useSession().user!

/** Route prefix of the area the page is rendered in: '/sales' for the sales module, '' for admin. */
export const useBase = () => (inSalesArea(useLocation().pathname) ? '/sales' : '')
