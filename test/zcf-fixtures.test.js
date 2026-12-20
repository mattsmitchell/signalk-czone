'use strict'

const assert = require('assert')
const path = require('path')
const zcf = require('../lib/zcf')

const cases = [
  ['SugarShack-20260927-01.zcf', 'Sugar Shack-20260927-01', 110],
  ['TestBench.zcf', 'Test Bench', 6],
  ['Compass-Rose-28.06.26.zcf', 'Compass Rose 28.06.26', 35],
  ['Persevere-14.07.25.zcf', 'Persevere 14.07.25', 58],
  ['Sel-Citron-02.04.25.zcf', 'Sel Citron 02.04.25', 102],
  ['Meitaki-07.04.25.zcf', 'Meitaki 07.04.25', 107],
  ['The Pad 04.08.26.zcf', 'The Pad 04.08.26', 76]
]

const fixtureDir = path.join(__dirname, 'fixtures')

async function loadCanonicalFixture (filename) {
  return zcf.load(path.join(fixtureDir, filename))
}

async function main () {
  for (const [filename, vesselName, expectedCount] of cases) {
    const mapping = await loadCanonicalFixture(filename)
    assert.strictEqual(mapping.vesselName, vesselName, filename + ': vessel/config name')
    assert.strictEqual(mapping.circuits.length, expectedCount, filename + ': circuit count')
    assert(mapping.circuits.every(c => c.module === null || c.module >= 0), filename + ': circuit module value')
    assert(mapping.circuits.every(c => c.channel === null || c.channel >= 0), filename + ': channel range')
    assert(mapping.circuits.every(c => c.name.length > 0), filename + ': circuit names')
    const expectedChanges = {
      'SugarShack-20260927-01.zcf': ['Fresh Water Pumps -> Port Fresh Water Pump', 'On Board -> Starlink'],
      'Meitaki-07.04.25.zcf': ['AIS Ping -> Nav. AIS'],
      'The Pad 04.08.26.zcf': ['Grey Water Dump  -> Grey Water Dump ToD Close', 'Light - Dboard & Fviewer - Seq 2 -> Lights - Duckboard']
    }
    const changes = new Set()
    for (const circuit of mapping.circuits) {
      if (circuit.module == null || circuit.channel == null || circuit.module === 0x28) continue
      const old = mapping.circuits.find(c =>
        Number(c.module) === circuit.module && Number(c.page) === circuit.page && Number(c.slot) === circuit.slot)
      const current = zcf.lookup(mapping, circuit.module, circuit.page, circuit.slot,
        zcf.isAcModule(circuit.module, circuit.moduleType) ? zcf.CURRENT_PGN_AC : zcf.CURRENT_PGN_DC)
      assert(current, filename + ': current mapping retained for ' + circuit.name)
      if (old.name !== current.name) changes.add(old.name + ' -> ' + current.name)
    }
    assert.deepStrictEqual([...changes].sort(), (expectedChanges[filename] || []).sort(), filename + ': current ownership changes')
  }

  const testBench = await loadCanonicalFixture('TestBench.zcf')
  assert(testBench.circuits.every(c => c.statusModule != null && c.statusBit != null && c.statusMask != null), 'TestBench: status mappings must attach')
  const sugarStatus = await loadCanonicalFixture('SugarShack-20260927-01.zcf')
  const sugarGalley = sugarStatus.circuits.find(c => c.name === 'Galley Lights')
  assert(sugarGalley, 'Sugar Shack: Galley Lights fixture circuit')
  assert(sugarGalley.statusModule != null && sugarGalley.statusBit != null && sugarGalley.statusMask != null, 'Sugar Shack: Galley Lights status mapping')
  assert(testBench.modules.some(m => m.module === 0x01 && m.name === 'Output Interface'))
  assert.strictEqual(testBench.modules.length, 4)
  assert(testBench.modules.some(m => m.module === 0x10 && m.name === 'Display'))
  assert(testBench.modules.find(m => m.module === 0x10).rawNameLength === 0x87)
  const selCitron = await loadCanonicalFixture('Sel-Citron-02.04.25.zcf')
  const bilgeBuzzer = selCitron.circuits.find(c => c.name === 'Bilge Buzzer - Port')
  assert(bilgeBuzzer, 'Sel Citron: Bilge Buzzer - Port must be present')
  assert(bilgeBuzzer.subCategories.includes('Indicators and Alarms'), 'Sel Citron: Bilge Buzzer - Port must decode Alarms')
  assert.strictEqual(bilgeBuzzer.zcf.category.unknownSubCategoryBits & 0x00800000, 0)

  // Persevere has two ACOIs (type 10) at 0x1c and 0x38. Their circuits must be
  // classified as AC current (by module type, not the hardcoded 0xF8 address),
  // and their AC current must resolve via lookup on the AC PGN.
  const persevere = await loadCanonicalFixture('Persevere-14.07.25.zcf')
  assert(persevere.modules.some(m => m.module === 0x1c && m.type === 10), 'Persevere: ACOI 1 at 0x1c type 10')
  const acoiCircuit = persevere.circuits.find(c => Number(c.module) === 0x1c || Number(c.module) === 0x38)
  assert(acoiCircuit, 'Persevere: at least one circuit on an ACOI module')
  assert.strictEqual(acoiCircuit.moduleType, 10, 'Persevere: ACOI circuit carries moduleType 10')
  assert.strictEqual(zcf.classifyCurrentMapping(acoiCircuit).pgn, zcf.CURRENT_PGN_AC, 'Persevere: ACOI circuit classifies as AC current')
  const acoiLookup = zcf.lookup(persevere, acoiCircuit.module, acoiCircuit.page, acoiCircuit.slot, zcf.CURRENT_PGN_AC)
  assert(acoiLookup, 'Persevere: ACOI AC current resolves on the AC PGN')
  assert.strictEqual(zcf.lookup(persevere, acoiCircuit.module, acoiCircuit.page, acoiCircuit.slot, zcf.CURRENT_PGN_DC), null, 'Persevere: ACOI current is not a DC mapping')

  const sugar = await loadCanonicalFixture('SugarShack-20260927-01.zcf')
  for (const [module, name] of [[0x1d, 'B&G PortHelm'], [0x07, 'B&G Screen'], [0x27, 'B&G StbdHelm'], [0xf8, 'ACOI 01 Stbd Aft'], [0x80, 'STBD Helm KeyPad']]) {
    assert(sugar.modules.some(m => m.module === module && m.name === name), 'Sugar Shack module 0x' + module.toString(16) + ' ' + name + ' must be parsed')
  }
  assert.strictEqual(sugar.modules.length, 16)
  assert.strictEqual(sugar.moduleAddresses.includes(0x01), false)
  assert.deepStrictEqual(
    testBench.circuits.map(c => [c.name, c.module, c.channel, c.zcfCircuitId]),
    [
      ['Buzzer', 1, 5, 0x05],
      ['Light 1', 1, 0, 0x06],
      ['Light 2', 1, 1, 0x07],
      ['Light 3', 1, 2, 0x08],
      ['Light 4', 1, 3, 0x09],
      ['Light 5', 1, 4, 0x0A]
    ]
  )

  console.log('Generic ZCF fixture parser tests passed')
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
