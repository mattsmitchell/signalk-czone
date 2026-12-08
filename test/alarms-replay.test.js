'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { parseRawLine } = require('../lib/nmea2000')
const { createAlarmTracker } = require('../lib/alarms')
const { decodeFrame, inputState } = require('../lib/inputs')

function replay (name) {
  const tracker = createAlarmTracker()
  const events = []
  const inputs = []
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures/alarms/sugarshack-' + name + '.txt'), 'utf8').trim().split(/\r?\n/)
  const originalNow = Date.now
  let previous = -1
  try {
    for (const line of lines) {
      const frame = parseRawLine(line)
      assert(frame, line)
      const time = Date.parse(frame.timestamp)
      assert(Number.isFinite(time) && time >= previous)
      previous = time
      Date.now = () => time
      const event = tracker.observe(frame)
      if (event) events.push([time, event.module, event.input, event.severity, event.event])
      if (frame.pgn === 65308) {
        const decoded = decodeFrame(frame.data)
        inputs.push([time, inputState(0x1f, decoded.bitmap, 17, frame.pgn, 'switchToNeg', decoded.variant)])
      }
    }
  } finally { Date.now = originalNow }
  return { events, inputs, count: lines.length }
}

const bilge = replay('bilge')
assert.strictEqual(bilge.count, 31)
assert.deepStrictEqual(bilge.events, [
  [9921, 26, 21, 'standard', 'activeObserved'],
  [9921, 26, 22, 'warning', 'activeObserved'],
  [14139, 22, 17, 'critical', 'activeObserved'],
  [19787, 22, 17, 'critical', 'stateFlagSet'],
  [27548, 22, 17, 'critical', 'activeObserved'],
  [32752, 22, 17, 'critical', 'stateFlagSet']
])
assert.deepStrictEqual(bilge.inputs.filter((v, i, a) => !i || a[i - 1][1] !== v[1]), [
  [201, false], [14143, true], [19792, false], [30832, true], [32756, false]
])
const tank = replay('tank-ack')
assert.strictEqual(tank.count, 19)
assert.deepStrictEqual(tank.events, [
  [9374, 26, 21, 'standard', 'stateFlagSet'],
  [9374, 26, 22, 'warning', 'activeObserved'],
  [16592, 26, 22, 'warning', 'ackRequest'],
  [16599, 26, 22, 'warning', 'ackObserved'],
  [25561, 0, 128, 'warning', 'ackRequest']
])
assert(tank.inputs.every(v => v[1] === false))
console.log('CZone recorded alarm replay tests passed')
