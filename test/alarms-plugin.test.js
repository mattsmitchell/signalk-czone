'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { createTrendStore } = require('../lib/trends/storage')
const { CSV_FIELDS } = require('../lib/alarms')
const createPlugin = require('../index')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'czone-alarms-'))
const config = path.join(dir, 'plugin-config-data', 'signalk-czone')
const history = path.join(dir, 'history')
fs.mkdirSync(config, { recursive: true })
fs.copyFileSync(path.join(__dirname, 'fixtures/SugarShack-20260927-01.zcf'), path.join(config, 'installation.zcf'))
const app = new EventEmitter()
const values = []
const sent = []
Object.assign(app, {
  config: { configPath: dir },
  debug () {}, error () {}, setPluginStatus () {}, setPluginError () {},
  registerPutHandler () {}, getSelfPath () {}, getDataDirPath: () => config,
  isNmea2000OutAvailable: true,
  handleMessage: (_id, delta) => {
    for (const u of delta.updates) values.push(...u.values)
  }
})
app.on('nmea2000out', line => sent.push(line))
const plugin = createPlugin(app)
const routes = {}
plugin.registerWithRouter({ get: (p, f) => { routes[p] = f }, post () {}, put () {}, delete () {} })
const status = () => { let v; routes['/alarms/status']({}, { json: x => { v = x } }); return v }
const raw = line => app.emit('canboatjs:rawoutput', line)
const lines = fs.readFileSync(path.join(__dirname, 'fixtures/alarms/sugarshack-bilge.txt'), 'utf8').trim().split(/\r?\n/)
const alarmValues = () => values.filter(v => v.path === 'electrical.czone.alarms.lastObservation')
try {
  plugin.start({ trendDirectory: history })
  for (const line of lines) raw(line)
  assert.strictEqual(alarmValues().length, 0)
  plugin.stop()
  values.length = 0
  plugin.start({ trendDirectory: history, alarmMonitoringEnabled: true, alarmNotificationsExperimental: true })
  for (const line of lines) raw(line)
  assert.strictEqual(alarmValues().filter(v => v.value.event !== 'clearObserved').length, 6)
  const port = alarmValues().find(v => v.value.module === 26 && v.value.input === 21).value
  assert.strictEqual(port.name, 'Port Water Tank')
  assert.strictEqual(port.moduleType, 31)
  assert(values.some(v => v.path === 'notifications.czone.Port_Water_Tank' && v.value.state === 'alert'))
  assert(!values.some(v => v.path === 'notifications.czone.Port_Water_Tank' && v.value.state === 'normal'))
  assert.strictEqual(sent.length, 0)
  assert.strictEqual(status().storage.available, true)
  const file = status().storage.file
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n')
  assert.strictEqual(rows.length, alarmValues().length + 1)
  assert.strictEqual(rows[0], CSV_FIELDS.join(','))
  let historyResponse
  routes['/alarms/history']({ query: { limit: '2' } }, { json: x => { historyResponse = x } })
  assert.strictEqual(historyResponse.available, true)
  assert.strictEqual(historyResponse.rows.length, 2)
  assert.strictEqual(historyResponse.rows[0].event, alarmValues()[alarmValues().length - 1].value.event)
  assert.strictEqual(historyResponse.more, true)
  const historyMonth = historyResponse.month
  routes['/alarms/history']({ query: { month: historyMonth, offset: '2', limit: '2' } }, { json: x => { historyResponse = x } })
  assert.strictEqual(historyResponse.rows.length, 2)
  routes['/alarms/history']({ query: { month: '../bad' } }, { json: x => { historyResponse = x } })
  assert.strictEqual(historyResponse.available, false)
  plugin.stop()
  assert.strictEqual(status().lastObservation, null)
  // Direct GX alarm receiver sees events which the Signal K raw stream misses.
  let child
  app._czoneSpawn = (command, args) => {
    assert.strictEqual(command, 'candump')
    assert.deepStrictEqual(args, ['-t', 'a', 'vecan0,00FF0F00:01FFFF00,00FF1C00:01FFFF00'])
    child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.pid = 1234
    child.kill = () => {}
    return child
  }
  values.length = 0
  plugin.start({ trendDirectory: history, alarmMonitoringEnabled: true, alarmHistoryEnabled: false, alarmNotificationsExperimental: true })
  assert(child)
  child.emit('spawn')
  const direct = (stamp, id, bytes) => child.stdout.emit('data', Buffer.from('(' + stamp + ') vecan0 ' + id + ' [8] ' + bytes + '\n'))
  direct('1796704624.242150', '1CFF0F05', '27 99 18 11 09 00 01 FF')
  direct('1796704624.247150', '1CFF1C05', '27 99 18 03 08 00 00 00')
  direct('1796704629.252586', '1CFF0F05', '27 99 18 11 09 00 01 FF')
  raw('2026-12-08T04:37:12.000Z R 1CFF0F05 27 99 18 11 09 00 11 FF')
  direct('1796704633.352785', '1CFF0F05', '27 99 18 11 09 00 11 FF')
  direct('1796704633.357785', '1CFF1C05', '27 99 18 03 00 00 00 00')
  assert.deepStrictEqual(alarmValues().map(v => v.value.event), ['activeObserved', 'stateFlagSet', 'clearObserved'])
  assert.deepStrictEqual(values.filter(v => v.path === 'notifications.czone.Port_Gway_Bilge_Pump_Float_SW').map(v => v.value.state), ['alarm', 'normal'])
  assert.strictEqual(status().active.length, 0)
  assert.strictEqual(alarmValues()[0].value.timestamp, new Date(1796704624242).toISOString())
  assert.strictEqual(status().candump.lines, 5)
  assert.strictEqual(sent.length, 0)
  plugin.stop()
  delete app._czoneSpawn
  // On GX never fall back to internal flash; even a custom path needs a
  // removable mount. On low space refuse writes without affecting reception.
  const gx = createTrendStore({ isVenus: true, mountsProvider: () => '', fallbackDir: config, directory: history })
  assert.strictEqual(gx.appendAlarmEvent('x\n').available, false)
  const low = createTrendStore({ isVenus: false, directory: history, spaceProvider: () => ({ free: 0, total: 1e10 }) })
  assert.strictEqual(low.appendAlarmEvent('x\n').reason, 'low_space')
  assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, rows.length)
} finally {
  plugin.stop()
  fs.rmSync(dir, { recursive: true, force: true })
}
console.log('CZone alarm plugin and storage tests passed')
