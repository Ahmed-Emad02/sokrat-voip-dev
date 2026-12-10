# Dongle configuration and recovery

## Configuration ownership

`/etc/asterisk/dongle.conf` owns the logical `dongleN` slots. An existing
configuration is preserved even when it contains no `dongle0` section.
Fresh installations create empty capacity slots, not guessed `/dev/ttyUSB*`
bindings. Root can add/remove empty slots through **GSM Dongles → Dongle
slots** or `/api/gsm-dongles/slots`.

Huawei devices can expose different numbers and roles of serial interfaces.
Use the model/interface inventory and `/dev/serial/by-path/...` bindings.
The physical USB port is stable while `/dev/ttyUSB*` enumeration numbers and
the fleet's colliding Huawei `by-id` names are not.

Modems are plug-and-play. Automatic adoption fills an empty or vacant slot
first and otherwise creates the lowest unused `dongleN` for the new modem,
so any number of sticks plugged together all come up. Creation stops at 64
automatic slots (`SOKRAT_DONGLE_MAX_AUTO_SLOTS`, 1-256); a modem beyond the
limit is reported blocked. The manual lifecycle policy still blocks automatic
writes. Serial probing must not open any interface of a modem already owned by
another process. Unknown models and unknown ownership fail closed.

A slot follows its modem (IMEI) and pinned USB ports, never the SIM. A SIM
swap needs no reconfiguration: chan_dongle reads the new SIM itself, while
rewriting `imsi=` would restart a modem that is already Free on the new SIM.
The live IMSI is logged; `imsi=` in a section records the SIM present when the
modem was adopted. A modem moved to another port is re-pinned by the repair
step, and a modem reseated into its own port is started by the hotplug kick.

**Add** offers empty reservations first and fills them without replacing the
slot's other settings. Discovered modems use an exact USB topology and a
verified AT data port. If the roles cannot be resolved, manual Add requires
both ports; it never combines a manual port with an inferred port. A failed
activation restores the reservation.

The former `scripts/dongle-autoconfig.py` package and its reconciliation timer
are retired. Do not install or invoke them.

## Automatic reconciliation

The Node application schedules reconciliation after startup and USB-link
changes. Settings are in
`/etc/sokrat/dongle-auto-adopt.json`. USB events use trailing debounce and an
enumeration-readiness check rather than a periodic port-probing loop. A pass
requested while another one is running reruns on the next quiet-window tick
instead of waiting for the 15 s retry cap, so a modem that enumerates late is
not serialized behind the boot of the earlier batch.

One adoption pass probes every unconfigured modem on the bus, and the serial
probe visits every tty of each modem at two bauds. Its timeout therefore grows
with the number of `/dev/serial/by-path` links (30 s floor, 180 s cap, 15 s
headroom plus 5 s per link) instead of staying at a fixed 30 s that only fits
one or two sticks; `SOKRAT_DONGLE_PROBE_TIMEOUT_MS` overrides it. A scan that
still times out defers the pass and is retried instead of silently ending
adoption.

Configuration writes preserve unrelated sections and metadata. An adoption
reload only requires the slots it changes to be idle: the patched driver's
`module reload` restarts only a pvt whose own section changed (gracefully,
once that pvt is idle), starts new pvts at once and leaves unchanged pvts
running, so calls or booting modems on other dongles no longer hold back new
modems. Other slots must still report their intent, and a slot stopped at
runtime is never restarted by the reload. Restart, USB rebind and rollback keep
the fleet-wide rule: active or unknown call/SMS state on any slot postpones
them.

A pass that is waiting up to 90 s for freshly activated modems to report Free
stops waiting when more modems are plugged meanwhile. Its slots keep their
settle deadline and later passes verify them: a slot that comes up is kept, one
still down after the deadline is rolled back. The new batch is therefore not
queued behind the boot of the previous one. Deferred work retries
without requiring another USB event. A reload that is merely deferred (active
call, queued AT task, pending rollback) keeps the sections that were already
written; the next pass activates them, so a modem that is still booting is not
rolled back and its slot does not enter the rollback backoff. Only a completed
reload can reject an assignment. Failed changes are rolled back per slot;
if the expected modem comes up on the assigned ports before a deferred rollback
starts, the working assignment is kept. Rollback never unloads the entire
dongle module.
An orphaned runtime entry can remain stopped until the next natural Asterisk
restart rather than resetting every modem to clear a cosmetic entry.

An intentional `initstate=stop`, removal, or empty unassigned slot is not a
recovery failure. Recovery must not resurrect it.

For eligible unhealthy slots, the app recovery watchdog can request a targeted
restart after 90 seconds and a USB detach/rebind after a further 120 seconds.
Persistent failure is flagged for attention. USB deauthorization, rebind and
reset are **not guaranteed physical power cycles**; recovery cannot repair an
unresponsive baseband by software on every hub.

## Driver safety

- Configuration reload applies the requested restart policy before checking
  eligibility. Repeating an unchanged reload does not cancel a pending change.
- Graceful changes wait for modem call tracking and all accepted SMS parts,
  not just Asterisk's active-channel count.
- Local hangup preserves modem call tracking until modem acknowledgement.
  BUSY/NO CARRIER uses the original dial's context even when another AT task
  is queued.
- A CLCC `ERROR` is nonfatal. A lost CLCC response holds the queue behind a
  bounded, identifiable CSQ resynchronization probe. Late terminal responses
  cannot complete the next SMS command. Failed resynchronization disconnects
  rather than leaving an indefinitely busy ghost call.
- Inbox polling starts only after SMS initialization succeeds. Voice-only
  hardware rejects SMS submission explicitly.

## Deployment

`scripts/dongle-module.sh` builds from the pinned upstream commit and the
complete ordered `asterisk/chan_dongle-series`. Every listed patch is required;
missing or incompatible patches abort before replacing an installed driver.
Patch state is checked from the actual hunks, never a source-text marker.

The stripped release artifact is
`installer-bundle/binaries/chan_dongle.so`; its SHA-256 is pinned in the shared
helper. Regenerate the artifact and its pin together after C changes.

`module reload chan_dongle.so` reads configuration; it does **not** activate
new binary code. Binary replacement is atomic and activation uses a verified
graceful daemon restart. Verification checks the daemon generation and mapped
driver inode rather than accepting an old module's `Running` status. Asterisk
may re-exec with the same PID.

### Reading driver failures

`chan_dongle-forensic-logging.patch` makes the driver report the modem's own
words (in `/var/log/asterisk/full` and `messages`):

- Modems run with `AT+CMEE=1`, so a failed command logs its reason, e.g.
  `Getting IMSI number failed; modem replied '+CME ERROR: 10' (SIM not inserted)`.
- `AT trace (<reason>)` is followed by the last 24 AT lines (TX/RX, with age).
  It is written on a reply timeout, a fatal init failure, a `^SIMST` fault or a
  failed SIM verification; the same reason repeats at most every 10 minutes.
- `modem last spoke N ms ago` on timeout and teardown lines separates a
  crashed, silent modem (large N) from one that is talking but not answering.
- `SIM status changed A -> B: <meaning>` logs every `^SIMST` change; `255` means
  the modem cannot see the SIM at all.

SMS bodies and USSD replies are reduced to their tag in the trace.

Online install, offline install, upgrade and restore share these policies.
`sokrat-watchdog` is left disabled; Laya autonomous maintenance is not
automatically enabled. Upgrade/restore do not start a disabled daemon or erase
the SIM's SMS storage.

## Logs and incident bundles

Driver lifecycle, call transitions, restart decisions, configuration changes,
network registration and SMS/USSD events are recorded in
`/var/log/asterisk/full`. Persistent Asterisk settings are verbose 3/debug 2.
The logging setup preserves operator categories and avoids duplicate `full`
channels across Issabel regeneration.

Rotation retains 14 archives with a 250 MB size threshold and frequent checks.
This is a check-interval bound, not an instantaneous hard size limit; a burst
can exceed the threshold before the next check.

Collect a read-only snapshot:

```bash
sudo bash scripts/dongle-debug-bundle.sh
```

USB evidence includes the current topology, negotiated speeds, serial by-path
links, and runtime power settings. Collect it before replugging a suspect hub.

The collector creates a new private directory, bounds command execution time,
and records collection failures. Existing/custom output directories are not
reused. Bundles contain subscriber identities, phone numbers and potentially
message content; do not publish or attach them without reviewing/redacting.

## Verification

Run isolated regression tests without hardware:

```bash
node --test test/dongle-module-install.test.js test/dongle-graceful-restart.test.js test/live-cellular-opt-in.test.js
python3 -m unittest discover -s test -p 'test_probe_dongle_serial.py'
```

Read-only deployed-host checks are explicit:

```bash
SOKRAT_HOST_TESTS=1 node --test test/dongle-module-installed.test.js
```

Cellular scenarios place real calls and send SMS/USSD, potentially consuming
credit. They are excluded by default and require a maintenance window:

```bash
SOKRAT_LIVE_TESTS=1 node --test test/cross-dongle-call-scenarios.test.js
SOKRAT_LIVE_TESTS=1 bash scripts/test-cross-dongle-scenarios.sh
```
