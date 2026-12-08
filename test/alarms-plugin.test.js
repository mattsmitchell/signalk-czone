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
  assert(!values.some(v => v.path.startsWith('notifications.czone.') && v.value.state === 'normal'))
  assert.strictEqual(sent.length, 0)
  assert.strictEqual(status().storage.available, true)
  const file = status().storage.file
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n')
  assert.strictEqual(rows.length, alarmValues().length + 1)
  assert.strictEqual(rows[0], CSV_FIELDS.join(','))
  plugin.stop()
  assert.strictEqual(status().lastObservation, null)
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
