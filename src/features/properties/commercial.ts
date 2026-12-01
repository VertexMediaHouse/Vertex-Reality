// What the property form asks for when the segment is Commercial. Every answer is stored in `specs`.
import { CATEGORY_LABEL } from '../../lib/labels.ts'
import type { Property } from '../../lib/types'

// ponytail: the type lives in specs because properties.category has a DB check for the five
// residential kinds. Make it a real column if it ever needs filtering in SQL.
export const TYPE_KEY = 'Commercial type'
export const LAND = 'Land / plot'
export const COMMERCIAL_TYPES = ['Office space', 'Co-working space', 'Shop', 'Showroom', 'Restaurant / cafe', 'Warehouse / godown', 'Industrial shed / factory', 'Hotel / hospitality', 'Clinic / hospital', 'Commercial building', LAND]

export interface SpecField {
  /** The spec label: what is stored, and what buyers read on the public page. */
  key: string
  kind: 'number' | 'text' | 'select'
  prefix?: string
  unit?: string
  options?: string[]
  placeholder?: string
}
export interface SpecGroup { types: string[]; fields: SpecField[] }

const num = (key: string, unit?: string, prefix?: string): SpecField => ({ key, kind: 'number', unit, prefix })
const text = (key: string, placeholder?: string): SpecField => ({ key, kind: 'text', placeholder })
const pick = (key: string, ...options: string[]): SpecField => ({ key, kind: 'select', options })

const BUILT = COMMERCIAL_TYPES.filter(t => t !== LAND)
const SHEDS = ['Warehouse / godown', 'Industrial shed / factory']

/** Groups whose `types` include the chosen type are shown, in this order. Kept short on purpose: the rest goes in Specifications. */
export const COMMERCIAL_GROUPS: SpecGroup[] = [
  { types: COMMERCIAL_TYPES, fields: [pick('Offered for', 'Sale', 'Lease', 'Sale or lease'), num('Monthly rent', undefined, '₹')] },
  { types: ['Office space', 'Co-working space'], fields: [num('Workstations'), num('Cabins')] },
  { types: ['Shop', 'Showroom', 'Restaurant / cafe'], fields: [num('Frontage', 'ft')] },
  { types: SHEDS, fields: [num('Clear height', 'ft'), num('Power load', 'kVA')] },
  { types: ['Hotel / hospitality'], fields: [num('Rooms')] },
  { types: [LAND], fields: [num('Frontage', 'ft'), num('Approach road width', 'ft'), pick('Zoning', 'Commercial', 'Industrial', 'Mixed use')] },
  { types: BUILT, fields: [pick('Availability', 'Ready to move', 'Under construction'), num('Covered parking')] },
  { types: BUILT.filter(t => !SHEDS.includes(t)), fields: [pick('Furnishing', 'Bare shell', 'Warm shell', 'Semi-furnished', 'Fully furnished'), text('On floor', '3, or Ground')] },
]

/** Spec keys the form owns for this type; anything else belongs to the free-form specs box. */
export const commercialKeys = (type: string) =>
  [TYPE_KEY, ...COMMERCIAL_GROUPS.filter(g => g.types.includes(type)).flatMap(g => g.fields.map(f => f.key))]

const numeric = (s: string) => /^\d+(\.\d+)?$/.test(s)

/** "1200" becomes "1,200 sq ft". Anything that isn't a plain number is stored as typed. */
export const encodeSpec = (f: SpecField, v: string) =>
  f.kind === 'number' && numeric(v) ? [`${f.prefix ?? ''}${Number(v).toLocaleString('en-IN')}`, f.unit].filter(Boolean).join(' ') : v

/** Undoes encodeSpec. An older free-form value ("110 ft x 90 ft") comes back untouched, not mangled into a number. */
export function decodeSpec(f: SpecField, v: string) {
  if (f.kind !== 'number') return v
  let s = v.trim()
  if (f.prefix && s.startsWith(f.prefix)) s = s.slice(f.prefix.length)
  if (f.unit && s.endsWith(f.unit)) s = s.slice(0, -f.unit.length)
  s = s.trim().replace(/,/g, '')
  return numeric(s) ? s : v
}

export const isNumericSpec = (f: SpecField, v: string) => f.kind === 'number' && (v === '' || numeric(v))

/** The type to open the form on. Commercial plots saved before types existed are still land. */
export const commercialTypeOf = (p: Pick<Property, 'segment' | 'category' | 'specs'> | null) =>
  p?.segment !== 'commercial' ? '' : p.specs[TYPE_KEY] ?? (p.category === 'plot' ? LAND : '')

/** Type as shown on cards, filters and exports. */
export const propertyType = (p: Pick<Property, 'segment' | 'category' | 'specs'>) =>
  commercialTypeOf(p) || (p.segment === 'commercial' ? 'Other commercial' : CATEGORY_LABEL[p.category])

/** Types to offer in a list filter. */
export const typeOptions = (segment: Property['segment']) =>
  segment === 'commercial' ? [...COMMERCIAL_TYPES, 'Other commercial'] : Object.values(CATEGORY_LABEL)
