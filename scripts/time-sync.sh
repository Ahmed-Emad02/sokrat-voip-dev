#!/bin/bash
# Shared clock policy for install.sh, installer-bundle/install-sokrat.sh and
# scripts/safe-upgrade.sh.
#
# A Rocky install made with "timezone Africa/Cairo --nontp" (or with the RTC
# left in local time) boots with chronyd stopped, and systemd reads the UTC
# hardware clock as local time, stepping the system clock back by the zone
# offset on every boot. Call records, logs, TLS and SIM/SMS timestamps are
# then wrong. This makes NTP authoritative and keeps the RTC in UTC.

sokrat_time_sync_configure() {
    local rtc_local=0 synced=0

    if ! command -v chronyd >/dev/null 2>&1; then
        # Installers export SOKRAT_BUNDLE_LIB: take chrony from the offline
        # bundle and only reach a repository when that is allowed.
        if [ -f "${SOKRAT_BUNDLE_LIB:-}" ] && . "$SOKRAT_BUNDLE_LIB" && declare -F sokrat_pkg_install >/dev/null; then
            sokrat_pkg_install chrony || true
        elif [ "${SOKRAT_OFFLINE:-0}" != "1" ]; then
            dnf -y install chrony >/dev/null 2>&1 || yum -y install chrony >/dev/null 2>&1 || true
        fi
    fi
    if ! command -v chronyd >/dev/null 2>&1; then
        echo "  WARNING: chrony is not installed and could not be installed; system time is not synchronized" >&2
        return 0
    fi

    [ "$(timedatectl show -p LocalRTC --value 2>/dev/null)" = yes ] && rtc_local=1

    systemctl enable chronyd >/dev/null 2>&1 || true
    systemctl restart chronyd >/dev/null 2>&1 || systemctl start chronyd >/dev/null 2>&1 || true
    timedatectl set-ntp true >/dev/null 2>&1 || true

    # Up to ~40 s for a first sync; chrony steps a large offset itself
    # (makestep), and an explicit makestep covers configs without it.
    if chronyc waitsync 8 0 0 5 >/dev/null 2>&1; then
        chronyc -a makestep >/dev/null 2>&1 || true
        synced=1
    fi

    if [ "$rtc_local" = 1 ]; then
        # Without --adjust-system-clock the RTC is written from the system
        # clock, which is NTP-correct when synced. Unsynced, the current clock
        # is kept as-is but no longer shifts by the zone offset on each boot.
        if timedatectl set-local-rtc 0 >/dev/null 2>&1; then
            echo "  Hardware clock switched to UTC (was local time)"
        else
            echo "  WARNING: could not switch the hardware clock to UTC" >&2
        fi
    fi

    if [ "$synced" = 1 ]; then
        echo "  Time synchronized via NTP: $(date '+%Y-%m-%d %H:%M:%S %Z')"
    else
        echo "  WARNING: NTP is enabled but not yet synchronized (no reachable time server?)." >&2
        echo "           Current time: $(date '+%Y-%m-%d %H:%M:%S %Z'). Check 'chronyc sources'." >&2
    fi
    return 0
}
