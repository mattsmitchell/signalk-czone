'use strict'

// Switch inputs (lib/inputs.js and their wiring in index.js), with frames
// recorded on the test bench (Signal Interface), SugarShack (COI) and
// Compass Rose (Control X PLUS).

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const inputs = require('../lib/inputs')
const zcf = require('../lib/zcf')
const pluginFactory = require('../index')

const fixture = name => path.join(__dirname, 'fixtures', name)

// --- lib/inputs.js on its own ---------------------------------------------

assert.strictEqual(inputs.decodeFrame(Buffer.from('2799021f0a000000', 'hex')).bitmap, 0x0a)
assert.strictEqual(inputs.decodeFrame(Buffer.from('2799021f0a0000', 'hex')), null, 'short frame')
assert.strictEqual(inputs.decodeFrame(Buffer.from('2798021f0a000000', 'hex')), null, 'not 27 99')

// Signal Interface: input n at bit 2n+1, in 65284 and 65308.
assert.strictEqual(inputs.inputState(0x0d, 0x02, 0, 65284), true)
assert.strictEqual(inputs.inputState(0x0d, 0x01, 0, 65284), false, 'even bit is not the input')
assert.strictEqual(inputs.inputState(0x0d, 0x200, 4, 65308), true)
// COI: 65308 variant 03 only; input i (from 16) at bit 2(i-16)+1 to
// negative, 2(i-16) to positive.
assert.strictEqual(inputs.inputState(0x1f, 0x80, 19, 65308, 'switchToNeg', 0x03), true)
assert.strictEqual(inputs.inputState(0x1f, 0x80, 19, 65284, 'switchToNeg', 0x03), undefined, 'a COI 65284 carries its outputs')
assert.strictEqual(inputs.inputState(0x1f, 0xffffffff, 3, 65308, 'switchToNeg', 0x03), undefined, 'COI inputs are numbered from 16')
for (const variant of [0x00, 0x04, 0x05, undefined]) {
  assert.strictEqual(inputs.inputState(0x1f, 0xffffffff, 19, 65308, 'switchToNeg', variant), undefined, `COI 65308 variant ${variant} is not the inputs`)
}
assert.strictEqual(inputs.inputState(0x1f, 1 << 6, 19, 65308, 'switchToPos', 0x03), true, 'to positive: the even bit')
assert.strictEqual(inputs.inputState(0x1f, 1 << 7, 19, 65308, 'switchToPos', 0x03), false, 'to positive: the odd bit is not it')
assert.strictEqual(inputs.inputState(0x1f, 1 << 7, 19, 65308, undefined, 0x03), true, 'wiring unknown: as before, the odd bit')
// The Pad, 15 Nov 2026, 60 s on its CZone bus with nothing operated. COI-AFT
// (module 04) every two seconds: variant 03 08 01 00 00, variant 04 all
// zero, variant 05 02 00 00 00. Its grey-water valve was closed (the Cerbo's
// own limit switches: open contact off, closed contact made) and the
// watermaker stopped. COI-Helm (01): variant 03 08 00 00 00, variant 00 zero.
{
  const pad = { 16: 'switchToNeg', 17: 'switchToNeg', 18: 'switchToPos', 19: 'switchToPos', 20: 'switchToPos', 21: 'switchToPos', 22: 'switchToPos' }
  const read = (hex, input) => {
    const f = inputs.decodeFrame(Buffer.from(hex, 'hex'))
    return inputs.inputState(0x1f, f.bitmap, input, 65308, pad[input], f.variant)
  }
  const v03 = '2799040308010000'
  assert.deepStrictEqual([16, 17, 18, 19, 20, 21, 22].map(i => read(v03, i)), [false, true, false, false, true, false, false],
    'Grey Water Dump Valve Close and Watermaker Stopped on, the rest off')
  for (const other of ['2799040400000000', '2799040502000000']) {
    assert.deepStrictEqual([16, 17, 20].map(i => read(other, i)), [undefined, undefined, undefined], `${other}: not the inputs`)
  }
  assert.strictEqual(read('2799010308000000', 17), true, 'COI-Helm: WM Valve to WM Tank (input 17, to negative)')
  assert.strictEqual(read('2799010008000000', 17), undefined, 'COI-Helm variant 00 is not the inputs')
}
// Control X PLUS: 65284 only, bit i, or i+1 when it switches to negative.
assert.strictEqual(inputs.inputState(0x36, 1 << 17, 17, 65284, 'switchToPos'), true)
assert.strictEqual(inputs.inputState(0x36, 1 << 19, 18, 65284, 'switchToNeg'), true)
assert.strictEqual(inputs.inputState(0x36, 1 << 18, 18, 65284, 'switchToNeg'), false)
assert.strictEqual(inputs.inputState(0x36, 1 << 17, 17, 65308, 'switchToPos'), undefined, 'CXP 65308 is not read')
// Unknown kinds give no state rather than a guess.
assert.strictEqual(inputs.inputState(0x99, 0xffffffff, 1, 65284), undefined)
assert.strictEqual(inputs.inputState(null, 0xffffffff, 1, 65284), undefined)

// The switch inputs of each fixture, with their module kinds.
const bench = inputs.switchInputs(zcf.load(fixture('TestBench.zcf')))
assert.deepStrictEqual(bench.map(i => i.path), [1, 2, 3, 4, 5].map(n => `electrical.czone.inputs.Switch_${n}.state`))
assert(bench.every(i => i.module === 2 && i.moduleKind === 0x0d && i.decoded))
const compass = inputs.switchInputs(zcf.load(fixture('Compass-Rose-28.06.26.zcf')))
assert.deepStrictEqual(compass.map(i => [i.slug, i.module, i.input, i.moduleKind]), [
  ['BMS_Pre_Alarm', 1, 24, 0x36], ['Anchor_Up', 2, 17, 0x36], ['High_Bilge_Water_Alarm', 2, 18, 0x36], ['Ignition', 2, 24, 0x36]])
assert.strictEqual(compass.find(i => i.slug === 'High_Bilge_Water_Alarm').wiring, 'switchToNeg')
for (const name of ['SugarShack-20260927-01.zcf', 'Meitaki-07.04.25.zcf', 'Persevere-14.07.25.zcf', 'Sel-Citron-02.04.25.zcf']) {
  const list = inputs.switchInputs(zcf.load(fixture(name)))
  assert(list.length > 0, name)
  assert.strictEqual(new Set(list.map(i => i.path)).size, list.length, `${name}: paths are unique`)
}
assert.deepStrictEqual(inputs.switchInputs({}), [])
assert.deepStrictEqual(inputs.switchInputs({ signalInputs: { inputs: [{ type: 'switch', module: 0, input: 1, name: 'Unassigned' }] } }), [], 'module 0 is not wired')

// --- the plugin -------------------------------------------------------------

function startPlugin (zcfName, settings = {}) {
  const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-czone-inputs-'))
  const dir = path.join(configPath, 'plugin-config-data', 'signalk-czone')
  fs.mkdirSync(dir, { recursive: true })
  fs.copyFileSync(fixture(zcfName), path.join(dir, 'installation.zcf'))
  const listeners = new Map()
  const deltas = []
  const app = {
    config: { configPath },
    isNmea2000OutAvailable: true,
    on: (event, fn) => listeners.set(event, fn),
    removeListener: event => listeners.delete(event),
    emit: () => {},
    debug: () => {},
    registerPutHandler: () => {},
    handleMessage: (_id, delta) => deltas.push(delta),
    setPluginStatus: () => {},
    setPluginError: () => {}
  }
  const plugin = pluginFactory(app)
  plugin.start(settings)
  const routes = new Map()
  plugin.registerWithRouter({ get: (p, fn) => routes.set(p, fn), post: () => {}, put: () => {}, delete: () => {} })
  const send = line => listeners.get('canboatjs:rawoutput')(`2026-10-15T06:00:00.000Z R ${line}`)
  // Input values published since the last call, as [path, value].
  const taken = () => {
    const out = []
    for (const d of deltas.splice(0)) {
      for (const u of d.updates) for (const v of u.values) if (v.path.startsWith('electrical.czone.inputs.')) out.push([v.path, v.value])
    }
    return out
  }
  const route = () => { let body; routes.get('/inputs')({}, { json: b => { body = b } }); return body }
  const get = (p, query) => { let body; routes.get(p)({ query }, { json: b => { body = b }, status: () => ({ json: b => { body = b } }) }); return body }
  return { plugin, send, taken, route, get }
}

const P = 'electrical.czone.inputs.'

// Test bench, 6 Oct 2026: Signal Interface module 2, Switch 1 to 5 closed in
// turn. The first status gives every input; later ones only what changed.
{
  const t = startPlugin('TestBench.zcf')
  assert.deepStrictEqual(t.route().inputs.map(i => i.state), [null, null, null, null, null])
  t.send('18FF0402 27 99 02 0D 00 00 00 00')
  assert.deepStrictEqual(t.taken(), [1, 2, 3, 4, 5].map(n => [`${P}Switch_${n}.state`, false]))
  t.send('18FF0402 27 99 02 0D 00 00 00 00')
  assert.deepStrictEqual(t.taken(), [], 'repeated status publishes nothing')
  t.send('18FF0402 27 99 02 0D 02 00 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Switch_1.state`, true]])
  t.send('1CFF1C02 27 99 02 00 0A 00 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Switch_2.state`, true]], '65308 is read for a Signal Interface')
  t.send('18FF0402 27 99 02 0D AA 02 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Switch_3.state`, true], [`${P}Switch_4.state`, true], [`${P}Switch_5.state`, true]])
  t.send('18FF0402 27 99 03 0D 00 00 00 00')
  assert.deepStrictEqual(t.taken(), [], 'another module')
  const body = t.route()
  assert.strictEqual(body.inputs[0].moduleType, 'Signal Interface')
  assert.strictEqual(body.inputs[0].state, true)
  assert(body.inputs[0].since)
  t.plugin.stop()
}

// SugarShack, 27 Sep 2026: COI inputs come in 65308 variant 03.
{
  const t = startPlugin('SugarShack-20260927-01.zcf')
  t.send('1CFF1C06 27 99 1A 03 80 00 00 00')
  const first = t.taken()
  assert.deepStrictEqual(first.filter(([, v]) => v), [[`${P}Bimini_Lights_Switch.state`, true]])
  assert(first.some(([p, v]) => p === `${P}Master_Cabin_Lights_Switch.state` && v === false))
  t.send('1CFF1C06 27 99 1A 03 00 02 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Bimini_Lights_Switch.state`, false], [`${P}Salon_Lights_Switch.state`, true]])
  t.send('1CFF1C06 27 99 1C 03 08 00 00 00')
  assert(t.taken().some(([p, v]) => p === `${P}Port_Gway_Lights_Switch.state` && v === true))
  // The COI's 65284 is its outputs: it must not move an input.
  t.send('18FF0406 27 99 1A 1F FF FF FF FF')
  assert.deepStrictEqual(t.taken(), [])
  // Nor do its other 65308 variants (The Pad: they made inputs flick).
  for (const variant of ['00', '04', '05']) t.send(`1CFF1C06 27 99 1C ${variant} 00 00 00 00`)
  t.send('1CFF1C06 27 99 1C 05 FF FF FF FF')
  assert.deepStrictEqual(t.taken(), [], 'other variants move nothing')
  t.send('1CFF1C06 27 99 1C 03 08 00 00 00')
  assert.deepStrictEqual(t.taken(), [], 'variant 03 unchanged: nothing new')
  t.plugin.stop()
}

// The Pad: replay the November 15 capture payloads using the real August ZCF.
{
  const t = startPlugin('The Pad 04.08.26.zcf')
  try {
    assert.strictEqual(t.route().inputs.length, 9)
    t.send('1CFF1C04 27 99 04 03 08 01 00 00')
    assert.deepStrictEqual(t.taken(), [
      [P + 'Grey_Water_Dump_Valve_Open.state', false],
      [P + 'Grey_Water_Dump_Valve_Close.state', true],
      [P + 'BMS_Alarm.state', false],
      [P + 'Watermaker_Running.state', false],
      [P + 'Watermaker_Stopped.state', true],
      [P + 'Watermaker_Freshwater_Flush.state', false],
      [P + 'Watermaker_Fault.state', false]
    ])
    t.send('1CFF1C04 27 99 04 04 00 00 00 00')
    t.send('1CFF1C04 27 99 04 05 02 00 00 00')
    assert.deepStrictEqual(t.taken(), [], 'non-input variants must not flicker')
    t.send('1CFF1C01 27 99 01 03 08 00 00 00')
    assert.deepStrictEqual(t.taken(), [
      [P + 'WM_Valve_to_RW_Tank.state', false],
      [P + 'WM_Valve_to_WM_Tank.state', true]
    ])
    t.send('1CFF1C01 27 99 01 00 00 00 00 00')
    assert.deepStrictEqual(t.taken(), [])
    t.send('1CFF1C04 27 99 04 03 08 01 00 00')
    assert.deepStrictEqual(t.taken(), [], 'unchanged input status')
  } finally { t.plugin.stop() }
}

// Sel Citron: a COI (module 08) with inputs wired to positive (16 Anchor
// Drag - AIS, 17 BMS Load Contactor Input (On)) and one to negative (18 BMS
// Load Contactor Input (Off)). To positive is the even bit.
{
  const t = startPlugin('Sel-Citron-02.04.25.zcf')
  t.send('1CFF1C08 27 99 08 03 00 00 00 00')
  const first = new Map(t.taken())
  assert.strictEqual(first.get(`${P}Anchor_Drag_AIS.state`), false)
  t.send('1CFF1C08 27 99 08 03 01 00 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Anchor_Drag_AIS.state`, true]], 'input 16 to positive: bit 0')
  t.send('1CFF1C08 27 99 08 03 05 00 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}BMS_Load_Contactor_Input_On.state`, true]], 'input 17 to positive: bit 2')
  t.send('1CFF1C08 27 99 08 03 25 00 00 00')
  assert.deepStrictEqual(t.taken(), [[`${P}BMS_Load_Contactor_Input_Off.state`, true]], 'input 18 to negative: bit 5')
  t.send('1CFF1C08 27 99 08 05 00 00 00 00')
  assert.deepStrictEqual(t.taken(), [], 'another variant moves nothing')
  t.plugin.stop()
}

// Trends on: each input is recorded as 1 / 0, and a press between samples
// is kept (test bench, Signal Interface module 2).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-czone-input-trends-'))
  const t = startPlugin('TestBench.zcf', { trendsEnabled: true, trendDirectory: dir })
  t.send('18FF0402 27 99 02 0D 00 00 00 00')
  t.send('18FF0402 27 99 02 0D 02 00 00 00') // Switch 1 pressed
  t.send('18FF0402 27 99 02 0D 00 00 00 00') // and released at once
  for (const until = Date.now() + 5; Date.now() < until;) {} // (the release is stored a millisecond after the press)
  const r = t.get('/trend', { path: `${P}Switch_1.state`, range: '1h' })
  assert.strictEqual(r.available, true)
  const values = r.data.map(p => p[1])
  assert(values.includes(1) && values[values.length - 1] === 0, JSON.stringify(r.data))
  const other = t.get('/trend', { path: `${P}Switch_2.state`, range: '1h' })
  assert.strictEqual(other.latest.value, 0, 'an input that stays off is live as 0 (and sampled like any value)')
  t.plugin.stop()
}

// Compass Rose, 15 Oct 2026: Control X PLUS module 2, from its 65284. The
// resting status was 13 24 01 00; High Bilge Water Alarm (input 18, to
// negative) set bit 19, Anchor Up (17) bit 17, Ignition (24) bit 24.
{
  const t = startPlugin('Compass-Rose-28.06.26.zcf')
  t.send('18FF0402 27 99 02 08 13 24 01 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Anchor_Up.state`, false], [`${P}High_Bilge_Water_Alarm.state`, false], [`${P}Ignition.state`, false]])
  t.send('18FF0402 27 99 02 08 13 24 09 00')
  assert.deepStrictEqual(t.taken(), [[`${P}High_Bilge_Water_Alarm.state`, true]])
  t.send('18FF0402 27 99 02 08 13 24 01 00')
  assert.deepStrictEqual(t.taken(), [[`${P}High_Bilge_Water_Alarm.state`, false]])
  t.send('18FF0402 27 99 02 08 13 24 03 00')
  assert.deepStrictEqual(t.taken(), [[`${P}Anchor_Up.state`, true]])
  t.send('18FF0402 27 99 02 08 13 24 01 01')
  assert.deepStrictEqual(t.taken(), [[`${P}Anchor_Up.state`, false], [`${P}Ignition.state`, true]])
  // Its 65308 messages are not read.
  t.send('1CFF1C02 27 99 02 03 00 00 00 00')
  assert.deepStrictEqual(t.taken(), [])
  assert.strictEqual(t.route().inputs.find(i => i.name === 'Ignition').state, true)
  t.plugin.stop()
  assert.deepStrictEqual(t.route().inputs, [], 'stop clears the inputs')
}

console.log('inputs tests passed')
