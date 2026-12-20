# signalk-czone — BETA

**Beta software:** validate monitoring first, then test controls on a suitable noncritical circuit. Report issues at https://github.com/mattsmitchell/signalk-czone/issues.

`signalk-czone` makes CZone electrical current information available to Signal K.

It listens to NMEA 2000 traffic, identifies CZone current messages, reassembles their Fast Packets, decodes the AC and DC current measurements, and uses the vessel's CZone ZCF configuration to determine which circuit each measurement belongs to. The resulting currents are published to Signal K using stable circuit-name-based paths, with AC/DC classification metadata for downstream systems such as InfluxDB.

The plugin accepts both raw YDWG02-style NMEA 2000 frames and parsed JSON/object NMEA 2000 frames. It also provides a dedicated ZCF upload configuration panel and diagnostics/status reporting for monitoring the decoder.

In plain English: **it watches the NMEA 2000 network for CZone electrical data, turns the raw CZone measurements into amps, identifies the CZone circuit they belong to, and makes those currents available throughout Signal K.**


<img width="2826" height="1220" alt="Image" src="https://github.com/user-attachments/assets/2768aea9-cbcd-446b-8010-0ed0aabc1865" />

## What it does

The plugin:

- listens to NMEA 2000 traffic without modifying Signal K Server, canboatjs, n2k-signalk, or global PGN definitions;
- supports both raw YDWG02-style frames and parsed JSON/object NMEA 2000 frames;
- identifies CZone AC and DC current messages;
- reassembles CZone Fast Packets;
- validates the CZone `27 99` payload format;
- decodes PGN 130817 (AC/ACOI) and PGN 130822 (DC/COI);
- uses the configured ZCF to map measurements to named CZone circuits;
- publishes stable Signal K paths such as `electrical.czone.Water_Heater_Port.current`;
- carries AC/DC classification metadata as `CZone-AC` or `CZone-DC`;
- provides ZCF upload and configuration persistence; and
- provides diagnostics/status information for troubleshooting and field testing.

The plugin is therefore a **CZone electrical-current decoder and Signal K integration**, rather than a general-purpose NMEA 2000 decoder.



## ZCF tank definitions

The canonical `signalk-czone-zcf` parser also exposes tank-monitor definitions from the installed ZCF. These definitions include tank names, calibration points, capacity, alarm/switch thresholds, delays, enable bitmaps, and configured severity codes.

For validation and diagnostics, the plugin exposes:

```text
GET /plugins/signalk-czone/monitoring/tanks
```

For example:

```bash
curl -s http://127.0.0.1:3000/plugins/signalk-czone/monitoring/tanks | jq
```

The response contains the active ZCF filename and a `tankMonitors` object with the parsed monitor definitions. This endpoint exposes **configuration only**; it does not yet represent live tank level or alarm state from NMEA 2000. Live CZone tank telemetry is a future task.

The existing electrical-monitoring definition endpoint remains:

```text
GET /plugins/signalk-czone/monitoring
```

## Switch inputs

Each switch input in the ZCF (a switch, float switch or signal wired to a CZone module) is published as `electrical.czone.inputs.<input name>.state`, `true` when the input is on. The name is cleaned the same way as circuit names; a repeated name gets `2`, `3` and so on. A value is published when the plugin first hears the module and then only on change.

Where an input's state is read depends on the kind of module (its type in the ZCF):

| Module | Message read | Input `i` is at |
| --- | --- | --- |
| Signal Interface | 65284 status and 65308 input message | bit `2i+1` |
| COI | 65308 input message, variant 03 only (its 65284 is its outputs; its other 65308 variants are not inputs) | bit `2(i-16)+1` to negative, `2(i-16)` to positive |
| Control X PLUS | 65284 status only | bit `i`, or `i+1` when wired to switch to negative |

Inputs on other kinds of module are listed but not given a state. Checked on a Signal Interface on a test bench, COIs on SugarShack and The Pad (inputs to negative and to positive) and a Control X PLUS on Compass Rose (Anchor Up, Ignition, High Bilge Water Alarm). Only one Control X PLUS input wired to negative has been seen.

```text
GET /plugins/signalk-czone/inputs
```

lists each input with its module, input number, wiring, module type, state and when it last changed.

The input table needs `signalk-czone-zcf` with `signalInputs` (the newer Configuration Tool layout included).

## Design

The plugin does **not** modify Signal K Server, canboatjs, n2k-signalk, or any global PGN definitions.

At the input boundary it normalizes the NMEA 2000 frame representation, then extracts the CAN ID, reassembles Fast Packets, validates the CZone `27 99` payload, decodes PGNs 130822 (DC/COI) and 130817 (AC/ACOI), and applies the existing ZCF mapping.

The reusable `signalk-czone-zcf` library owns the ZCF parser and CZone configuration model. This plugin keeps only the runtime adapter needed to turn that model into Signal K paths and live NMEA 2000 telemetry mappings.

## ZCF upload

Version 0.2.2 replaces the unreliable generic RJSF `data-url` file field with a dedicated Signal K plugin configuration panel. The panel uses a real browser file input and uploads the selected `.zcf` file to the plugin's admin-only route:

`POST /plugins/signalk-czone/zcf/upload`

The plugin:

1. receives the multipart file directly;
2. requires a `.zcf` filename;
3. validates the temporary file using the existing `lib/zcf.js` parser;
4. atomically installs it in the plugin data directory;
5. updates the plugin configuration's `zcfPath` and restarts the plugin.

Only the installed path is stored in plugin configuration; the binary file is not placed in the JSON configuration.

Signal K plugin routes registered directly with `registerWithRouter()` are admin-only by default, which is appropriate for changing the vessel's CZone configuration.

### User-defined category names

Starting with 0.3.0-beta.30, the plugin reads the configured names of the five User Definable categories directly from the uploaded ZCF. Named categories appear under their actual names in the webapp (for example, `SignalkCategory` or `Telecommunications`); unnamed slots keep the existing `User Definable N` label. Set category names and circuit assignments in the CZone Configuration Tool and upload the updated ZCF to Signal K. No separate plugin mapping is needed.

### Mixed-output circuits with virtual switch feedback

A display-controlled circuit combining physical outputs and a single dedicated virtual output can publish its observed boolean `electrical.czone.<Circuit>.switch.state` using PGN 65301, provided it has no existing physical status mapping and the virtual output is unambiguous. Existing physical status mappings, single-output virtual switches and hidden-circuit rules are preserved. A successful PUT means a command was sent, not that the CZone switch has confirmed the change; the observed status is authoritative.

## Confirm before turning on or off

Some circuits must not go off by a slip of a finger: a freezer, the instruments, or the circuit that powers the Signal K server, the network or the display in use. Other circuits may also need protection against an accidental ON. The ZCF does not say which circuits need either protection, so they are nominated independently in the plugin configuration panel under **Confirm before turning off** and **Confirm before turning on**.

A nominated circuit shows a padlock after its name in the webapp. Before the protected action, the webapp asks "Turn off …?" with **Keep on** / **Turn off**, or "Turn on …?" with **Keep off** / **Turn on**, before sending anything.

A Signal K PUT carries only the value and cannot say that the user was asked. By default, a protected ON or OFF PUT is answered with status 400 and nothing is sent to CZone. The independent **Let other apps turn these circuits on/off** settings can allow those PUTs where required.

CZone keypads and displays are not affected, and neither are modes: a mode switches what the CZone configuration says it switches.

After the user confirms, the webapp uses the plugin's own route:

`POST /plugins/signalk-czone/circuits/<slug>/on?confirm=1`

`POST /plugins/signalk-czone/circuits/<slug>/off?confirm=1`

Without `confirm=1` (or `{"confirm": true}` in the body) the protected route answers `409` with `{"needsConfirm": true}`. A dimmer level of 0 is treated as OFF; a positive dimmer level while the circuit is OFF (or its state has not yet been observed) is treated as ON.

Settings: `confirmOff` and `confirmOn` are lists of `{ "circuit": "<name>" }`, matched by circuit name or slug without regard to case. `confirmOffAllowElsewhere` and `confirmOnAllowElsewhere` are independent booleans, both defaulting to `false`.

### Configuration

Open **Server → Plugin Config → CZone**. The two nomination lists are independent:

- **Confirm before turning on** — add circuits where an accidental ON should require confirmation.
- **Confirm before turning off** — add circuits where an accidental OFF should require confirmation.

Choose a circuit from **Add a circuit** to nominate it; use **Remove** to remove a nomination. There is no separate Save button: each add/remove is persisted immediately.

Each list also has its own **Let other apps turn these circuits on/off** option. Leave it unticked to reject unconfirmed Signal K PUTs for that protected action; tick it when another Signal K app must be allowed to perform that action without presenting the CZone webapp confirmation.

Open CZone webapp pages update automatically when either nomination list changes. The plugin publishes a settings revision when the changed configuration is applied; connected pages receive it over their existing Signal K WebSocket connection and immediately re-read the circuit list. Padlocks and confirmation behaviour therefore update without reloading the page.

A circuit may be nominated in either list or in both.

## AC 130817

Observed CZone format:

- payload: 28 bytes
- bytes 0-1: `27 99`
- byte 2: page
- byte 3: CZone module
- bytes 4-27: 8 × 3-byte slots
- for the validated Water Heater Port mapping (`F8 / page 0 / slot 0`), the first byte of the slot is current in 0.2 A/count: `0x28` = 40 = 8.0 A

The other two bytes of each AC slot are deliberately left opaque until validated.

## DC 130822

The DC/COI slot format has been corrected from the earlier packed-value interpretation. Each 3-byte record is decoded independently:

```text
byte 0  → current
byte 1  → low byte of secondary value
byte 2  → high byte of secondary value
```

The current is:

```text
current_A = byte0 × 0.1
```

The secondary value is a little-endian 16-bit value:

```text
value_raw = byte1 | (byte2 << 8)
```

The observed/validated CZone level encoding is:

| `value_raw` | Interpretation | Percentage |
| ---: | --- | ---: |
| `0x0400` / 1024 | OFF | 0% |
| `0x0401`–`0x07E7` | DIMMED | `(value_raw - 1024) / 10` |
| `0x07E8` / 2024 | ON / 100% | 100% |
| `0x07E9`–`0x0800` | ON | 100% |
| other values | UNKNOWN | — |

The dimmed encoding has been checked against controlled observations at 60%, 75%, 80%, 90%, and 100%. The parser now uses byte 0 exclusively for current, avoiding the previous interpretation that combined all three bytes into a packed current value and could produce implausibly high readings on dimmed circuits.

The decoded secondary state and percentage are retained in the plugin diagnostics for each tracked DC circuit. The public Signal K current path remains unchanged (`electrical.czone.<circuit>.current`).

## Monitoring

Off by default: tick **Show the Monitoring tab** in the configuration panel to turn it on. Meter readings are published to Signal K either way. When on, the webapp's **Monitoring** tab lists every meter and sender in the ZCF, live, with nothing else to set up:

| Group | From the ZCF | NMEA 2000 |
| --- | --- | --- |
| Batteries, Solar, Alternators, Converters, Wind Generators | DC meters, by their DC type | 127508 (volts, amps, temperature), 127506 (state of charge) |
| AC Power | AC meters | 127744 / 127747, or 127503 / 127504 |
| Tanks | tank senders, wired or third-party (capacity from the tank settings) | 127505 |
| Temperatures | temperature senders, wired or third-party | 130312 / 130316, and 130313 humidity on the same instance |
| Environment | pressure senders | 130314 |
| Inputs | switch inputs | (see Switch inputs) |

A reading is matched by the NMEA 2000 instance set in the Configuration Tool, and the temperature or pressure source or tank fluid type. Each reading is **LIVE** while it has updated in the last 3 minutes. After that its last value stays, dimmed, with its age ("Charge · 5 min ago"), counting up; a row with nothing live says when it was last updated. A row that has never had a reading says **No data received** with its instance ("No data received · instance 3"), which is the number to set on the sending device. NMEA 2000 "not available" values are never shown as readings.

**Which device.** Instances are not unique across devices: a Victron charger sends a battery status on the battery's instance as well as the shunt, and a wired meter can share an instance with another device. So each reading comes from one device:

1. A meter or sender wired to a CZone module is read only from that module's own address, learned from its status messages.
2. A third-party meter or sender is never read from a CZone module's address.
3. A third-party DC meter: where devices say what they are (127506), only one of the meter's DC type is used, and for a battery one that reports a state of charge beats one that does not, so a shunt beats a charger. Ties go to the lowest address, so the choice is the same after a restart.
4. Otherwise the first device heard keeps the reading until it has been quiet for two minutes.

Values are published under `electrical.czone.monitoring.<name>.*`, as the meters already were: `voltage`, `current`, `power`, `capacity.stateOfCharge`, `frequency`, `temperature`, `relativeHumidity`, `pressure`, `currentLevel`, `currentVolume`, `capacity`. **DC power** (watts) is volts × amps of the same 127508 message, so solar, alternator and wind output can be seen and trended. Its trend goes back as far as the meter's volts and amps: before power was first recorded, the chart works it out from them (the latest of each at that time; for long periods, from their averages, with the band from their ranges). Where power itself was recorded, those exact figures are used.

**Senders bridged onto NMEA 2000 by the same machine.** Signal K does not pass a plugin its own transmissions, or a GX's:

- A reading sent by Signal K's **Signal K to NMEA 2000** plugin (for example a Ruuvi tag from a Bluetooth plugin) is taken from what that plugin hands Signal K to send.
- On a **Victron GX**, readings Venus OS itself sends (a Ruuvi tag or a GX tank input bridged by the GX) are read straight off the CAN interface with `candump`, as a CZone display sees them. While it delivers, the copies from Signal K are not used. Setting: **On a Victron GX, read monitoring messages straight off the CAN interface** (on). It reads the CAN interface Signal K uses for NMEA 2000, which is where CZone is: on a Cerbo GX, CAN 1 is `vecan0` and CAN 2 is `vecan1`. **CAN interface** can name another; blank (or the earlier default `vecan0`) means automatic.

**A circuit's temperature.** A temperature sender named after a circuit ("Freezer Temperature" or "Freezer Temp" for the circuit "Freezer", ignoring case and punctuation) is shown as a chip beside the circuit's name, and in its Victron switch pane label: "Freezer (-18.2 °C, 2.9 A)". A name two senders share pairs with nothing. The temperature is dropped after five minutes without a reading.

With **Record trends** on, a value on the Monitoring tab, or the temperature chip, opens that value's trend.

## Trends

Off by default: tick **Record trends** in the configuration panel to turn it on. Boats that already send Signal K data to a database (for example InfluxDB with Grafana) can leave it off. When on, the plugin records each circuit's current and every monitored value, and the webapp charts them: the arrow at the end of a circuit row, or a value on the Monitoring tab, opens that trend in a window in the middle of the page (the page under it stays where it was; the window can be made full screen, and fills the screen on a phone), for the last 1 h, 24 h, 7 d, 31 d, 90 d or 1 y, or for a period of up to 366 days chosen under **Custom**.

**What is stored.** The latest value of every `electrical.czone.<circuit>.current` path, and of every monitored value, is sampled every 10 seconds by default (5, 10, 15, 30 seconds or 1 minute: **Record every** in the configuration panel), however often CZone repeats it, and written to plain CSV files in two tiers:

| Tier | File | Row | Used for |
| --- | --- | --- | --- |
| Full detail | `<series>/<YYYY-MM-DD>.csv` | `timestamp_ms,value` | charts up to 48 h |
| Ten-minute summary | `<series>/summary/<YYYY-MM>.csv` | `bucket_ms,min,avg,max` | longer charts: the line is the average, the band is min to max |

Full detail is written on change (plus the last unchanged sample before a change, and at least every 10 minutes), so a circuit that sits at 0 A adds a few kilobytes of data a day (one file per circuit per day, so on a FAT card at least one cluster each). A circuit that stops reporting for a minute is no longer recorded, so a module that drops off the bus shows as a gap, not a flat line. Samples are buffered and appended once a minute.

**Where it goes.**

- `trendDirectory`, if set (on a GX it must be on mounted removable storage).
- On a Victron GX: an SD card or USB stick only, in `signalk-czone/trends` on the card. The GX's internal flash is never written. Without a card, or with a card Signal K cannot write to, nothing is recorded and the configuration panel says why. The card has to be opened for Signal K once: the configuration panel offers a **card setup file** (`venus-data.tgz`) to copy onto the card before restarting the GX, with no login needed, or see `README-VenusOS.md` for doing it over SSH.
- Anywhere else: `trends` in the plugin's data folder.

**How long it is kept.** Nothing is deleted by age unless `trendRetentionDays` is set (31, 90 or 365 days of full detail; summaries stay). When free space falls below a reserve (the larger of 5% and 200 MB on a card; the larger of 10% and 1 GB on a disk shared with the system) the oldest full-detail days are removed first and the oldest summary months only after that, so recording never stops.

**Settings** (in the configuration panel under **Trends**): `trendsEnabled` (default `false`: trends are off until this is ticked), `trendDirectory` (default blank = automatic), `trendSampleSeconds` (5, 10, 15, 30 or 60; default `10`), `trendRetentionDays` (default `0` = until storage runs low).

**Routes.**

- `GET /plugins/signalk-czone/trend?path=<Signal K path>&range=1h|24h|7d|31d|90d|1y`, or `&from=<ms>&to=<ms>` for a custom period. Answers `{ available, tier, start, end, gapMs, data, latest }`, where `data` rows are `[t, value]` (full detail) or `[t, avg, min, max]` (summaries, or full detail reduced to about 400 points), and `latest` is the live value while the circuit is reporting.
- `GET /plugins/signalk-czone/trend/status` answers where trends are going, free space, the sample rate, whether this is a Victron GX, and how many circuits are being recorded, or the reason trends are off.
- `GET /plugins/signalk-czone/trend/card-setup` downloads `venus-data.tgz`, the card setup file for a GX.

## Third-party switches

Switch something that is not on the CZone network from a CZone display or keypad, with no switchbank: a Shelly, a GX relay, or any output in the Victron switch pane.

1. In the CZone Configuration Tool, add a **virtual circuit** for it and put it on the display. Write the configuration and upload the new ZCF to the plugin.
2. In the configuration panel, under **Third-party switches**, choose that circuit and link it to:
   - **a Victron output (through the GX):** anything Venus OS lists as a switchable output: a Shelly added to the GX, the GX's own relays, a Node-RED virtual switch. Needs the plugin running on the GX (D-Bus; `dbus-native` is an optional dependency). A GX relay is offered only when its function is **Manual**; one used as an alarm relay, for a generator, a tank pump or temperature is listed greyed out with the reason and never switched. Set-points and dimmers are not offered as on/off switches.
   - **a Shelly (directly, by IP address):** Shelly Gen2 or later, no password, through its local RPC API (`/rpc/Switch.Set`, `/rpc/Switch.GetStatus`). No GX needed. **Test** asks the Shelly for its state.

The switch follows the CZone circuit, and the circuit follows the switch when it is switched from anywhere else (its app, the Victron pane, VRM); that needs **Enable CZone read/write control**. Rules, so the two never fight:

- a side is acted on only when it changes, and only if the other side differs; the plugin's own change coming back is recognised;
- **nothing is switched when the plugin starts**: if the two differ (a GX relay comes back off after a reboot), the link shows *out of step* until one side is switched;
- a circuit set to **confirm before turning off (on)** is never turned off (on) by a link, unless other apps are allowed to; the link says why and does not retry;
- a change one side could not take (unreachable, refused, sending disabled) is retried every 15 s; a switch that accepts a command but does not change is reported after 6 s.

The switch is read every 2 s; a CZone change is acted on as its status message arrives. `GET /plugins/signalk-czone/bridge/status` shows each link; `/bridge/outputs` lists the GX's outputs; `/bridge/shelly?host=&channel=` asks a Shelly. Tested on a bench (Shelly PM1 both ways) and on a boat (GX relay 2 switched from a CZone display; the alarm relay refused).

## Victron switch pane

On a Victron GX (Venus OS 3.60 or later), tick **Show CZone circuits in the Victron switch pane** in the configuration panel and the circuits appear as switches on the GX touch screen, Remote Console and VRM. The plugin registers `com.victronenergy.switch.czone` on the GX's D-Bus, following Victron's switchable-output API.

- **Which circuits:** those the webapp lists, one card per CZone category (the first sub-category, in a fixed priority, when there are several; DC or AC when there are none). A circuit linked to a third-party switch is left out, since that switch is already in the pane.
- **Both ways:** a tap in the pane switches the circuit with the same code as a Signal K PUT, so it needs **Enable CZone read/write control**, and a circuit set to confirm before turning off (on) is not turned off (on) from the pane unless other apps are allowed to; the pane's switch goes back. A change made anywhere else shows in the pane, from the plugin's own decoded 65284 state, checked every two seconds.
- **Label:** the circuit name, plus the current while it is on ("Freezer (2.9 A)"; untick **Show circuit current** to leave it off). A reading that only wobbles does not change the label, since every rename makes the GX re-sort its lists. Names, groups, types and the device's name can be edited on the GX and are kept (`victron-switches.json` in the plugin's data folder).
- **Device list:** Settings > Devices lists each switch as "CZone: name".
- `GET /plugins/signalk-czone/victron/status` reports whether it is running, which circuits the pane has as on, any that disagree with the plugin, and the last few requests from the pane.

Off a GX, or without `dbus-native` (an optional dependency), it reports that D-Bus is not available and the rest of the plugin is unaffected.

## Installation

The plugin installs the pinned `signalk-czone-zcf@0.1.0-beta.2` npm dependency automatically. No separate parser installation or Git checkout is required.

### Signal K App Store

Once this beta is published and available in your App Store:

1. Find **CZone (BETA)** in the App Store (digital switching or NMEA 2000 category) and install it.
2. Restart Signal K.
3. Open **Server → Plugin Config → CZone** and use **Upload and install ZCF** to upload your vessel's `.zcf` configuration.
4. Enable the plugin after configuration, then check the **Diagnostics** tab and published currents before testing controls.

The plugin is disabled by default until explicitly enabled. Tested releases use the npm `latest` tag for default installation and Signal K App Store discovery; the version and listing retain their BETA labels.

### Explicit npm installation

After npm publication, run this as the Signal K service user from the server's configuration directory (normally `~/.signalk`, or the directory configured by `SIGNALK_NODE_CONFIG_DIR`):

```bash
cd ~/.signalk
npm install signalk-czone@latest --omit=dev --ignore-scripts
```

Restart Signal K and follow the configuration steps above. For Docker or appliance installations, use the corresponding container/configuration directory and restart method.

For installation from a maintainer-provided npm tarball, run `npm install /path/to/signalk-czone-0.3.0-beta.16.tgz --omit=dev --ignore-scripts` from the same configuration directory. Its pinned parser dependency must already be published to npm. Do not simply extract the plugin into `node_modules`: that does not install dependencies.

### Publishing (maintainers)

Publish `signalk-czone-zcf@0.1.0-beta.4` first. Then run `npm install`, `npm test`, and `npm pack --dry-run` in this repository, verify the runtime files and App Store assets, and run `npm publish --tag latest` after npm authentication.

The package defaults to `latest`, including versions named `-beta.N`. The GitHub publishing workflow runs when `package.json` or the workflow changes on `main`: it tests and packs the release, publishes it if the version is new, and sets and verifies the `latest` tag. If the version already exists, the workflow promotes that existing version without republishing its contents.

### Beta feedback

Include the plugin and parser versions, Signal K and Node.js versions, NMEA 2000 gateway type, CZone hardware, expected/actual behaviour, and relevant diagnostics when opening an issue. Review logs and configuration files for private vessel information before sharing them.

## 0.2.4 startup fix

0.2.4 restores the ZCF loading function used during plugin startup. The configured ZCF is loaded and validated before the plugin registers its raw NMEA2000 listener. A missing or invalid configured ZCF prevents startup with a clear error instead of a JavaScript `load is not defined` error.


## 0.2.5 configuration persistence fix

After a successful ZCF upload, 0.2.5 explicitly persists the new `zcfPath` before restarting the plugin. The configuration panel also updates its displayed installed path immediately and uses that path for subsequent configuration saves, so the UI and the plugin startup configuration stay aligned.


## 0.3.0-beta.7

This beta corrects the PGN 130822 DC/COI three-byte record decoder using the validated CZone wire format described above. DC current now comes from record byte 0 at 0.1 A/count, while bytes 1-2 are decoded as a little-endian secondary level value. Diagnostics now expose the decoded DC level state and percentage alongside the current value.

The public Signal K circuit-current paths are unchanged.

## 0.3.0-beta.5

This beta keeps the stable circuit-name Signal K paths and diagnostics/status reporting, and adds explicit AC/DC classification metadata for downstream consumers such as InfluxDB.

### Diagnostics and status

The plugin configuration panel includes a **Diagnostics** tab alongside **Configuration**. The diagnostics view polls the plugin status periodically and is intended to make field testing and troubleshooting possible without inspecting the source code.

The status reports:

- running state and uptime
- active ZCF filename, path, and size
- total circuits and current mappings
- current-mapping counts by PGN
- raw NMEA2000 frame count
- completed CZone Fast Packet count
- DC and AC packet counts
- published-value count
- raw-frame parse errors
- invalid CZone packet count
- startup/decode errors
- unmapped DC and AC circuit counts
- Fast Packets currently in progress
- last DC packet, last AC packet, and last published value
- ZCF parser warnings
- per-circuit last observed value and update time
- per-circuit diagnostic mapping information including module, page, slot, source address, and PGN

The plugin also exposes a diagnostics route at:

```text
/diagnostics
```

Use the **Diagnostics** tab in the Signal K plugin configuration panel for normal access.

### Stable circuit naming

Published current paths use the ZCF circuit name rather than the CZone module/channel or page/slot:

```text
electrical.czone.<circuit>.current
```

For example:

```text
electrical.czone.100L_Fridge.current
electrical.czone.200L_Fridge.current
electrical.czone.AIS.current
electrical.czone.Water_Heater_Port.current
electrical.czone.Starlink.current
```

The circuit name is the stable public Signal K identity. Module, channel, page, and slot are retained as diagnostic mapping information and must not be treated as the public circuit identity.

Circuit names are sanitized for Signal K paths by trimming whitespace and replacing runs of spaces/punctuation with `_`, with leading/trailing `_` removed.

### AC/DC classification

The public current paths remain stable and unchanged:

```text
electrical.czone.<circuit>.current
```

Each published value is additionally classified as AC or DC through Signal K source/path metadata.

The source identity is:

```text
CZone-AC
CZone-DC
```

This allows `signalk-to-influxdb2` to expose the distinction through its InfluxDB `source` tag without adding `AC` or `DC` to the circuit path.

For the supplied ZCF:

- PGN `130822` is the DC/COI current decoder and uses 0.1 A/count.
- PGN `130817` is the AC/ACOI current decoder and uses 0.2 A/count for the validated AC current field.
- Module `0xF8` is classified as the validated AC mapping used by the supplied ZCF.
- Module `0x28` records are excluded from the CZone circuit-current mapping.

The AC slot's remaining two bytes are intentionally left opaque until additional fields are validated.

### Optional: InfluxDB verification

The InfluxDB examples in this section are optional and only apply if the Signal K server is also running and configured with the `signalk-to-influxdb2` plugin. `signalk-czone` does not connect to or write directly to InfluxDB; it publishes the Signal K values and AC/DC source metadata that `signalk-to-influxdb2` can store.

If `signalk-to-influxdb2` is not installed and configured, the commands below will not return CZone data.

A quick check of the classification metadata can be performed with:

```bash
influx query '
from(bucket: "DataBucket")
  |> range(start: -15m)
  |> filter(fn: (r) => r._measurement == "electrical.czone.Water_Heater_Port.current")
  |> limit(n: 10)
'   --host http://127.0.0.1:8086   --org SugarShack   --token "$INFLUX_TOKEN"
```

The Water Heater Port circuit should carry:

```text
source = CZone-AC
```

A DC circuit such as Starlink should carry:

```text
source = CZone-DC
```

A combined check can group the CZone current series by classification:

```bash
influx query '
from(bucket: "DataBucket")
  |> range(start: -15m)
  |> filter(fn: (r) => r._measurement =~ /^electrical\.czone\./)
  |> keep(columns: ["_measurement", "_time", "_value", "source"])
  |> group(columns: ["source"])
'   --host http://127.0.0.1:8086   --org SugarShack   --token "$INFLUX_TOKEN"
```
Something like this can be created in grafana from the influxDB data

<img width="2900" height="1708" alt="Image" src="https://github.com/user-attachments/assets/92c458b3-6709-44be-ba49-d4029791c0d3" />

For the supplied ZCF, the current mappings are 83 DC mappings and 8 AC mappings. This count describes the supplied ZCF only; it is not a protocol requirement.

### Raw NMEA2000 transport

The decoder is intentionally transport-independent after the raw CAN frame is obtained.

The current Signal K integration listens to:

```text
canboatjs:rawoutput
```

It parses the raw YDWG02 line into timestamp, CAN ID, source address, PGN, and CAN data bytes.

CZone PGNs `130817` and `130822` are then reassembled as Fast Packets before CZone payload validation and ZCF lookup.

The decoder does not hard-code a CZone source address. The source address is part of the Fast Packet stream key because the same PGN can appear from different source addresses.

The plugin does not patch Signal K Server, canboatjs, n2k-signalk, or global PGN definitions.

### ZCF upload and persistence

The custom configuration panel uploads a `.zcf` file through:

```text
POST /plugins/signalk-czone/zcf/upload
```

After validation, the plugin installs the file in its plugin data directory, persists the active `zcfPath`, and restarts using the new configuration.

Only the installed path is stored in plugin configuration; the binary ZCF is not stored in JSON.

### Version history

- **0.2.2** — replaced the unreliable generic RJSF `data-url` upload with a dedicated configuration-panel uploader.
- **0.2.4** — restored the ZCF startup loading function and made invalid/missing ZCF configuration fail clearly.
- **0.2.5** — fixed ZCF path persistence and configuration-panel path handling.
- **0.3.0-beta.1** — first self-contained beta with the working ZCF parser, raw NMEA2000/CZone decoder, configuration panel, and validated ZCF upload/persistence.
- **0.3.0-beta.2** — changed public Signal K current paths to stable ZCF circuit names.
- **0.3.0-beta.3** — added backend diagnostics/status reporting.
- **0.3.0-beta.4** — added the Diagnostics tab/page to the configuration UI.
- **0.3.0-beta.5** — added explicit AC/DC source classification for downstream telemetry storage while retaining stable circuit-name paths and the diagnostics/status tooling.

The beta is intended for extended real-world testing before a stable `0.3.0` release.

## On a Navico chartplotter (B&G, Simrad, Lowrance)

A Navico plotter shows the webapp in its own browser (Chromium 69), driven by a touch screen whose touches arrive as mouse events. The page recognises the plotter from the parameters the plotter adds to the address (`mfd_name`, `mfd_model_detail`, `brand`), or from the login token left by `signalk-navico-embedder`, and switches to a touch layout. `?layout=mfd` shows it in a desktop browser for testing. Nothing changes anywhere else.

- **Touch layout:** larger rows, buttons and navigation; no banner, overview or category chips; drawn icons in place of emoji and symbol characters the plotter's fonts lack; no shadows, gradients, blur or transitions, which are slow to draw there.
- **Scrolling:** a drag scrolls the list or the left column instead of selecting text, applied once per frame, and the tap that ends a drag is not taken as a press. Redraws caused by live data wait while a finger is down.
- **Updates:** the plotter keeps showing the page it first loaded. Once a minute the page checks whether its script has changed on the server and reloads once if so.
- **Diagnosis:** five taps on the connection line show the last input events, the frame time and the time to redraw the list.

## Fullscreen and tablet home-screen launch

Open `/signalk-czone/` directly in your browser. The **fullscreen icon** beside
the CZone / Boat Systems branding enters fullscreen; tap the icon again or use the browser's exit gesture
(or Escape on desktop) to leave. It appears only when the browser exposes the
fullscreen API. Embedded views may need permission from their parent page.

For a home-screen launch, open the app over **trusted HTTPS**, then use your
browser's **Install app** / **Add to Home Screen** option (Safari: Share → Add to
Home Screen). Compatible browsers launch CZone in standalone mode without the
usual address bar. Installation and fullscreen support vary by device/browser.
The manifest uses relative URLs, so it follows your server's hostname and port;
no boat IP address is hard-coded. Plain HTTP on a LAN IP may only offer a shortcut.

### Set up HTTPS for a full-screen app

To launch CZone from the tablet or device's home screen without the URL bar and
browser controls, first set up trusted HTTPS on your Signal K server:

1. Install and configure the **signalk-ssl** plugin.
2. In Signal K **Server Settings**, turn on the **Use SSL** toggle and apply the settings. Restart Signal K if prompted.
3. On each tablet or device, download the server's CA certificate (`ca.crt`). For example: [https://einstein.local:3443/signalk-ssl/ca.crt](https://einstein.local:3443/signalk-ssl/ca.crt). Replace `einstein.local` and port `3443` with your server's hostname and HTTPS port.
4. Import/install `ca.crt` as a trusted CA certificate in the device's certificate settings. Enable trust for the certificate if the device requires a separate step.
5. After the certificate installs successfully, you will most likely need to **reboot the tablet or device** before the browser recognises it.
6. Open CZone over HTTPS, for example [https://einstein.local:3443/signalk-czone/](https://einstein.local:3443/signalk-czone/), and check that the browser trusts the connection. Use **Install app** / **Add to Home Screen**, then launch CZone from its new home-screen icon.

Certificate installation and app installation menus vary by device and browser.

The app still needs a live Signal K connection. No offline caching or service
worker is installed, and installing it does not grant circuit-write permission.

### Circuit favorites

Circuits marked Favorites in the loaded ZCF appear as favorites by default. The star buttons customize favorites for the current browser: you can add other circuits or hide a ZCF favorite. These choices survive browser and server restarts and apply when the ZCF is reloaded or updated. They are stored in browser site data, do not change the ZCF, and are independent on each browser/device. Clearing site data restores the ZCF defaults.
