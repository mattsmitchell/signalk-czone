'use strict'

const { uniqueSlugs } = require('./zcf')
const inputs = require('./inputs')
const ALARM_PGN = 65295
const SEVERITY = Object.freeze({ 1: 'critical', 3: 'standard', 4: 'warning' })

// Only the observed single-frame CZone format. No transmission helpers.
function decodeAlarm (frame) {
  const d = frame && frame.data
  if (!frame || frame.pgn !== ALARM_PGN || !Buffer.isBuffer(d) ||
      d.length !== 8 || d[0] !== 0x27 || d[1] !== 0x99 ||
      (frame.direction && frame.direction !== 'R')) return null
  const severityCode = d[6] & 15
  return {
    pgn: frame.pgn, source: frame.source, timestamp: frame.timestamp || null,
    module: d[2], input: d[3], alarmType: d.readUInt16LE(4),
    severityCode, severity: SEVERITY[severityCode] || 'unknown',
    stateFlag: Boolean(d[6] & 0x10), ackFlag: Boolean(d[6] & 0x20),
    flags: d[6] & 0xf0, trailer: d[7], raw: d.toString('hex')
  }
}

function createResolver (mapping = {}) {
  const table = (mapping.signalInputs && mapping.signalInputs.inputs) || []
  const names = uniqueSlugs(table.map(i => ({ ...i })))
  const byInput = new Map()
  for (const i of names) {
    const key = i.module + ':' + i.input
    // Ambiguous definitions must not silently select one.
    byInput.set(key, byInput.has(key) ? null : i)
  }
  const modules = new Map((mapping.modules || []).map(m => [m.module, m]))
  return alarm => {
    const device = modules.get(alarm.module)
    // The input alarm type 0x0009 is supported by our captures.
    const input = alarm.alarmType === 9 && byInput.get(alarm.module + ':' + alarm.input)
    return {
      name: input ? input.name : null,
      slug: input ? input.slug : null,
      deviceName: device ? device.name : null,
      moduleType: device && Number.isInteger(device.type) ? device.type : null
    }
  }
}

// Track observations, not inferred physical conditions. A state flag can
// follow either a physical clearance or an acknowledgement. Never translate
// it into "normal" without further protocol evidence.
function createAlarmTracker (mapping = {}) {
  const resolve = createResolver(mapping)
  const last = new Map()
  const requests = new Map()
  const owners = new Map()
  const pending = new Map()
  const switches = inputs.switchInputs(mapping)
  const switchStates = new Map()
  function observeInput (frame) {
    const d = inputs.decodeFrame(frame.data)
    if (!d || (frame.direction && frame.direction !== 'R')) return []
    const events = []
    for (const sw of switches) {
      if (sw.module !== d.module || sw.moduleKind !== 31 || sw.wiring !== 'switchToNeg') continue
      const on = inputs.inputState(sw.moduleKind, d.bitmap, sw.input, frame.pgn, sw.wiring, d.variant)
      if (on === undefined) continue
      owners.set(sw.module, frame.source)
      const id = sw.module + ':' + sw.input
      switchStates.set(id, on)
      if (on) continue
      for (const [key, alarm] of pending) {
        if (alarm.module !== sw.module || alarm.input !== sw.input || alarm.source !== frame.source) continue
        pending.delete(key)
        events.push({ ...alarm, pgn: frame.pgn, timestamp: frame.timestamp || null, raw: frame.data.toString('hex'), event: 'clearObserved' })
      }
    }
    return events
  }
  function observe (frame) {
    const alarm = decodeAlarm(frame)
    if (!alarm) return null
    const key = [alarm.module, alarm.input, alarm.alarmType, alarm.severityCode].join(':')
    const stamp = alarm.timestamp && Date.parse(alarm.timestamp)
    const now = Number.isFinite(stamp) ? stamp : Date.now()
    // Bounded by the number of alarm identities; stale requests cannot confirm.
    const request = requests.get(key)
    // The ESP32 reference also sets bit 0x20 on ordinary alarm reports.
    // Only the captured SugarShack request shape is classified here;
    // other bit-0x20 combinations remain observations, not commands.
    const previous = last.get(key)
    const owner = owners.get(alarm.module) ?? (previous && previous.source)
    const foreign = owner !== undefined && owner !== alarm.source
    const requestCandidate = alarm.ackFlag && alarm.stateFlag &&
      (foreign || (owner === undefined && (alarm.trailer === 0x40 || alarm.trailer === 0x01)))
    if (requestCandidate) {
      if (request && request.raw === alarm.raw && now - request.at < 2000) return null
      requests.set(key, { raw: alarm.raw, at: now, source: alarm.source })
      return { ...alarm, ...resolve(alarm), key, event: 'ackRequest' }
    }
    // Source addresses can change or be learned from ambiguous input traffic.
    // Never discard a native-looking alarm solely because the source differs.
    // Source agreement is required for lifecycle correlation, not reception.
    requests.delete(key)
    const matched = !foreign && request && request.source !== alarm.source && now - request.at >= 0 && now - request.at < 2000
    if (previous && previous.raw === alarm.raw && previous.source === alarm.source && !matched) return null
    last.set(key, alarm)
    const event = alarm.stateFlag
      ? (matched ? 'ackObserved' : 'stateFlagSet')
      : 'activeObserved'
    const result = { ...alarm, ...resolve(alarm), key, event }
    if (!alarm.stateFlag) pending.delete(key)
    // Only a native type-9 critical report on a configured COI negative
    // switch, observed active during this session, is eligible for clearance.
    // Require an ON observation and subsequent OFF after the native flag.
    if (alarm.stateFlag && alarm.alarmType === 9 && alarm.severityCode === 1 &&
        result.moduleType === 31 && (previous && !previous.stateFlag || pending.has(key)) &&
        switchStates.get(alarm.module + ':' + alarm.input) === true && owners.get(alarm.module) === alarm.source) pending.set(key, result)
    return result
  }
  return { observe, observeInput, clear () { last.clear(); requests.clear(); owners.clear(); pending.clear(); switchStates.clear() } }
}

// Keep one notification per ZCF input, with individual native alarm identities
// tracked underneath it. ACK silences notifications but retains active history.
// Unknown state flags cannot
// remove an active identity; no normal is emitted for an unseen activation.
function createNotifications () {
  const active = new Map()
  const published = new Map()
  const rank = { critical: 3, standard: 2, warning: 1 }
  function observe (event) {
    if (!event.slug || !rank[event.severity]) return null
    const path = 'notifications.czone.' + event.slug
    if (event.event === 'activeObserved') {
      active.set(event.key, { ...event, acknowledged: false })
    } else if (event.event === 'ackObserved' && active.has(event.key)) {
      active.set(event.key, { ...active.get(event.key), acknowledged: true })
    } else if (event.event === 'clearObserved' && active.has(event.key)) {
      active.delete(event.key)
    } else return null
    const remaining = [...active.values()].filter(a => a.slug === event.slug)
      .sort((a, b) => rank[b.severity] - rank[a.severity] || Number(a.acknowledged) - Number(b.acknowledged))
    const top = remaining.find(a => !a.acknowledged)
    const value = top
      ? { state: { critical: 'alarm', standard: 'alert', warning: 'warn' }[top.severity],
          message: top.name + ' — CZone ' + top.severity,
          method: ['visual'] }
      : { state: 'normal', message: event.name + ' — CZone alarm silenced or cleared', method: [] }
    const signature = JSON.stringify(value)
    if (published.get(path) === signature) return null
    published.set(path, signature)
    return { path, value }
  }
  return { observe, active: () => [...active.values()].map(a => ({ ...a })) }
}

const CSV_FIELDS = ['observedAt', 'timestamp', 'event', 'severity', 'name', 'slug', 'deviceName', 'module', 'moduleType', 'input', 'alarmType', 'severityCode', 'flags', 'trailer', 'source', 'pgn', 'raw']
function csvRow (event) {
  return CSV_FIELDS.map(field => '"' + String(event[field] ?? '').replace(/"/g, '""') + '"').join(',') + '\n'
}

module.exports = { createNotifications, CSV_FIELDS, csvRow, ALARM_PGN, decodeAlarm, createResolver, createAlarmTracker }
