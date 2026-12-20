# ZCF test fixtures

These six canonical boat configurations are copied byte-for-byte from
[mattsmitchell/signalk-czone-zcf](https://github.com/mattsmitchell/signalk-czone-zcf/tree/4991170ac20a3506bfcc1131b2c7dd025c4a983c/test/fixtures)
at commit `4991170ac20a3506bfcc1131b2c7dd025c4a983c`, matching the pinned parser dependency.

They are test inputs only and are excluded from the npm package by its `files` list.
Keeping them here makes `npm test` independent of fixture downloads and ensures
fixture-backed integration tests cannot silently skip. Update them intentionally
alongside the corresponding parser expectations.

Two more come from the test boats of the monitoring work, for the senders and
meters on their Inputs and Meters tabs:

- `Compass-Rose-03.10.26.zcf`: Compass Rose, 3 October 2026. Four third-party
  temperatures (Ruuvi tags bridged by the Cerbo), a third-party fuel tank and
  an atmospheric pressure sender, two DC and two AC meters.
- `TestBench-2026-10-01.zcf`: the CZone test bench, 1 October 2026. A Ruuvi
  tag and a Victron temperature sensor as third-party senders, a Victron shunt
  and a Meter Interface's DC and AC meters.

- `SugarShack-20261220-01.zcf`: unmodified December 20 Sugar Shack ZCF for the mixed-output SSB Operation 2 switch and custom category regression; retains all older fixtures.

- `The Pad 04.08.26.zcf`: unmodified August configuration (SHA-256 `e89d77600b54f07d0a339751c2ad4e34346a451fc05afb540a10c8f6c55a2431`); includes COI mixed and internal virtual signals and nine switch inputs. Used with November 15 captured status payloads.

- `SugarShack-20261221-03.zcf`: unmodified December 21 configuration (SHA-256 `efe23be727602c56a799a304ef750fe3a460aae0900e96d15bb3078466346e9d`); 112 circuits, final SSB Operation (ID 122), custom categories Virtual and Empty Category separated by an undefined slot. Seven Virtual members, three display-visible; four solar charger CHG circuits remain hidden.
