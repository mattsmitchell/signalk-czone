'use strict'

const assert = require('assert')
const { decodeAlarm, createAlarmTracker } = require('../lib/alarms')
const frame = (hex, source = 3) => ({ pgn: 65295, source, data: Buffer.from(hex, 'hex') })
const mapping = {
  signalInputs: { inputs: [
    { module: 22, input: 17, name: 'Stbd Gway Bilge Pump Float SW' },
    { module: 26, input: 21, name: 'Port Water Tank' },
    { module: 26, input: 22, name: 'Stbd Water Tank' }
  ] },
  modules: [{ module: 22, name: 'COI 06 Stbd Engine Room' }]
}
const tracker = createAlarmTracker(mapping)
const bilge = frame('27991611090001ff')
const clear = frame('27991611090011ff')
assert.strictEqual(decodeAlarm(bilge).severity, 'critical')
assert.strictEqual(decodeAlarm({ ...bilge, pgn: 65284 }), null)
assert.strictEqual(decodeAlarm({ ...bilge, direction: 'T' }), null)
assert.strictEqual(decodeAlarm(frame('00991611090001ff')), null)
assert.strictEqual(decodeAlarm(frame('2799')), null)
for (let i = 0; i < 2; i++) {
  const event = tracker.observe(bilge)
  assert.strictEqual(event.event, 'activeObserved')
  assert.strictEqual(event.slug, 'Stbd_Gway_Bilge_Pump_Float_SW')
  assert.strictEqual(event.deviceName, 'COI 06 Stbd Engine Room')
  assert.strictEqual(tracker.observe(bilge), null)
  assert.strictEqual(tracker.observe(clear).event, 'stateFlagSet')
  assert.strictEqual(tracker.observe(clear), null)
}
assert.strictEqual(tracker.observe(frame('27991a15090003ff', 6)).severity, 'standard')
assert.strictEqual(tracker.observe(frame('27991a15090013ff', 6)).event, 'stateFlagSet')
assert.strictEqual(tracker.observe(frame('27991a16090004ff', 6)).severity, 'warning')
assert.strictEqual(tracker.observe(frame('27991a1609003440', 42)).event, 'ackRequest')
assert.strictEqual(tracker.observe(frame('27991a16090014ff', 6)).event, 'ackObserved')
const unknown = tracker.observe(frame('2799008002403401', 42))
assert.strictEqual(unknown.event, 'ackRequest')
assert.strictEqual(unknown.name, null)
tracker.clear()
assert.strictEqual(tracker.observe(bilge).event, 'activeObserved')
console.log('CZone alarm observation tests passed')

// Synthetic reference-style reports: bit 0x20 is not sufficient for ACK.
tracker.clear()
assert.strictEqual(tracker.observe(frame('279916110d002100')).event, 'activeObserved')
assert.strictEqual(tracker.observe(frame('279916110d003100')).event, 'stateFlagSet')

// A stale source association must not hide a native alarm report.
tracker.clear()
assert.strictEqual(tracker.observe(frame('27991611090001ff', 3)).event, 'activeObserved')
assert.strictEqual(tracker.observe(frame('27991611090011ff', 7)).event, 'stateFlagSet')
assert.strictEqual(tracker.observe(frame('27991611090001ff', 7)).event, 'activeObserved')
assert.strictEqual(tracker.observe(frame('27991611090001ff', 7)), null)

const notifications = require('../lib/alarms').createNotifications()
const n = { key: '22:17:9:1', slug: 'Stbd_Gway_Bilge_Pump_Float_SW', name: 'Stbd Gway Bilge Pump Float SW', severity: 'critical' }
const notify = (event, overrides = {}) => notifications.observe({ ...n, ...overrides, event })
assert.strictEqual(notify('clearObserved'), null)
assert.strictEqual(notify('activeObserved').value.state, 'alarm')
assert.strictEqual(notify('activeObserved'), null)
assert.strictEqual(notify('ackRequest'), null)
assert.strictEqual(notify('ackObserved').value.state, 'normal')
assert(notifications.active()[0].acknowledged)
assert.strictEqual(notify('stateFlagSet'), null)
assert.strictEqual(notify('clearObserved'), null)
assert.strictEqual(notifications.active().length, 0)
assert.strictEqual(notify('activeObserved').value.state, 'alarm')
assert.strictEqual(notify('activeObserved', { key: '22:17:9:4', severity: 'warning' }), null)
assert.strictEqual(notify('clearObserved').value.state, 'warn')
assert.strictEqual(notify('clearObserved', { key: '22:17:9:4', severity: 'warning' }).value.state, 'normal')

// An acknowledged critical must not mask a separate unacknowledged warning.
assert.strictEqual(notify('activeObserved').value.state, 'alarm')
assert.strictEqual(notify('activeObserved', { key: '22:17:9:4', severity: 'warning' }), null)
assert.strictEqual(notify('ackObserved').value.state, 'warn')
assert.strictEqual(notify('ackObserved', { key: '22:17:9:4', severity: 'warning' }).value.state, 'normal')
assert.strictEqual(notifications.active().length, 2)
assert.strictEqual(notify('clearObserved'), null)
assert.strictEqual(notify('activeObserved').value.state, 'alarm')
