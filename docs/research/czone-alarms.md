# Passive CZone alarm monitoring

## Scope and acceptance criteria

CZone is authoritative for alarm generation, severity, acknowledgement and clearance. This feature observes native traffic only; it must not send alarm commands or independently evaluate thresholds. No new runtime dependencies. Preserve Venus OS/Cerbo GX compatibility, existing circuit monitoring and control. Use existing ZCF model and circuit-name expansion/normalisation, not a parallel naming scheme. Publish under notifications.czone using resolved names, distinguishing conditions when necessary; retain raw identifiers internally. CSV event history should reuse applicable existing storage, retention and free-space protections; logging failures must not interrupt live monitoring. Defer UI placement/history views until detection is validated. Node-RED/boat-assistant and non-CZone alarms are separate workstreams.

## Reference implementations

- https://canboat.github.io/canboat/canboat
- https://github.com/negrusti/esp32-czone
- https://github.com/dirkwa/czone-spec

Review actual implementations and licences before reuse. Record independently validated protocol findings and submit separate upstream CANboat changes where appropriate. Avoid publishing full vessel configuration or unrelated capture traffic.

## SugarShack observations (2026-12-08)

The following are research notes from the reported display observations and CAN capture analysis, not a complete protocol specification. All payloads below are PGN 65295.

| Source | Payload | Observation |
|---|---|---|
| 3 | 27 99 16 11 09 00 01 FF | Critical, On - Stbd Gway Bilge Pump Float SW |
| 3 | 27 99 16 11 09 00 11 FF | Physical float clearance, no manual ack |
| 6 | 27 99 1A 15 09 00 03 FF | Standard, Low Level - Port Water Tank |
| 6 | 27 99 1A 15 09 00 13 FF | Observed after acknowledgement |
| 6 | 27 99 1A 16 09 00 04 FF | Warning - Stbd Water Tank |
| 42 | 27 99 1A 16 09 00 34 40 | Observed acknowledgement request |
| 6 | 27 99 1A 16 09 00 14 FF | Response 7 ms later |
| 42 | 27 99 00 80 02 40 34 01 | Candidate missing control panel acknowledgement; unresolved |

Bilge capture contains two raise/clear cycles, with repeated active messages. Tank acknowledgement capture contains a request/response pair; underlying tank condition persists. Do not infer physical clearance solely from bit 0x10: it occurs after both clearance and acknowledgement. Preserve ambiguity rather than invent a state. Low nibble values 1=Critical, 3=Standard, 4=Warning are supported by display observations; 0x20 correlates with acknowledgement request. Bytes 3/4 match ZCF module/input for observed input alarms (22/17 and 26/21,22); NMEA source addresses are distinct. Device names reported on display: COI 06 Stbd Engine Room and COI 05 STBD AFT Under Fridge. Other field meanings require verification. PGN 65308 correlated with float state; supporting status is not an independent alarm generator.

Investigate PGNs 65282, 65299, 130820 and 65308 alongside 65295; verify applicability against reference definitions and captures. Prefer passive observation of text exchanges.

## Implementation checklist

- [ ] Inspect current plugin receive pipeline, naming utilities and storage.
- [ ] Verify raw PGN availability and reference decoder semantics.
- [ ] Implement passive decoder and ZCF resolver with unknown fallback.
- [ ] Add lifecycle tracking, deduplication and notification publishing.
- [ ] Add dependency-free CSV history and storage-failure handling.
- [ ] Add isolated regression frames for both capture sequences and run full suite.
- [ ] Validate live on SugarShack and verify GX compatibility.
- [ ] Review appropriate web UI placement after detection works.
- [ ] Prepare separate CANboat contributions for verified new findings.

No runtime code is introduced by this initial research document.

## Additional native display history (reported 2026-12-08)

Historical display examples include input On, water/fuel Low Level, output Over Current and Blown Fuse, and integrated Mastervolt DC low voltage. One output can have multiple alarm conditions, so preserve alarm type in identity and do not assume every PGN 65295 device/channel pair denotes a signal input. The native display also exposes Critical, Important, Standard and Warning categories; the raw code for Important is not yet validated here. The selected historical bilge entry shows Enabled 11:16:25, ACK/D 11:16:47 and Disabled 11:17:21 as separate times. These are display observations, not correlated CAN frames; do not derive wire encodings or precise severity for the historical examples from icon colours.

Initial experimental integration is opt-in and exposes electrical.czone.alarms.lastObservation and GET /alarms/status for diagnostics. These are not definitive notifications; native lifecycle ambiguity remains. The final namespace is notifications.czone. CSV logging and UI are outstanding.

## ESP32 reference cross-check

Reviewed negrusti/esp32-czone src/czone_protocol.c, blob 79d2d2f5b0d7a45e1f7b9c1ddf0f2526a02211cc, especially lines 1077–1090 and 1102–1250. GPLv3 reference only; no implementation copied into this MIT project. Its synthetic critical alarm reports use 0x21 active and 0x31 inactive, so bit 0x20 alone is insufficient evidence of an ACK request. CANboat likewise marks its receive semantics unconfirmed. Our tracker now recognises the observed SugarShack request candidates using both state/extra flag bits and observed trailer values 0x40 or 0x01; these are heuristics, not general protocol definitions. Synthetic regression frames cover 0x21 and 0x31. Preserve ambiguity and do not publish definitive clearance based on these flags alone.

Remote text: ESP32 implementation uses 65299 requests and 130820 fast-packet responses for alarm types 29 and 38; payload starts with manufacturer header, device byte, little-endian 16-bit alarm ID, then null-terminated text. Future implementation should listen passively only. Reference source: https://github.com/negrusti/esp32-czone/blob/main/src/czone_protocol.c . Further native capture validation required before upstream CANboat proposal.

## Module family and terminology

The ESP32 reference emulates a Control 1 (module type 28 / 0x1C, eight outputs), as stated in czone_protocol.c around line 83; its alarm comments reference Raymarine Axiom. This does not establish the original hardware capture provenance. SugarShack native alarm observations are from COI (0x1F). Existing plugin input decoding already distinguishes COI, Signal Interface and Control X PLUS (0x36). Do not generalise ESP32 alarm flags across hardware families; use the loaded ZCF module type and retain unknown variants pending native evidence. The maintainer notes that CANboat's historical dipswitch field name was retained for compatibility and a correction note was added for CANboat 4.0; this is maintainer-reported, not independently verified here. Internally use module address, distinct from module type and NMEA source address. Continue decoding raw CAN independently of provisional CANboat field definitions.

## Experimental history and notification integration

Alarm monitoring is disabled by default. When enabled, CSV history is enabled unless explicitly disabled; monthly alarms-YYYY-MM.csv files sit in the existing trend storage root. Reuses storage locator, removable media requirement on GX and free-space reserves; no automatic deletion of alarm history yet. If unavailable or low on space the event is not persisted; observation publishing continues. Storage status is exposed in /alarms/status. Module type and original payload/flags are retained. The separate alarmNotificationsExperimental option is disabled by default; it publishes resolved active observations under notifications.czone.<existing slug>. No definitive normal/clear notification is emitted for ambiguous state flags, so notifications may remain active after native clearance. Not an authoritative current alarm list and not yet suitable for automatic clearance announcements. Native severity retained in observation records; experimental Signal K mapping critical=alarm, standard=alert, warning=warn. Multiple conditions for one input and severity transitions require further validation. Plugin-level tests use the September SugarShack fixture and filtered bilge replay; actual GX/Compass Rose testing remains outstanding. No new dependencies or alarm-related transmissions.
