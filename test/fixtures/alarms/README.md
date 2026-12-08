# Recorded alarm regression fixtures

Source recordings: SugarShack-BilgeAlarm-20261208-01.CAN and SugarShack-PortTankLow-Ack-20261208-01.CAN (Yacht Devices YDVR v05). Original binary files are not committed.

One-time extraction used 16-byte little-endian records (uint32 timestamp, uint32 CAN identifier, 8 payload bytes). The first two records are skipped; only manufacturer signature 27 99, PGN 65295 and PGN 65308 module 22 variant 03 are retained. Relative milliseconds are inferred from the high 16 bits of timestamp minus the high 16 bits of the second record timestamp, modulo 65536. This interpretation is provisional and is not a general-purpose CANView converter. Preserve file order. Render timestamps against the Unix epoch (synthetic, not the actual capture date). Each line is ISO timestamp, R, eight-digit CAN ID, and eight hex bytes, accepted by lib/nmea2000.js.

Bilge: 31 frames, two float activation/clear cycles without manual acknowledgement. Tank: 19 frames, port already acknowledged on first observation, starboard acknowledgement request and response 7 ms apart, candidate missing panel request. Both include background traffic selected for relevance; not full bus captures. Unknown stateFlagSet is intentional: it does not distinguish clearance from acknowledgement by itself. Tests also assert observed float input changes without using them to generate alarms.

Replay is development-only, no hardware interface, no transmissions and no new dependencies. Other capture formats can be converted once to the same text representation; keep private unrelated traffic out of fixtures.
