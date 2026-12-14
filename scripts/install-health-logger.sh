#!/bin/bash
# Install / upgrade the Sokrat Health Logger (observe-only hardware and crash log).
# Safe to run repeatedly. Usage: install-health-logger.sh [INSTALL_DIR]
set -u
INSTALL_DIR="${1:-/opt/sokrat-voip}"
UNIT_SRC="$INSTALL_DIR/scripts/systemd/sokrat-healthlog.service"
JOURNALD_SRC="$INSTALL_DIR/scripts/systemd/journald/sokrat-persistent.conf"

if [ ! -f "$UNIT_SRC" ]; then
    echo "  Warning: health logger unit missing; skipped"
    exit 0
fi

install -d -m 0750 /var/log/sokrat/health /var/lib/sokrat-health

# Persistent journal: crashes before a reboot stay readable.
if [ -f "$JOURNALD_SRC" ]; then
    install -d -m 0755 /etc/systemd/journald.conf.d
    if ! cmp -s "$JOURNALD_SRC" /etc/systemd/journald.conf.d/sokrat-persistent.conf; then
        install -m 0644 "$JOURNALD_SRC" /etc/systemd/journald.conf.d/sokrat-persistent.conf
        install -d -m 2755 -g systemd-journal /var/log/journal 2>/dev/null || install -d -m 2755 /var/log/journal
        systemd-tmpfiles --create --prefix /var/log/journal >/dev/null 2>&1 || true
        systemctl restart systemd-journald 2>/dev/null || true
        journalctl --flush >/dev/null 2>&1 || true
    fi
fi

install -m 0644 "$UNIT_SRC" /etc/systemd/system/sokrat-healthlog.service
systemctl daemon-reload
systemctl enable sokrat-healthlog.service >/dev/null 2>&1 || true
systemctl restart sokrat-healthlog.service 2>/dev/null || true
echo "  Sokrat health logger enabled (events in /var/log/sokrat/health)"
