'use strict'

const path = require('path')
const fs = require('fs')
const zcf = require('./lib/zcf')
const inputs = require('./lib/inputs')
const alarms = require('./lib/alarms')
const czone = require('./lib/czone')
const nmea = require('./lib/nmea2000')
const monitoring = require('./lib/monitoring')
const sensors = require('./lib/sensors')
const { createCandump, chooseCanDevice, PGNS: CANDUMP_PGNS } = require('./lib/candump')
const { createSourcePicker } = require('./lib/sources')
const { powerHistory } = require('./lib/power-history')
const { createTrends } = require('./lib/trends')
const { createTrendStore } = require('./lib/trends/storage')
const { createTrendViews } = require('./lib/trend-views')
const { cardSetupArchive, CARD_SETUP_FILE } = require('./lib/trends/venus-card')
const signalk = require('./lib/signalk')
const virtualSignals = require('./lib/virtual-signals')
const confirmOffLib = require('./lib/confirm-off')
const { createBridge, bridgeEntries } = require('./lib/bridge')
const { createShellyDriver } = require('./lib/bridge/shelly')
const { createVictronDriver } = require('./lib/bridge/victron')
const { createVictronSwitches } = require('./lib/victron/switches')

const MAX_UPLOAD_BYTES = 1024 * 1024
const CZONE_CONFIG_BLOCK_HEADER = 23
const CZONE_CONFIG_BLOCK_SIZE = 200
const CZONE_CONFIG_READ_TIMEOUT_MS = 45000
const PLUGIN_ID = 'signalk-czone'
// A monitored value older than this is no longer live (NOT ON BUS).
// A reading is LIVE while it has updated within this long; after that it is
// shown dimmed with its age ("Updated 5 min ago").
const MONITOR_LIVE_MS = 180e3
// A circuit's temperature is dropped after this long without a reading.
const TEMPERATURE_STALE_MS = 300e3
const MONITOR_GROUPS = { battery: 'Batteries', solar: 'Solar', alternator: 'Alternators', converter: 'Converters', wind: 'Wind Generators' }
const MONITORED_PGNS = new Set(CANDUMP_PGNS)
const NMEA_READY_RETRY_MS = 500
const NMEA_READY_RETRY_LIMIT = 40

function readRequestBody (req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = err => {
      if (settled) return
      settled = true
      reject(err)
      try { req.destroy() } catch (_) {}
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) return fail(new Error(`Upload exceeds ${maxBytes} bytes`))
      chunks.push(Buffer.from(chunk))
    })
    req.on('end', () => {
      if (!settled) {
        settled = true
        resolve(Buffer.concat(chunks))
      }
    })
    req.on('error', fail)
  })
}

function parseMultipartSingleFile (body, contentType) {
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '')
  if (!match) throw new Error('Expected multipart/form-data upload')
  const boundary = match[1] || match[2]
  const delimiter = Buffer.from(`--${boundary}`)
  let pos = 0

  while (true) {
    const start = body.indexOf(delimiter, pos)
    if (start < 0) break
    let cursor = start + delimiter.length
    if (body[cursor] === 45 && body[cursor + 1] === 45) break
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2

    const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), cursor)
    if (headerEnd < 0) throw new Error('Malformed multipart upload')
    const headers = body.subarray(cursor, headerEnd).toString('utf8')
    const next = body.indexOf(delimiter, headerEnd + 4)
    if (next < 0) throw new Error('Malformed multipart upload: missing boundary')

    let end = next
    if (body[end - 2] === 13 && body[end - 1] === 10) end -= 2
    const data = body.subarray(headerEnd + 4, end)
    const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headers)
    const filename = disposition && /filename="([^"]*)"/i.exec(disposition[1])
    if (filename) return { filename: filename[1], data }
    pos = next + delimiter.length
  }

  throw new Error('No file field found in upload')
}

function safeFilename (value) {
  const base = path.basename(String(value || 'CZone.zcf'))
  const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\s+/g, ' ').trim()
  return cleaned.toLowerCase().endsWith('.zcf') ? cleaned : `${cleaned}.zcf`
}

function safeNetworkFilename (value) {
  const base = path.basename(String(value || 'CZone Network'))
  const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\s+/g, ' ').trim() || 'CZone Network'
  return cleaned.replace(/\.czone\.net$/i, '')
}

function networkTimestamp (date = new Date()) {
  const iso = date.toISOString()
  return iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
}

module.exports = function (app) {
  let settings = {}
  let mapping = null
  let alarmTracker = null
  let alarmNotifications = alarms.createNotifications()
  let lastAlarmObservation = null
  let alarmStore = null
  let alarmStorageStatus = null
  let restartPlugin = null
  let nmeaReady = false
  let nmeaReadyRetryTimer = null
  let nmeaReadyRetryCount = 0
  let nmeaReadyAt = null
  let lastNmeaOutput = null
  let runtimeState = new Map()

  // Third-party switches (lib/bridge): a CZone circuit, normally a virtual
  // circuit added for the purpose, linked to a switch that is not on the CZone
  // network: a Victron switchable output on the GX's D-Bus (a Shelly added to
  // the GX, a GX relay set to Manual, a Node-RED virtual switch) or a Shelly
  // reached directly by IP. lib/bridge holds the linking rules and the drivers
  // and has no CZone or Signal K code in it.
  let bridgeBus = null
  function getBridgeBus () {
    if (bridgeBus) return bridgeBus
    let dbus
    try { dbus = require('dbus-native') } catch (_) { throw new Error('D-Bus support is not installed (only available on a Victron GX)') }
    bridgeBus = dbus.systemBus()
    if (bridgeBus && bridgeBus.connection && typeof bridgeBus.connection.on === 'function') {
      bridgeBus.connection.on('error', err => { log(`Bridge D-Bus: ${err.message}`); closeBridgeBus() })
    }
    return bridgeBus
  }
  function closeBridgeBus () {
    if (!bridgeBus) return
    try { if (bridgeBus.connection && typeof bridgeBus.connection.end === 'function') bridgeBus.connection.end() } catch (_) {}
    bridgeBus = null
  }
  const bridgeDrivers = { victron: createVictronDriver({ getBus: getBridgeBus }), shelly: createShellyDriver() }
  const bridge = createBridge({
    log: m => log(m),
    readCircuit: name => {
      const st = runtimeState.get(name)
      return st && st.statusObserved && (st.state === 'ON' || st.state === 'OFF') ? st.state === 'ON' : undefined
    },
    writeCircuit: (name, on) => {
      const c = mapping && mapping.circuits.find(x => x.name === name)
      if (!c) throw new Error(`no circuit "${name}" in the CZone configuration`)
      // A link cannot ask "are you sure?": a circuit nominated to confirm is
      // never switched that way by a link, unless other apps are allowed to.
      // Refused for good (not retried); the link shows why.
      const refuse = text => { const err = new Error(text); err.permanent = true; throw err }
      if (!on && confirmOff.has(c.name) && settings.confirmOffAllowElsewhere !== true) refuse('not switched off: this circuit asks before turning off')
      if (on && confirmOn.has(c.name) && settings.confirmOnAllowElsewhere !== true) refuse('not switched on: this circuit asks before turning on')
      sendCircuitState(c, on)
    },
    // A metering driver (Shelly) hands back power/current/voltage each poll;
    // publish them on the circuit's own paths, same as CZone load current.
    onMeter: (name, m) => {
      const c = mapping && mapping.circuits.find(x => x.name === name)
      if (!c || !m) return
      if (Number.isFinite(m.current)) publishCurrent(c, m.current, null, 'shelly')
      if (Number.isFinite(m.power)) publishPower(c, m.power, 'shelly')
      // Keep the measured voltage so the Victron pane can tell an AC load (shown
      // as watts) from a DC one (shown as amps); not published as a path.
      if (Number.isFinite(m.voltage)) { const st = runtimeState.get(c.name) || {}; st.voltage = m.voltage; runtimeState.set(c.name, st) }
    },
    drivers: bridgeDrivers
  })
  // Victron switch pane (lib/victron/switches): the CZone circuits as
  // switches on the GX touch screen, Remote Console and VRM. Off unless
  // ticked. A tap there switches the circuit through the same code as a
  // Signal K PUT, so "Enable CZone read/write control" and the confirm-before
  // rules apply; the state shown is the plugin's own decoded 65284 state.
  const switchPane = createVictronSwitches(app, {
    log: m => log(m),
    version: require('./package.json').version,
    getTemperature: slug => {
      const t = circuitTemperature(slug)
      return t ? t.kelvin : null
    },
    getCurrent: skPath => {
      const m = /^electrical\.czone\.([^.]+)\.current$/.exec(skPath || '')
      const c = m && mapping && mapping.circuits.find(x => x.slug === m[1])
      const st = c && runtimeState.get(c.name)
      return st && Number.isFinite(st.current) ? st.current : null
    },
    getPower: skPath => {
      const m = /^electrical\.czone\.([^.]+)\.power$/.exec(skPath || '')
      const c = m && mapping && mapping.circuits.find(x => x.slug === m[1])
      const st = c && runtimeState.get(c.name)
      return st && Number.isFinite(st.power) ? st.power : null
    },
    getVoltage: slug => {
      const c = mapping && mapping.circuits.find(x => x.slug === slug)
      const st = c && runtimeState.get(c.name)
      return st && Number.isFinite(st.voltage) ? st.voltage : null
    },
    controls: () => ({
      state: (slug, on) => {
        const c = circuitByName(slug)
        if (on) refuseUnconfirmedOn(c)
        else refuseUnconfirmedOff(c)
        sendCircuitState(c, on)
        const st = runtimeState.get(c.name)
        if (st) st.lastRequested = on ? 'ON' : 'OFF'
      },
      brightness: (slug, normalized) => {
        const c = circuitByName(slug)
        const st = runtimeState.get(c.name)
        if (normalized <= 0) refuseUnconfirmedOff(c)
        else if (!st || st.state !== 'ON') refuseUnconfirmedOn(c)
        sendCircuitBrightness(c, normalized)
        if (st) st.lastRequestedPercent = Math.round(normalized * 100)
      },
      getState: slug => {
        const c = mapping && mapping.circuits.find(x => x.slug === slug)
        const st = c && runtimeState.get(c.name)
        return st && st.statusObserved ? { state: st.state, percent: st.percent } : null
      }
    })
  })
  let monitoringRuntime = null
  // Tank, temperature and pressure senders (lib/sensors), the latest value
  // and time of every monitored path, and when each meter or sender was last
  // heard from.
  let sensorRuntime = null
  let monitorValues = new Map()
  let circuitTemps = new Map()
  let monitorFastPacket = null
  let candump = null
  let alarmCandump = null
  let candumpDevice = null
  let jsonOutListener = null
  // Which device each meter and sender is read from (lib/sources).
  const sourcePicker = createSourcePicker()
  // Trend recording of circuit current (see lib/trends).
  let trends = null
  let trendViews = null
  // Server-side change cache for circuit state/brightness notifications.
  // CZone telemetry repeats values frequently; those UI-facing paths are
  // published only when their observed value changes. Current telemetry is
  // deliberately published on every packet below so time-series consumers
  // such as InfluxDB retain the observation cadence.
  let publishedCircuitValues = new Map()
  let reassembler = null
  let rawListener = null
  let activeMode = null
  let startupModeInferenceTimer = null
  let startupModeInferenceDone = false
  let configTransfer = null
  let configTransferTimer = null
  let configFastPacket = null
  let lastNetworkConfig = null
  // Circuits nominated to confirm before switching, by circuit name.
  let confirmOff = new Set()
  let confirmOn = new Set()
  // Switch inputs of the loaded configuration (lib/inputs) and their last
  // decoded state, by Signal K path.
  let switchInputs = []
  let inputState = new Map()

  const configRoot = app.config && app.config.configPath
    ? path.join(app.config.configPath, 'plugin-config-data')
    : process.cwd()
  const configDir = path.join(configRoot, PLUGIN_ID)
  const networkConfigDir = () => path.join(configDir, 'network-configs')

  function zcfPath () {
    if (settings.configurationSource === 'networkCache' && settings.networkConfigFile) {
      const candidate = path.basename(String(settings.networkConfigFile))
      const target = path.join(networkConfigDir(), candidate)
      if (fs.existsSync(target)) return target
      log(`Configured network configuration ${candidate} is missing from the signalk-czone namespace; falling back to installation.zcf`)
    }
    return path.join(configDir, 'installation.zcf')
  }

  function log (message) {
    if (typeof app.debug === 'function') app.debug(`[${PLUGIN_ID}] ${message}`)
  }


  function selectCommandDeviceId (zcfMapping) {
    const used = new Set((zcfMapping && zcfMapping.moduleAddresses) || [])
    for (let id = 1; id <= 0xFE; id++) {
      if (!used.has(id)) return id
    }
    throw new Error('No unused CZone device/dipswitch ID is available in the loaded ZCF')
  }

  function commandDeviceId () {
    if (!mapping) throw new Error('No ZCF has been uploaded')
    if (!Number.isInteger(mapping.commandDeviceId)) {
      mapping.commandDeviceId = selectCommandDeviceId(mapping)
      log(`Using CZone command device ID 0x${mapping.commandDeviceId.toString(16).padStart(2, '0')} (unused in loaded ZCF)`)
    }
    return mapping.commandDeviceId
  }

  function loadConfiguredZcf () {
    if (!fs.existsSync(zcfPath())) {
      mapping = null
      alarmTracker = alarms.createAlarmTracker()
      lastAlarmObservation = null
      switchInputs = []
      inputState = new Map()
      return null
    }
    mapping = zcf.load(zcfPath())
    alarmTracker = alarms.createAlarmTracker(mapping)
    lastAlarmObservation = null
    mapping.commandDeviceId = selectCommandDeviceId(mapping)
    publishedCircuitValues.clear()
    // The parser gives { meters: [...] } with the table's details; older
    // versions gave the list itself.
    const meterList = Array.isArray(mapping.meters) ? mapping.meters : ((mapping.meters && mapping.meters.meters) || [])
    monitoringRuntime = monitoring.createRuntime(meterList)
    // Tank, temperature and pressure senders, the Monitoring tab and a
    // circuit's temperature only when "Monitoring" is ticked (off by default).
    // The meters are published either way.
    const senderList = settings.monitoringEnabled === true ? sensors.senders(mapping, new Set(monitoringRuntime.meters.map(m => m.slug))) : []
    sensorRuntime = sensors.createSensorRuntime(senderList)
    circuitTemps = sensors.circuitTemperatures(mapping.circuits, sensorRuntime.senders)
    monitorValues = new Map()
    switchInputs = inputs.switchInputs(mapping)
    inputState = new Map(switchInputs.map(i => [i.path, { state: null, since: null }]))
    runtimeState = new Map(mapping.circuits.map(c => [c.name, {
      state: null,
      percent: null,
      lastCommand: null,
      lastCommandAt: null,
      lastRequested: null,
      lastRequestedPercent: null,
      canonicalSource: null,
      statusObserved: false,
      zcfCircuitId: c.zcfCircuitId,
      protocolCircuitId: c.protocolCircuitId,
      capabilities: c.capabilities,
    }]))
    log(`Loaded ${mapping.circuits.length} circuits from ${mapping.fileName}${mapping.vesselName ? ` (vessel ${mapping.vesselName})` : ''}; command device ID 0x${mapping.commandDeviceId.toString(16).padStart(2, '0')}`)
    for (const mode of mapping.modes) {
      const status = mode.truncated
        ? `TRUNCATED: parsed ${mode.parsedActionCount}/${mode.actionCount} actions`
        : `${mode.actionCount} actions`
      log(`Mode ${mode.name} (${mode.id}): ${status}`)
      log(`  ${mode.actions.map(a => `${a.target.hex}=${a.valuePercent}%`).join(' ')}`)
    }
    return mapping
  }

  function circuitByName (name) {
    if (!mapping) throw new Error('No ZCF has been uploaded')
    const circuit = mapping.circuits.find(c => c.name === name || c.slug === name)
    if (!circuit) throw new Error(`Unknown CZone circuit: ${name}`)
    return circuit
  }

  function requireProtocolId (circuit) {
    if (!Number.isInteger(circuit.protocolCircuitId)) {
      throw new Error(`No verified 27 99 circuit ID is mapped for "${circuit.name}" yet`)
    }
    if (!circuit.capabilities.switch) {
      throw new Error(`Circuit "${circuit.name}" is not yet marked controllable`)
    }
    return circuit.protocolCircuitId
  }

  // Confirm before off (see lib/confirm-off.js).
  function loadConfirmOff () {
    const r = confirmOffLib.confirmOffFor(settings, mapping ? mapping.circuits : [])
    confirmOff = r.marked
    if (confirmOff.size) log(`Confirm before off: ${[...confirmOff].map(n => n.trim()).join(', ')}`)
    if (r.unknown.length) log(`Confirm before off: no circuit named ${r.unknown.join(', ')} in this configuration`)
  }

  function loadConfirmOn () {
    const r = confirmOffLib.confirmOnFor(settings, mapping ? mapping.circuits : [])
    confirmOn = r.marked
    if (confirmOn.size) log(`Confirm before on: ${[...confirmOn].map(n => n.trim()).join(', ')}`)
    if (r.unknown.length) log(`Confirm before on: no circuit named ${r.unknown.join(', ')} in this configuration`)
  }

  // The webapp has asked and the user said yes.
  function confirmedBy (req) {
    const q = req && req.query ? req.query.confirm : undefined
    return q === '1' || q === 'true' || !!(req && req.body && req.body.confirm === true)
  }

  // An off from something that cannot ask (a Signal K PUT from another app).
  function refuseUnconfirmedOff (circuit) {
    if (!confirmOff.has(circuit.name) || settings.confirmOffAllowElsewhere === true) return
    throw new Error(`"${circuit.name.trim()}" is set to confirm before turning off. Turn it off from the CZone webapp (reload it if it did not ask) or a CZone keypad.`)
  }

  function refuseUnconfirmedOn (circuit) {
    if (!confirmOn.has(circuit.name) || settings.confirmOnAllowElsewhere === true) return
    throw new Error(`"${circuit.name.trim()}" is set to confirm before turning on. Turn it on from the CZone webapp (reload it if it did not ask) or a CZone keypad.`)
  }

  // An off through the plugin's own REST routes: the webapp asks first, then
  // says so with ?confirm=1.
  function needsConfirm (circuit, req, res) {
    if (!confirmOff.has(circuit.name) || confirmedBy(req)) return false
    res.status(409).json({ ok: false, needsConfirm: true, circuit: circuit.name, error: `"${circuit.name.trim()}" is set to confirm before turning off.` })
    return true
  }

  function needsConfirmOn (circuit, req, res) {
    if (!confirmOn.has(circuit.name) || confirmedBy(req)) return false
    res.status(409).json({ ok: false, needsConfirm: true, action: 'on', circuit: circuit.name, error: `"${circuit.name.trim()}" is set to confirm before turning on.` })
    return true
  }

  const registeredPutPaths = new Set()

  function modeByName (name) {
    if (!mapping) throw new Error('No ZCF has been uploaded')
    const mode = mapping.modes.find(m => m.name === name || m.slug === name)
    if (!mode) throw new Error(`Unknown CZone mode: ${name}`)
    if (!Number.isInteger(mode.runtimeId)) throw new Error(`Mode "${mode.name}" has no runtime/control ID`)
    return mode
  }

  function requireSendingEnabled () {
    if (settings.allowCzoneWrite !== true) {
      log('CZone send blocked: CZone write control is disabled (Enable CZone read/write control is OFF)')
      throw new Error('CZone write control is disabled; enable \"Enable CZone read/write control\" in plugin configuration first')
    }
    // Signal K documents the nmea2000OutAvailable event as the readiness
    // signal for outbound NMEA 2000 traffic. Do not re-check the app property
    // here: plugin lifecycle state can outlive the value exposed on the app
    // object. Once the event has fired, the provider is considered ready.
    if (!nmeaReady) {
      log(`CZone send blocked: NMEA 2000 output is not available (ready=${nmeaReady}, app.isNmea2000OutAvailable=${app.isNmea2000OutAvailable === true})`)
      throw new Error('NMEA 2000 output provider is not ready')
    }
  }

  function modeTargetKey (target) {
    if (!target || !Number.isInteger(target.byte0) || !Number.isInteger(target.byte1)) return null
    return `${target.byte0.toString(16).padStart(2, '0')}${target.byte1.toString(16).padStart(2, '0')}`
  }

  function circuitModeTargetKey (circuit) {
    if (!circuit || !Number.isInteger(circuit.statusBit) || !Number.isInteger(circuit.statusModule)) return null
    return `${circuit.statusBit.toString(16).padStart(2, '0')}${circuit.statusModule.toString(16).padStart(2, '0')}`
  }

  // Startup-only reconciliation. CZone does not appear to periodically
  // broadcast the currently selected mode, so after a Signal K restart we
  // use the circuit states that have arrived from the bus to make a best-fit
  // guess. This is deliberately fuzzy: operators can override individual
  // circuits while a mode remains active. Once this startup pass has made a
  // decision (or an authoritative F1 mode activation is observed), it never
  // re-runs for the lifetime of the plugin.
  function inferStartupMode (reason = 'startup') {
    if (startupModeInferenceDone || activeMode || !mapping || !mapping.modes.length) return false

    const candidates = []
    for (const mode of mapping.modes) {
      const mappedActions = mode.actions
        .map(action => ({ action, circuit: mapping.circuits.find(c => circuitModeTargetKey(c) === modeTargetKey(action.target)) }))
        .filter(x => x.circuit)

      const observed = mappedActions.filter(({ circuit }) => {
        const state = runtimeState.get(circuit.name)
        return state && state.statusObserved && (state.state === 'ON' || state.state === 'OFF')
      })

      if (!observed.length) continue

      let matched = 0
      let weightedMatched = 0
      let weightedObserved = 0
      let positiveObserved = 0
      let positiveMatched = 0
      for (const { action, circuit } of observed) {
        const state = runtimeState.get(circuit.name)
        const expectedOn = Number(action.valuePercent) > 0
        const weight = expectedOn ? 3 : 1
        const isMatch = (state.state === 'ON') === expectedOn
        weightedObserved += weight
        if (expectedOn) positiveObserved++
        if (isMatch) {
          matched++
          weightedMatched += weight
          if (expectedOn) positiveMatched++
        }
      }

      // An all-OFF mode is inherently ambiguous from circuit state alone: a
      // different mode with lots of OFF actions can look nearly identical.
      // Require at least one positive/ON action to provide distinguishing
      // evidence during startup reconciliation. This intentionally means we
      // may leave Sleep unknown rather than falsely claiming it is active.
      if (positiveObserved === 0) continue

      const score = weightedMatched / weightedObserved
      candidates.push({ mode, observed: observed.length, mapped: mappedActions.length, matched, score, positiveObserved, positiveMatched })
    }

    if (!candidates.length) return false
    candidates.sort((a, b) => b.score - a.score || b.positiveMatched - a.positiveMatched || b.matched - a.matched || b.observed - a.observed)
    const best = candidates[0]
    const second = candidates[1] || null

    // Require enough actual circuit evidence and a clear lead over the next
    // candidate. ON actions carry more weight because they distinguish modes
    // much better than a long list of expected-OFF circuits. This tolerates a
    // few manual overrides without allowing an all-OFF mode to win by volume.
    const minimumObserved = Math.min(8, Math.max(4, best.mapped - 3))
    const margin = second ? best.score - second.score : 1
    const confident = best.observed >= minimumObserved &&
      best.positiveMatched >= 1 &&
      best.score >= 0.60 &&
      margin >= 0.15

    log(`CZone startup mode reconciliation (${reason}): ${candidates.map(c => `${c.mode.name} ${c.matched}/${c.observed}=${Math.round(c.score * 100)}% positive=${c.positiveMatched}/${c.positiveObserved}`).join(', ')}`)

    if (!confident) return false

    startupModeInferenceDone = true
    activeMode = best.mode
    publishDelta(signalk.modeActivePath(), best.mode.slug)
    log(`Inferred startup CZone Mode ${best.mode.name} (${best.matched}/${best.observed} observed mapped actions, ${Math.round(best.score * 100)}%, positive ${best.positiveMatched}/${best.positiveObserved}, margin ${Math.round(margin * 100)}%)`)
    return true
  }

  function sendMode (mode) {
    requireSendingEnabled()
    const line = nmea.emitCzone(app, {
      src: 0,
      data: czone.modeActivate(mode.runtimeId, commandDeviceId(), 0x08)
    })
    // CZone's mode activation frame is the authoritative mode-change
    // transaction we can observe on the bus. Publish immediately on a local
    // command so the web UI does not remain pending when the NMEA2000 gateway
    // does not echo our outbound frame back through canboatjs:rawoutput.
    // Circuit-state traffic is deliberately not used to invalidate this mode:
    // operators can override individual circuits while remaining in a mode.
    startupModeInferenceDone = true
    if (startupModeInferenceTimer) clearTimeout(startupModeInferenceTimer)
    startupModeInferenceTimer = null
    activeMode = mode
    publishDelta(signalk.modeActivePath(), mode.slug)
    log(`Activated/published Mode ${mode.name} (runtime 0x${mode.runtimeId.toString(16).padStart(2, '0')})`)
    return line
  }

  function registerModePutHandlers () {
    if (typeof app.registerPutHandler !== 'function') {
      log('Signal K registerPutHandler() is unavailable; mode writes are disabled')
      return
    }
    if (!mapping) return

    const activePath = signalk.modeActivePath()
    if (!registeredPutPaths.has(activePath)) {
      app.registerPutHandler('vessels.self', activePath, (_context, _path, value) => {
        if (typeof value !== 'string') {
          return { state: 'COMPLETED', statusCode: 400, message: 'electrical.czone.mode.active requires a mode name or slug' }
        }
        try {
          const mode = modeByName(value)
          sendMode(mode)
          return { state: 'COMPLETED', statusCode: 200 }
        } catch (err) {
          return { state: 'COMPLETED', statusCode: 400, message: err.message }
        }
      }, PLUGIN_ID)
      registeredPutPaths.add(activePath)
    }

    log(`Registered Signal K PUT handlers for ${mapping.modes.length} CZone modes plus mode.active`)
  }

  function emitCommandSequence (circuit, commands, description) {
    requireSendingEnabled()
    const lines = []
    for (const data of commands) {
      lines.push(nmea.emitCzone(app, { src: 0, data }))
    }
    lastNmeaOutput = {
      timestamp: new Date().toISOString(),
      pgn: nmea.CZONE_PGN,
      description,
      circuit: circuit.name,
      frames: commands.map(data => czone.hex(data))
    }
    log(`NMEA 2000 OUT: PGN ${nmea.CZONE_PGN} CZone ${circuit.name} ${description} FRAMES ${commands.map(data => czone.hex(data)).join(' | ')}`)
    const state = runtimeState.get(circuit.name) || {}
    state.lastCommand = description
    state.lastCommandAt = Date.now()
    runtimeState.set(circuit.name, state)
    return lines
  }

  function sendCircuitState (circuit, enabled) {
    const id = requireProtocolId(circuit)
    const deviceId = commandDeviceId()
    const trailer = 0x08
    if (circuit.capabilities.dimmer) {
      return emitCommandSequence(
        circuit,
        enabled ? czone.dimmerOn(id, deviceId, trailer) : czone.dimmerOff(id, deviceId, trailer),
        enabled ? 'ON' : 'OFF'
      )
    }

    // Byte 5 identifies the CZone sending device/dipswitch. Do not use a
    // circuit-specific hard-coded device ID. The final 0x08 trailer makes the
    // command persistent instead of depending on the referenced device's
    // live heartbeat.
    return emitCommandSequence(
      circuit,
      [
        enabled ? czone.on(id, deviceId, trailer) : czone.off(id, deviceId, trailer),
        czone.switchComplete(id, deviceId, trailer)
      ],
      enabled ? 'ON' : 'OFF'
    )
  }

  function sendCircuitBrightness (circuit, normalized) {
    if (!circuit.capabilities.dimmer) {
      throw new Error(`Circuit "${circuit.name}" is not dimmable`)
    }
    const percent = Math.round(normalized * 100)
    const state = runtimeState.get(circuit.name)
    const commands = []
    // A level command alone changes the dimmer value but does not turn a CZone
    // dimmable circuit on. If the authoritative 65284 state says OFF (or has
    // not been observed yet), reproduce the CZone ON sequence first.
    if (!state || state.state !== 'ON') {
      commands.push(...czone.dimmerOn(requireProtocolId(circuit), commandDeviceId(), 0x08))
    }
    commands.push(czone.level(requireProtocolId(circuit), percent, commandDeviceId(), 0x08))
    return emitCommandSequence(circuit, commands, `LEVEL ${percent}%${commands.length > 1 ? ' + ON' : ''}`)
  }

  function registerCircuitPutHandlers () {
    if (typeof app.registerPutHandler !== 'function') {
      log('Signal K registerPutHandler() is unavailable; circuit writes are disabled')
      return
    }
    if (!mapping) return

    for (const circuit of mapping.circuits) {
      const statePath = signalk.statePath(circuit)
      if (!registeredPutPaths.has(statePath)) {
        app.registerPutHandler('vessels.self', statePath, (_context, _path, value) => {
          if (typeof value !== 'boolean') {
            return { state: 'COMPLETED', statusCode: 400, message: 'switch.state requires a boolean' }
          }
          try {
            if (value) refuseUnconfirmedOn(circuitByName(circuit.slug))
            else refuseUnconfirmedOff(circuitByName(circuit.slug))
            sendCircuitState(circuitByName(circuit.slug), value)
            const state = runtimeState.get(circuit.name)
            if (state) state.lastRequested = value ? 'ON' : 'OFF'
            return { state: 'COMPLETED', statusCode: 200 }
          } catch (err) {
            return { state: 'COMPLETED', statusCode: 400, message: err.message }
          }
        }, PLUGIN_ID)
        registeredPutPaths.add(statePath)
      }

      if (circuit.capabilities.dimmer) {
        const brightnessPath = signalk.brightnessPath(circuit)
        if (!registeredPutPaths.has(brightnessPath)) {
          app.registerPutHandler('vessels.self', brightnessPath, (_context, _path, value) => {
            const normalized = Number(value)
            if (!Number.isFinite(normalized) || normalized < 0 || normalized > 1) {
              return { state: 'COMPLETED', statusCode: 400, message: 'switch.brightness requires a number between 0 and 1' }
            }
            try {
              const state = runtimeState.get(circuit.name)
              if (normalized <= 0) refuseUnconfirmedOff(circuitByName(circuit.slug))
              else if (!state || state.state !== 'ON') refuseUnconfirmedOn(circuitByName(circuit.slug))
              sendCircuitBrightness(circuitByName(circuit.slug), normalized)
              if (state) state.lastRequestedPercent = Math.round(normalized * 100)
              return { state: 'COMPLETED', statusCode: 200 }
            } catch (err) {
              return { state: 'COMPLETED', statusCode: 400, message: err.message }
            }
          }, PLUGIN_ID)
          registeredPutPaths.add(brightnessPath)
        }
      }
    }
    log(`Registered Signal K PUT handlers for ${mapping.circuits.length} circuits`)
  }


  function decodeDcLevel (raw) {
    if (raw === 0x0400) return { state: 'OFF', percent: 0 }
    if (raw >= 0x0401 && raw < 0x07E8) return { state: 'DIMMED', percent: (raw - 0x0400) / 10 }
    if (raw >= 0x07E8 && raw <= 0x0800) return { state: 'ON', percent: 100 }
    return { state: 'UNKNOWN', percent: null }
  }

  const CURRENT_PGN_DC = 130822
  const CURRENT_PGN_AC = 130817
  const CURRENT_PGN_CONTROL_X_PLUS = 130825
  const CURRENT_DC_SCALE = 0.1
  const CURRENT_AC_SCALE = 0.2

  function currentCircuit (module, page, slot, pgn) {
    if (!mapping || !Array.isArray(mapping.circuits)) return null
    if (pgn === CURRENT_PGN_DC && Number(module) === 0x28) return null
    // AC current (130817) is accepted for any AC module (the legacy fixed
    // module 0xF8 or an ACOI, type 10), not a hardcoded address. zcf.lookup
    // only matches circuits whose current mapping is AC, so Output Interface
    // modules that also emit 130817 for level telemetry never resolve here.
    return zcf.lookup(mapping, module, page, slot,
      pgn === CURRENT_PGN_CONTROL_X_PLUS ? CURRENT_PGN_DC : pgn)
  }

  function publishSettingsRevision () {
    if (typeof app.handleMessage !== 'function' && typeof app.emit !== 'function') return
    const delta = {
      context: 'vessels.self',
      updates: [{
        source: { label: PLUGIN_ID },
        timestamp: new Date().toISOString(),
        values: [{ path: 'electrical.czone.settingsRevision', value: Date.now() }]
      }]
    }
    if (typeof app.handleMessage === 'function') app.handleMessage(PLUGIN_ID, delta)
    else app.emit('delta', delta)
  }

  function publishCurrent (circuit, current, pgn, source) {
    if (!circuit || !Number.isFinite(current)) return
    const state = runtimeState.get(circuit.name) || {}
    state.current = current
    runtimeState.set(circuit.name, state)
    const pathName = 'electrical.czone.' + circuit.slug + '.current'
    const sourceInfo = pgn == null
      ? { label: 'Shelly', type: 'Shelly', src: String(source) }
      : {
          label: pgn === CURRENT_PGN_AC ? 'CZone-AC' : 'CZone-DC',
          type: 'NMEA2000',
          src: String(source),
          pgn: Number(pgn)
        }
    // Current is telemetry, not a change notification. Publish every valid
    // observation so Signal K subscribers and time-series consumers retain the
    // CZone reporting cadence. Change-caching is only for UI/control paths.
    const delta = signalk.circuitDelta(pathName, current, circuit, sourceInfo)
    if (typeof app.handleMessage === 'function') app.handleMessage(PLUGIN_ID, delta)
    else if (typeof app.emit === 'function') app.emit('delta', delta)
    // The trend keeps the latest value and stores it on its own beat.
    if (trends) trends.observe(pathName, current)
  }
  // Per-circuit power (W), for circuits whose load is metered by a Shelly. CZone
  // modules do not report power, so this path only appears for Shelly-bridged
  // circuits; the webapp shows it as the headline with current beside it.
  function publishPower (circuit, power, source) {
    if (!circuit || !Number.isFinite(power)) return
    const state = runtimeState.get(circuit.name) || {}
    state.power = power
    runtimeState.set(circuit.name, state)
    const pathName = 'electrical.czone.' + circuit.slug + '.power'
    const sourceInfo = { label: 'Shelly', type: 'Shelly', src: String(source) }
    const delta = signalk.circuitDelta(pathName, power, circuit, sourceInfo)
    if (typeof app.handleMessage === 'function') app.handleMessage(PLUGIN_ID, delta)
    else if (typeof app.emit === 'function') app.emit('delta', delta)
    if (trends) trends.observe(pathName, power)
  }
  function decodeCurrentPacket (packet) {
    if (!packet) return

    if (packet.pgn === CURRENT_PGN_CONTROL_X_PLUS) {
      const table = nmea.decodeControlXPlusCurrentPacket(packet.payload)
      if (!table) return
      for (const slot of table.slots) {
        const circuit = currentCircuit(table.module, table.page, slot.channel - table.page * 8, packet.pgn)
        if (!circuit) continue
        publishCurrent(circuit, slot.current, packet.pgn, packet.source)
        if (slot.level == null) continue
        const state = runtimeState.get(circuit.name)
        if (state) {
          state.percent = slot.level
          state.lastObservedPercent = slot.level
        }
        publishCircuitDelta(
          circuit,
          signalk.brightnessPath(circuit),
          Math.max(0, Math.min(1000, slot.level)) / 1000,
          signalk.nmea2000Source(packet.source, packet.pgn)
        )
      }
      return
    }

    if ((packet.pgn !== CURRENT_PGN_DC && packet.pgn !== CURRENT_PGN_AC) || packet.payload.length !== 28) return
    const header = nmea.decodeCzoneHeader(packet.payload, packet.pgn)
    if (!header) return
    const module = header.module
    const page = header.page
    const scale = packet.pgn === CURRENT_PGN_AC ? CURRENT_AC_SCALE : CURRENT_DC_SCALE

    for (let slot = 0; slot < 8; slot++) {
      const rawCurrent = packet.payload[4 + slot * 3]
      const circuit = currentCircuit(module, page, slot, packet.pgn)

      // 130817 is also emitted by Output Interface modules for level
      // telemetry. Those modules are not AC current mappings, so only publish
      // current when the normal current mapping identifies a circuit.
      if (circuit) {
        const current = Number((rawCurrent * scale).toFixed(3))
        publishCurrent(circuit, current, packet.pgn, packet.source)
      }

      if (packet.pgn !== CURRENT_PGN_AC || !mapping || !Array.isArray(mapping.circuits)) continue
      const levelCircuit = mapping.circuits.find(c =>
        Number(c.module) === Number(module) &&
        Number(c.page) === Number(page) &&
        Number(c.slot) === Number(slot)
      )
      if (!levelCircuit) continue

      const rawLevel = packet.payload[5 + slot * 3] | (packet.payload[6 + slot * 3] << 8)
      const level = decodeDcLevel(rawLevel)
      if (level.percent == null) continue

      const state = runtimeState.get(levelCircuit.name)
      if (state) {
        state.percent = level.percent
        state.lastObservedPercent = level.percent
      }

      publishCircuitDelta(
        levelCircuit,
        signalk.brightnessPath(levelCircuit),
        Math.max(0, Math.min(100, level.percent)) / 100,
        signalk.nmea2000Source(packet.source, packet.pgn)
      )
    }
  }

  function decodeDcStatePacket (packet) {
    if (!packet || packet.pgn !== 130822 || packet.payload.length !== 28) return
    if (packet.payload[0] !== 0x27 || packet.payload[1] !== 0x99) return
    const module = packet.payload[2]
    const page = packet.payload[3]
    log(`CZone LEVEL IN: PGN 130822 src=${packet.source} module=0x${module.toString(16).padStart(2, '0')} page=${page} payload=${packet.payload.toString('hex').toUpperCase()}`)
    for (let slot = 0; slot < 8; slot++) {
      const i = 4 + slot * 3
      // 130822 carries the runtime module/page output table. The ZCF primary
      // module/channel identifies the physical circuit, but does not identify
      // where its live level is carried in this telemetry block. The ZCF-derived
      // statusModule/statusBit is the common runtime mapping for both 65284 state
      // and 130822 level.
    const circuit = mapping && mapping.circuits.find(c => {
        if (Number(c.statusModule) !== module || !Number.isInteger(c.statusBit)) return false
        return Math.floor(c.statusBit / 8) === page && (c.statusBit % 8) === slot
      })
      if (!circuit) continue
      const level = decodeDcLevel(packet.payload[i + 1] | (packet.payload[i + 2] << 8))
      if (level.percent == null) continue
      // 130822 is electrical telemetry. It is authoritative for brightness,
      // but must not be used to synthesize switch.state: small loads may draw
      // too little current and connected devices can have their own local
      // power switches. CZone command/status state comes from PGN 65284.
      const state = runtimeState.get(circuit.name)
      if (state) {
        state.percent = level.percent
        state.lastObservedPercent = level.percent
      }
      // Preserve the actual NMEA-2000 transmitter for the 130822 telemetry.
      // Do not substitute the 65284 status source: those are independent PGNs
      // and may legitimately have different CAN source addresses.
      const observedSource = signalk.nmea2000Source(packet.source, packet.pgn)
      publishCircuitDelta(
        circuit,
        signalk.brightnessPath(circuit),
        Math.max(0, Math.min(100, level.percent)) / 100,
        observedSource
      )
    }

    inferStartupMode('130822 level')
  }

  // CZone PGN 65284 is the authoritative per-module circuit ON/OFF
  // bitmap. The runtime module/bit mapping is decoded from the ZCF status
  // table; it is intentionally not inferred from the primary ZCF
  // module/channel identity.
  function startBridge () {
    const entries = bridgeEntries(settings.bridges)
    const known = entries.filter(e => mapping && mapping.circuits.some(c => c.name === e.circuit))
    for (const e of entries) if (!known.includes(e)) log(`Third-party switch: circuit "${e.circuit}" is not in the CZone configuration; link ignored`)
    bridge.start(known)
  }

  function decodeCzoneCircuitStatus (frame) {
    if (!frame || frame.pgn !== 65284 || !frame.data || frame.data.length !== 8) return
    const data = frame.data
    if (data[0] !== 0x27 || data[1] !== 0x99) return

    const module = data[2]
    // The fourth byte is a CZone status subtype/page and is not universal.
    // DC runtime modules in the captured network use 0x1F, while the mapped
    // AC module 0xF8 uses 0x0A and another mapped DC runtime module (0x28)
    // uses 0x08. The bitmap at bytes 4..7 is the common state representation.
    // Use the ZCF's status-module table as the authority instead of rejecting
    // valid modules because their subtype byte differs.
    if (!mapping || !mapping.circuits.some(c => Number(c.statusModule) === module)) return

    const statusSubtype = data[3]
    const bitmap = data.readUInt32LE(4)

    log(`CZone STATE IN: PGN 65284 src=${frame.source} module=0x${module.toString(16).padStart(2, '0')} subtype=0x${statusSubtype.toString(16).padStart(2, '0')} bitmap=0x${bitmap.toString(16).padStart(8, '0')} data=${data.toString('hex').toUpperCase()}`)

    for (const circuit of mapping.circuits) {
      if (Number(circuit.statusModule) !== module) continue

      // Most ZCF families map a circuit to one status bit. TestBench uses a
      // load-table mask instead; prefer the full mask when present so a
      // logical circuit can deliberately select one load from a multi-load
      // output group (for example Light 5 uses mask 0x10 even though the
      // physical output bitmap reports 0x30 with its companion Buzzer load).
      let enabled
      if (Number.isInteger(circuit.statusMask) && circuit.statusMask > 0) {
        enabled = (bitmap & (circuit.statusMask >>> 0)) !== 0
      } else if (Number.isInteger(circuit.statusBit) && circuit.statusBit >= 0 && circuit.statusBit <= 31) {
        enabled = ((bitmap >>> circuit.statusBit) & 1) !== 0
      } else {
        continue
      }
      const state = runtimeState.get(circuit.name)
      if (state) {
        state.statusObserved = true
        state.state = enabled ? 'ON' : 'OFF'
        state.lastObserved = {
          state: enabled ? 'ON' : 'OFF',
          source: { src: frame.source, pgn: frame.pgn }
        }
      }

      bridge.onCircuit(circuit.name, enabled) // a linked switch follows at once
      const stateSource = signalk.nmea2000Source(frame.source, frame.pgn)
      const observedState = enabled ? 'ON' : 'OFF'
      log(`CZone STATE: ${circuit.name} -> ${observedState} (runtime ${Number(circuit.statusModule).toString(16).padStart(2, '0')}:${Number(circuit.statusMask).toString(16).padStart(8, '0')}, src=${frame.source})`)
      const published = publishCircuitDelta(circuit, signalk.statePath(circuit), enabled, stateSource)
      if (published) {
        log(`CZone STATE PUBLISHED: ${signalk.statePath(circuit)}=${observedState} source=${JSON.stringify(stateSource)}`)
      } else {
        log(`CZone STATE SUPPRESSED: ${signalk.statePath(circuit)}=${observedState} unchanged`)
      }
      if (state && state.lastCommandAt && (state.lastCommand === 'ON' || state.lastCommand === 'OFF') && state.lastCommand === observedState) {
        const elapsed = Math.max(0, Date.now() - state.lastCommandAt)
        log(`CZone STATE CONFIRMED: ${circuit.name} ${observedState} after ${elapsed}ms`)
        state.lastCommand = null
        state.lastCommandAt = null
      }

    }

    inferStartupMode('65284 state')
  }

  function observeModeCommand (frame) {
    if (!nmea.isCzoneCommandFrame(frame) || !mapping) return
    const data = frame.data
    const runtimeId = data[2]
    const operation = data[6]
    const mode = mapping.modes.find(m => m.runtimeId === runtimeId)
    if (!mode) return

    // F1 is the empirically observed CZone mode activation operation. This is
    // authoritative mode traffic; do not infer/clear the mode from individual
    // circuit states because users may override circuits while a mode remains
    // active. The following 0x40 frame is the same CZone transaction-complete
    // operation used by the circuit commands. Log it when observed so captures
    // can distinguish activation from completion without treating 0x40 as a
    // separate mode identity.
    if (operation === 0xF1) {
      startupModeInferenceDone = true
      if (activeMode && activeMode.slug === mode.slug) {
        log(`Observed CZone Mode activation ${mode.name} unchanged (runtime 0x${runtimeId.toString(16).padStart(2, '0')})`)
        return
      }
      activeMode = mode
      publishDelta(signalk.modeActivePath(), mode.slug)
      log(`Observed active CZone Mode ${mode.name} (runtime 0x${runtimeId.toString(16).padStart(2, '0')}, activation F1)`)
      return
    }

    if (operation === 0x40) {
      log(`Observed CZone Mode transaction complete ${mode.name} (runtime 0x${runtimeId.toString(16).padStart(2, '0')}, completion 40)`)
    }
  }

  function publishMonitoringDelta (meter, pathName, value, source) {
    if (!monitoringRuntime || !Number.isFinite(value)) return
    // A steady reading is still a fresh observation. Keep the Monitoring
    // tab and trends updated, and publish every valid measurement.
    monitorValues.set(pathName, { value, at: Date.now() })
    if (trends && !/\.capacity$/.test(pathName)) trends.observe(pathName, value)
    const delta = signalk.delta(pathName, value, source)
    if (typeof app.handleMessage === 'function') app.handleMessage(PLUGIN_ID, delta)
    else if (typeof app.emit === 'function') app.emit('delta', delta)
  }

  // Monitoring frames come from Signal K (canboatjs:rawoutput) or, on a GX,
  // from candump. While candump delivers, it has every one of them, so the
  // copies from Signal K are left alone.
  function handleMonitoringFrame (frame, fromCandump = false) {
    if (!monitoringRuntime || !MONITORED_PGNS.has(frame.pgn)) return
    if (!fromCandump && candump && candump.delivering()) return
    if (monitoring.FAST_PACKET_PGNS.has(frame.pgn)) {
      if (monitorFastPacket) monitorFastPacket.accept(frame)
      return
    }
    observeMeters(frame)
    observeSensors(sensors.decodeSensorFrame(frame.pgn, frame.data), frame.source, frame.pgn)
  }

  // `device` is the sender's NMEA 2000 address, or 'signalk' for a reading
  // Signal K itself sends.
  function observeSensors (readings, device, pgn) {
    if (!sensorRuntime || !readings.length) return
    const source = { label: 'NMEA2000', type: 'NMEA2000', src: String(device), pgn }
    for (const r of sensorRuntime.accept(readings, device, Date.now(), sourcePicker.allowed)) publishMonitoringDelta(null, r.path, r.value, source)
  }

  // A reading Signal K itself sends onto NMEA 2000 (the "Signal K to NMEA
  // 2000" plugin, e.g. a Ruuvi tag bridged by a Bluetooth plugin).
  function handleJsonOut (message) {
    if (candump && candump.delivering()) return // candump sees it on the wire
    observeSensors(sensors.decodeSensorJson(message), 'signalk', message && Number(message.pgn))
  }

  // On a Victron GX only (Venus OS ships candump), and only with senders or
  // meters to read. `app._czoneSpawn` lets the tests stand in for candump.
  function startAlarmCandump () {
    const onVenus = typeof app._czoneSpawn === 'function' || fs.existsSync('/opt/victronenergy')
    if (!onVenus || settings.alarmMonitoringEnabled !== true) return
    const can = chooseCanDevice(settings.monitorCanDevice, app.config && app.config.settings)
    alarmCandump = createCandump({
      device: can.device, pgns: [alarms.ALARM_PGN, inputs.INPUT_PGN], timestamps: true, log,
      spawnFn: typeof app._czoneSpawn === 'function' ? app._czoneSpawn : undefined,
      onLine: line => {
        const frame = nmea.parseRawLine(line)
        if (frame) handleAlarmFrame(frame, true)
      }
    })
    alarmCandump.start()
  }

  function startCandump () {
    const onVenus = typeof app._czoneSpawn === 'function' || fs.existsSync('/opt/victronenergy')
    const wanted = monitoringRuntime && (monitoringRuntime.meters.length || sensorRuntime.senders.length)
    if (settings.monitoringEnabled !== true || !onVenus || !wanted || settings.monitorCandump === false) return
    const can = chooseCanDevice(settings.monitorCanDevice, app.config && app.config.settings)
    if (can.from === 'signalk') log(`Monitoring: reading ${can.device}, the CAN interface Signal K uses for NMEA 2000`)
    else if (can.from === 'default') log(`Monitoring: no Signal K CAN connection found; reading ${can.device}`)
    if (can.from === 'setting' && can.signalk.length && !can.signalk.includes(can.device)) {
      log(`Monitoring: reading ${can.device} as set, but Signal K uses ${can.signalk.join(', ')} for NMEA 2000; CZone is normally there`)
    }
    candumpDevice = can
    candump = createCandump({
      device: can.device,
      log,
      spawnFn: typeof app._czoneSpawn === 'function' ? app._czoneSpawn : undefined,
      onLine: line => {
        const frame = nmea.parseRawLine(line)
        if (frame) handleMonitoringFrame(frame, true)
      }
    })
    candump.start()
  }

  // The temperature paired with a circuit (lib/sensors circuitTemperatures),
  // while it is fresh.
  function circuitTemperature (slug) {
    const s = circuitTemps.get(slug)
    const v = s && monitorValues.get(s.signalK.temperature)
    if (!v || Date.now() - v.at > TEMPERATURE_STALE_MS) return null
    return { kelvin: v.value, path: s.signalK.temperature, name: s.name }
  }

  // Everything the Monitoring tab shows: meters, senders and switch inputs,
  // grouped, each with its readings and whether it is live.
  function monitoringLive () {
    if (settings.monitoringEnabled !== true) return { enabled: false, file: mapping ? mapping.fileName : null, trendsEnabled: settings.trendsEnabled === true, candump: null, items: [], temperatures: {} }
    const now = Date.now()
    const reading = (path, field) => {
      const v = monitorValues.get(path)
      return { field, path, value: v ? v.value : null, at: v ? new Date(v.at).toISOString() : null, ageMs: v ? now - v.at : null, live: !!v && now - v.at < MONITOR_LIVE_MS }
    }
    const item = (group, kind, x, fields) => {
      const readings = fields.filter(f => x.signalK[f]).map(f => reading(x.signalK[f], f))
      return { group, kind, name: x.name, slug: x.slug, instance: x.instance, thirdParty: x.thirdParty === true || x.virtual === true, live: readings.some(r => r.live), readings: readings.filter(r => r.value !== null) }
    }
    const items = []
    for (const m of monitoringRuntime ? monitoringRuntime.meters : []) {
      if (m.type === 'AC') items.push(item('AC Power', 'ac', m, ['voltage', 'current', 'power', 'frequency']))
      else items.push(item(MONITOR_GROUPS[m.dcType] || 'DC', 'dc', m, ['voltage', 'current', 'power', 'stateOfCharge', 'temperature']))
    }
    for (const s of sensorRuntime ? sensorRuntime.senders : []) {
      const group = s.kind === 'tank' ? 'Tanks' : s.kind === 'temperature' ? 'Temperatures' : 'Environment'
      const x = item(group, s.kind, s, Object.keys(s.signalK))
      x.source = s.source // temperature or pressure source, tank fluid type
      if (s.kind === 'tank' && s.capacity && !x.readings.some(r => r.field === 'capacity')) x.capacity = s.capacity
      items.push(x)
    }
    for (const i of switchInputs) {
      const st = inputState.get(i.path) || {}
      items.push({ group: 'Inputs', kind: 'input', name: i.name, slug: i.slug, path: i.path, decoded: i.decoded, live: st.state !== null && st.state !== undefined, state: st.state === undefined ? null : st.state, since: st.since || null, readings: [] })
    }
    const temperatures = {}
    for (const slug of circuitTemps.keys()) {
      const t = circuitTemperature(slug)
      if (t) temperatures[slug] = t
    }
    return {
      enabled: true,
      file: mapping ? mapping.fileName : null,
      trendsEnabled: settings.trendsEnabled === true,
      candump: candump ? { ...candump.status(), device: candumpDevice.device, deviceFrom: candumpDevice.from, signalkDevices: candumpDevice.signalk } : null,
      items,
      temperatures
    }
  }

  function observeMeters (frame) {
    // What each device says it is, for choosing between devices on one instance.
    if (frame.pgn === monitoring.PGN_DC_DETAILED && frame.data && frame.data.length >= 4) {
      sourcePicker.noteDcDetailed(frame.data[1], frame.source, frame.data[2], frame.data[3] <= 100)
    }
    const observations = monitoringRuntime.observe(frame)
    for (const observation of observations) {
      const meter = observation.meter
      const pick = { key: `meter:${meter.slug}`, module: meter.module, virtual: meter.virtual, instance: meter.instance, dcType: meter.type === 'DC' ? meter.dcType : null }
      if (!sourcePicker.allowed(pick, frame.source)) continue
      for (const [field, value] of Object.entries(observation.values)) {
        if (!Number.isFinite(value)) continue
        const pathName = meter.signalK[field]
        if (!pathName) continue
        publishMonitoringDelta(meter, pathName, value, observation.source)
      }
    }
  }

  // Switch inputs: PGN 65284 (module status) and 65308 (input message), each
  // input read only from the message its kind of module carries it in.
  function decodeSwitchInputs (frame) {
    if (!switchInputs.length) return
    const decoded = inputs.decodeFrame(frame.data)
    if (!decoded) return
    for (const input of switchInputs) {
      if (input.module !== decoded.module) continue
      const on = inputs.inputState(input.moduleKind, decoded.bitmap, input.input, frame.pgn, input.wiring, decoded.variant)
      if (on === undefined) continue
      const entry = inputState.get(input.path)
      if (entry.state === on) continue
      entry.state = on
      entry.since = new Date().toISOString()
      log(`CZone INPUT: ${input.name} ${on ? 'ON' : 'OFF'} (PGN ${frame.pgn} module=0x${decoded.module.toString(16).padStart(2, '0')} bitmap=0x${decoded.bitmap.toString(16).padStart(8, '0')})`)
      publishDelta(input.path, on)
    }
    // Trends: each known input of this module as 1 / 0, on every message
    // from it (so the series stays live); a change is stored at once.
    if (trends) {
      for (const input of switchInputs) {
        if (input.module !== decoded.module) continue
        const st = inputState.get(input.path)
        if (st && typeof st.state === 'boolean') trends.observeState(input.path, st.state ? 1 : 0)
      }
    }
  }

  function decodeCzoneVirtualSignals (frame) {
    const status = virtualSignals.decodeVirtualSignalStatus(frame)
    if (!status || !mapping) return
    for (const { circuit, enabled } of virtualSignals.virtualSignalStates(mapping, status)) {
      const state = runtimeState.get(circuit.name)
      if (state) {
        state.statusObserved = true
        state.state = enabled ? 'ON' : 'OFF'
        state.lastObserved = {
          state: state.state,
          source: { src: frame.source, pgn: frame.pgn }
        }
      }
      bridge.onCircuit(circuit.name, enabled)
      const stateSource = signalk.nmea2000Source(frame.source, frame.pgn)
      const statePath = signalk.statePath(circuit)
      const published = publishCircuitDelta(circuit, statePath, enabled, stateSource)
      if (published) log(`CZone VIRTUAL SIGNAL: ${circuit.name} -> ${enabled ? 'ON' : 'OFF'} (module=0x${status.module.toString(16).padStart(2, '0')} PGN ${frame.pgn})`)
    }
  }

  function publishAlarmObservation (observation) {
    lastAlarmObservation = { ...observation, observedAt: new Date().toISOString() }
    publishDelta('electrical.czone.alarms.lastObservation', lastAlarmObservation)
    const note = alarmNotifications.observe(lastAlarmObservation)
    if (note && settings.alarmNotificationsExperimental === true) publishDelta(note.path, note.value)
    if (alarmStore) {
      alarmStorageStatus = alarmStore.appendAlarmEvent(alarms.csvRow(lastAlarmObservation), Date.now(), alarms.CSV_FIELDS.join(',') + '\n')
    }
    log(`CZone alarm ${observation.event}: ${observation.name || observation.key} (${observation.severity}) ${observation.raw}`)
  }

  function handleAlarmFrame (frame, fromCandump = false) {
    if (!fromCandump && alarmCandump && alarmCandump.delivering()) return
    if (settings.alarmMonitoringEnabled === true && alarmTracker) {
      if (frame.pgn === alarms.ALARM_PGN) {
        const observation = alarmTracker.observe(frame)
        if (observation) publishAlarmObservation(observation)
        return
      }
      if (frame.pgn === inputs.INPUT_PGN) {
        for (const observation of alarmTracker.observeInput(frame)) publishAlarmObservation(observation)
      }
    }
  }

  function handleRawFrame (line) {
    const frame = nmea.parseRawLine(line)
    if (!frame) return
    handleAlarmFrame(frame)
    if (frame.pgn === alarms.ALARM_PGN && settings.alarmMonitoringEnabled === true) return
    sourcePicker.learn(frame)
    observeModeCommand(frame)
    handleMonitoringFrame(frame)
    if (frame.pgn === nmea.CZONE_DATABLOCK_PGN) {
      handleConfigFastPacket(frame)
      return
    }
    if (frame.pgn === inputs.INPUT_PGN) {
      decodeSwitchInputs(frame)
      return
    }
    if (frame.pgn === 65284) {
      decodeSwitchInputs(frame)
      decodeCzoneCircuitStatus(frame)
      return
    }
    if (frame.pgn === virtualSignals.PGN) {
      decodeCzoneVirtualSignals(frame)
      return
    }
    // 130822 (DC), 130817 (AC / Output Interface) and 130825 (Control X PLUS)
    // are all Fast Packet current tables for decodeCurrentPacket().
    if (nmea.isCzoneCurrentPgn(frame.pgn)) {
      if (!reassembler) return
      reassembler.accept(frame)
    }
  }

  function publishDelta (pathName, value) {
    const delta = signalk.delta(pathName, value)
    if (typeof app.handleMessage === 'function') {
      app.handleMessage(PLUGIN_ID, delta)
    } else if (typeof app.emit === 'function') {
      app.emit('delta', delta)
    }
  }

  function publishCircuitDelta (circuit, pathName, value, sourceOverride = null) {
    const previous = publishedCircuitValues.get(pathName)
    if (previous !== undefined && Object.is(previous, value)) {
      // Repeated CZone telemetry is expected. Do not send redundant Signal K
      // deltas: one server-side change is automatically fanned out to every
      // connected browser, regardless of session/client.
      return false
    }

    publishedCircuitValues.set(pathName, value)
    const delta = signalk.circuitDelta(pathName, value, circuit, sourceOverride)
    if (typeof app.handleMessage === 'function') {
      app.handleMessage(PLUGIN_ID, delta)
    } else if (typeof app.emit === 'function') {
      app.emit('delta', delta)
    }
    return true
  }

  function emitCommand (circuit, data, description) {
    requireSendingEnabled()
    const line = nmea.emitCzone(app, {
      src: 0,
      data
    })
    lastNmeaOutput = {
      timestamp: new Date().toISOString(),
      pgn: nmea.CZONE_PGN,
      description,
      circuit: circuit.name
    }
    log(`NMEA 2000 OUT: PGN ${nmea.CZONE_PGN} CZone ${circuit.name} ${description} DATA ${czone.hex(data)}`)
    const state = runtimeState.get(circuit.name) || {}
    state.lastCommand = description
    state.lastCommandAt = Date.now()
    runtimeState.set(circuit.name, state)
    return line
  }

  function persistPluginOptions (newSettings) {
    if (typeof app.savePluginOptions !== 'function') return Promise.resolve()
    return new Promise((resolve, reject) => {
      app.savePluginOptions(newSettings, error => error ? reject(error) : resolve())
    })
  }

  function signalKVesselName () {
    try {
      if (typeof app.getSelfPath === 'function') {
        const name = app.getSelfPath('name')
        if (typeof name === 'string' && name.trim()) return name.trim()
      }
    } catch (_) {}
    return null
  }

  function emitNmea ({ pgn, data, description }) {
    if (settings.allowCzoneWrite !== true) throw new Error('CZone write control is disabled; enable "Enable CZone read/write control" in plugin configuration first')
    return nmea.emitPgn(app, { src: 0, pgn, data })
  }

  function clearConfigTransfer () {
    if (configTransferTimer) clearTimeout(configTransferTimer)
    configTransferTimer = null
    configTransfer = null
  }

  function failConfigTransfer (message) {
    if (!configTransfer) return
    const state = configTransfer
    clearConfigTransfer()
    state.status = 'error'
    state.error = message
    state.finishedAt = new Date().toISOString()
    lastNetworkConfig = state
    log(`CZone network configuration read failed: ${message}`)
  }

  function finishConfigTransfer (buffer, target, source) {
    const state = configTransfer
    if (!state) return
    try {
      fs.mkdirSync(networkConfigDir(), { recursive: true })
      // Transport/reassembly has already produced the complete ZCF Buffer.
      // Decode it directly; persistence is a separate concern.
      const next = zcf.parse(buffer)
      const vesselName = next.vesselName || signalKVesselName() || 'CZone Network'
      const filename = `${safeNetworkFilename(vesselName)}-${networkTimestamp()}.czone.net`
      const targetPath = path.join(networkConfigDir(), filename)
      if (fs.existsSync(targetPath)) throw new Error(`Network configuration file already exists: ${filename}`)
      fs.writeFileSync(targetPath, buffer)
      const metadata = {
        format: 'signalk-czone-network-config',
        version: 1,
        capturedAt: new Date().toISOString(),
        source: 'CZone network',
        pgn: nmea.CZONE_DATABLOCK_PGN,
        bytes: buffer.length,
        vesselName,
        czoneModule: target,
        nmeaSource: source,
        circuits: next.circuits.length,
        modes: next.modes.length
      }
      fs.writeFileSync(`${targetPath}.json`, `${JSON.stringify(metadata, null, 2)}\n`)
      clearConfigTransfer()
      state.status = 'complete'
      state.file = filename
      state.path = targetPath
      state.bytes = buffer.length
      state.vesselName = vesselName
      state.circuits = next.circuits.length
      state.modes = next.modes.length
      state.finishedAt = new Date().toISOString()
      state.message = `Saved ${filename}`
      lastNetworkConfig = state
      log(`CZone network configuration read complete: ${filename} (${buffer.length} bytes, ${next.circuits.length} circuits, ${next.modes.length} modes)`)
    } catch (err) {
      failConfigTransfer(err.message)
    }
  }

  function handleConfigDataBlock (packet) {
    if (!configTransfer || !packet || !Buffer.isBuffer(packet.payload)) return
    const payload = packet.payload
    if (payload.length < CZONE_CONFIG_BLOCK_HEADER || payload[0] !== 0x27 || payload[1] !== 0x99) return
    const blockIndex = payload.readUInt16LE(2)
    const target = payload[4]
    const chunk = payload.subarray(CZONE_CONFIG_BLOCK_HEADER)
    if (chunk.length > CZONE_CONFIG_BLOCK_SIZE) return failConfigTransfer(`DataBlock ${blockIndex} contains ${chunk.length} bytes; maximum is ${CZONE_CONFIG_BLOCK_SIZE}`)
    if (configTransfer.target == null) configTransfer.target = target
    if (configTransfer.target !== target) return
    configTransfer.source = packet.source
    configTransfer.lastPacketAt = new Date().toISOString()
    if (chunk.length === 0) {
      const maxDataBlock = Math.max(-1, ...Array.from(configTransfer.blocks.keys()))
      for (let i = 0; i <= maxDataBlock; i++) {
        if (!configTransfer.blocks.has(i)) return failConfigTransfer(`Missing configuration DataBlock ${i} before terminator ${blockIndex}`)
      }
      const parts = []
      for (let i = 0; i <= maxDataBlock; i++) parts.push(configTransfer.blocks.get(i))
      const buffer = Buffer.concat(parts)
      emitNmea({ pgn: nmea.CZONE_DATABLOCK_ACK_PGN, data: czone.configDataBlockAck(target, blockIndex, 1), description: `CZone CONFIG ACK final block=${blockIndex}` })
      log(`CZone CONFIG IN: terminator block=${blockIndex} target=0x${target.toString(16).padStart(2, '0')} bytes=${buffer.length}; sent final ACK`)
      return finishConfigTransfer(buffer, target, packet.source)
    }
    if (!configTransfer.blocks.has(blockIndex)) configTransfer.blocks.set(blockIndex, Buffer.from(chunk))
    emitNmea({ pgn: nmea.CZONE_DATABLOCK_ACK_PGN, data: czone.configDataBlockAck(target, blockIndex, 0), description: `CZone CONFIG ACK block=${blockIndex}` })
    configTransfer.receivedBytes = Array.from(configTransfer.blocks.values()).reduce((sum, part) => sum + part.length, 0)
    configTransfer.blockCount = configTransfer.blocks.size
    log(`CZone CONFIG IN: PGN ${nmea.CZONE_DATABLOCK_PGN} src=${packet.source} block=${blockIndex} target=0x${target.toString(16).padStart(2, '0')} chunk=${chunk.length} bytes=${configTransfer.receivedBytes}; ACK sent`)
  }

  function handleConfigFastPacket (frame) {
    if (!frame || frame.pgn !== nmea.CZONE_DATABLOCK_PGN || !frame.data || frame.data.length < 2) return
    const control = frame.data[0]
    const sequence = control >>> 5
    const frameNo = control & 0x1f
    const key = `${frame.source}:${sequence}`
    if (frameNo === 0) {
      const size = frame.data[1]
      if (size < CZONE_CONFIG_BLOCK_HEADER || size > 223) return
      configFastPacket = { key, source: frame.source, sequence, size, nextFrame: 1, payload: Buffer.from(frame.data.subarray(2)), timestamp: frame.timestamp, updatedAt: Date.now() }
    } else {
      if (!configFastPacket || configFastPacket.key !== key || frameNo !== configFastPacket.nextFrame) {
        configFastPacket = null
        return
      }
      configFastPacket.payload = Buffer.concat([configFastPacket.payload, frame.data.subarray(1)])
      configFastPacket.nextFrame = (configFastPacket.nextFrame + 1) & 0x1f
      configFastPacket.updatedAt = Date.now()
    }
    if (!configFastPacket || configFastPacket.payload.length < configFastPacket.size) return
    const packet = { pgn: frame.pgn, source: configFastPacket.source, timestamp: configFastPacket.timestamp, payload: configFastPacket.payload.subarray(0, configFastPacket.size) }
    configFastPacket = null
    handleConfigDataBlock(packet)
  }

  function readConfigurationFromNetwork () {
    if (settings.allowCzoneWrite !== true) throw new Error('CZone write control is disabled; enable "Enable CZone read/write control" before reading configuration from the network')
    if (configTransfer && configTransfer.status === 'reading') throw new Error('A CZone network configuration read is already in progress')
    if (!nmeaReady) throw new Error('NMEA 2000 output is not ready')
    fs.mkdirSync(configDir, { recursive: true })
    clearConfigTransfer()
    configFastPacket = null
    const startedAt = new Date().toISOString()
    configTransfer = { status: 'reading', startedAt, blocks: new Map(), receivedBytes: 0, blockCount: 0, target: null, source: null }
    lastNetworkConfig = configTransfer
    configTransferTimer = setTimeout(() => failConfigTransfer(`Timed out after ${CZONE_CONFIG_READ_TIMEOUT_MS / 1000}s waiting for the CZone configuration transfer`), CZONE_CONFIG_READ_TIMEOUT_MS)
    const line = emitNmea({ pgn: nmea.CZONE_CONFIG_CLAIM_PGN, data: czone.configReadRequest(), description: 'CZone READ CONFIGURATION DATA' })
    configTransfer.requestLine = line
    log(`NMEA 2000 OUT: PGN ${nmea.CZONE_CONFIG_CLAIM_PGN} CZone READ CONFIGURATION DATA ${czone.hex(czone.configReadRequest())}`)
    return configTransfer
  }

  function installedZcfInfo () {
    const file = path.join(configDir, 'installation.zcf')
    if (!fs.existsSync(file)) return { exists: false, fileName: null, bytes: 0, vesselName: null, circuits: 0, modes: 0 }
    let meta = null
    try { meta = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')) } catch (_) {}
    let parsed = null
    try { parsed = zcf.load(file) } catch (_) {}
    return {
      exists: true,
      fileName: (meta && meta.originalFileName) || 'installation.zcf',
      bytes: fs.statSync(file).size,
      vesselName: (meta && meta.vesselName) || (parsed && parsed.vesselName) || null,
      circuits: parsed ? parsed.circuits.length : null,
      modes: parsed ? parsed.modes.length : null
    }
  }

  function listNetworkConfigs () {
    const dir = networkConfigDir()
    fs.mkdirSync(dir, { recursive: true })
    return fs.readdirSync(dir)
      .filter(name => /\.czone\.net$/i.test(name))
      .sort((a, b) => a.localeCompare(b))
      .map(file => {
        const fullPath = path.join(dir, file)
        let meta = null
        try { meta = JSON.parse(fs.readFileSync(`${fullPath}.json`, 'utf8')) } catch (_) {}
        return { file, bytes: fs.statSync(fullPath).size, metadata: meta }
      })
  }
  async function saveAndRestart (newSettings) {
    // Follow the same lifecycle pattern as the existing signalk-czone plugin:
    // persist the configuration first, then ask Signal K to restart this plugin
    // when the lifecycle callback is available. A missing callback must not turn
    // a successfully validated ZCF upload into an upload failure.
    await persistPluginOptions(newSettings)
    if (typeof restartPlugin === 'function') {
      restartPlugin(newSettings)
      return { restartRequested: true }
    }

    log('ZCF installed and configuration persisted, but Signal K did not provide a plugin restart callback; the new ZCF will be activated when the plugin next starts')
    return { restartRequested: false }
  }

  function hasNmea2000Source () {
    if (typeof app.getPath !== 'function') return false
    try {
      const sources = app.getPath('/sources')
      if (!sources || typeof sources !== 'object') return false
      return Object.values(sources).some(source => {
        if (!source || typeof source !== 'object') return false
        if (source.type === 'NMEA2000') return true
        return Object.values(source).some(value =>
          value && typeof value === 'object' && value.type === 'NMEA2000'
        )
      })
    } catch (_) {
      return false
    }
  }

  const plugin = {
    id: PLUGIN_ID,
    name: 'CZone',

    schema: () => ({
      type: 'object',
      properties: {
        allowCzoneWrite: {
          type: 'boolean',
          title: 'Enable CZone read/write control',
          default: false,
          description: 'Allows this plugin to send commands to CZone devices. This can change circuit states, modes, and configuration. Enable only if you understand the risks.'
        },
        trendsEnabled: {
          type: 'boolean',
          title: 'Record trends',
          default: false,
          description: 'Off by default. Stores each circuit\'s current and every monitored value (meters, tanks, temperatures, pressure) every 10 seconds as plain CSV files, for the trend charts in the webapp. Not needed if the data already goes to a database such as InfluxDB. On a Victron GX trends go to an SD card or USB stick only, never to internal flash; without a writable card nothing is recorded.'
        },
        trendDirectory: {
          type: 'string',
          title: 'Trend folder (optional)',
          default: '',
          description: 'Blank = automatic: a card or stick on a Victron GX, the plugin data folder elsewhere. On a GX, a custom folder must also be on a mounted card or stick.'
        },
        trendSampleSeconds: {
          type: 'number',
          title: 'Record trends every',
          enum: [5, 10, 15, 30, 60],
          enumNames: ['5 seconds', '10 seconds', '15 seconds', '30 seconds', '1 minute'],
          default: 10,
          description: 'How often the latest values are recorded. A value is written only when it changes (and at least every 10 minutes), so a faster rate costs little space unless values change all the time.'
        },
        trendRetentionDays: {
          type: 'number',
          title: 'Keep full-detail trend data for',
          enum: [0, 31, 90, 365],
          enumNames: ['Until the storage is nearly full', '31 days', '90 days', '1 year'],
          default: 0,
          description: 'Ten-minute summaries are kept regardless. When storage runs low the oldest full-detail days are removed first, so recording never stops.'
        },
        configurationSource: {
          type: 'string',
          title: 'Configuration source',
          enum: ['installedZcf', 'networkCache'],
          enumNames: ['Use installed/uploaded ZCF', 'Use saved network configuration'],
          default: 'installedZcf',
          description: 'Choose which local configuration the plugin loads at Signal K startup. Reading from the CZone network is a manual action below; it is never performed automatically during startup.'
        },
        networkConfigFile: {
          type: 'string',
          title: 'Saved network configuration',
          enum: ['', ...listNetworkConfigs().map(item => item.file)],
          enumNames: ['Select a saved .czone.net file', ...listNetworkConfigs().map(item => `${item.file} (${item.bytes} bytes)`)],
          default: '',
          description: 'Used when Configuration source is set to Saved network configuration. Use the CZone configuration panel to read a new configuration from the network.'
        },
        confirmOn: {
          type: 'array',
          title: 'Confirm before turning on',
          description: 'Circuits where an accidental ON could be undesirable. The webapp asks "are you sure?" before turning one of these on. CZone keypads, displays and modes are not affected.',
          default: [],
          items: {
            type: 'object',
            required: ['circuit'],
            properties: {
              circuit: (() => {
                const names = confirmOffLib.confirmOnChoices(settings, mapping ? mapping.circuits : [])
                return names.length
                  ? { type: 'string', title: 'Circuit', enum: names.map(n => n.value), enumNames: names.map(n => n.label) }
                  : { type: 'string', title: 'Circuit (name as in the CZone configuration)' }
              })()
            }
          }
        },
        confirmOnAllowElsewhere: {
          type: 'boolean',
          title: 'Let other apps turn those circuits on',
          default: false,
          description: 'Other Signal K apps switch with a PUT and cannot ask "are you sure?". Unticked, an on from them is refused with a message; the circuit can still be turned on from the webapp or a CZone keypad.'
        },
        confirmOff: {
          type: 'array',
          title: 'Confirm before turning off',
          description: 'Circuits that must not go off by a slip of a finger: freezers and fridges, instruments, anything that powers the Signal K server, the network or a display. The webapp asks "are you sure?" before turning one of these off. Turning on is never held up. CZone keypads, displays and modes are not affected.',
          default: [],
          items: {
            type: 'object',
            required: ['circuit'],
            properties: {
              circuit: (() => {
                const names = confirmOffLib.choices(settings, mapping ? mapping.circuits : [])
                return names.length
                  ? { type: 'string', title: 'Circuit', enum: names.map(n => n.value), enumNames: names.map(n => n.label) }
                  : { type: 'string', title: 'Circuit (name as in the CZone configuration)' }
              })()
            }
          }
        },
        confirmOffAllowElsewhere: {
          type: 'boolean',
          title: 'Let other apps turn those circuits off',
          default: false,
          description: 'Other Signal K apps switch with a PUT and cannot ask "are you sure?". Unticked, an off from them is refused with a message; the circuit can still be turned off from the webapp or a CZone keypad.'
        },
        victronSwitches: {
          type: 'boolean',
          title: 'Show CZone circuits in the Victron switch pane',
          default: false,
          description: 'Victron GX only (Venus OS 3.60 or later). The circuits appear as switches on the GX touch screen, Remote Console and VRM, one card per CZone category. Switching there needs CZone read/write control enabled, and circuits set to confirm before turning off (on) are not turned off (on) from there unless other apps are allowed to.'
        },
        alarmNotificationsExperimental: {
          type: 'boolean',
          title: 'Named CZone notifications',
          default: false,
          description: 'Requires passive alarm monitoring. Native acknowledgements and confirmed COI switch clearances return notifications to normal. Other alarm types may remain active until their clearance is understood. Do not use as an authoritative alarm list.'
        },
        alarmHistoryEnabled: {
          type: 'boolean',
          title: 'Record CZone alarm observations to CSV',
          default: true,
          description: 'Uses existing trend storage location and free-space safeguards; on GX removable storage only. Requires passive alarm monitoring.'
        },
        alarmMonitoringEnabled: {
          type: 'boolean',
          title: 'Passive CZone alarm monitoring',
          default: false,
          description: 'Observe native CZone alarm frames without sending commands. Publishes diagnostic observations and optional named Signal K notifications.'
        },
        monitoringEnabled: {
          type: 'boolean',
          title: 'Monitoring',
          default: false,
          description: 'Off by default. Adds the Monitoring tab to the webapp: every meter, tank, temperature, humidity and pressure sender in the ZCF, live, with DC watts, and a circuit\'s temperature beside its name and in its switch pane label. Meter readings are published to Signal K either way.'
        },
        monitorCandump: {
          type: 'boolean',
          title: 'On a Victron GX, read monitoring messages straight off the CAN interface',
          default: true,
          description: 'Signal K does not pass on what the GX itself sends onto NMEA 2000, such as a Ruuvi tag or a GX tank input bridged by Venus OS. With this on, the plugin reads those messages (tank, temperature, humidity, pressure, battery and AC) with candump, as a CZone display sees them. Only on Venus OS.'
        },
        monitorCanDevice: {
          type: 'string',
          title: 'CAN interface for the above',
          default: '',
          description: 'Leave blank: the plugin reads the CAN interface Signal K uses for NMEA 2000, which is where CZone is (on a Cerbo GX, CAN 1 is vecan0 and CAN 2 is vecan1). Set it only to read another interface. "vecan0", the earlier default, also means automatic.'
        },
        victronSwitchCurrent: {
          type: 'boolean',
          title: 'Show circuit current in the switch pane',
          default: true,
          description: 'Adds the current to a switch\'s label while the circuit is on, for example "Freezer (2.9 A)".'
        },
        bridges: {
          type: 'array',
          title: 'Third-party switches',
          description: 'CZone circuits (normally virtual circuits added for the purpose) linked to a switch that is not on the CZone network. Set up in the configuration panel.',
          default: [],
          items: {
            type: 'object',
            properties: {
              circuit: { type: 'string', title: 'CZone circuit' },
              target: { type: 'string', title: 'Linked to', enum: ['victron', 'shelly'], enumNames: ['A Victron output (through the GX)', 'A Shelly (directly, by IP address)'] },
              output: { type: 'string', title: 'Victron output (service#id)' },
              label: { type: 'string', title: 'Name' },
              host: { type: 'string', title: 'Shelly IP address' },
              channel: { type: 'number', title: 'Shelly channel', default: 0 }
            }
          }
        }
      }
    }),

    start: (newSettings, restart) => {
      settings = { allowCzoneWrite: false, configurationSource: 'installedZcf', networkConfigFile: '', ...(newSettings || {}) }
      restartPlugin = restart
      fs.mkdirSync(configDir, { recursive: true })
      loadConfiguredZcf()
      loadConfirmOff()
      loadConfirmOn()
      // Saving plugin settings restarts the plugin. Publish a fresh revision so
      // every open webapp knows to re-read /circuits (including nominations).
      publishSettingsRevision()
      registerCircuitPutHandlers()
      registerModePutHandlers()
      alarmStore = settings.alarmMonitoringEnabled === true && settings.alarmHistoryEnabled !== false
        ? createTrendStore({ directory: settings.trendDirectory ? String(settings.trendDirectory).trim() : null, fallbackDir: configDir, log })
        : null
      alarmStorageStatus = null
      trends = createTrends({
        enabled: settings.trendsEnabled === true,
        directory: settings.trendDirectory,
        retentionDays: settings.trendRetentionDays,
        sampleSeconds: settings.trendSampleSeconds,
        fallbackDir: configDir,
        log
      })
      trends.start()
      trendViews = createTrendViews({ dir: configDir, log })
      startBridge()
      switchPane.start(settings, mapping).catch(err => log(`Victron switch pane: ${err.message}`))

      const ready = (reason = 'nmea2000OutAvailable event') => {
        nmeaReady = true
        nmeaReadyAt = new Date().toISOString()
        if (nmeaReadyRetryTimer) clearInterval(nmeaReadyRetryTimer)
        nmeaReadyRetryTimer = null
        log(`NMEA 2000 output is READY (${reason}; app.isNmea2000OutAvailable=${app.isNmea2000OutAvailable === true})`)
      }
      app.on('nmea2000OutAvailable', () => ready())
      nmeaReadyRetryCount = 0
      if (app.isNmea2000OutAvailable === true) {
        ready('plugin start')
      } else if (hasNmea2000Source()) {
        // Some Signal K / Venus OS combinations can expose the active N2K
        // source to plugins without updating the plugin's shallow
        // app.isNmea2000OutAvailable snapshot or delivering the one-shot
        // readiness event after the plugin listener is attached. The same
        // canboatjs connection handles both NMEA 2000 input and output, so
        // an active NMEA2000 source is a safe compatibility fallback.
        ready('active NMEA 2000 source detected')
      } else {
        nmeaReadyRetryTimer = setInterval(() => {
          if (app.isNmea2000OutAvailable === true) return ready('startup readiness check')
          if (hasNmea2000Source()) return ready('active NMEA 2000 source detected')
          nmeaReadyRetryCount += 1
          if (nmeaReadyRetryCount >= NMEA_READY_RETRY_LIMIT) {
            clearInterval(nmeaReadyRetryTimer)
            nmeaReadyRetryTimer = null
            log(`NMEA 2000 output readiness check ended after ${NMEA_READY_RETRY_LIMIT} attempts; waiting for nmea2000OutAvailable event or an active NMEA 2000 source`)
          }
        }, NMEA_READY_RETRY_MS)
      }

      if (typeof app.on === 'function') {
        reassembler = nmea.createFastPacketReassembler(packet => {
          decodeCurrentPacket(packet)
          if (packet.pgn === CURRENT_PGN_DC) decodeDcStatePacket(packet)
        })
        monitorFastPacket = nmea.createFastPacketReassembler(packet => {
          if (monitoringRuntime) observeMeters({ pgn: packet.pgn, source: packet.source, data: packet.payload })
        }, { pgns: monitoring.FAST_PACKET_PGNS })
        rawListener = handleRawFrame
        app.on('canboatjs:rawoutput', rawListener)
        jsonOutListener = handleJsonOut
        app.on('nmea2000JsonOut', jsonOutListener)
      }
      startCandump()
      startAlarmCandump()

      startupModeInferenceDone = false
      if (startupModeInferenceTimer) clearTimeout(startupModeInferenceTimer)
      startupModeInferenceTimer = setTimeout(() => {
        startupModeInferenceTimer = null
        if (!activeMode) {
          inferStartupMode('startup window')
          if (!activeMode) log('CZone startup mode reconciliation did not reach a confident match; mode remains unknown until an authoritative mode activation is observed')
        }
      }, 12000)

      if (typeof app.setPluginStatus === 'function') {
        app.setPluginStatus(mapping
          ? `${settings.allowCzoneWrite ? 'Sending ENABLED' : 'Sending disabled'} · Loaded ${mapping.circuits.length} CZone circuits`
          : `${settings.allowCzoneWrite ? 'Sending ENABLED' : 'Sending disabled'} · Waiting for CZone ZCF upload`)
      }
    },

    stop: () => {
      if (startupModeInferenceTimer) clearTimeout(startupModeInferenceTimer)
      startupModeInferenceTimer = null
      nmeaReady = false
      nmeaReadyAt = null
      if (nmeaReadyRetryTimer) clearInterval(nmeaReadyRetryTimer)
      nmeaReadyRetryTimer = null
      nmeaReadyRetryCount = 0
      lastNmeaOutput = null
      if (rawListener && typeof app.removeListener === 'function') app.removeListener('canboatjs:rawoutput', rawListener)
      rawListener = null
      if (jsonOutListener && typeof app.removeListener === 'function') app.removeListener('nmea2000JsonOut', jsonOutListener)
      jsonOutListener = null
      if (alarmCandump) alarmCandump.stop()
      alarmCandump = null
      if (candump) candump.stop()
      candump = null
      if (monitorFastPacket) monitorFastPacket.clear()
      monitorFastPacket = null
      if (alarmTracker) alarmTracker.clear()
      alarmTracker = null
      alarmNotifications = alarms.createNotifications()
      lastAlarmObservation = null
      alarmStore = null
      alarmStorageStatus = null
      sourcePicker.clear()
      sensorRuntime = null
      monitorValues = new Map()
      circuitTemps = new Map()
      if (reassembler) reassembler.clear()
      monitoringRuntime = null
      if (trends) trends.stop()
      trends = null
      bridge.stop()
      switchPane.stop()
      closeBridgeBus()
      reassembler = null
      configFastPacket = null
      clearConfigTransfer()
      activeMode = null
      mapping = null
      runtimeState.clear()
      publishedCircuitValues.clear()
      switchInputs = []
      inputState = new Map()
      // Signal K removes PUT handlers when the plugin stops. The plugin
      // factory can be reused on a subsequent enable, so allow start() to
      // register the handlers again instead of treating the stale paths as
      // already registered.
      registeredPutPaths.clear()
    },

    registerWithRouter: router => {
      router.get('/alarms/history', (req, res) => {
        const query = req.query || {}
        res.json(alarmStore ? alarmStore.readAlarmHistory(query.month, query.offset, query.limit) : { available: false, reason: 'history_disabled', months: [], rows: [] })
      })
      router.get('/alarms/status', (_req, res) => res.json({ enabled: settings.alarmMonitoringEnabled === true, lastObservation: lastAlarmObservation, active: alarmNotifications.active(), storage: alarmStorageStatus, candump: alarmCandump ? alarmCandump.status() : null }))
      router.get('/inputs', (_req, res) => {
        res.json({
          inputs: switchInputs.map(i => ({
            name: i.name,
            path: i.path,
            module: i.module,
            input: i.input,
            wiring: i.wiring || null,
            moduleType: i.decoded ? inputs.LAYOUT[i.moduleKind].name : null,
            decoded: i.decoded,
            state: inputState.get(i.path).state,
            since: inputState.get(i.path).since
          }))
        })
      })

      router.get('/status', (_req, res) => {
        res.json({
          sendingEnabled: settings.allowCzoneWrite === true,
          nmeaReady,
          nmeaReadyAt,
          lastNmeaOutput,
          zcf: mapping ? { fileName: mapping.fileName, fileSize: mapping.fileSize, vesselName: mapping.vesselName || null, circuits: mapping.circuits.length, modes: mapping.modes.length, commandDeviceId: mapping.commandDeviceId, warnings: mapping.warnings } : null,
          configuration: { source: settings.configurationSource || 'installedZcf', networkConfigFile: settings.networkConfigFile || '', availableNetworkConfigs: listNetworkConfigs(), lastNetworkRead: lastNetworkConfig ? { ...lastNetworkConfig, blocks: undefined } : null },
          activeMode: activeMode ? { id: activeMode.id, runtimeId: activeMode.runtimeId, name: activeMode.name, slug: activeMode.slug, modeGroupId: activeMode.modeGroupId } : null
        })
      })

      router.get('/monitoring', (_req, res) => {
        res.json({
          file: mapping ? mapping.fileName : null,
          meters: mapping ? mapping.meters : []
        })
      })

      router.get('/monitoring/live', (_req, res) => res.json(monitoringLive()))

      router.get('/monitoring/tanks', (_req, res) => {
        res.json({
          file: mapping ? mapping.fileName : null,
          tankMonitors: mapping ? mapping.tankMonitors : []
        })
      })

      // Trend data for a chart: ?path=<Signal K path>&range=1h|24h|7d|31d|90d|1y
      // (ending now), or &from=<ms>&to=<ms> for a custom period.
      router.get('/trend', (req, res) => {
        const skPath = String((req.query && req.query.path) || '')
        if (!skPath) return res.status(400).json({ error: 'path parameter required' })
        if (!trends) return res.json({ available: false, reason: 'not_started', data: [] })
        const q = req.query
        const custom = q.from !== undefined && q.to !== undefined
        const range = custom ? { from: Number(q.from), to: Number(q.to) } : q.range
        // A DC meter's power: before it was first recorded, worked out from
        // the meter's recorded volts and amps (lib/power-history).
        const m = /^electrical\.czone\.monitoring\.(.+)\.power$/.exec(skPath)
        const meter = m && monitoringRuntime ? monitoringRuntime.meters.find(x => x.slug === m[1] && x.type === 'DC') : null
        if (meter) return res.json(powerHistory(trends.read(skPath, range), trends.read(meter.signalK.voltage, range), trends.read(meter.signalK.current, range)))
        res.json(trends.read(skPath, range))
      })

      // The card setup file for a Victron GX (lib/trends/venus-card.js): copied
      // onto the card, it makes Venus OS open the card for Signal K at every
      // boot, with no login to the GX.
      router.get('/trend/card-setup', (_req, res) => {
        const body = cardSetupArchive()
        res.setHeader('Content-Type', 'application/gzip')
        res.setHeader('Content-Disposition', `attachment; filename="${CARD_SETUP_FILE}"`)
        res.setHeader('Content-Length', body.length)
        res.end(body)
      })

      router.get('/trend/status', (_req, res) => {
        res.json(trends ? trends.status() : { available: false, reason: 'not_started' })
      })

      // Saved trend views (lib/trend-views.js): a view is a named set of values
      // plus the overlay/stacked and range choices, stored once on the server
      // so it is the same on every device.
      router.get('/trend/views', (_req, res) => {
        res.json({ views: trendViews ? trendViews.list() : [] })
      })
      router.post('/trend/views', (req, res) => {
        if (!trendViews) return res.status(503).json({ ok: false, error: 'not ready' })
        try { res.json({ ok: true, view: trendViews.save(req.body || {}) }) } catch (err) { res.status(err.status || 400).json({ ok: false, error: err.message }) }
      })
      const removeView = (req, res) => {
        if (!trendViews) return res.status(503).json({ ok: false, error: 'not ready' })
        try { res.json({ ok: trendViews.remove(req.params.id) }) } catch (err) { res.status(err.status || 500).json({ ok: false, error: err.message }) }
      }
      if (typeof router.delete === 'function') router.delete('/trend/views/:id', removeView)
      // Not every browser/proxy passes DELETE through; a POST does the same.
      router.post('/trend/views/:id/delete', removeView)

      router.get('/circuits', (_req, res) => {
        res.json({
          sendingEnabled: settings.allowCzoneWrite === true,
          trendsEnabled: settings.trendsEnabled === true,
          nmeaReady,
          nmeaReadyAt,
          lastNmeaOutput,
          file: mapping ? mapping.fileName : null,
          warnings: mapping ? mapping.warnings : [],
          modes: mapping ? mapping.modes : [],
          monitoring: monitoringRuntime ? monitoringRuntime.meters : [],
          activeMode: activeMode ? { id: activeMode.id, runtimeId: activeMode.runtimeId, name: activeMode.name, slug: activeMode.slug, modeGroupId: activeMode.modeGroupId } : null,
          monitoring: monitoringRuntime ? monitoringRuntime.meters : [],
          circuits: mapping
            ? mapping.circuits.map(c => ({
                ...c,
                confirmOn: confirmOn.has(c.name) ? true : undefined,
                confirmOff: confirmOff.has(c.name) ? true : undefined,
                state: runtimeState.get(c.name) || null
              }))
            : []
        })
      })

      router.get('/circuits/:name/state', (req, res) => {
        try {
          const circuit = circuitByName(req.params.name)
          const state = runtimeState.get(circuit.name) || null
          res.json({ ok: true, circuit: circuit.name, state })
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })

      router.get('/modes', (_req, res) => {
        res.json({
          sendingEnabled: settings.allowCzoneWrite === true,
          file: mapping ? mapping.fileName : null,
          active: activeMode ? { id: activeMode.id, runtimeId: activeMode.runtimeId, name: activeMode.name, slug: activeMode.slug, modeGroupId: activeMode.modeGroupId } : null,
          modes: mapping ? mapping.modes : []
        })
      })

      // Third-party switches: link status, the GX's outputs, a Shelly test.
      router.get('/bridge/status', (_req, res) => res.json({ links: bridge.status() }))
      router.get('/victron/status', (_req, res) => res.json(switchPane.status()))
      router.get('/bridge/outputs', (_req, res) => {
        bridgeDrivers.victron.list()
          .then(outputs => res.json({ available: true, outputs }))
          .catch(err => res.json({ available: false, outputs: [], detail: `No Victron GX found (${err.message})` }))
      })
      router.get('/bridge/shelly', (req, res) => {
        const host = String((req.query && req.query.host) || '').trim()
        if (!/^[\w.-]+(:\d{1,5})?$/.test(host)) return res.status(400).json({ ok: false, detail: 'Give the Shelly\'s IP address' })
        bridgeDrivers.shelly.status({ host, channel: Number(req.query.channel) || 0 })
          .then(st => res.json({ ok: typeof st.output === 'boolean', output: st.output, power: st.apower, voltage: st.voltage }))
          .catch(err => res.json({ ok: false, detail: err.message }))
      })

      router.get('/configuration', (_req, res) => {
        res.json({
          source: settings.configurationSource || 'installedZcf',
          networkConfigFile: settings.networkConfigFile || '',
          current: mapping ? { fileName: mapping.fileName, vesselName: mapping.vesselName || null, bytes: mapping.fileSize, circuits: mapping.circuits.length, modes: mapping.modes.length } : null,
          installedZcf: installedZcfInfo(),
          availableNetworkConfigs: listNetworkConfigs(),
          networkRead: lastNetworkConfig ? { ...lastNetworkConfig, blocks: undefined } : null,
          nmeaReady,
          // The circuits offered under "Confirm before turning off".
          circuitNames: confirmOffLib.choices({}, mapping ? mapping.circuits : []).map(n => n.value),
          // Every circuit, for linking a third-party switch (a virtual circuit
          // added for one may not be listed in the webapp).
          allCircuitNames: mapping ? mapping.circuits.map(c => c.name).sort((a, b) => a.localeCompare(b)) : []
        })
      })

      router.post('/configuration/network/read', (_req, res) => {
        try {
          const state = readConfigurationFromNetwork()
          res.status(202).json({ ok: true, status: 'reading', startedAt: state.startedAt, message: 'CZone configuration read started. This does not change the active configuration.' })
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })

      router.get('/configuration/network/status', (_req, res) => {
        res.json({
          nmeaReady,
          read: lastNetworkConfig ? { ...lastNetworkConfig, blocks: undefined } : null
        })
      })

      router.post('/configuration/network/use', async (req, res) => {
        try {
          const filename = path.basename(String((req.body && req.body.file) || ''))
          if (!/\.czone\.net$/i.test(filename)) throw new Error('Please select a .czone.net configuration file')
          const source = path.join(networkConfigDir(), filename)
          if (!fs.existsSync(source)) throw new Error(`Network configuration file not found: ${filename}`)
          const temp = path.join(configDir, `${Date.now()}.network-use.zcf.tmp`)
          fs.copyFileSync(source, temp)
          const next = zcf.load(temp)
          try { fs.unlinkSync(temp) } catch (_) {}
          // Only the configuration source changes; every other setting (confirm
          // before on/off, trends, third-party switches, …) is kept.
          const newSettings = { ...settings, configurationSource: 'networkCache', networkConfigFile: filename }
          const restartResult = await saveAndRestart(newSettings)
          res.json({ ok: true, file: filename, bytes: next.fileSize, vesselName: next.vesselName || null, configuration: newSettings, restartRequested: restartResult.restartRequested })
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })

      router.post('/zcf/upload', async (req, res) => {
        try {
          const body = await readRequestBody(req)
          const file = parseMultipartSingleFile(body, req.headers['content-type'])
          if (!file.filename.toLowerCase().endsWith('.zcf')) throw new Error('Please upload a .zcf file')

          const target = path.join(configDir, 'installation.zcf')
          const temp = `${target}.tmp`
          fs.mkdirSync(configDir, { recursive: true })
          try {
            fs.writeFileSync(temp, file.data)
            const next = zcf.load(temp)
            fs.renameSync(temp, target)
            try {
              fs.writeFileSync(`${target}.json`, JSON.stringify({
                format: 'signalk-czone-installed-zcf',
                originalFileName: path.basename(file.filename),
                vesselName: next.vesselName || null,
                bytes: file.data.length,
                savedAt: new Date().toISOString()
              }, null, 2))
            } catch (_) {}
            // Only the configuration source changes; every other setting (confirm
            // before on/off, trends, third-party switches, …) is kept.
            const newSettings = { ...settings, configurationSource: 'installedZcf', networkConfigFile: '' }
            const restartResult = await saveAndRestart(newSettings)
            res.json({
              ok: true,
              file: path.basename(target),
              bytes: file.data.length,
              modes: next.modes,
              circuits: next.circuits,
              configuration: newSettings,
              restartRequested: restartResult.restartRequested,
              message: restartResult.restartRequested
                ? 'ZCF installed successfully. The plugin is restarting with the new configuration.'
                : 'ZCF installed successfully. Configuration was persisted; the new ZCF will be activated when the plugin next starts.'
            })
          } finally {
            try { if (fs.existsSync(temp)) fs.unlinkSync(temp) } catch (_) {}
          }
        } catch (err) {
          res.status(400).json({ ok: false, error: err.message })
        }
      })

      router.post('/modes/:name/activate', (req, res) => {
        try {
          const mode = modeByName(req.params.name)
          const line = sendMode(mode)
          res.json({
            ok: true,
            mode: {
              id: mode.id,
              runtimeId: mode.runtimeId,
              name: mode.name,
              slug: mode.slug,
              modeGroupId: mode.modeGroupId
            },
            line
          })
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })

      router.post('/circuits/:name/on', (req, res) => {
        try {
          const circuit = circuitByName(req.params.name)
          if (needsConfirmOn(circuit, req, res)) return
          const deviceId = commandDeviceId()
          const commands = circuit.capabilities.dimmer
            ? czone.dimmerOn(requireProtocolId(circuit), deviceId, 0x08)
            : [
                czone.on(requireProtocolId(circuit), deviceId, 0x08),
                czone.switchComplete(requireProtocolId(circuit), deviceId, 0x08)
              ]
          const lines = emitCommandSequence(circuit, commands, 'ON')
          const state = runtimeState.get(circuit.name)
          res.json({ ok: true, circuit: circuit.name, line: lines.at(-1), lines, state })
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })

      router.post('/circuits/:name/off', (req, res) => {
        try {
          const circuit = circuitByName(req.params.name)
          if (needsConfirm(circuit, req, res)) return
          const deviceId = commandDeviceId()
          const commands = circuit.capabilities.dimmer
            ? czone.dimmerOff(requireProtocolId(circuit), deviceId, 0x08)
            : [
                czone.off(requireProtocolId(circuit), deviceId, 0x08),
                czone.switchComplete(requireProtocolId(circuit), deviceId, 0x08)
              ]
          const lines = emitCommandSequence(circuit, commands, 'OFF')
          const state = runtimeState.get(circuit.name)
          res.json({ ok: true, circuit: circuit.name, line: lines.at(-1), lines, state })
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })

      router.post('/circuits/:name/level', (req, res) => {
        try {
          const circuit = circuitByName(req.params.name)
          const percent = Number(req.body && req.body.percent)
          if (percent <= 0 && needsConfirm(circuit, req, res)) return
          const currentState = runtimeState.get(circuit.name)
          if (percent > 0 && (!currentState || currentState.state !== 'ON') && needsConfirmOn(circuit, req, res)) return
          if (circuit.capabilities.dimmer) {
            const commands = []
            const state = runtimeState.get(circuit.name)
            if (!state || state.state !== 'ON') {
              commands.push(...czone.dimmerOn(requireProtocolId(circuit), commandDeviceId(), 0x08))
            }
            commands.push(czone.level(requireProtocolId(circuit), percent, commandDeviceId(), 0x08))
            const lines = emitCommandSequence(circuit, commands, `LEVEL ${Math.round(percent)}%${commands.length > 1 ? ' + ON' : ''}`)
            res.json({ ok: true, circuit: circuit.name, line: lines.at(-1), lines, state: runtimeState.get(circuit.name) })
          } else {
            const data = czone.level(requireProtocolId(circuit), percent, commandDeviceId(), 0x08)
            const line = emitCommandSequence(circuit, [data], `LEVEL ${Math.round(percent)}%`)
            const state = runtimeState.get(circuit.name)
            res.json({ ok: true, circuit: circuit.name, line: line.at(-1), lines: line, state })
          }
        } catch (err) { res.status(400).json({ ok: false, error: err.message }) }
      })
    }
  }

  // For tests: run one bridge poll now instead of waiting for its timer.
  Object.defineProperty(plugin, '_bridgePoll', { value: () => bridge.poll(), enumerable: false })
  // For tests: the Victron switch pane.
  Object.defineProperty(plugin, '_switchPane', { value: switchPane, enumerable: false })
  return plugin
}
