# Dongle lifecycle contract

Normal operation: modem-confirmed call release -> dispose of that call's resources
-> `Free`, retaining the current AT/serial session. No post-call restart, reset,
USB rebind, configuration rewrite or module reload is required.

## Manual recovery default

`/etc/sokrat/dongle-lifecycle-policy.json` is shared by the Node watchdog,
auto-adoption scheduler, Laya watcher/scheduled maintenance, and system watchdog.
Absent, unreadable or invalid policy means manual/observation-only mode.

```json
{"version":1,"mode":"manual","autonomousRecovery":false,"maxRecoveryAttempts":3,"backoffBaseMs":60000,"backoffMaxMs":1800000,"recoveryPauseMs":1800000}
```

Monitoring, CLCC/status reads, incoming/outgoing call control and physical device
presence discovery remain enabled. Authenticated explicit operator maintenance
and previously requested **operator-origin** deferred maintenance remain available.
Automatic-origin pending rollbacks retain their provenance and cannot stop, write
configuration or reload after policy revocation; their expected snapshot is taken
before deferral so later operator edits are protected. Manual mode also
disables automatic modem adoption/config synchronization; use explicit provisioning.
Policy revocation is checked again after asynchronous safety queries and when a
delayed adoption timer fires. Optional autonomous recovery requires both explicit
mode (`"autonomous"` or `"auto"`) and the JSON boolean `true`, not a string or
number. JS and Python share typed numeric limits and bounded attempts/backoff/stop
reporting. A stopped automatic ladder still permits explicit manual maintenance,
subject to normal idle/cooldown safety.

The driver still closes an actually failed serial session and performs configured
device discovery after true endpoint loss; this is distinct from restarting a
healthy modem at call release. Manual policy does not power-cycle hardware or
turn off Asterisk/systemd crash supervision. The existing local Laya IPC trust
boundary is unchanged.

## Driver protections (18-patch series)

- Skipped DTMF/COPS/CCWA timeouts use the same bounded distinctive CSQ response
  boundary as CLCC; a late terminal reply cannot acknowledge the successor.
- After an unlocked serial wait, the monitor rechecks the current command or
  recovery deadline under the device lock. An old wait cannot expire a fresh
  hangup.
- An expired outbound dial blocks new calls and freezes the queue. One `CSQ`
  probe (valid payload plus `OK`) establishes a response boundary; one fresh
  read-only `CLCC` then checks the radio (five seconds per probe). An empty
  snapshot with `OK` retires the failed call and discards its queued hangup and
  setup work without redialing. A nonempty, ambiguous or missing result closes
  the session without a blind CHUP; the next initialization reconciles calls
  read-only. Malformed startup CLCC is retried and never grants readiness.
- Huawei `^SIMST:255` takes the line out of new calls and SMS without resetting
  the modem. On an initialized, idle line the driver makes up to three read-only
  checks: PIN ready, the same IMSI, and fresh home or roaming registration.
  A different SIM requires operator reinitialization. A timed-out check keeps its
  queue position until the terminal response arrives; without that response the
  line stays unavailable for operator inspection rather than guessing readiness.
- For incident capture, Asterisk `core set debug 2` exposes selected AT command
  and result names, byte counts, deadlines and recovery phases. Recovery outcomes
  and teardown context are logged at notice/warning levels. The new traces do not
  dump dial strings, SMS content or raw serial frames.
- Unsent DTMF is cancelled at call destruction and validated against the original
  ACTIVE owner and radio index at dispatch. In-flight work keeps its boundary.
- AT command writes use POLLOUT and a monotonic total deadline, checked even during
  repeated EINTR or partial progress. Temporary zero-progress writes keep queue
  ownership within a bound. Partial/fatal writes poison the session: no successor
  command is sent before monitor teardown. No partial call/SMS command is replayed.
  A dirty SMS prompt survives task removal so teardown can send bounded ESC; CHUP
  is skipped on a poisoned stream even if ESC succeeds. Shared media/pipe writes
  never wait on POLLOUT (at most ten immediate write attempts). AT writes still
  have a one-second total budget under the device lock: bounded, not wait-free.
- An unsent queue head cannot consume OK/ERROR/BUSY/NO CARRIER/SMS-prompt replies;
  zero-progress back-pressure is not proof that a hangup reached the modem.
- Orphan/mismatched SMS completions are ignored; each written PDU accepts at most
  one completion, without dereferencing absent tasks or consuming unrelated work.
- Startup has no unconditional CHUP. A read-only CLCC reconciles calls before
  publishing readiness. Incoming calls are handled without blanket termination;
  inherited active/outgoing/held calls retain exact-index detached tracking until
  reported release or explicit maintenance. Failed reconciliation does not falsely
  advertise availability. CSQ ERROR does not discard the following CLCC. Failed
  startup CLCC is retried read-only up to **three transmitted attempts**, with a
  distinctive CSQ barrier before timeout retries. Exhaustion logs an operator
  inspection requirement and remains connected/not-ready, without restarting.
  Unknown post-init CONN also allows exact-index read-only reconciliation, without
  duplicating an unindexed outbound call. DDSETEX ACK is not init completion.
- Shutdown closes the discovery-wake gate and joins without holding the lock
  needed by monitor cleanup. A condition variable and persistent wake generation
  prevent a stop/restate notification being lost before the discovery wait.
  Thread lifetime is preserved with a complete join.

## Call lock order (`chan_dongle-call-lock-order.patch`)

- Asterisk calls a driver's hangup, answer, DTMF and call callbacks with the
  channel locked; the monitor queues frames (`ast_queue_hangup/control`) while
  holding the device lock. Those callbacks therefore never block on the device
  lock: they back off the channel lock (`CHANNEL_DEADLOCK_AVOIDANCE`) like
  read/write, and re-check the call is still theirs before touching it.
- Music on hold only keeps the 20ms timer running; frames are written by the
  timer tick under the device lock.
- The post-hangup settle wait in `channel_call` runs without the device lock.
- Every connect sends ESC CR on the non-blocking data port before the monitor
  drains input, so a modem left in SMS text mode by a previous Asterisk process
  answers `AT` again instead of looking frozen.
- An incoming call whose dialplan cannot start is released on the radio when it
  is the only call; otherwise the network releases it.

## Event tolerance (`chan_dongle-event-tolerance.patch`)

- A response handler returning -1 ends the session, and teardown's `AT+CHUP`
  ends every call on the port. A garbled `^ORIG`/`^CONN` line or an SMS
  notification that cannot be queued is not a session failure: it is logged,
  calls are reconciled through CLCC, and the SMS stays in modem storage.
- The CLCC dead-call pass is unreachable, as upstream (the parse loop exits by
  `return`; an empty list is a bare `OK`). It must not simply be enabled: it
  would release an outgoing call still in INIT on the CLCC sent right after
  `ATD`. Production logs (350 `^CEND`, all matched to a release) show no stale
  calls needing it.
- `channel_fixup` still blocks on the device lock: masquerade holds both
  channel locks and cannot back off. Transfers/pickups of dongle channels are
  the remaining lock-order exposure.

## Reload keeps DTMF detectors (`chan_dongle-reload-dsp-reuse.patch`)

- `module reload chan_dongle.so` runs `pvt_reconfigure()` for every device.
  Upstream `pvt_dsp_setup()` then allocated a fresh DSP for each one and freed
  the old detector only when the dtmf mode changed, so every reload leaked one
  `ast_dsp` per device and reset DTMF detection on live calls.
- Adoption reloads now run while other dongles carry calls. An unchanged mode
  keeps the live detector; a changed mode always frees the old one first. The
  compiled regression (`reload_keeps_dsp`, ASan) covers reloads, a per-channel
  override returning to the configured mode, and `dtmf=off`.

## Verification and activation

Use the actual pinned source, complete `asterisk/chan_dongle-series`, shared build
helper, and compiled ASan/UBSan regressions. The mandatory bundle digest is in
`scripts/dongle-module.sh`. Replace installed ELF files atomically; activate code
with `dongle_module_restart_verified`, not a module reload. Check all radio call,
channel, SMS and AT queues before this one deployment restart.

The ordinary regression suite must not access the live CLI, network or DB. Laya
Python unit tests use `test/fixtures/laya-offline.js`: external processes, socket
connects, device/sysfs opens/ioctls and DB writes fail loudly unless explicitly
mocked. HTTP integration probes are skipped unless `SOKRAT_LIVE_TESTS=1`.
Previous “offline” runs before this guard were not truly isolated (an unmocked
ladder escalation issued actual dongle restarts); do not reuse those results as
no-mutation evidence.

Live cellular tests require explicit opt-in, must target only the operator's test
SIMs, and must not use resets/rebinds as a way to make a test pass. Verify answer,
release ownership, post-call queues, session/daemon continuity and synthetic media.
A ringing call or queued SMS alone does not prove completed delivery/audio.
No software-only test certifies immunity from all firmware, network, power or USB
faults.
