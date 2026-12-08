'use strict'

// The webapp's Monitoring tab and temperature chip (public/index.html), run
// against a stand-in page with the data /monitoring/live returns.

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8')
const section = (start, end) => {
  assert(html.includes(start) && html.includes(end), `markers: ${start}`)
  return html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)))
}
const els = {}
const el = id => (els[id] = els[id] || { textContent: '', innerHTML: '' })
const trends = []
const context = vm.createContext({
  console, MFD: false, query: '', window: {},
  esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  document: { querySelector: id => el(id) },
  showTrend: series => trends.push(series)
})
vm.runInContext('let monitor = { items: [], temperatures: {}, trendsEnabled: false };\n' +
  section('  // How each kind of reading is shown', '  const trend = {') +
  section('  // A temperature paired with the circuit by name', '  // Every 5 s on the Monitoring tab'), context)
const run = code => vm.runInContext(code, context)
const set = data => { context.data = data; run('monitor = data') }

// Units: Signal K in, display out.
assert.strictEqual(run("READING.temperature.f(255.15).toFixed(1)"), '-18.0')
assert.strictEqual(run("readingFor({ kind: 'pressure', source: 0 }, 'pressure').unit"), 'hPa')
assert.strictEqual(run("readingFor({ kind: 'pressure', source: 7 }, 'pressure').unit"), 'kPa')
assert.strictEqual(run("readingFor({ kind: 'ac' }, 'voltage').dp"), 1)
assert.strictEqual(run("readingFor({ kind: 'dc' }, 'voltage').dp"), 2)

const M = 'electrical.czone.monitoring.'
set({
  trendsEnabled: false,
  temperatures: { Freezer: { kelvin: 255.15, path: `${M}Freezer_Temperature.temperature`, name: 'Freezer Temperature' } },
  items: [
    { group: 'Temperatures', kind: 'temperature', name: 'Cabin Temperature', instance: 3, thirdParty: true, live: true, readings: [{ field: 'temperature', path: `${M}Cabin_Temperature.temperature`, value: 295.15 }, { field: 'relativeHumidity', path: `${M}Cabin_Temperature.relativeHumidity`, value: 0.55 }] },
    { group: 'Batteries', kind: 'dc', name: 'House Battery', instance: 0, live: true, readings: [{ field: 'voltage', path: `${M}House_Battery.voltage`, value: 13.2 }, { field: 'power', path: `${M}House_Battery.power`, value: -165 }, { field: 'stateOfCharge', path: `${M}House_Battery.capacity.stateOfCharge`, value: 0.87 }] },
    { group: 'Temperatures', kind: 'temperature', name: 'Engine Room <Temp>', instance: 2, live: false, readings: [] },
    { group: 'Tanks', kind: 'tank', name: 'Port Water Tank', instance: 2, live: true, capacity: 0.4, readings: [{ field: 'currentLevel', path: `${M}Port_Water_Tank.currentLevel`, value: 0.5 }] },
    { group: 'Environment', kind: 'pressure', source: 0, name: 'Atmospheric Pressure', instance: 100, live: true, readings: [{ field: 'pressure', path: `${M}Atmospheric_Pressure.pressure`, value: 101325 }] },
    { group: 'Inputs', kind: 'input', name: 'Bilge Float', path: 'electrical.czone.inputs.Bilge_Float.state', live: true, state: true, since: '2026-10-21T01:02:00.000Z', readings: [] }
  ]
})
run('renderMonitoring()')
const page = el('#circuits').innerHTML
// Groups in their fixed order, Batteries before Temperatures before Inputs.
const order = ['Batteries', 'Tanks', 'Temperatures', 'Environment', 'Inputs'].map(g => page.indexOf(`<div class="mon-group">${g}</div>`))
assert(order.every((p, i) => p >= 0 && (i === 0 || p > order[i - 1])), order.join(','))
assert(page.includes('<b>13.20</b><i>V</i>'))
assert(page.includes('<b>-165</b><i>W</i>'))
assert(page.includes('<b>87</b><i>%</i><small>Charge</small>'))
assert(page.includes('<b>22.0</b><i>°C</i>') && page.includes('<b>55</b><i>%</i><small>Humidity</small>'))
assert(page.includes('<b>1013</b><i>hPa</i>'))
assert(page.includes('<b>400</b><i>L</i><small>Capacity</small>'))
assert(page.includes('No data received · instance 2') && page.includes('>NO DATA<'))
assert(page.includes('Engine Room &lt;Temp&gt;'), 'names escaped')
assert(page.includes('<div class="mon-val on"><b>ON</b>'))
assert(page.includes('Instance 3 · third-party'))
assert(!page.includes('<button'), 'values open no trend while trends are off')
assert.strictEqual(el('#sectionCount').textContent, '6 items · 5 live')
// Search narrows the rows.
context.query = 'cabin'
run('renderMonitoring()')
assert(el('#circuits').innerHTML.includes('Cabin Temperature') && !el('#circuits').innerHTML.includes('House Battery'))
context.query = ''

// Trends on: a value opens its trend, in display units.
run('monitor.trendsEnabled = true; renderMonitoring()')
const button = el('#circuits').innerHTML.match(/onclick="(openSeries\([^"]*pressure[^"]*\))"/)
assert(button, 'pressure value is a button')
vm.runInContext(button[1].replace(/&#39;/g, "'").replace(/^openSeries/, 'window.openSeries'), context)
assert.strictEqual(trends[0].path, `${M}Atmospheric_Pressure.pressure`)
assert.strictEqual(trends[0].title, 'Atmospheric Pressure')
assert.strictEqual(trends[0].r.unit, 'hPa')
assert(!el('#circuits').innerHTML.includes("'capacity')"), 'capacity has no trend')
// A switch input opens its on/off trend.
const inputButton = el('#circuits').innerHTML.match(/<button type="button" class="mon-val on" title="On \/ off trend" onclick="(openInputTrend\([^"]*\))"><b>ON<\/b>/)
assert(inputButton, 'switch input is a button')
vm.runInContext(inputButton[1].replace(/&#39;/g, "'").replace(/^openInputTrend/, 'window.openInputTrend'), context)
assert.strictEqual(trends[1].path, 'electrical.czone.inputs.Bilge_Float.state')
assert.strictEqual(trends[1].title, 'Bilge Float')
assert.strictEqual(trends[1].r.onOff, true)

// The temperature chip beside a circuit.
assert.strictEqual(run("tempChip({ slug: 'Fridge' })"), '')
const chip = run("tempChip({ slug: 'Freezer' })")
assert(chip.startsWith('<button') && chip.includes('-18.0°C') && chip.includes('Freezer Temperature trend'))
run('monitor.trendsEnabled = false')
assert(run("tempChip({ slug: 'Freezer' })").startsWith('<span class="temp-chip"'))

console.log('Webapp monitoring tests passed')

// Exercise the actual search input and view changes, rather than setting query directly.
context.view = 'monitor'
context.category = null
context.currentList = () => []
context.icon = () => ''
context.render = () => run('renderCircuits()')
context.refreshMonitoring = () => {}
context.monitorLastFetch = 0
vm.runInContext(section('  function setView(', '  window.setView =') +
  section('  function renderCircuits()', '  // A temperature paired'), context)
let searchInput
el('#search').addEventListener = (type, handler) => { searchInput = handler }
vm.runInContext(html.split('\n').find(line => line.includes("document.querySelector('#search').addEventListener('input'")), context)
run('renderCircuits()')
assert.strictEqual(el('#search').placeholder, 'Search monitoring…')
searchInput({ target: { value: 'cabin' } })
assert.strictEqual(context.view, 'monitor')
assert(el('#circuits').innerHTML.includes('Cabin Temperature'))
assert(!el('#circuits').innerHTML.includes('House Battery'))
searchInput({ target: { value: '' } })
assert.strictEqual(context.view, 'monitor')
run("setView('all')")
assert.strictEqual(el('#search').placeholder, 'Search circuits…')
searchInput({ target: { value: 'lights' } })
assert.strictEqual(context.view, 'search')
searchInput({ target: { value: '' } })
assert.strictEqual(context.view, 'all')
run("setView('monitor'); setCategory('DC')")
assert.strictEqual(el('#search').placeholder, 'Search circuits…')
console.log('Monitoring/circuit search navigation tests passed')

// Stale readings (Matt's review): LIVE while updated in the last 3 minutes;
// an older reading dimmed with its age, counting up; "No data received" when
// nothing has arrived.
set({
  trendsEnabled: false, temperatures: {}, fetchedAt: Date.now(),
  items: [
    // Volts keep coming, state of charge stopped 5 minutes ago.
    { group: 'Batteries', kind: 'dc', name: 'House Battery', instance: 0, live: true, readings: [
      { field: 'voltage', path: `${M}House_Battery.voltage`, value: 13.2, live: true, ageMs: 2000 },
      { field: 'stateOfCharge', path: `${M}House_Battery.capacity.stateOfCharge`, value: 0.87, live: false, ageMs: 5 * 60e3 }] },
    // Nothing for 7 minutes.
    { group: 'Tanks', kind: 'tank', name: 'Port Water Tank', instance: 2, live: false, capacity: 0.4, readings: [
      { field: 'currentLevel', path: `${M}Port_Water_Tank.currentLevel`, value: 0.5, live: false, ageMs: 7 * 60e3 }] },
    // Two hours and five minutes.
    { group: 'Solar', kind: 'dc', name: 'Solar', instance: 1, live: false, readings: [
      { field: 'voltage', path: `${M}Solar.voltage`, value: 13.6, live: false, ageMs: 125 * 60e3 }] }
  ]
})
run('renderMonitoring()')
{
  const html = el('#circuits').innerHTML
  const row = name => html.split('<div class="mon-row').find(r => r.includes(`<strong>${name}</strong>`))
  assert(row('House Battery').includes('<div class="mon-val"><b>13.20</b>'), 'the live reading is as it was')
  assert(row('House Battery').includes('<div class="mon-val stale"><b>87</b><i>%</i><small>Charge · 5 min ago</small>'), 'the stopped one is dimmed, with its age')
  assert(row('House Battery').includes('>LIVE<'))
  assert(row('Port Water Tank').startsWith(' off'))
  assert(row('Port Water Tank').includes('Updated 7 min ago · instance 2'))
  assert(row('Port Water Tank').includes('<div class="mon-val stale"><b>50</b>') && row('Port Water Tank').includes('<div class="mon-val stale"><b>400</b><i>L</i>'))
  assert(row('Port Water Tank').includes('>NOT LIVE<'))
  assert(row('Solar').includes('Updated 2 h 5 min ago'))
}
// It counts up as time passes (the age is the server's, plus the time since).
run('monitor.fetchedAt = Date.now() - 2 * 60e3; renderMonitoring()')
assert(el('#circuits').innerHTML.includes('Charge · 7 min ago'))
assert(el('#circuits').innerHTML.includes('Updated 9 min ago · instance 2'))
assert.strictEqual(run('monitorAge(3 * 86400e3)'), '3 d ago')
console.log('Stale monitoring readings tests passed')

 // Alarm sidebar and history share the trend modal styling, but do not
 // send any control requests. Exercise actual rendering against REST data.
 ;(async () => {
  assert(html.indexOf('id="stats"') < html.indexOf('id="alarmCard"'))
  assert(html.indexOf('id="alarmCard"') < html.indexOf('id="connectionCard"'))
  const nodes = {}
  const node = id => nodes[id] || (nodes[id] = { style: {}, hidden: true, classList: { add () {}, remove () {} }, focus () {} })
  const alarm = { name: 'Bilge <Float>', severity: 'critical', acknowledged: true, observedAt: '2026-12-08T06:46:45.785Z', event: 'ackObserved' }
  let enabled = false
  const requests = []
  const ctx = vm.createContext({
    API: '/plugins/signalk-czone', window: {}, trend: { open: false },
    esc: context.esc, document: { getElementById: node, addEventListener () {}, body: node('body') },
    fetch: async (url, options) => {
      requests.push({ url, options })
      return { ok: true, json: async () => url.includes('/status') ? { enabled, active: [alarm] } : { available: true, month: '2026-12', months: ['2026-12'], rows: [alarm], more: false } }
    }
  })
  vm.runInContext(section('  const alarmEl =', '  function renderStats()'), ctx)
  await vm.runInContext('refreshAlarmStatus()', ctx)
  assert.strictEqual(node('alarmCard').hidden, true)
  enabled = true
  await vm.runInContext('refreshAlarmStatus()', ctx)
  assert.strictEqual(node('alarmCard').hidden, false)
  assert.strictEqual(node('alarmCount').textContent, 1)
  assert(!html.includes('id="alarmSummary"'))
  assert(node('alarmActiveRows').innerHTML.includes('Acknowledged'))
  assert(node('alarmActiveRows').innerHTML.includes('Bilge &lt;Float&gt;'))
  await vm.runInContext('alarmOpen = true; loadAlarmHistory()', ctx)
  assert(node('alarmHistoryRows').innerHTML.includes('Acknowledged'))
  assert(node('alarmHistoryRows').innerHTML.includes('Bilge &lt;Float&gt;'))
  assert.strictEqual(node('alarmOlder').disabled, true)
  assert(requests.every(r => !r.options.method && r.options.credentials === 'include'))
  console.log('Alarm sidebar and history rendering tests passed')
 })().catch(err => { console.error(err); process.exitCode = 1 })
