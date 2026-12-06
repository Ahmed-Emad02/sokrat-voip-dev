#!/bin/bash
# Bounded FRP recovery. frpc reconnects by itself once it has logged in, so a
# running frpc is never restarted. The watchdog only brings back an frpc that
# the operator left enabled but that is no longer running (for example after
# systemd's start limit stopped it), at most once every 90 seconds.
set -euo pipefail

CONF="${SOKRAT_FRPC_CONF:-/etc/frp/frpc.toml}"
STATE_DIR="${SOKRAT_FRPC_WATCHDOG_STATE:-/run/sokrat-frpc-watchdog}"
SYSTEMCTL="${SOKRAT_SYSTEMCTL:-systemctl}"
[ -r "$CONF" ] || exit 0

server=$(awk -F= '/^[[:space:]]*serverAddr[[:space:]]*=/{gsub(/[[:space:]"]/,"",$2); print $2; exit}' "$CONF")
port=$(awk -F= '/^[[:space:]]*serverPort[[:space:]]*=/{gsub(/[[:space:]]/,"",$2); print $2; exit}' "$CONF")
[ -n "$server" ] || exit 0
port="${port:-7000}"
case "$server" in *[!A-Za-z0-9.:-]*) exit 0 ;; esac
case "$port" in *[!0-9]*) exit 0 ;; esac

# A disconnect from the dashboard disables frpc; never undo that.
[ "$("$SYSTEMCTL" is-enabled frpc.service 2>/dev/null || true)" = "enabled" ] || exit 0
if "$SYSTEMCTL" is-active --quiet frpc.service; then
    exit 0
fi

mkdir -p "$STATE_DIR"
chmod 0700 "$STATE_DIR"
RESTART_FILE="$STATE_DIR/last-restart"
now=$(date +%s)
last_restart=$(cat "$RESTART_FILE" 2>/dev/null || printf '0')
case "$last_restart" in *[!0-9]*) last_restart=0 ;; esac
if [ $((now - last_restart)) -lt 90 ]; then
    exit 0
fi

reachable="unreachable"
if timeout 8 bash -c "exec 3<>/dev/tcp/$server/$port" 2>/dev/null; then
    reachable="reachable"
fi

printf '%s\n' "$now" > "$RESTART_FILE"
"$SYSTEMCTL" reset-failed frpc.service 2>/dev/null || true
"$SYSTEMCTL" start frpc.service || true
logger -t sokrat-frpc-watchdog "frpc was enabled but not running (FRP server $server:$port $reachable); started it"
exit 0
