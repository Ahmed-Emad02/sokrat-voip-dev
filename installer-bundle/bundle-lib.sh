#!/bin/bash
# Shared offline-bundle helpers for setup-issabel-asterisk.sh, install-sokrat.sh
# and the helper scripts they call. Source it; it defines functions only.
#
#   sokrat_resolve_offline        decide SOKRAT_OFFLINE once (auto-detects)
#   sokrat_extract_prereqs DIR    unpack the multi-part prerequisite archive
#   sokrat_rpm_sync [--only n,..] install bundled RPMs the host lacks
#   sokrat_pkg_install NAME...    bundle first; online only when allowed
#
# The bundle is the source of truth. Repositories are a fallback for a package
# the bundle does not carry, and every such fallback is announced as ONLINE so a
# gap in the bundle is visible in the install log instead of silently costing a
# download (or a long network timeout) on the next site.

SOKRAT_BUNDLE_LIB="${SOKRAT_BUNDLE_LIB:-$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/bundle-lib.sh}"
SOKRAT_BUNDLE_DIR="${SOKRAT_BUNDLE_DIR:-$(dirname "$SOKRAT_BUNDLE_LIB")}"
export SOKRAT_BUNDLE_LIB SOKRAT_BUNDLE_DIR

# auto (default): probe once; no answer within a few seconds means offline, so
# no later step waits out its own DNS/TCP timeout. 1/0 force either mode.
sokrat_resolve_offline() {
    case "${SOKRAT_OFFLINE:-auto}" in
        1|true|yes|on) SOKRAT_OFFLINE=1 ;;
        0|false|no|off) SOKRAT_OFFLINE=0 ;;
        auto|'')
            if curl -sS -o /dev/null --connect-timeout 3 --max-time 6 \
                "${SOKRAT_ONLINE_PROBE_URL:-https://github.com}" >/dev/null 2>&1; then
                SOKRAT_OFFLINE=0
            else
                SOKRAT_OFFLINE=1
                echo "  No internet access detected - installing from the offline bundle only."
            fi
            ;;
        *) echo "Invalid SOKRAT_OFFLINE: $SOKRAT_OFFLINE" >&2; return 2 ;;
    esac
    export SOKRAT_OFFLINE
}

# Directories holding bundled RPMs, in priority order.
sokrat_rpm_dirs() {
    local dir
    for dir in "$SOKRAT_BUNDLE_DIR/all-rpms" "$SOKRAT_BUNDLE_DIR/rpms" "$SOKRAT_BUNDLE_DIR/extra-rpms" \
               /opt/sokrat-voip/installer-bundle/all-rpms /opt/sokrat-voip/installer-bundle/extra-rpms; do
        [ -d "$dir" ] && printf '%s\n' "$dir"
    done | awk '!seen[$0]++'
}

# Unpack sokrat-prereqs.tar[.gz].part-* into DIR once. Plain tar parts are
# preferred when present (no decompression); gzip parts use pigz if available.
sokrat_extract_prereqs() {
    local dir="${1:-$SOKRAT_BUNDLE_DIR}"
    [ -d "$dir/all-rpms" ] && return 0
    local -a parts
    if compgen -G "$dir/sokrat-prereqs.tar.part-*" >/dev/null; then
        parts=("$dir"/sokrat-prereqs.tar.part-*)
        echo "  Unpacking offline prerequisite archive..."
        cat "${parts[@]}" | tar -x -C "$dir/" --exclude="binaries/chan_dongle.so"
    elif compgen -G "$dir/sokrat-prereqs.tar.gz.part-*" >/dev/null; then
        parts=("$dir"/sokrat-prereqs.tar.gz.part-*)
        echo "  Unpacking offline prerequisite archive..."
        if command -v pigz >/dev/null 2>&1; then
            cat "${parts[@]}" | pigz -dc | tar -x -C "$dir/" --exclude="binaries/chan_dongle.so"
        else
            cat "${parts[@]}" | tar -xz -C "$dir/" --exclude="binaries/chan_dongle.so"
        fi
    else
        return 0
    fi
    if [ ! -f "$dir/binaries/chan_dongle.so" ]; then
        git -C "$dir" checkout -- binaries/chan_dongle.so 2>/dev/null \
            || git -C "$dir/.." checkout -- installer-bundle/binaries/chan_dongle.so 2>/dev/null || true
    fi
}

_sokrat_python() {
    if [ -x /usr/libexec/platform-python ]; then echo /usr/libexec/platform-python
    else command -v python3 2>/dev/null || true; fi
}

# Install every bundled RPM that is missing or older on this host, in one rpm
# transaction. Already-current packages are skipped (no reinstall, never a
# downgrade). If the batch fails, packages are retried one by one so a single
# bad package cannot block the rest; failures are reported, not fatal.
sokrat_rpm_sync() {
    local -a only=() dirs=()
    if [ "${1:-}" = "--only" ]; then only=(--only "$2"); shift 2; fi
    mapfile -t dirs < <(sokrat_rpm_dirs)
    [ "${#dirs[@]}" -gt 0 ] || return 0
    local py; py=$(_sokrat_python)
    if [ -z "$py" ]; then
        echo "  WARNING: no python to compare package versions; installing the whole bundle" >&2
        rpm -Uvh --replacepkgs --nodeps --nosignature --nodigest \
            --excludepath=/usr/share/doc --excludepath=/usr/share/man "${dirs[0]}"/*.rpm || true
        return 0
    fi
    local -a todo=()
    mapfile -t todo < <("$py" "$SOKRAT_BUNDLE_DIR/rpm-sync.py" "${only[@]}" "${dirs[@]}")
    [ "${#todo[@]}" -gt 0 ] || return 0
    echo "  Installing ${#todo[@]} bundled package(s)..."
    if rpm -Uh --nodeps --nosignature --nodigest \
        --excludepath=/usr/share/doc --excludepath=/usr/share/man "${todo[@]}"; then
        return 0
    fi
    echo "  Batch install reported errors; retrying packages individually..." >&2
    local pkg failed=0
    for pkg in "${todo[@]}"; do
        rpm -q "$(rpm -qp --qf '%{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}' "$pkg" 2>/dev/null)" >/dev/null 2>&1 && continue
        if ! rpm -Uh --nodeps --nosignature --nodigest --replacefiles \
            --excludepath=/usr/share/doc --excludepath=/usr/share/man "$pkg" >/dev/null 2>&1; then
            echo "  WARNING: could not install $(basename "$pkg")" >&2
            failed=$((failed + 1))
        fi
    done
    [ "$failed" -eq 0 ] || echo "  WARNING: $failed bundled package(s) failed to install" >&2
    return 0
}

# Make sure the named packages are installed: from the bundle first, and from
# the configured repositories only when online and only for what is still
# missing. Returns non-zero if anything is still missing.
sokrat_pkg_install() {
    local -a missing=() still=()
    local name
    for name in "$@"; do rpm -q "$name" >/dev/null 2>&1 || missing+=("$name"); done
    [ "${#missing[@]}" -gt 0 ] || return 0
    sokrat_rpm_sync --only "$(IFS=,; echo "${missing[*]}")"
    for name in "${missing[@]}"; do rpm -q "$name" >/dev/null 2>&1 || still+=("$name"); done
    [ "${#still[@]}" -gt 0 ] || return 0
    if [ "${SOKRAT_OFFLINE:-0}" = "1" ]; then
        echo "  WARNING: not in the offline bundle: ${still[*]}" >&2
        return 1
    fi
    echo "  ONLINE: installing ${still[*]} from repositories (not in the offline bundle)"
    local mgr; mgr=$(command -v dnf || command -v yum || true)
    [ -n "$mgr" ] || return 1
    "$mgr" -y -q --setopt=timeout=15 --setopt=retries=1 --setopt=skip_if_unavailable=True \
        install "${still[@]}" >/dev/null 2>&1 || true
    for name in "${still[@]}"; do rpm -q "$name" >/dev/null 2>&1 || return 1; done
}
