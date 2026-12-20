'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const pluginFactory = require('../index')
const zcf = require('../lib/zcf')
for (const [fixture, circuitName, category, expectedAssigned] of [
  ['SugarShack-20261220-01.zcf', 'SSB Operation 2', 'SignalkCategory', ['SSB Operation 2']],
  ['SugarShack-20261221-03.zcf', 'SSB Operation', 'Virtual',
    ['In Marina', 'Shower Time', 'Solar Arch Port Charger CHG', 'Solar Arch Stbd Charger CHG',
      'Solar Port Charger CHG', 'Solar Stbd Charger CHG', 'SSB Operation']]
]) {
  const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-czone-ssb-'))
  const handlers = new Map()
  const events = new Map()
  const emitted = []
  const observed = []
  const app = {
    config: { configPath }, isNmea2000OutAvailable: true,
    on: (event, handler) => events.set(event, handler), removeListener: () => {},
    emit: (event, line) => { if (event === 'nmea2000out') emitted.push(line) },
    debug: () => {}, registerPutHandler: (_, p, handler) => handlers.set(p, handler),
    handleMessage: (_, delta) => observed.push(...delta.updates.flatMap(u => u.values)), setPluginStatus: () => {}
  }
  const installation = path.join(configPath, 'plugin-config-data', 'signalk-czone')
  fs.mkdirSync(installation, { recursive: true })
  fs.copyFileSync(path.join(__dirname, 'fixtures', fixture), path.join(installation, 'installation.zcf'))
  const model = zcf.load(path.join(installation, 'installation.zcf'))
  assert.deepStrictEqual(model.circuits.filter(c => c.categories.userDefined.includes(category)).map(c => c.name), expectedAssigned)
  const plugin = pluginFactory(app)
  try {
    plugin.start({ allowCzoneWrite: true })
    const statePath = 'electrical.czone.' + circuitName.replace(/ /g, '_') + '.switch.state'
    const otherPath = circuitName.endsWith('2') ? 'electrical.czone.SSB_Operation.switch.state' : 'electrical.czone.SSB_Operation_2.switch.state'
    assert(handlers.has(statePath))
    const raw = events.get('canboatjs:rawoutput')
    for (const [value, command] of [[true, 'f1'], [false, 'f2']]) {
      const before = observed.length
      assert.strictEqual(handlers.get(statePath)('vessels.self', statePath, value).statusCode, 200)
      assert(emitted.at(-2).endsWith(',27,99,7a,00,00,01,' + command + ',08'))
      assert(emitted.at(-1).endsWith(',27,99,7a,00,00,01,40,08'))
      assert.strictEqual(observed.length, before, 'PUT is not state feedback')
      raw('20:46:19.721 R 1CFF1507 27 99 12 9F 0' + Number(value) + ' 00 00 00')
    }
    assert.deepStrictEqual(observed.filter(v => v.path === statePath).map(v => v.value), [true, false])
    assert.deepStrictEqual(observed.filter(v => v.path === otherPath), [])
    raw('20:46:19.721 R 1CFF1507 27 99 1C 9F 03 00 00 00')
    for (const name of ['In_Marina', 'Shower_Time']) assert(observed.some(v => v.path === 'electrical.czone.' + name + '.switch.state' && v.value === true))
  } finally {
    plugin.stop()
    fs.rmSync(configPath, { recursive: true, force: true })
  }
  console.log(fixture + ': ' + circuitName + ' PUT and authoritative virtual feedback integration passed')
}
