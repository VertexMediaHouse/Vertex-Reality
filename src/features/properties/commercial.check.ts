// Run: npm run check
import assert from 'node:assert/strict'
import { COMMERCIAL_GROUPS, COMMERCIAL_TYPES, commercialKeys, commercialTypeOf, decodeSpec, encodeSpec, LAND, propertyType, TYPE_KEY } from './commercial.ts'

const fields = COMMERCIAL_GROUPS.flatMap(g => g.fields)

// every number field survives a save and reopen
for (const f of fields.filter(f => f.kind === 'number')) {
  for (const v of ['0', '12', '1250000', '4.5']) assert.equal(decodeSpec(f, encodeSpec(f, v)), v, `${f.key} ${v}`)
}
const frontage = fields.find(f => f.key === 'Frontage')!
assert.equal(encodeSpec(frontage, '1200'), '1,200 ft')
assert.equal(decodeSpec(frontage, '110 ft x 90 ft'), '110 ft x 90 ft', 'free-form values are not mangled')
assert.equal(encodeSpec(frontage, '110 ft x 90 ft'), '110 ft x 90 ft')
assert.equal(encodeSpec(fields.find(f => f.key === 'Monthly rent')!, '250000'), '₹2,50,000')

// a key shown twice for one type would overwrite itself on save
for (const t of COMMERCIAL_TYPES) {
  const keys = commercialKeys(t)
  assert.equal(new Set(keys).size, keys.length, `${t} has a duplicate field`)
}
for (const g of COMMERCIAL_GROUPS) for (const t of g.types) assert.ok(COMMERCIAL_TYPES.includes(t), `unknown type ${t}`)
assert.ok(!commercialKeys(LAND).includes('Furnishing'), 'land has no building fields')
assert.ok(commercialKeys('Office space').includes('Cabins'))

assert.equal(commercialTypeOf({ segment: 'commercial', category: 'plot', specs: {} }), LAND)
assert.equal(commercialTypeOf({ segment: 'residential', category: 'plot', specs: {} }), '')
assert.equal(propertyType({ segment: 'commercial', category: 'apartment', specs: { [TYPE_KEY]: 'Shop' } }), 'Shop')
assert.equal(propertyType({ segment: 'commercial', category: 'apartment', specs: {} }), 'Other commercial')
assert.equal(propertyType({ segment: 'residential', category: 'plot', specs: {} }), 'Plots')
console.log('commercial ok')
