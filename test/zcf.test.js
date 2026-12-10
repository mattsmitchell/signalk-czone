'use strict'

const assert = require('assert')
const zcf = require('../lib/zcf')

const circuits = [
  {
    name: 'Light 1',
    zcfCircuitId: 0x06,
    module: 1,
    channel: 5,
    page: 0,
    slot: 5,
    capabilities: { switch: true, dimmer: false }
  },
  {
    name: 'Water Heater Port',
    zcfCircuitId: 0x44,
    module: 0xF8,
    channel: 0,
    page: 0,
    slot: 0,
    capabilities: { switch: true, dimmer: false }
  }
]

assert.deepStrictEqual(zcf.classifyCurrentMapping(circuits[0]), {
  pgn: zcf.CURRENT_PGN_DC,
  scale_A_per_bit: 0.1
})
assert.deepStrictEqual(zcf.classifyCurrentMapping(circuits[1]), {
  pgn: zcf.CURRENT_PGN_AC,
  scale_A_per_bit: 0.2
})

const mapping = {
  circuits,
  currentMappings: circuits.map(c => {
    const current = zcf.classifyCurrentMapping(c)
    return current ? { ...c, ...current } : null
  }).filter(Boolean)
}

assert.strictEqual(mapping.currentMappings.length, 2)
assert.strictEqual(zcf.lookup(mapping, 1, 0, 5, zcf.CURRENT_PGN_DC).name, 'Light 1')
assert.strictEqual(zcf.lookup(mapping, 0xF8, 0, 0, zcf.CURRENT_PGN_AC).name, 'Water Heater Port')

// An ACOI (module type 10) reports AC current regardless of its address; a
// CXP (type 54) or OI (type 15) is DC. Classification is by module type, not
// the hardcoded 0xF8 address.
assert.strictEqual(zcf.isAcModule(0x40, 10), true, 'ACOI by type')
assert.strictEqual(zcf.isAcModule(0xF8, null), true, 'legacy fixed AC module')
assert.strictEqual(zcf.isAcModule(0x01, 54), false, 'CXP is DC')
assert.strictEqual(zcf.isAcModule(0x02, 15), false, 'OI is DC')
assert.deepStrictEqual(
  zcf.classifyCurrentMapping({ module: 0x40, moduleType: 10 }),
  { pgn: zcf.CURRENT_PGN_AC, scale_A_per_bit: 0.2 },
  'ACOI circuit classifies as AC current')
assert.strictEqual(zcf.classifyCurrentMapping({ module: 0x40, moduleType: 54 }).pgn, zcf.CURRENT_PGN_DC, 'non-ACOI stays DC')

console.log('Signal K runtime ZCF compatibility tests passed')
