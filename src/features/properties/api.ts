import { useMutation, useQuery } from '@tanstack/react-query'
import { captureRemote, db, ok, respond, write } from '../../lib/db'
import { supabase } from '../../lib/supabase'
import { isManager } from '../../lib/rules'
import { useUser } from '../../lib/session'
import { slugify } from '../../lib/format'
import type { Property } from '../../lib/types'

export type PropertyInput = Omit<Property, 'id' | 'slug' | 'created_at' | 'updated_at'>

export const shareUrl = (slug: string) => `${location.origin}/p/${slug}`

export const useProperties = () =>
  useQuery({ queryKey: ['properties'], queryFn: () => respond([...db.properties].sort((a, b) => b.updated_at.localeCompare(a.updated_at))) })

export const useProperty = (id: string | undefined) =>
  useQuery({ queryKey: ['property', id], enabled: !!id, queryFn: () => respond(db.properties.find(p => p.id === id) ?? null) })

/** Reads the one row directly: the public page is outside SessionProvider, so the mirror is never loaded there. */
export const usePublicProperty = (slug: string) =>
  useQuery({ queryKey: ['public-property', slug], retry: 1 /* supabase-js already retries network errors */, queryFn: async () => {
    // public_property() strips internal specs; the plain select is the fallback until that migration runs.
    const r = await supabase.rpc('public_property', { p_slug: slug })
    if (!r.error) return ((r.data as Property[] | null) ?? [])[0] ?? null
    return ok(await supabase.from('properties').select('*').eq('slug', slug).eq('is_public', true).maybeSingle()) as Property | null
  } })

/** slug is unique, so a repeated title gets -2, -3 ... appended. */
function nextSlug(title: string, locality: string) {
  const base = slugify(`${title} ${locality || ''}`) || 'property'
  let slug = base
  for (let i = 2; db.properties.some(p => p.slug === slug); i++) slug = `${base}-${i}`
  return slug
}

export function useSaveProperty() {
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: PropertyInput }) =>
      write(async () => {
        if (!input.title.trim()) throw new Error('Title is required')
        if (id) {
          const res = ok(await supabase.from('properties').update(input).eq('id', id).select().single()) as Property
          const idx = db.properties.findIndex(p => p.id === id)
          if (idx !== -1) db.properties[idx] = res
          else db.properties.unshift(res)
          return res
        }
        const created = ok(await supabase.from('properties').insert({ ...input, slug: nextSlug(input.title, input.locality) }).select().single()) as Property
        db.properties.unshift(created)
        return created
      }),
  })
}

export function useImportProperties() {
  return useMutation({
    mutationFn: (inputs: PropertyInput[]) =>
      write(async () => {
        const taken = new Set(db.properties.map(p => p.slug))
        const key = (p: { title: string; locality?: string }) => `${p.title.trim().toLowerCase()}|${(p.locality ?? '').trim().toLowerCase()}`
        const existing = new Set(db.properties.map(key))
        const rows: (PropertyInput & { slug: string })[] = []
        const failed: { row: number; error: string }[] = []
        inputs.forEach((input, i) => {
          if (!input.title?.trim()) return failed.push({ row: i + 2, error: 'Title is required' })
          // Re-uploading the same sheet must not double the listings.
          if (existing.has(key(input))) return failed.push({ row: i + 2, error: `${input.title}: already listed (same title and locality)` })
          existing.add(key(input))
          // Rows in one file can collide with each other as well as with stored slugs.
          const base = slugify(`${input.title} ${input.locality || ''}`) || 'property'
          let slug = base
          for (let k = 2; taken.has(slug); k++) slug = `${base}-${k}`
          taken.add(slug)
          rows.push({ ...input, slug })
        })
        // One insert for the file: a row that violates a constraint fails the whole import rather
        // than leaving half of it in, which is the behaviour you want for a re-runnable upload.
        if (rows.length) {
          const inserted = ok(await supabase.from('properties').insert(rows).select()) as Property[]
          if (inserted?.length) db.properties.unshift(...inserted)
        }
        return { created: rows.length, failed }
      }),
  })
}

export function useDeleteProperty() {
  const user = useUser()
  return useMutation({
    mutationFn: (id: string) =>
      write(async () => {
        if (!isManager(user)) throw new Error('Only owners and managers can delete properties.')
        const prev = db.properties.find(p => p.id === id)
        // Worked out before the optimistic strip below, which would otherwise leave nothing to update.
        const affectedLeads = db.leads.filter(l => l.property_ids.includes(id)).map(l => ({ id: l.id, property_ids: l.property_ids.filter(pid => pid !== id) }))
        // Optimistically remove from memory immediately
        db.properties = db.properties.filter(p => p.id !== id)
        for (const l of db.leads) {
          if (l.property_ids.includes(id)) {
            l.property_ids = l.property_ids.filter(pid => pid !== id)
          }
        }
        try {
          ok(await supabase.from('properties').delete().eq('id', id))
          // property_ids is a plain text[], so no FK drops it: clear it per lead, keeping the history.
          if (affectedLeads.length) {
            await Promise.all(affectedLeads.map(l =>
              supabase.from('leads').update({ property_ids: l.property_ids }).eq('id', l.id)
            ))
          }
        } catch (err) {
          if (prev) db.properties.unshift(prev)
          throw err
        }
      }),
  })
}

/**
 * "Enquire Now" on the public page: anon-callable capture_leads RPC.
 * `cp` comes from the ?cp= tag on a channel partner's copy of the link, so the lead
 * is filed as a referral and credited to that partner.
 */
export function useSubmitEnquiry(property: Property) {
  return useMutation({
    mutationFn: async (f: { name: string; phone: string; email: string; message: string; cp?: string }) => {
      if (!f.name.trim()) throw new Error('Please enter your name')
      const { cp, ...lead } = f
      const partner = cp?.trim() || ''
      const [r] = await captureRemote([{
        ...lead,
        source: partner ? 'referral' : 'property_page',
        referral_detail: partner || null,
        property_ids: [property.id],
        property_interest: `${property.config}, ${property.locality}`, city: property.city,
      }])
      if (r.error !== undefined) throw new Error(r.error)
    },
  })
}
