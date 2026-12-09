#!/bin/bash
# Shared deployment policy. Hardware is assigned only by the application's
# model/udev discovery, never by an install-time ttyUSB numbering assumption.

_dongle_config_helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

dongle_config_install() {
    local template="$1" target="$2" count="$3"
    node - "$template" "$target" "$count" "$_dongle_config_helper_dir/../lib/dongle-provisioning.js" <<'NODE'
const fs = require('fs');
const path = require('path');
const [template, target, rawCount, writer] = process.argv.slice(2);
// Any existing config is operator-owned, even without a dongle0 section.
try {
    fs.lstatSync(target);
    console.log(`  Preserving existing ${target} unchanged`);
    process.exit(0);
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}
if (!/^(?:[0-9]|1[0-9]|2[0-5])$/.test(rawCount)) throw new Error('Dongle capacity must be between 0 and 25');
const { updateEmptySlots } = require(writer);
let skip = false;
const defaults = fs.readFileSync(template, 'utf8').split('\n').filter(line => {
    const section = line.trim().match(/^\[([^\]]+)\]/);
    if (section) skip = /^dongle[0-9]+$/i.test(section[1].trim());
    return !skip;
}).join('\n');
fs.mkdirSync(path.dirname(target), { recursive: true });
const stagingDir = fs.mkdtempSync(path.join(path.dirname(target), '.dongle-install-'));
const staged = path.join(stagingDir, 'dongle.conf');
try {
    fs.writeFileSync(staged, defaults, { mode: 0o644, flag: 'wx' });
    updateEmptySlots(staged, { add: Array.from({ length: Number(rawCount) }, (_, i) => `dongle${i}`) });
    // Publish without overwriting a config another writer created meanwhile.
    fs.linkSync(staged, target);
    console.log(`  Created ${rawCount} empty dongle slot(s); assign hardware through safe discovery in the application`);
} finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
}
NODE
}

# The safe upgrader restarts Asterisk immediately before adoption. The module
# is not necessarily loaded by the first CLI poll, so wait for it instead of
# treating that transient state as "no dongles". SOKRAT_DONGLE_ADOPT_READY_TIMEOUT
# and _POLL exist for installers/tests; defaults are 60 seconds and 2 seconds.
dongle_config_wait_for_chan_dongle() {
    local timeout="${1:-${SOKRAT_DONGLE_ADOPT_READY_TIMEOUT:-60}}"
    local poll="${SOKRAT_DONGLE_ADOPT_READY_POLL:-2}"
    case "$timeout" in ''|*[!0-9]*) timeout=60 ;; esac
    case "$poll" in ''|*[!0-9.]*|*.*.*) poll=2 ;; esac
    DONGLE_ADOPT_READY_WAITED="$timeout"
    local deadline=$((SECONDS + timeout))
    while :; do
        # "Not Running" is a module that loaded but declined: not ready.
        if asterisk -rx 'module show like chan_dongle' 2>/dev/null \
            | grep -E '^chan_dongle\.so[[:space:]]' | grep -v 'Not Running' \
            | grep -qE '[[:space:]]Running([[:space:]]|$)'; then
            return 0
        fi
        [ "$SECONDS" -ge "$deadline" ] && return 1
        sleep "$poll"
    done
}

# Nothing to adopt when no Huawei modem is on the USB bus or chan_dongle is not
# installed; skip at once instead of waiting out the readiness timeout.
dongle_config_modem_present() {
    local f
    for f in "${SOKRAT_SYSFS_USB:-/sys/bus/usb/devices}"/*/idVendor; do
        [ -r "$f" ] && grep -qix '12d1' "$f" && return 0
    done
    return 1
}

dongle_config_chan_dongle_installed() {
    local so
    for so in ${SOKRAT_CHAN_DONGLE_SO:-/usr/lib64/asterisk/modules/chan_dongle.so /usr/lib/asterisk/modules/chan_dongle.so}; do
        [ -f "$so" ] && return 0
    done
    return 1
}

# Operator-run install/upgrade step: write modems that are already plugged in
# into reserved empty slots. Never creates slots, never edits a configured
# section, and is skipped while any call is up. The running service keeps the
# manual lifecycle policy; this runs only because an operator ran the script.
# Set SOKRAT_DONGLE_ADOPT_ON_INSTALL=0 to skip it.
dongle_config_adopt_present() {
    local target="${1:-/etc/asterisk/dongle.conf}" out calls
    if [ "${SOKRAT_DONGLE_ADOPT_ON_INSTALL:-1}" = 0 ]; then
        echo "  Dongle adoption skipped (SOKRAT_DONGLE_ADOPT_ON_INSTALL=0)"
        return 0
    fi
    [ -f "$target" ] || return 0
    if ! dongle_config_modem_present; then
        echo "  Dongle adoption skipped: no GSM modem plugged in"
        return 0
    fi
    if ! dongle_config_chan_dongle_installed; then
        echo "  Dongle adoption skipped: chan_dongle is not installed; add modems from the dashboard"
        return 0
    fi
    if ! dongle_config_wait_for_chan_dongle; then
        echo "  Dongle adoption skipped: chan_dongle did not become ready within ${DONGLE_ADOPT_READY_WAITED}s; add modems from the dashboard"
        return 0
    fi
    calls=$(asterisk -rx 'core show channels count' 2>/dev/null | sed -n 's/^\([0-9][0-9]*\) active call.*/\1/p')
    if [ "${calls:-1}" != 0 ]; then
        echo "  Dongle adoption skipped: calls are active; add modems from the dashboard"
        return 0
    fi
    if ! out=$(node "$_dongle_config_helper_dir/dongle-adopt-present.js" --conf "$target" 2>&1); then
        echo "  WARNING: dongle adoption failed (config unchanged): $out" >&2
        return 0
    fi
    printf '%s\n' "$out" | sed -n 's/^\(ADOPTED\|SKIPPED\|RECLAIMED\) /  Dongle \1: /p'
    if printf '%s\n' "$out" | grep -q '^ADOPTED '; then
        asterisk -rx 'module reload chan_dongle.so' >/dev/null 2>&1 \
            && echo "  chan_dongle reloaded with the adopted modem(s)" \
            || echo "  WARNING: chan_dongle reload failed; run: asterisk -rx 'module reload chan_dongle.so'" >&2
    else
        echo "  No unconfigured modems to adopt"
    fi
}

dongle_deployment_disable_watchdog() {
    local state
    state=$(systemctl show --property=LoadState --value sokrat-watchdog.service) || return 1
    [ "$state" = not-found ] && return 0
    systemctl disable --now sokrat-watchdog.service
}

dongle_deployment_refresh_laya() {
    # Never turn a stopped or disabled maintenance agent into autonomous healing.
    systemctl is-enabled --quiet sokrat-laya.service >/dev/null 2>&1 || return 0
    systemctl is-active --quiet sokrat-laya.service >/dev/null 2>&1 || return 0
    systemctl restart sokrat-laya.service
}
