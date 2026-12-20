'use strict'

const assert = require('assert')
const nmea = require('../lib/nmea2000')
const virtual = require('../lib/virtual-signals')

function circuit (name, module, channel, show = true) {
  return {
    name, slug: name.replace(/\s+/g, '_'),
    showInCircuitList: show,
    virtual: { virtualOnly: true, outputs: [{ module, channel }] },
    outputs: [{ module, channel }]
  }
}
const marina = circuit('In Marina', 0x1c, 32)
const shower = circuit('Shower Time', 0x1c, 33)
const elsewhere = circuit('Other module', 0x28, 32)
const hidden = circuit('Hidden virtual', 0x1c, 34, false)
const physical = {
  ...circuit('Physical', 0x1c, 0), virtual: { virtualOnly: false }
}
const mapping = { circuits: [marina, shower, elsewhere, hidden, physical] }

function read (line) { return virtual.decodeVirtualSignalStatus(nmea.parseRawLine(line)) }
function frame (module, subtype, value, canId = '1CFF1507') {
  return `20:46:19.721 R ${canId} 27 99 ${module.toString(16).padStart(2, '0')} ${subtype.toString(16).padStart(2, '0')} ${value.toString(16).padStart(2, '0')} 00 00 00`
}

// Observed Yacht Devices status values, preserving their actual order
// from SugarShack-20261111-01-VirtualSwitches.CAN. Duplicate periodic
// advertisements are omitted because the publishing cache deduplicates them.
const observed = [
  ['20:46:19.721', 0x00, false, false],
  ['20:46:21.410', 0x01, true, false],
  ['20:46:27.140', 0x00, false, false],
  ['20:46:32.818', 0x01, true, false],
  ['20:46:38.365', 0x00, false, false],
  ['20:46:48.923', 0x02, false, true],
  ['20:46:56.892', 0x00, false, false],
  ['20:47:01.664', 0x02, false, true],
  ['20:47:06.944', 0x00, false, false],
  ['20:47:12.787', 0x02, false, true],
  ['20:47:19.232', 0x03, true, true]
]
for (const [timestamp, value, marinaOn, showerOn] of observed) {
  const status = read(`${timestamp} R 1CFF1507 27 99 1C 9F ${value.toString(16).padStart(2, '0')} 00 00 00`)
  assert(status, 'captured PGN 65301 decoded at ' + timestamp)
  assert.strictEqual(status.module, 0x1c)
  assert.strictEqual(status.bitmap, value)
  const states = virtual.virtualSignalStates(mapping, status)
  assert.deepStrictEqual(states.map(s => [s.circuit.name, s.enabled]), [
    ['In Marina', marinaOn], ['Shower Time', showerOn]
  ], timestamp)
}

// The module address is in the CZone payload, NOT the CAN source address.
// Switches from another ZCF module must decode independently.
assert.deepStrictEqual(virtual.virtualSignalStates(mapping, read(frame(0x28, 0x9f, 1))),
  [{ circuit: elsewhere, enabled: true }])
assert.deepStrictEqual(virtual.virtualSignalStates(mapping, read(frame(0x1c, 0x9f, 1, '1CFF1542')))
  .map(s => s.enabled), [true, false])

// ZCF channels 32-63 are Configuration Tool virtual signals 1-32.
assert.strictEqual(virtual.virtualSignalBit(marina, 0x1c), 0)
assert.strictEqual(virtual.virtualSignalBit(shower, 0x1c), 1)
assert.strictEqual(virtual.virtualSignalBit(circuit('Last', 0x1c, 63), 0x1c), 31)
assert.strictEqual(virtual.virtualSignalBit(circuit('Not virtual', 0x1c, 64), 0x1c), null)
assert.strictEqual(virtual.virtualSignalBit(hidden, 0x1c), null)
assert.strictEqual(virtual.virtualSignalBit(physical, 0x1c), null)

// A virtual signal in channel 32 occupies bit 31 (the fourth payload byte).
const lastSignal = circuit('Last signal', 0x28, 63)
const highBitFrame = nmea.parseRawLine('20:46:19.721 R 1CFF1507 27 99 28 9F 00 00 00 80')
assert.deepStrictEqual(virtual.virtualSignalStates({ circuits: [lastSignal] },
  virtual.decodeVirtualSignalStatus(highBitFrame)), [{ circuit: lastSignal, enabled: true }])

// The existing PGN 65284 and other 65301 subtypes remain untouched.
assert.strictEqual(read('20:46:19.721 R 1CFF0407 27 99 1C 9F 03 00 00 00'), null)
assert.strictEqual(read(frame(0x1c, 0xbf, 3)), null)
assert.strictEqual(read('20:46:19.721 R 1CFF1507 00 99 1C 9F 03 00 00 00'), null)
assert.strictEqual(virtual.decodeVirtualSignalStatus(null), null)

// Ambiguous ZCF module/channel identity must not invent a Signal K state.
const duplicate = circuit('Duplicate', 0x1c, 32)
assert.deepStrictEqual(
  virtual.virtualSignalStates({ circuits: [marina, duplicate, shower] }, { module: 0x1c, bitmap: 3 }),
  [{ circuit: shower, enabled: true }]
)

// --- Paged form (Control X Plus): byte 3 = page<<5, byte 4 = 8 channel states,
// channel = page*8 + bit. Captured on Compass Rose, 25 Nov 2026. ---
const vs10 = circuit('Hotwater', 0x02, 41)     // ZCF ch 41 -> page 5, bit 1
const vs11 = circuit('AC Outlets', 0x01, 42)   // ZCF ch 42 -> page 5, bit 2
const vs09 = circuit('Also page 5', 0x02, 40)  // ZCF ch 40 -> page 5, bit 0
const vs01 = circuit('Page 4 signal', 0x02, 32) // ZCF ch 32 -> page 4, bit 0

// Decode shape: byte 3 is a page selector, not the 0x9F subtype.
const paged = read('03:25:00.000 R 1CFF1502 27 99 02 A0 02 00 00 00')
assert(paged, 'paged PGN 65301 decoded')
assert.strictEqual(paged.module, 0x02)
assert.strictEqual(paged.page, 5)
assert.strictEqual(paged.bits, 0x02)
assert.strictEqual(paged.bitmap, undefined, 'paged form carries no 32-bit bitmap')

// VS 10 ON (module 2, page 5 bit 1); its page-mate in bit 0 reads OFF.
assert.deepStrictEqual(
  virtual.virtualSignalStates({ circuits: [vs10, vs09] }, paged)
    .map(s => [s.circuit.name, s.enabled]),
  [['Hotwater', true], ['Also page 5', false]]
)

// VS 11 ON (module 1, page 5 bit 2) — the real capture byte 4 = 0x04.
assert.deepStrictEqual(
  virtual.virtualSignalStates({ circuits: [vs11] },
    read('03:25:00.000 R 1CFF1501 27 99 01 A0 04 00 00 00')),
  [{ circuit: vs11, enabled: true }]
)

// A paged frame reports ONLY its own page: a page-4 frame says nothing about a
// page-5 channel, even with every bit set.
assert.deepStrictEqual(
  virtual.virtualSignalStates({ circuits: [vs10] },
    read('03:25:00.000 R 1CFF1502 27 99 02 80 ff 00 00 00')), []
)
// ...but it does report its own page-4 channel.
assert.deepStrictEqual(
  virtual.virtualSignalStates({ circuits: [vs01] },
    read('03:25:00.000 R 1CFF1502 27 99 02 80 01 00 00 00')),
  [{ circuit: vs01, enabled: true }]
)

// Module is matched from the payload in the paged form too: module 1's frame
// must not drive a module 2 signal.
assert.deepStrictEqual(
  virtual.virtualSignalStates({ circuits: [vs10] },
    read('03:25:00.000 R 1CFF1501 27 99 01 A0 02 00 00 00')), []
)

// A paged selector with any low bits set is not a page (and not 0x9F): ignored.
assert.strictEqual(read('03:25:00.000 R 1CFF1502 27 99 02 A1 02 00 00 00'), null)

console.log('CZone virtual signal status capture and module mapping tests passed')

// Mixed circuit status: use the sole dedicated VS only if it has no existing
// physical status mapping and has an explicit All Display Interfaces control.
const zcf = require('../lib/zcf')
const path = require('path')
const fs = require('fs')
const fixture = file => zcf.load(path.join(__dirname, 'fixtures', file))
const newSugar = fixture('SugarShack-20261220-01.zcf')
const ssb = newSugar.circuits.find(c => c.name === 'SSB Operation 2')
assert.strictEqual(ssb.virtual.virtualOnly, false)
assert.strictEqual(ssb.outputs.length, 9)
assert.strictEqual(ssb.statusModule, null)
for (const value of [0, 1]) {
  for (const selector of [0x9f, 0x80]) {
    const states = virtual.virtualSignalStates(newSugar, read(frame(0x12, selector, value)))
    assert.deepStrictEqual(states.map(s => [s.circuit.name, s.enabled]), [['SSB Operation 2', Boolean(value)]])
  }
}
assert.strictEqual(virtual.virtualSignalBit(ssb, 0x12), 0)
assert.strictEqual(virtual.virtualSignalBit(ssb, 0x14), null)
const hiddenClaim = { ...circuit('Hidden claimant', 0x12, 32, false) }
assert.deepStrictEqual(virtual.virtualSignalStates({ circuits: [ssb, hiddenClaim] }, { module: 0x12, bitmap: 1 }), [])
for (const variant of [
  { ...ssb, statusModule: 20, statusBit: 13, statusMask: 8192 },
  { ...ssb, display: { controls: [{ module: 7 }] } },
  { ...ssb, outputs: [...ssb.outputs, { module: 18, channel: 33, levelRaw: 1000 }] },
  { ...ssb, outputs: ssb.outputs.map(o => o.channel === 32 ? { ...o, levelRaw: 0 } : o) },
  { ...ssb, showInCircuitList: false }
]) assert.strictEqual(virtual.virtualSignalBit(variant, 18), null)

// Check every existing fixture for newly eligible mixed circuits, including
// both Compass Rose configurations where physical status must win.
for (const file of fs.readdirSync(path.join(__dirname, 'fixtures')).filter(f =>
  f.endsWith('.zcf') && f !== 'SugarShack-20261220-01.zcf')) {
  const mapping = fixture(file)
  for (const c of mapping.circuits.filter(c => !c.virtual.virtualOnly)) {
    for (const o of c.virtual.outputs) {
      const expected = file === 'SugarShack-20261221-03.zcf' && c.id === 122 && o.module === 18 ? 0 : null
      assert.strictEqual(virtual.virtualSignalBit(c, o.module), expected, file + ': ' + c.name)
    }
  }
}

// The Pad's module-specific virtual controls must stay hidden and must not
// generate independent PGN 65301 state, including the watermaker selectors.
const pad = fixture('The Pad 04.08.26.zcf')
assert.strictEqual(pad.circuits.filter(c => c.virtual.virtualOnly).length, 11)
assert(pad.circuits.filter(c => c.virtual.virtualOnly).every(c => c.showInCircuitList === false))
for (const module of pad.moduleAddresses) {
  // Eligibility is independent of the actual bitmap values.
  for (const bitmap of [0, 0xffffffff]) assert.deepStrictEqual(virtual.virtualSignalStates(pad, { module, bitmap }), [])
  for (let page = 0; page < 8; page++) {
    for (const bits of [0, 0xff]) assert.deepStrictEqual(virtual.virtualSignalStates(pad, { module, page, bits }), [])
  }
}
