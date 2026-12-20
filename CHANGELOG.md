# Changelog

## 0.3.0-beta.30

- Support dedicated PGN 65301 virtual-signal feedback for mixed-output display switches without existing physical status mappings. Preserve existing single-output and physical state decoding.
- Resolve custom category labels via signalk-czone-zcf 0.1.0-beta.4 and bind category navigation without interpolating labels into JavaScript.
- Add December Sugar Shack and The Pad configurations, SSB Operation 2 PUT/readback tests, and The Pad captured COI input replay and visibility/status regressions.

## 0.3.0-beta.29

- Classify AC Output Interface (ACOI, module type 10) circuit current as AC regardless of module address, retaining support for the legacy 0xF8 AC module (#56).
- Accept PGN 130817 current through the AC-classified mapping with 0.2 A/count scaling, restoring readings for ACOIs at other addresses.
- Add module-classification and Persevere fixture regression coverage for AC mappings and exclusion from DC current mappings.


## 0.3.0-beta.28

- Decode Control X Plus paged PGN 65301 virtual-signal status alongside the existing SugarShack bitmap format, with per-page isolation and module matching (#51).
- Keep direct-IP Shelly-bridged circuits in the GX switch pane while excluding duplicate Victron-output bridges.
- Publish Shelly circuit current and power from existing status polls, record both in trends, and display metered power with current alongside it. GX labels use watts for voltage-identified AC loads and amps for DC loads.
- Add circuit-power trend candidates and plot summarised on/off bucket maxima so brief transitions remain visible. Refresh open trends when returning to the browser tab.


## 0.3.0-beta.27

- Publish every valid CZone monitoring observation to Signal K, including unchanged values, to preserve measurement cadence for time-series logging and battery monitoring.
- Keep source selection, invalid-reading filtering, circuit-state caching, fast-packet decoding and local CSV trend sampling unchanged.

## 0.3.0-beta.26

- Add opt-in passive native CZone alarm monitoring (PGN 65295), ZCF name resolution, severity decoding and timestamped monthly CSV history (#53).
- Publish optional named Signal K notifications under `notifications.czone.*`; native acknowledgement silences announcements while retaining the underlying active condition, and corroborated COI switch clearance returns notifications to normal.
- Add an Alarms sidebar card with observed active count and a read-only history popup with active conditions, acknowledgement status, severity colours, monthly selection and pagination.
- Use filtered direct CAN reception on Venus OS, with Signal K raw reception as fallback; preserve CAN timestamps and suppress duplicate observations.
- Reuse trend storage safeguards on GX removable media. Alarm monitoring and named notifications remain off by default; no new dependencies or alarm-related CAN transmissions.
- COI bilge lifecycle validated on SugarShack; other alarm clearances, restart reconciliation and production Ubuntu latency remain to be validated. Active counts reflect observations since startup, not an authoritative native alarm inventory.

## 0.3.0-beta.25

- Compare up to five trend values in one chart, with overlay or stacked layouts and scales grouped by unit (#49).
- Save named trend views on the Signal K server for reuse across devices, preserving selected values, layout, rolling ranges and custom date windows.
- Export chart values as CSV, leaving cells empty when readings exceed their series' gap limit.
- Match in-flight chart responses by Signal K path when series are removed, and report saved-view storage failures while preserving the previous saved views.


## 0.3.0-beta.24

- Detect removable SD cards on newer Cerbo GX models and follow Signal K's CAN interface for direct GX monitoring (#42, #43).
- Add configurable trend sampling and a Venus OS card setup download (#44).
- Decode COI switch inputs from PGN 65308 variant 03 and respect input wiring polarity (#45).
- Record switch input changes for on/off trends, including short pulses (#46).

## 0.3.0-beta.23

- Decode CZone virtual signals (Configuration Tool channels 1–32) from proprietary PGN 65301 module-addressed status reports, creating Signal K state paths when observed.
- Keep PGN 65284 physical-circuit status handling unchanged. Exclude DSB Inputs and ambiguous virtual-signal mappings.
- Add Yacht Devices capture-derived ON/OFF regression tests, including concurrent signals and independent module addresses.

## 0.3.0-beta.22

- Update the shared ZCF parser to `signalk-czone-zcf@0.1.0-beta.3` so single-output virtual circuits with an explicit All Display Interfaces control appear in the circuit list.
- Preserve existing visibility for physical circuits and the existing real-world ZCF fixtures; the parser release adds the November Sugar Shack virtual-switch regression fixture.


## 0.3.0-beta.21

- Includes ZCF Favorites in the circuit favorites list, counts and stars by default. Browser additions and removals persist as local overrides across reloads and ZCF updates.

## 0.3.0-beta.20

- Shows individual monitoring readings as live for three minutes, then keeps their last values dimmed with their age; distinguishes stale rows from no data (#38, thanks @superstar76).
- Reconstructs earlier DC power trends from recorded voltage and current while preserving directly recorded power history.

## 0.3.0-beta.19

- Adds opt-in Monitoring for meters, tanks, temperatures, humidity, pressure and switch inputs, with expanded trends and circuit temperature chips (#36, thanks @superstar76).
- Fixes meter-table loading, fast-packet monitoring and unavailable-value handling; supports direct monitoring reads on Victron GX.
- Keeps Monitoring search within the tab and restores circuit search wording when returning to circuits (#37).

## 0.3.0-beta.18

- Adds in-page Signal K sign-in for browser and installed home-screen apps, without leaving CZone (#35, thanks @superstar76).
- Remembers login across app restarts, preserves the form during refreshes, and shows clear login errors with the Admin UI login retained as a fallback.

## 0.3.0-beta.17

- Prompts for Signal K login when CZone circuit requests are unauthorized, returning to the webapp after sign-in (#34).
- Shows permission and circuit-loading errors with a retry option instead of waiting indefinitely for Signal K.

## 0.3.0-beta.16

- Adds an opt-in Victron GX switch pane for CZone circuits on the GX, Remote Console and VRM (#33).
- Preserves write-control and confirmation rules, synchronises observed state, and keeps GX names and grouping settings.
- Resets on circuits when changing to momentary mode; refuses blocked changes and restores the previous type if CZone does not confirm OFF.

## 0.3.0-beta.15

- Preserves plugin settings when uploading a ZCF or selecting a network configuration (#32).
- Publishes switch-input states for Signal Interface, COI and Control X PLUS modules (#30).
- Adds the Navico chartplotter touch layout, drag scrolling and reduced redraw cost (#31).
- Updates the canonical ZCF parser to 0.1.0-beta.2 for newer Configuration Tool layouts and corrected tank settings.

## 0.3.0-beta.14

- Adds bidirectional CZone links to Shelly Gen2+ switches and Victron GX outputs, with startup, confirmation and relay-function safeguards.
- Restores Navico chartplotter compatibility with Chromium 69 syntax and flex-spacing fallbacks.

## 0.3.0-beta.13

- Adds a fullscreen icon beside the CZone / Boat Systems branding, with expand/collapse states and accessible labels.
- Adds standalone tablet home-screen launch assets and safe-area spacing.
- Documents signalk-ssl setup, trusted CA certificate installation and device reboot steps for HTTPS app launch.

## 0.3.0-beta.12

- Keeps the connection indicator disconnected when circuit-list REST refreshes succeed but the live WebSocket is down; shows connecting/reconnecting status and the snapshot time.

## 0.3.0-beta.11

- Uses the npm `latest` tag for default installation and App Store updates while retaining the BETA version and listing labels.

- Routes circuit current to known physical output owners instead of groups referencing those outputs, restoring Starlink current and correcting Port Fresh Water Pump and Meitaki Nav. AIS attribution.
- Preserves existing current mappings when output ownership is ambiguous and adds regression coverage across all six ZCF fixtures.

## 0.3.0-beta.10

- Adds opt-in circuit current trends with preset and custom chart periods, CSV storage, summaries and retention settings.
- Restricts GX trend storage to mounted SD cards or USB sticks, including custom folders and card removal checks.
- Preserves live circuit amps through webapp refreshes, including when trend recording is disabled.
- Documents Cerbo GX SD card write permissions and persistent boot setup.
- Includes canonical test fixtures, repairs stale integration tests and tests simulated GX low-space operation.

## 0.3.0-beta.9

- Marks the App Store listing as CZone (BETA).
- Pins the shared ZCF parser to npm version 0.1.0-beta.1 instead of GitHub main.
- Lists the plugin in both digital switching and NMEA 2000 categories.
- Requires explicit enablement after initial configuration.
- Includes the App Store icon and changelog in the npm package.
- Updates beta installation instructions and repository/support metadata.

Earlier changes are documented in README.md.
