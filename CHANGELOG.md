# Changelog

## 0.2.1

### Fixed

- The connection tests passed on Node 24 and failed on Node 20 and 22: the connection's timers do
  not keep a process alive, and in the tests nothing else did. The bridge itself is the same as
  0.2.0, which for that reason was never published to npm; its image was.

## 0.2.0

### Added

- Command results: every `set/<device>/<item>` is answered once on `result/<device>/<item>` with
  `{"ok": true, "ts": ...}` or `{"ok": false, "error": "...", "ts": ...}`, not retained. `ok: true`
  means the receiver reported what the command asked for: after the command line the query for
  the item is written, and the receiver gets 3 s to report it. Until now a command was logged as
  sent when its line was queued, a failed one left one warn line in the log, and nothing was on
  MQTT either way.
- A lint rule: a `catch` or `.catch()` takes the error and uses it.

### Changed

- `online` becomes `true` when the receiver says something on a new connection, not when the
  connection opens: whatever takes the connection and says nothing is not shown as a receiver.
- Two names in `--devices` that give the same topic are refused at start. The second receiver was
  skipped with a warn line and had no topics to show it.
- The info line of a command is written when the receiver has reported, with what it reported.

### Fixed

- A receiver that went away without closing its connection (the mains switch) stayed `online`
  with its last power, volume and input until the system gave up on the connection, many minutes
  later. A state query that brings no line is now noticed at the next one: within two poll
  intervals the receiver is offline and the connection is tried again.
- A command to a receiver in standby was logged as sent while the receiver did nothing with it.
  It now fails with what the receiver reports instead.
- Command lines that were waiting when the connection went were dropped after being logged as
  sent, and a line the socket refused was dropped with a warn line while the queue went on. Both
  now fail the command they belong to.
- `online` is set to `false` for every receiver when denon2mqtt stops.
- A volume outside `0` to `--volume-max` is still sent as the limit, and now said in the log.

## 0.1.0

### Added

- Receivers from `--devices`, each with a telnet connection that is kept open and reconnected;
  the receiver's own state events become items the moment they happen, a full query at connect
  and every `--poll-interval`.
- Status items per receiver: `online`, `address`, `power`, `main_power`, `volume`, `volume_max`,
  `muted`, `input`, `video_input`, `sound_mode`, and `zone2/power`, `zone2/volume`,
  `zone2/muted`, `zone2/input` (zone 3 alike with `--zones 3`).
- Commands: `set/<device>/power`, `main_power`, `volume` (a number, `up`, `down`), `muted`,
  `input`, `video_input`, `sound_mode`, the same per zone, and `raw` with `--raw-set`.
- Home Assistant discovery: one device per receiver with switches, a volume slider and selects
  for input and sound mode (the options from `--inputs` and `--sound-modes`), per zone too.
- Docker image (`ghcr.io/handijk/denon2mqtt`), systemd installer (`--install`).
