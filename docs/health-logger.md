# Sokrat Health Logger

Observe-only service that records hardware faults and crashes on a Sokrat VoIP
server. It never restarts, repairs or reconfigures anything and sends no
notifications. Events are shown in **SysMon › Hardware & Crashes**, and a dot
on the SysMon sidebar link means there are unacknowledged warnings (amber) or
critical events (red).

- Service: `sokrat-healthlog.service` (`scripts/health-logger.js`)
- Events: `/var/log/sokrat/health/YYYY-MM-DD.jsonl`, one JSON object per line,
  kept 90 days (`SOKRAT_HEALTH_RETENTION_DAYS`). Survives reboots and does not
  depend on MariaDB.
- State: `/var/lib/sokrat-health/` (heartbeat, journal position, SMART
  baselines, acknowledgements, archived kernel crash records).
- The installer also makes the system journal persistent
  (`/etc/systemd/journald.conf.d/sokrat-persistent.conf`, max 1 GB), so the
  log of the boot before a crash can be read with `journalctl -b -1`.

## What it records

| Category | Detected | Source |
|---|---|---|
| disk | I/O errors, SATA link resets, NVMe timeouts, SMART failure, growing bad / pending sectors, NVMe media errors, wear, disk temperature | kernel log, `smartctl` every 6 h |
| filesystem | filesystem errors, remounted read-only, ≥95 % full, out of inodes | kernel log, mounts every 60 s |
| memory | ECC errors (EDAC), out-of-memory kills | kernel log |
| cpu / pcie | machine-check errors, PCIe AER errors | kernel log |
| kernel | oops / BUG / panic, CPU lockups, hung tasks, crash records saved before a reboot (pstore) | kernel log, `/sys/fs/pstore` |
| crash | segfaults, core dumps, services killed by a signal, Asterisk not answering its CLI (deadlock) | kernel log, systemd, systemd-coredump, Asterisk CLI |
| service | watched services exiting with an error, systemd giving up restarting, Asterisk restarts | systemd, Asterisk uptime |
| temperature | CPU / board sensors over their limits, thermal throttling | hwmon / thermal sysfs every 60 s, kernel log |
| power | every reboot: clean, or unexpected (power loss / hard reset / kernel crash) | heartbeat across boots |
| usb | dongle / hub disconnects, enumeration failures, over-current | kernel log |
| network | link down, NIC hangs | kernel log |
| database | MariaDB crashes, InnoDB corruption, crashed tables, disk full | `/var/log/mariadb/mariadb.log` |
| clock | clock jumps, time not synchronized | every 30 s / 10 min |

Repeats of the same fault within 10 minutes are merged into one
"repeated N times" entry. One-shot jobs (timers) exiting non-zero are not
logged; a crash by signal always is.

## Command line

```bash
systemctl status sokrat-healthlog
# today's events, readable
jq -r '"\(.ts/1000|todate) \(.severity) \(.category): \(.title)"' /var/log/sokrat/health/$(date +%F).jsonl
# critical events of the last week
cat /var/log/sokrat/health/*.jsonl | jq -c 'select(.severity=="critical")'
```

Install or refresh on an existing server: `bash /opt/sokrat-voip/scripts/install-health-logger.sh`.
