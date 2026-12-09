#!/bin/bash
# ==============================================================================
# Sokrat VoIP — Safe, Non-Destructive In-Place Upgrade Script
# Target: Issabel 5 / Asterisk 18 servers running existing sokrat-voip installations
# ==============================================================================
# This script:
#   1. Backs up Asterisk dialplans, dongle configurations, and PBX database schemas.
#   2. Pulls or syncs the latest stable sokrat-voip codebase.
#   3. Safely creates new database tables and missing columns (CREATE TABLE IF NOT
#      EXISTS) without modifying or overwriting existing PBX data or CDR history.
#   4. Rebuilds and applies latest Asterisk / chan_dongle stability patches
#      (Condition 32 crash fix, UAF prevention, and audio jitter buffer).
#   5. Sanitizes Asterisk dialplans: removes legacy automated dongle restart
#      triggers and fixes hangup handlers that cause transfer disconnects.
#   6. Drains/restarts Asterisk to activate its binary, then refreshes Sokrat daemons.
#   7. Verifies system and GSM modem operational status.
# ==============================================================================

set -euo pipefail

# Preserve legacy behavior for existing servers, but never re-enable providers
# on a VPN-free PBX selected with SOKRAT_TRANSPORT=openvpn-frp.
SOKRAT_TRANSPORT="${SOKRAT_TRANSPORT:-$(cat /etc/sokrat/pbx-transport 2>/dev/null || { [ -f /etc/sokrat/gateway-tunnel-v2.json ] && echo openvpn-frp || echo legacy; })}"
SOKRAT_INSTALL_VPN_CLIENTS="${SOKRAT_INSTALL_VPN_CLIENTS:-auto}"
case "$SOKRAT_INSTALL_VPN_CLIENTS" in
    auto|true|false) ;;
    *) echo "Invalid SOKRAT_INSTALL_VPN_CLIENTS: $SOKRAT_INSTALL_VPN_CLIENTS" >&2; exit 2 ;;
esac
case "$SOKRAT_TRANSPORT" in
    legacy|openvpn-frp) ;;
    *) echo "Invalid SOKRAT_TRANSPORT: $SOKRAT_TRANSPORT" >&2; exit 2 ;;
esac

INSTALL_DIR="/opt/sokrat-voip"
# Download the pinned frpc release into a private temporary directory and
# install it only when its SHA-256 matches the published frp checksum.
sokrat_install_frpc_online() {
    local work
    work=$(mktemp -d /tmp/sokrat-frpc.XXXXXX) || return 1
    if curl -fsSL --connect-timeout 5 --max-time 30 -o "$work/frp.tar.gz" "https://github.com/fatedier/frp/releases/download/v0.71.1/frp_0.71.1_linux_amd64.tar.gz" 2>/dev/null \
        && echo "1d9875210972a5d1a62b2dc4c48df45ab0af05d3ca1b5e494a014428259df803  $work/frp.tar.gz" | sha256sum -c --status - \
        && tar -xzf "$work/frp.tar.gz" -C "$work" \
        && install -m 0755 "$work/frp_0.71.1_linux_amd64/frpc" /usr/local/bin/frpc; then
        rm -rf "$work"
        return 0
    fi
    rm -rf "$work"
    echo "  Warning: online frpc download failed or did not match its checksum; not installed" >&2
    return 1
}
REPO_URL="https://github.com/sokrat-protech/sokrat-voip.git"
OLD_REPO_URL="https://github.com/Ahmed-Emad02/sokrat-voip-dev.git"
# The PBX repository (sokrat-protech/sokrat-voip) is private. A GitHub token
# from SOKRAT_GITHUB_TOKEN, or saved earlier in /etc/sokrat/github-token, is
# registered as a git credential helper for github.com so clone, fetch and
# upgrades authenticate without putting the token in any URL or .git/config.
sokrat_github_auth() {
    local token_file=/etc/sokrat/github-token
    if [[ -n "${SOKRAT_GITHUB_TOKEN:-}" ]]; then
        mkdir -p /etc/sokrat && chmod 700 /etc/sokrat
        ( umask 077; printf '%s\n' "$SOKRAT_GITHUB_TOKEN" > "$token_file" )
    fi
    [[ -s "$token_file" ]] || return 0
    git config --global credential.https://github.com.helper \
        '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$(cat /etc/sokrat/github-token)"; }; f'
}
sokrat_github_auth

PUSH_GATEWAY_DIR="${PUSH_GATEWAY_DIR:-/opt/sokrat-push-gateway}"
FCM_SOURCE="${FCM_CREDENTIALS_FILE:-$INSTALL_DIR/installer-bundle/secrets/firebase-service-account.json}"
[ -f "$FCM_SOURCE" ] || FCM_SOURCE=/etc/sokrat/firebase/service-account.json
SRC_CHAN_DONGLE="/usr/src/asterisk-chan-dongle"
MODULES_DIR="/usr/lib64/asterisk/modules"
BACKUP_TIMESTAMP=$(date +%Y%m%d_%H%M%S)

echo "========================================================"
echo " ⚡ Sokrat VoIP Safe In-Place Upgrader"
echo " Date: $(date)"
echo "========================================================"

if [ "$(id -u)" -ne 0 ]; then
    echo "ERROR: This script must be run as root." >&2
    exit 1
fi

# Refuse before changing configuration, databases or binaries if call safety
# cannot be established. Check again at activation to cover calls arriving later.
DONGLE_HELPER="$INSTALL_DIR/scripts/dongle-module.sh"
if [ ! -f "$DONGLE_HELPER" ] && [ -f "$(dirname "$0")/dongle-module.sh" ]; then
    DONGLE_HELPER="$(dirname "$0")/dongle-module.sh"
fi
if [ ! -f "$DONGLE_HELPER" ]; then
    echo "ERROR: Missing shared dongle module installer: $DONGLE_HELPER" >&2
    exit 1
fi
. "$DONGLE_HELPER"
DONGLE_CONFIG_HELPER="$INSTALL_DIR/scripts/dongle-config.sh"
if [ ! -f "$DONGLE_CONFIG_HELPER" ] && [ -f "$(dirname "$0")/dongle-config.sh" ]; then
    DONGLE_CONFIG_HELPER="$(dirname "$0")/dongle-config.sh"
fi
if [ ! -f "$DONGLE_CONFIG_HELPER" ]; then
    echo "ERROR: Missing shared dongle configuration helper: $DONGLE_CONFIG_HELPER" >&2
    exit 1
fi
. "$DONGLE_CONFIG_HELPER"
dongle_module_require_idle || exit 1
dongle_deployment_disable_watchdog

install -d -m 0755 /etc/sokrat /etc/sokrat/firebase
# Authoritative dongle lifecycle policy: manual/read-only by default. Never
# overwrite an operator's explicit opt-in (autonomous recovery is opt-in).
if [ ! -f /etc/sokrat/dongle-lifecycle-policy.json ]; then
    cat > /etc/sokrat/dongle-lifecycle-policy.json <<'SOKRAT_DONGLE_POLICY'
{
  "version": 1,
  "mode": "manual",
  "autonomousRecovery": false,
  "autoProvision": true,
  "maxRecoveryAttempts": 3,
  "backoffBaseMs": 60000,
  "backoffMaxMs": 1800000,
  "recoveryPauseMs": 1800000
}
SOKRAT_DONGLE_POLICY
    chmod 0644 /etc/sokrat/dongle-lifecycle-policy.json
fi
if [ -f "$FCM_SOURCE" ] && [ "$FCM_SOURCE" != /etc/sokrat/firebase/service-account.json ]; then
    install -m 0644 "$FCM_SOURCE" /etc/sokrat/firebase/service-account.json
fi
if [ -f /etc/sokrat/firebase/service-account.json ] && [ -f "$PUSH_GATEWAY_DIR/.env" ]; then
    grep -q '^FCM_ENABLED=' "$PUSH_GATEWAY_DIR/.env" && sed -i 's/^FCM_ENABLED=.*/FCM_ENABLED=true/' "$PUSH_GATEWAY_DIR/.env" || printf '%s\n' 'FCM_ENABLED=true' >> "$PUSH_GATEWAY_DIR/.env"
    grep -q '^GOOGLE_APPLICATION_CREDENTIALS=' "$PUSH_GATEWAY_DIR/.env" && sed -i 's|^GOOGLE_APPLICATION_CREDENTIALS=.*|GOOGLE_APPLICATION_CREDENTIALS=/etc/sokrat/firebase/service-account.json|' "$PUSH_GATEWAY_DIR/.env" || printf '%s\n' 'GOOGLE_APPLICATION_CREDENTIALS=/etc/sokrat/firebase/service-account.json' >> "$PUSH_GATEWAY_DIR/.env"
fi

# Federation's automated SSH bootstrap requires sshpass. Existing nodes that
# were installed before this dependency was added must receive it on upgrade.
if ! command -v sshpass >/dev/null 2>&1; then
    if command -v dnf >/dev/null 2>&1; then
        dnf install -y sshpass openssh-clients >/dev/null 2>&1 || true
    elif command -v yum >/dev/null 2>&1; then
        yum install -y sshpass openssh-clients >/dev/null 2>&1 || true
    fi
fi
if ! command -v sshpass >/dev/null 2>&1; then
    echo "  Warning: sshpass is unavailable; federation SSH bootstrap will need it installed manually."
fi

# This script updates the very repository it lives in. Bash reads a script
# incrementally, so without a re-exec the second half of the run would execute
# the OLD file (new migrations/patches silently skipped). Remember our identity
# and restart ourselves once if the pull replaced us.
SELF_PATH=$(readlink -f "$0" 2>/dev/null || echo "$0")
SELF_HASH_BEFORE=$(sha256sum "$SELF_PATH" 2>/dev/null | cut -d' ' -f1 || echo "")

# Preserve the selected feature/release branch instead of silently merging main
# into a reverse-TLS installation. Never overwrite an operator's working tree.
REPO_BRANCH=${SOKRAT_PBX_BRANCH:-$(git -C "$INSTALL_DIR" symbolic-ref --short HEAD 2>/dev/null || printf '%s' main)}
git check-ref-format --branch "$REPO_BRANCH" >/dev/null || { echo 'Invalid PBX release branch' >&2; exit 1; }
if [ -d "$INSTALL_DIR/.git" ] &&
   { ! git -C "$INSTALL_DIR" diff --quiet || ! git -C "$INSTALL_DIR" diff --cached --quiet; }; then
    echo 'Upgrade refused: preserve/review existing tracked PBX changes before upgrading.' >&2
    exit 1
fi

# Determine MySQL / MariaDB connection parameters safely
detect_mysql_auth() {
    local pwd
    pwd=$(grep mysqlrootpwd /etc/issabel.conf 2>/dev/null | cut -d= -f2- | xargs || true)
    if [ -z "$pwd" ]; then
        pwd=$(grep AMPDBPASS /etc/amportal.conf 2>/dev/null | cut -d= -f2- | xargs || true)
    fi

    if [ -n "$pwd" ] && mysql -u root -p"$pwd" -e "SELECT 1;" >/dev/null 2>&1; then
        echo "-u root -p$pwd"
    elif mysql -u root -padmin -e "SELECT 1;" >/dev/null 2>&1; then
        echo "-u root -padmin"
    elif mysql -e "SELECT 1;" >/dev/null 2>&1; then
        echo ""
    else
        echo "-u root"
    fi
}

MYSQL_AUTH_STR=$(detect_mysql_auth)
# Convert string to array safely
read -r -a MYSQL_AUTH <<< "$MYSQL_AUTH_STR"

# 1. Configuration & PBX Database Backups
echo "[1/7] Backing up Asterisk configurations and database schemas..."
mkdir -p "$INSTALL_DIR/backups"

# Reverse-TLS identity, approvals and media credentials must survive upgrades.
# These archives contain private keys: keep them root-only, outside Git.
GATEWAY_BACKUP="/var/backups/sokrat-voip/gateway-${BACKUP_TIMESTAMP}"
install -d -m 0700 "$GATEWAY_BACKUP"
for directory in /etc/sokrat /etc/frp; do
    if [ -d "$directory" ]; then
        (umask 077; tar -C / -czf "$GATEWAY_BACKUP/$(basename "$directory").tar.gz" "${directory#/}")
    fi
done

if [ -f /etc/asterisk/extensions_custom.conf ]; then
    cp -a /etc/asterisk/extensions_custom.conf "$INSTALL_DIR/backups/extensions_custom.conf.bak_${BACKUP_TIMESTAMP}"
    echo "  Backed up extensions_custom.conf"
fi
if [ -f /etc/asterisk/dongle.conf ]; then
    cp -a /etc/asterisk/dongle.conf "$INSTALL_DIR/backups/dongle.conf.bak_${BACKUP_TIMESTAMP}"
    echo "  Backed up dongle.conf"
fi
for mod_path in "$MODULES_DIR/chan_dongle.so" "/usr/lib/asterisk/modules/chan_dongle.so"; do
    if [ -f "$mod_path" ]; then
        cp -a "$mod_path" "$INSTALL_DIR/backups/chan_dongle.so.bak_${BACKUP_TIMESTAMP}"
        echo "  Backed up chan_dongle.so ($mod_path)"
        break
    fi
done

if command -v mysqldump &>/dev/null; then
    mysqldump "${MYSQL_AUTH[@]}" --single-transaction --routines --triggers asterisk > "$INSTALL_DIR/backups/asterisk_pbx.bak_${BACKUP_TIMESTAMP}.sql" 2>/dev/null || true
    mysqldump "${MYSQL_AUTH[@]}" --single-transaction asteriskcdrdb > "$INSTALL_DIR/backups/asterisk_cdr.bak_${BACKUP_TIMESTAMP}.sql" 2>/dev/null || true
    echo "  Created database snapshots in $INSTALL_DIR/backups/"
fi
echo "${BACKUP_TIMESTAMP}" > "$INSTALL_DIR/backups/.last_preupgrade_backup"

# 2. Update Repository Codebase
echo "[2/7] Updating Sokrat VoIP codebase..."
if [ ! -d "$INSTALL_DIR" ]; then
    echo "  Cloning repository into $INSTALL_DIR..."
    timeout 60 git clone --branch "$REPO_BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR" || { echo 'PBX clone failed; upgrade stopped' >&2; exit 1; }
elif [ -d "$INSTALL_DIR/.git" ]; then
    cd "$INSTALL_DIR"
    # The repository moved to sokrat-protech/sokrat-voip (private). Switch
    # origin only when this server can read the new repository, so a server
    # without a token keeps updating from the old one instead of silently
    # stopping.
    if [ "$(git remote get-url origin 2>/dev/null)" = "$OLD_REPO_URL" ]; then
        if timeout 30 git ls-remote --heads "$REPO_URL" "$REPO_BRANCH" >/dev/null 2>&1; then
            git remote set-url origin "$REPO_URL" && echo "  Repository origin moved to $REPO_URL"
        else
            echo "  WARNING: cannot read $REPO_URL (private). Set SOKRAT_GITHUB_TOKEN or /etc/sokrat/github-token to move this server; updating from the old repository for now." >&2
        fi
    fi
    echo "  Checking for remote repository updates..."
    # An air-gapped PBX (offline bundle install) has no upstream. Keep applying
    # the schema, driver and dialplan steps from the on-disk codebase instead of
    # aborting the whole upgrade, but say so loudly. A reachable remote that
    # refuses the fast-forward is still fatal, so nothing is silently discarded.
    CODE_UPDATED=1
    if timeout 60 git fetch origin "$REPO_BRANCH" >/dev/null 2>&1; then
        if [ "$(git symbolic-ref --short HEAD 2>/dev/null || echo '')" != "$REPO_BRANCH" ]; then
            if git show-ref --verify --quiet "refs/heads/$REPO_BRANCH"; then
                git checkout "$REPO_BRANCH" || { echo 'PBX branch checkout refused; upgrade stopped' >&2; exit 1; }
            else
                git checkout -b "$REPO_BRANCH" --track "origin/$REPO_BRANCH" || { echo 'PBX branch checkout refused; upgrade stopped' >&2; exit 1; }
            fi
        fi
        git merge --ff-only "origin/$REPO_BRANCH" || { echo 'PBX fast-forward refused; no working changes discarded' >&2; exit 1; }
    else
        CODE_UPDATED=0
        BRANCH_COUNT=$(git rev-list --count "origin/$REPO_BRANCH..HEAD" 2>/dev/null || echo 0)
        if [ "${BRANCH_COUNT:-0}" != "0" ]; then
            echo '  WARNING: remote is unreachable and this PBX has unpushed commits; continuing with the on-disk codebase.' >&2
        else
            echo '  WARNING: remote is unreachable (offline/air-gapped); continuing with the on-disk codebase.' >&2
        fi
        echo '  WARNING: code was NOT updated - schema, driver and dialplan steps still run.' >&2
    fi
    echo "  Codebase at commit: $(git rev-parse --short HEAD 2>/dev/null || echo 'current')"

    SELF_HASH_AFTER=$(sha256sum "$SELF_PATH" 2>/dev/null | cut -d' ' -f1 || echo "")
    if [ "${SOKRAT_UPGRADE_REEXEC:-0}" != "1" ] && [ -n "$SELF_HASH_BEFORE" ] && [ "$SELF_HASH_BEFORE" != "$SELF_HASH_AFTER" ]; then
        echo "  The upgrader itself was updated by this pull - restarting it so the new steps run."
        exec env SOKRAT_UPGRADE_REEXEC=1 bash "$SELF_PATH" "$@"
    fi
fi

# 3. Database Schema Migrations (Preserving PBX Data)
echo "[3/7] Provisioning new database tables and schema migrations..."
if [ -f "$INSTALL_DIR/backend/install_db.sql" ]; then
    # mysql aborts a batch at the first error, so one transient failure (lock
    # wait timeout while the PBX is writing, deadlock on an ALTER) would silently
    # skip every later migration. Every statement in the file is idempotent, so a
    # single retry is safe and fixes the common case.
    SOKRAT_SCHEMA_LOG=$(mktemp 2>/dev/null || echo /tmp/sokrat-schema.log)
    if mysql "${MYSQL_AUTH[@]}" asterisk < "$INSTALL_DIR/backend/install_db.sql" 2>"$SOKRAT_SCHEMA_LOG"; then
        echo "  Applied database schema definitions (CREATE TABLE IF NOT EXISTS)"
    else
        echo "  WARNING: install_db.sql reported an error; retrying once so a transient lock cannot skip later migrations"
        head -3 "$SOKRAT_SCHEMA_LOG" | sed 's/^/    /' >&2 || true
        if mysql "${MYSQL_AUTH[@]}" asterisk < "$INSTALL_DIR/backend/install_db.sql" 2>>"$SOKRAT_SCHEMA_LOG"; then
            echo "  Applied database schema definitions on retry"
        else
            echo "  WARNING: install_db.sql still failing after retry (details: $SOKRAT_SCHEMA_LOG)" >&2
        fi
    fi
    rm -f "$SOKRAT_SCHEMA_LOG" 2>/dev/null || true
fi

ensure_db_column() {
    local tbl="$1"
    local col="$2"
    local col_def="$3"
    local exists
    exists=$(mysql "${MYSQL_AUTH[@]}" asterisk -Nse \
        "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl' AND COLUMN_NAME = '$col'" 2>/dev/null || echo "1")
    if [ "$exists" = "0" ]; then
        mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`$tbl\` ADD \`$col\` $col_def" 2>/dev/null || true
        echo "  Added column $col to $tbl"
    fi
}

ensure_db_index() {
    local tbl="$1"
    local idx="$2"
    local idx_def="$3"
    local exists
    exists=$(mysql "${MYSQL_AUTH[@]}" asterisk -Nse \
        "SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl' AND INDEX_NAME = '$idx'" 2>/dev/null || echo "1")
    if [ "$exists" = "0" ]; then
        mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`$tbl\` ADD $idx_def" 2>/dev/null || true
    fi
}

ensure_db_column_width() {
    local tbl="$1"
    local col="$2"
    local col_def="$3"
    local min_len="$4"
    local current
    current=$(mysql "${MYSQL_AUTH[@]}" asterisk -Nse \
        "SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl' AND COLUMN_NAME = '$col'" 2>/dev/null || echo "")
    if [ -z "$current" ] || [ "$current" = "NULL" ]; then
        ensure_db_column "$tbl" "$col" "$col_def"
    elif [ "$current" -lt "$min_len" ] 2>/dev/null; then
        mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`$tbl\` MODIFY \`$col\` $col_def" 2>/dev/null || true
        echo "  Widened column $col on $tbl"
    fi
}

# Run idempotent schema migrations
ensure_db_column "dashboard_users" "group_id" "INT DEFAULT NULL"
ensure_db_column "dashboard_users" "tenant_id" "INT UNSIGNED DEFAULT NULL"
ensure_db_column "dashboard_users" "extension" "VARCHAR(512) DEFAULT NULL"
ensure_db_column_width "dashboard_users" "extension" "VARCHAR(512) DEFAULT NULL" 512
ensure_db_column "dashboard_users" "reset_token_expires" "DATETIME DEFAULT NULL"
ensure_db_index "dashboard_users" "idx_dash_users_extension" "KEY \`idx_dash_users_extension\` (\`extension\`)"
ensure_db_index "dashboard_users" "idx_dash_users_tenant" "KEY \`idx_dash_users_tenant\` (\`tenant_id\`)"
ensure_db_index "dashboard_users" "idx_unique_email" "UNIQUE KEY \`idx_unique_email\` (\`email\`)"
ensure_db_column "dashboard_user_extensions" "peer_id" "INT DEFAULT NULL"
ensure_db_index "dashboard_user_extensions" "idx_peer_id" "KEY \`idx_peer_id\` (\`peer_id\`)"
ensure_db_column "sokrat_federation_remote_extensions" "emp_group" "VARCHAR(100) DEFAULT NULL"
ensure_db_column "employee_groups" "name_ar" "VARCHAR(100) DEFAULT NULL"
ensure_db_column "employee_groups" "name_en" "VARCHAR(100) DEFAULT NULL"
ensure_db_column "sokrat_federation_settings" "local_node_uuid" "VARCHAR(36) DEFAULT NULL"
ensure_db_column "sokrat_federation_peers" "node_uuid" "VARCHAR(36) DEFAULT NULL"
ensure_db_column "sokrat_federation_peers" "api_version" "SMALLINT UNSIGNED NOT NULL DEFAULT 1"
ensure_db_column "sokrat_federation_peers" "node_version" "VARCHAR(50) DEFAULT NULL"
ensure_db_column "sokrat_federation_peers" "allow_report_read" "TINYINT(1) NOT NULL DEFAULT 1"
ensure_db_column "sokrat_federation_peers" "allow_contact_write" "TINYINT(1) NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_peers" "allow_dongle_control" "TINYINT(1) NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_peers" "allow_campaign_control" "TINYINT(1) NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_peers" "allow_config_write" "TINYINT(1) NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_node_status" "asterisk_version" "VARCHAR(64) DEFAULT NULL"
ensure_db_column "sokrat_federation_node_status" "uptime_sec" "BIGINT DEFAULT NULL"
ensure_db_column "sokrat_federation_node_status" "load1" "DECIMAL(6,2) DEFAULT NULL"
ensure_db_column "sokrat_federation_node_status" "disk_pct" "TINYINT DEFAULT NULL"
ensure_db_column "sokrat_federation_node_status" "extensions_total" "INT NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_node_status" "extensions_online" "INT NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_node_status" "dongles_total" "INT NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_node_status" "dongles_free" "INT NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_node_status" "active_calls" "INT NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_node_status" "calls_today" "INT NOT NULL DEFAULT 0"
ensure_db_column "sokrat_federation_remote_dongles" "state" "VARCHAR(32) DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "signal_pct" "TINYINT DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "operator_name" "VARCHAR(64) DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "imsi" "VARCHAR(32) DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "imei" "VARCHAR(32) DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "sim_number" "VARCHAR(32) DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "active_call" "VARCHAR(128) DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "last_seen_at" "DATETIME DEFAULT NULL"
ensure_db_column "sokrat_federation_remote_dongles" "updated_at" "TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"
mysql "${MYSQL_AUTH[@]}" asterisk -e "
ALTER TABLE \`sokrat_federation_node_status\`
  MODIFY COLUMN \`status\` ENUM('online','degraded','offline','error','unreachable') NOT NULL DEFAULT 'offline';" 2>/dev/null || true
# Federation Phase 0: every node needs a stable identity, and legacy peer rows
# pointed at the softphone vhost (:8443) which does not serve the federation API.
mysql "${MYSQL_AUTH[@]}" asterisk -e "
UPDATE \`sokrat_federation_settings\`
SET \`local_node_uuid\` = UUID()
WHERE \`id\` = 1 AND (\`local_node_uuid\` IS NULL OR \`local_node_uuid\` = '');
UPDATE \`sokrat_federation_peers\`
SET \`api_base_url\` = REPLACE(\`api_base_url\`, ':8443', '')
WHERE \`api_base_url\` LIKE '%:8443%';" 2>/dev/null || true

# Federation Phase 2: cached address book from every peer.
mysql "${MYSQL_AUTH[@]}" asterisk -e "
CREATE TABLE IF NOT EXISTS \`sokrat_federation_remote_contacts\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`peer_id\` INT NOT NULL,
  \`source_id\` VARCHAR(64) NOT NULL,
  \`name\` VARCHAR(150) DEFAULT NULL,
  \`last_name\` VARCHAR(150) DEFAULT NULL,
  \`telefono\` VARCHAR(50) NOT NULL,
  \`synced_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY \`idx_peer_source\` (\`peer_id\`, \`source_id\`),
  KEY \`idx_peer_id\` (\`peer_id\`),
  KEY \`idx_phone\` (\`telefono\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;" 2>/dev/null || true

ensure_db_column "gsm_dongles" "dynamic_enabled" "TINYINT(1) NOT NULL DEFAULT 0"
ensure_db_column "gsm_dongles" "mapping_override" "ENUM('auto','disabled') NOT NULL DEFAULT 'auto'"
ensure_db_column "employee_extras" "is_group_admin" "TINYINT(1) NOT NULL DEFAULT 0"
ensure_db_column "storage_settings" "auto_purge_days" "INT DEFAULT 90"
ensure_db_column "storage_settings" "gdrive_enabled" "TINYINT(1) DEFAULT 0"
ensure_db_column "storage_settings" "gdrive_folder_name" "VARCHAR(255) DEFAULT 'Sokrat-VoIP-Backups'"
ensure_db_column "storage_settings" "gdrive_credentials" "TEXT DEFAULT NULL"
ensure_db_column "storage_settings" "auto_backup_schedule" "VARCHAR(50) DEFAULT 'daily'"
ensure_db_column "storage_settings" "last_backup_at" "DATETIME DEFAULT NULL"
ensure_db_column "storage_settings" "last_backup_status" "VARCHAR(50) DEFAULT NULL"
ensure_db_column "storage_settings" "queue_provisioned" "TINYINT(1) DEFAULT 0"
ensure_db_index "mobile_devices" "uniq_platform_device" "UNIQUE KEY \`uniq_platform_device\` (\`platform\`, \`device_uuid\`)"
ensure_db_column "announcement" "tts_lang" "VARCHAR(10) NOT NULL DEFAULT 'en-US'"
ensure_db_column "announcement" "tts_text" "TEXT NOT NULL DEFAULT ('')"

# Record every call by default (idempotent): the dialplan's [sub-record-check]
# gate reads the recording mode from these tables, and an empty mode
# ("dontcare") means the call is silently never recorded.
RECQUEUES_TABLE=$(mysql "${MYSQL_AUTH[@]}" asterisk -Nse \
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='asterisk' AND TABLE_NAME='queues_config'" 2>/dev/null || echo "0")
if [ "$RECQUEUES_TABLE" != "0" ]; then
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_config\` SET \`monitor_type\`='bgrnd' WHERE \`monitor_type\` IS NULL OR \`monitor_type\`=''" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_config\` SET \`maxwait\`='' WHERE \`maxwait\`='0'" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_details\` SET \`data\`='' WHERE \`keyword\`='maxwait' AND \`data\`='0'" 2>/dev/null || true
    # The recording gate itself is Issabel's `monitor-format` key: without it
    # Issabel emits dontcare and the queue is silently never recorded.
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "INSERT INTO \`asterisk\`.\`queues_details\` (id, keyword, data, flags)
         SELECT q.extension, 'monitor-format', 'wav', 0 FROM \`asterisk\`.\`queues_config\` q
         WHERE q.extension NOT IN (SELECT d.id FROM \`asterisk\`.\`queues_details\` d WHERE d.keyword = 'monitor-format')" 2>/dev/null || true
    # Neutralize self-referential queue failover loops
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_config\` SET \`dest\`='app-blackhole,hangup,1' WHERE \`dest\`=CONCAT('ext-queues,', \`extension\`, ',1') OR \`dest\`=CONCAT('from-did-direct,', \`extension\`, ',1') OR \`dest\` IS NULL OR \`dest\`=''" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_config\` SET \`destcontinue\`='app-blackhole,hangup,1' WHERE \`destcontinue\`=CONCAT('ext-queues,', \`extension\`, ',1') OR \`destcontinue\`=CONCAT('from-did-direct,', \`extension\`, ',1')" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_details\` SET \`data\`='app-blackhole,hangup,1' WHERE \`keyword\`='goto' AND (\`data\`=CONCAT('ext-queues,', \`id\`, ',1') OR \`data\`=CONCAT('from-did-direct,', \`id\`, ',1'))" 2>/dev/null || true
    # Queue empty defaults: keep Issabel/Asterisk defaults so a call is never
    # rejected just because an agent's device state looks unavailable.
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_details\` SET \`data\`='no' WHERE \`keyword\`='leavewhenempty' AND \`data\`!='no'" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`queues_details\` SET \`data\`='yes' WHERE \`keyword\`='joinempty' AND \`data\`!='yes'" 2>/dev/null || true
    # Drop non-FreePBX keywords written by older dashboards (multi-line values
    # corrupted queues_additional.conf) and phantom "Local/0" members.
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "DELETE FROM \`asterisk\`.\`queues_details\` WHERE \`keyword\` IN ('dynmembers','goto','maxwait')" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "DELETE FROM \`asterisk\`.\`queues_details\` WHERE \`keyword\`='member' AND (\`data\` NOT REGEXP '^[A-Za-z]+/[0-9]+@' OR \`data\` REGEXP '^[A-Za-z]+/0+@')" 2>/dev/null || true
    echo "  Queues: call recording enabled by default (monitor-format=wav, maxwait normalized, failover loops neutralized)"
fi
mysql "${MYSQL_AUTH[@]}" asterisk -e \
    "UPDATE \`asterisk\`.\`ringgroups\` SET \`recording\`='always' WHERE \`recording\` IS NULL OR \`recording\`='' OR \`recording\`='dontcare'" 2>/dev/null || true
# Fill missing ring group destinations; preserve an explicit self-reference
# (operators use it to re-ring the same group after the first timeout).
mysql "${MYSQL_AUTH[@]}" asterisk -e \
    "UPDATE \`asterisk\`.\`ringgroups\` SET \`postdest\`='app-blackhole,hangup,1' WHERE \`postdest\` IS NULL OR \`postdest\`=''" 2>/dev/null || true
mysql "${MYSQL_AUTH[@]}" asterisk -e \
    "UPDATE \`asterisk\`.\`users\` SET \`recording\`='out=always|in=always' WHERE \`recording\` IS NULL OR \`recording\`='' OR \`recording\`='dontcare'" 2>/dev/null || true
echo "  Extensions and ring groups: call recording enabled by default"

# Indexes for the dashboard/CDR hot paths (idempotent)
mysql "${MYSQL_AUTH[@]}" -e "ALTER TABLE \`asteriskcdrdb\`.\`cdr\` ADD INDEX \`idx_calldate_disp\` (\`calldate\`, \`disposition\`)" 2>/dev/null || true
mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`asterisk\`.\`queues_details\` ADD INDEX \`idx_keyword\` (\`keyword\`)" 2>/dev/null || true
mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`asterisk\`.\`users\` ADD INDEX \`idx_voicemail\` (\`voicemail\`)" 2>/dev/null || true
echo "  Indexes: CDR/dashboard hot paths ensured"

if command -v asterisk >/dev/null 2>&1; then
    for ext in $(mysql "${MYSQL_AUTH[@]}" asterisk -Nse "SELECT extension FROM users" 2>/dev/null || true); do
        [ -n "$ext" ] || continue
        asterisk -rx "database put AMPUSER $ext/recording/in/external always" >/dev/null 2>&1 || true
        asterisk -rx "database put AMPUSER $ext/recording/out/external always" >/dev/null 2>&1 || true
        asterisk -rx "database put AMPUSER $ext/recording/in/internal always" >/dev/null 2>&1 || true
        asterisk -rx "database put AMPUSER $ext/recording/out/internal always" >/dev/null 2>&1 || true
    done
fi

# Inbound routes: call recording enabled by default ('force' in callrecording_module)
REC_CALLREC_TABLE=$(mysql "${MYSQL_AUTH[@]}" -sN -e \
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='asterisk' AND TABLE_NAME='callrecording_module'" 2>/dev/null || echo "0")
if [ "$REC_CALLREC_TABLE" != "0" ]; then
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "INSERT INTO \`asterisk\`.\`callrecording_module\` (\`display\`, \`extension\`, \`cidnum\`, \`callrecording\`)
         SELECT 'did', i.\`extension\`, COALESCE(i.\`cidnum\`, ''), 'force'
         FROM \`asterisk\`.\`incoming\` i
         LEFT JOIN \`asterisk\`.\`callrecording_module\` c
           ON c.\`display\` = 'did' AND c.\`extension\` = i.\`extension\` AND c.\`cidnum\` = COALESCE(i.\`cidnum\`, '')
         WHERE c.\`extension\` IS NULL" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asterisk -e \
        "UPDATE \`asterisk\`.\`callrecording_module\` SET \`callrecording\`='force'
         WHERE \`display\`='did' AND (\`callrecording\` IS NULL OR \`callrecording\`='' OR \`callrecording\`='dontcare')" 2>/dev/null || true
    echo "  Inbound routes: call recording enabled by default (callrecording=force)"
fi

# ---------------------------------------------------------------------------
# Hardware Dongle Stability & Power Optimization
# ---------------------------------------------------------------------------
# Prevent NetworkManager from managing cellular WWAN interfaces (CDC NCM)
mkdir -p /etc/NetworkManager/conf.d
cat > /etc/NetworkManager/conf.d/99-unmanaged-wwan.conf << 'EOF'
[keyfile]
unmanaged-devices=interface-name:ww*
EOF
nmcli general reload 2>/dev/null || systemctl reload NetworkManager 2>/dev/null || true

# chan_dongle needs write access to /var/lock for its tty lock files. The
# group change takes effect after the Asterisk restart later in this script.
if getent group lock >/dev/null 2>&1; then
    usermod -a -G lock,dialout asterisk 2>/dev/null || true
    chgrp lock /run/lock 2>/dev/null || true
    chmod 775 /run/lock 2>/dev/null || true
    if command -v setfacl >/dev/null 2>&1; then
        setfacl -m u:asterisk:rwx /run/lock 2>/dev/null || true
    fi
    mkdir -p /etc/tmpfiles.d
    cat > /etc/tmpfiles.d/sokrat-lock.conf << 'EOF_LOCK'
d /run/lock 0775 root lock -
L /var/lock - - - - ../run/lock
EOF_LOCK
    systemd-tmpfiles --create /etc/tmpfiles.d/sokrat-lock.conf 2>/dev/null || true
fi

# Existing dongle.conf (including port, SIM and baud settings) is operator-owned.
# Do not rewrite it while applying code/schema upgrades.

# Fix udev autosuspend rule to prevent permission denied on USB interfaces
if [ -f /etc/udev/rules.d/99-disable-usb-autosuspend.rules ]; then
    echo 'ACTION=="add", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{power/control}="on"' > /etc/udev/rules.d/99-disable-usb-autosuspend.rules
    udevadm control --reload-rules 2>/dev/null || true
    udevadm trigger 2>/dev/null || true
fi


# Decommission local whisper and migrate STT settings to Cloud AI
mysql "${MYSQL_AUTH[@]}" asterisk -e "
    UPDATE stt_settings
    SET engine='cloud_api', provider='elevenlabs', api_url='https://api.elevenlabs.io/v1/speech-to-text', model_name='scribe_v3'
    WHERE engine='local_whisper' OR provider='local';
" 2>/dev/null || true

# AI call evaluation / quality schema (idempotent)
mysql "${MYSQL_AUTH[@]}" asterisk -e "
CREATE TABLE IF NOT EXISTS \`asterisk\`.\`ai_evaluation_settings\` (
  \`id\` INT PRIMARY KEY DEFAULT 1,
  \`enabled\` TINYINT(1) DEFAULT 0,
  \`provider\` VARCHAR(32) DEFAULT 'openai',
  \`api_key_enc\` TEXT DEFAULT NULL,
  \`api_url\` VARCHAR(255) DEFAULT 'https://api.openai.com/v1',
  \`model\` VARCHAR(128) DEFAULT 'gpt-4o-mini',
  \`temperature\` DECIMAL(2,1) DEFAULT 0.0,
  \`max_tokens\` INT DEFAULT 4096,
  \`monthly_budget_usd\` DECIMAL(10,2) DEFAULT 0,
  \`require_evidence\` TINYINT(1) DEFAULT 1,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO \`asterisk\`.\`ai_evaluation_settings\` (\`id\`) VALUES (1);
CREATE TABLE IF NOT EXISTS \`asterisk\`.\`evaluation_profiles\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`name\` VARCHAR(120) NOT NULL,
  \`description\` TEXT DEFAULT NULL,
  \`scope_type\` ENUM('global','campaign','queue','did','agent','team') DEFAULT 'global',
  \`scope_id\` VARCHAR(64) DEFAULT NULL,
  \`direction\` ENUM('any','inbound','outbound','internal') DEFAULT 'any',
  \`language\` VARCHAR(16) DEFAULT 'ar',
  \`context_text\` MEDIUMTEXT DEFAULT NULL,
  \`instructions_text\` MEDIUMTEXT DEFAULT NULL,
  \`rubric_json\` LONGTEXT NOT NULL,
  \`thresholds_json\` TEXT DEFAULT NULL,
  \`sampling_percent\` TINYINT DEFAULT 100,
  \`min_duration_sec\` INT DEFAULT 30,
  \`temperature\` DECIMAL(2,1) DEFAULT 0.0,
  \`version\` INT NOT NULL DEFAULT 1,
  \`active\` TINYINT(1) NOT NULL DEFAULT 1,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY \`idx_eval_profile_active\` (\`active\`, \`scope_type\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS \`asteriskcdrdb\`.\`transcript_segments\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`transcription_type\` ENUM('call','voicemail') NOT NULL,
  \`transcription_id\` BIGINT NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  \`speaker\` VARCHAR(32) DEFAULT 'unknown',
  \`start_ms\` INT DEFAULT NULL,
  \`end_ms\` INT DEFAULT NULL,
  \`text\` TEXT NOT NULL,
  \`confidence\` DECIMAL(5,4) DEFAULT NULL,
  \`language\` VARCHAR(16) DEFAULT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY \`idx_segment_target\` (\`transcription_type\`, \`transcription_id\`, \`seq\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
CREATE TABLE IF NOT EXISTS \`asteriskcdrdb\`.\`evaluation_jobs\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`target_type\` ENUM('call','voicemail') NOT NULL DEFAULT 'call',
  \`target_id\` VARCHAR(128) NOT NULL,
  \`transcription_id\` BIGINT DEFAULT NULL,
  \`uniqueid\` VARCHAR(32) DEFAULT NULL,
  \`profile_id\` INT NOT NULL,
  \`profile_version\` INT NOT NULL DEFAULT 1,
  \`profile_snapshot_json\` LONGTEXT DEFAULT NULL,
  \`status\` ENUM('pending','processing','completed','failed','skipped') NOT NULL DEFAULT 'pending',
  \`attempt_count\` INT NOT NULL DEFAULT 0,
  \`error_message\` VARCHAR(500) DEFAULT NULL,
  \`provider\` VARCHAR(32) DEFAULT NULL,
  \`model\` VARCHAR(128) DEFAULT NULL,
  \`cost_usd\` DECIMAL(10,6) DEFAULT 0,
  \`processing_started_at\` DATETIME DEFAULT NULL,
  \`completed_at\` DATETIME DEFAULT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY \`uniq_eval_target\` (\`profile_id\`, \`target_type\`, \`target_id\`, \`profile_version\`),
  KEY \`idx_eval_status\` (\`status\`, \`id\`),
  KEY \`idx_eval_uniqueid\` (\`uniqueid\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
CREATE TABLE IF NOT EXISTS \`asteriskcdrdb\`.\`call_evaluations\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`job_id\` BIGINT NOT NULL,
  \`target_type\` ENUM('call','voicemail') NOT NULL DEFAULT 'call',
  \`target_id\` VARCHAR(128) NOT NULL,
  \`uniqueid\` VARCHAR(32) DEFAULT NULL,
  \`profile_id\` INT NOT NULL,
  \`profile_version\` INT NOT NULL DEFAULT 1,
  \`overall_score\` DECIMAL(5,2) DEFAULT NULL,
  \`pass\` TINYINT(1) DEFAULT NULL,
  \`critical_fail\` TINYINT(1) DEFAULT 0,
  \`summary\` LONGTEXT DEFAULT NULL,
  \`warnings_json\` LONGTEXT DEFAULT NULL,
  \`raw_response_json\` LONGTEXT DEFAULT NULL,
  \`provider\` VARCHAR(32) DEFAULT NULL,
  \`model\` VARCHAR(128) DEFAULT NULL,
  \`prompt_hash\` VARCHAR(64) DEFAULT NULL,
  \`human_score\` DECIMAL(5,2) DEFAULT NULL,
  \`human_notes\` TEXT DEFAULT NULL,
  \`reviewer_id\` INT DEFAULT NULL,
  \`reviewed_at\` DATETIME DEFAULT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY \`uniq_eval_job\` (\`job_id\`),
  KEY \`idx_eval_profile_time\` (\`profile_id\`, \`created_at\`),
  KEY \`idx_eval_uniqueid\` (\`uniqueid\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
CREATE TABLE IF NOT EXISTS \`asteriskcdrdb\`.\`evaluation_scores\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`evaluation_id\` BIGINT NOT NULL,
  \`criterion_key\` VARCHAR(64) NOT NULL,
  \`label\` VARCHAR(120) DEFAULT NULL,
  \`score\` DECIMAL(6,2) DEFAULT NULL,
  \`weight\` DECIMAL(6,2) DEFAULT NULL,
  \`weighted_score\` DECIMAL(7,2) DEFAULT NULL,
  \`critical\` TINYINT(1) DEFAULT 0,
  \`evidence_json\` LONGTEXT DEFAULT NULL,
  \`comment\` TEXT DEFAULT NULL,
  KEY \`idx_eval_score\` (\`evaluation_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
" 2>/dev/null || true

mysql "${MYSQL_AUTH[@]}" asteriskcdrdb -e "ALTER TABLE \`evaluation_jobs\` ADD \`profile_snapshot_json\` LONGTEXT DEFAULT NULL" 2>/dev/null || true

mysql "${MYSQL_AUTH[@]}" asterisk -e "
CREATE TABLE IF NOT EXISTS \`asterisk\`.\`ai_agents\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`name\` VARCHAR(120) NOT NULL,
  \`description\` TEXT DEFAULT NULL,
  \`direction\` ENUM('inbound','outbound','both') NOT NULL DEFAULT 'both',
  \`language\` VARCHAR(16) DEFAULT 'ar',
  \`voice\` VARCHAR(80) DEFAULT NULL,
  \`persona_prompt\` MEDIUMTEXT DEFAULT NULL,
  \`sip_endpoint\` VARCHAR(255) NOT NULL,
  \`transfer_target\` VARCHAR(128) DEFAULT NULL,
  \`fallback_target\` VARCHAR(128) DEFAULT NULL,
  \`max_concurrency\` INT NOT NULL DEFAULT 1,
  \`recording_disclosure\` TINYINT(1) NOT NULL DEFAULT 1,
  \`active\` TINYINT(1) NOT NULL DEFAULT 1,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS \`asteriskcdrdb\`.\`ai_sessions\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`uniqueid\` VARCHAR(64) DEFAULT NULL,
  \`attempt_uuid\` VARCHAR(64) DEFAULT NULL,
  \`linkedid\` VARCHAR(64) DEFAULT NULL,
  \`agent_id\` INT NOT NULL,
  \`direction\` ENUM('inbound','outbound') NOT NULL,
  \`campaign_id\` INT DEFAULT NULL,
  \`lead_id\` INT DEFAULT NULL,
  \`caller\` VARCHAR(80) DEFAULT NULL,
  \`status\` ENUM('started','answered','completed','failed','transferred') NOT NULL DEFAULT 'started',
  \`transfer_target\` VARCHAR(128) DEFAULT NULL,
  \`error_message\` VARCHAR(500) DEFAULT NULL,
  \`started_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
  \`ended_at\` DATETIME DEFAULT NULL,
  KEY \`idx_ai_session_agent\` (\`agent_id\`, \`started_at\`),
  KEY \`idx_ai_session_uniqueid\` (\`uniqueid\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
" 2>/dev/null || true

mysql "${MYSQL_AUTH[@]}" asteriskcdrdb -e "ALTER TABLE \`ai_sessions\` ADD \`attempt_uuid\` VARCHAR(64) DEFAULT NULL" 2>/dev/null || true
mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`dialer_campaigns\` ADD \`agent_kind\` ENUM('human','ai') NOT NULL DEFAULT 'human'" 2>/dev/null || true
mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`dialer_campaigns\` ADD \`ai_agent_id\` INT DEFAULT NULL" 2>/dev/null || true
mysql "${MYSQL_AUTH[@]}" asterisk -e "ALTER TABLE \`dialer_call_attempts\` ADD \`ai_agent_id\` INT DEFAULT NULL" 2>/dev/null || true

for col in segments_json provider language_detected confidence_avg cost_usd; do
    case "$col" in
        segments_json) def="LONGTEXT DEFAULT NULL" ;;
        provider) def="VARCHAR(32) DEFAULT NULL" ;;
        language_detected) def="VARCHAR(16) DEFAULT NULL" ;;
        confidence_avg) def="DECIMAL(5,4) DEFAULT NULL" ;;
        cost_usd) def="DECIMAL(10,6) DEFAULT 0" ;;
    esac
    mysql "${MYSQL_AUTH[@]}" asteriskcdrdb -e "ALTER TABLE \`cdr_transcriptions\` ADD \`$col\` $def" 2>/dev/null || true
    mysql "${MYSQL_AUTH[@]}" asteriskcdrdb -e "ALTER TABLE \`voicemail_transcriptions\` ADD \`$col\` $def" 2>/dev/null || true
done

# Seed new webhook settings keys (idempotent INSERT IGNORE)
mysql "${MYSQL_AUTH[@]}" asterisk -e "
INSERT IGNORE INTO dashboard_settings (setting_key, setting_value) VALUES
  ('webhook_incoming_call_enabled', 'false'),
  ('webhook_incoming_call_url', ''),
  ('webhook_incoming_call_secret', ''),
  ('laya_scheduled_restart_enabled', 'true'),
  ('laya_scheduled_restart_start', '03:00'),
  ('laya_scheduled_restart_end', '07:00'),
  ('laya_scheduled_restart_cooldown_sec', '25'),
  ('laya_scheduled_restart_last_run', ''),
  ('laya_baseband_hygiene_enabled', 'true'),
  ('laya_baseband_reboot_enabled', 'false'),
  ('laya_baseband_reboot_confirmed', 'false'),
  ('laya_baseband_recovery_timeout_sec', '60'),
  ('laya_cfun_restart_enabled', 'true'),
  ('laya_cfun_restart_threshold', '3'),
  ('laya_kill_switch_active', 'true');

" 2>/dev/null || true


# Camp-On (Callback When Free) callbacks table
mysql "${MYSQL_AUTH[@]}" asterisk -e "
CREATE TABLE IF NOT EXISTS \`sokrat_camp_on_callbacks\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`caller_ext\` VARCHAR(20) NOT NULL,
  \`target_ext\` VARCHAR(20) NOT NULL,
  \`status\` ENUM('pending', 'originating', 'connected', 'cancelled', 'expired', 'failed') NOT NULL DEFAULT 'pending',
  \`attempt_count\` INT NOT NULL DEFAULT 0,
  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`expires_at\` DATETIME NOT NULL,
  \`completed_at\` DATETIME DEFAULT NULL,
  INDEX \`idx_camp_pending\` (\`status\`, \`target_ext\`, \`caller_ext\`),
  INDEX \`idx_camp_expires\` (\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS \`extension_policies\` (
  \`extension\` VARCHAR(20) PRIMARY KEY,
  \`auto_answer\` ENUM('user_choice', 'force_on', 'force_off') NOT NULL DEFAULT 'user_choice',
  \`dnd\` ENUM('user_choice', 'force_on', 'force_off') NOT NULL DEFAULT 'user_choice',
  \`disable_outbound_ringing_cancel\` TINYINT(1) NOT NULL DEFAULT 0,
  \`show_dongle_number\` TINYINT(1) NOT NULL DEFAULT 0,
  \`show_recordings\` TINYINT(1) NOT NULL DEFAULT 0,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE \`extension_policies\` ADD COLUMN IF NOT EXISTS \`disable_outbound_ringing_cancel\` TINYINT(1) NOT NULL DEFAULT 0 AFTER \`dnd\`;
ALTER TABLE \`extension_policies\` ADD COLUMN IF NOT EXISTS \`show_dongle_number\` TINYINT(1) NOT NULL DEFAULT 0 AFTER \`disable_outbound_ringing_cancel\`;
ALTER TABLE \`extension_policies\` ADD COLUMN IF NOT EXISTS \`show_recordings\` TINYINT(1) NOT NULL DEFAULT 0 AFTER \`show_dongle_number\`;

CREATE TABLE IF NOT EXISTS \`sokrat_help_requests\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`extension\` VARCHAR(20) NOT NULL,
  \`admins\` VARCHAR(512) DEFAULT NULL,
  \`message\` VARCHAR(300) NOT NULL,
  \`call_peer\` VARCHAR(40) DEFAULT NULL,
  \`call_since\` BIGINT DEFAULT NULL,
  \`status\` ENUM('open','handled','dismissed','cancelled','expired') NOT NULL DEFAULT 'open',
  \`handled_by\` VARCHAR(20) DEFAULT NULL,
  \`handled_action\` VARCHAR(16) DEFAULT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`closed_at\` TIMESTAMP NULL DEFAULT NULL,
  KEY \`idx_help_extension_status\` (\`extension\`, \`status\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS \`sokrat_queue_agents\` (
  \`queue\` VARCHAR(45) NOT NULL,
  \`extension\` VARCHAR(45) NOT NULL,
  \`is_static\` TINYINT(1) NOT NULL DEFAULT 0,
  \`is_dynamic\` TINYINT(1) NOT NULL DEFAULT 0,
  \`penalty\` INT NOT NULL DEFAULT 0,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`queue\`, \`extension\`),
  KEY \`idx_queue\` (\`queue\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS \`laya_dongle_health\` (
  \`dongle_name\` VARCHAR(50) NOT NULL PRIMARY KEY,
  \`health_score\` TINYINT NOT NULL DEFAULT 100,
  \`status\` ENUM('healthy', 'degraded', 'healing', 'frozen', 'offline') NOT NULL DEFAULT 'healthy',
  \`rssi\` TINYINT DEFAULT NULL,
  \`carrier_registered\` TINYINT(1) DEFAULT 1,
  \`provider_name\` VARCHAR(100) DEFAULT NULL,
  \`model\` VARCHAR(50) DEFAULT NULL,
  \`firmware\` VARCHAR(50) DEFAULT NULL,
  \`imei\` VARCHAR(30) DEFAULT NULL,
  \`imsi\` VARCHAR(30) DEFAULT NULL,
  \`phone_number\` VARCHAR(30) DEFAULT NULL,
  \`active_channel\` VARCHAR(100) DEFAULT NULL,
  \`stuck_state_duration\` INT DEFAULT 0,
  \`healing_level\` TINYINT DEFAULT 0,
  \`last_heal_action\` VARCHAR(100) DEFAULT NULL,
  \`last_heal_at\` DATETIME DEFAULT NULL,
  \`consecutive_errors\` INT DEFAULT 0,
  \`last_check_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX \`idx_laya_status\` (\`status\`),
  INDEX \`idx_laya_score\` (\`health_score\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS \`laya_maintenance_events\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`dongle_name\` VARCHAR(50) NOT NULL,
  \`trigger_reason\` VARCHAR(150) NOT NULL,
  \`recovery_level\` TINYINT NOT NULL,
  \`action_taken\` VARCHAR(150) NOT NULL,
  \`result\` ENUM('success', 'failed', 'in_progress') NOT NULL DEFAULT 'in_progress',
  \`details\` TEXT DEFAULT NULL,
  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX \`idx_laya_dongle_time\` (\`dongle_name\`, \`created_at\`),
  INDEX \`idx_laya_result\` (\`result\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS \`synq_agent_status_definitions\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`status_key\` VARCHAR(50) NOT NULL UNIQUE,
  \`label_ar\` VARCHAR(100) NOT NULL,
  \`label_en\` VARCHAR(100) NOT NULL,
  \`desc_ar\` VARCHAR(255) DEFAULT NULL,
  \`desc_en\` VARCHAR(255) DEFAULT NULL,
  \`color\` VARCHAR(20) NOT NULL DEFAULT '#f59e0b',
  \`target_group\` VARCHAR(100) DEFAULT NULL,
  \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
  \`sort_order\` INT NOT NULL DEFAULT 0,
  \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO \`synq_agent_status_definitions\` (\`status_key\`, \`label_ar\`, \`label_en\`, \`desc_ar\`, \`desc_en\`, \`color\`, \`sort_order\`) VALUES
  ('meeting', 'اجتماع', 'Meeting', 'اجتماع داخلي أو مقابلة عميل', 'Internal meeting or client call', '#8b5cf6', 1),
  ('training', 'تدريب', 'Training', 'جلسة تدريب أو ورشة عمل', 'Training session', '#3b82f6', 2);
" 2>/dev/null || true

ensure_db_column "synq_agent_status_definitions" "target_group" "VARCHAR(100) DEFAULT NULL"

echo "  Database schema migrations complete. All PBX and CDR data preserved."

# 4. Rebuild & Patch chan_dongle Module
echo "[4/7] Applying Asterisk / chan_dongle stability patches (Call Waiting rejection, CRING detection, 20ms audio framing, modem pacing, and SMS/PDU memory safety)..."
DONGLE_HELPER="$INSTALL_DIR/scripts/dongle-module.sh"
if [ ! -f "$DONGLE_HELPER" ] && [ -f "$(dirname "$0")/dongle-module.sh" ]; then
    DONGLE_HELPER="$(dirname "$0")/dongle-module.sh"
fi
if [ ! -f "$DONGLE_HELPER" ]; then
    echo "ERROR: Missing shared dongle module installer: $DONGLE_HELPER" >&2
    exit 1
fi
# shellcheck source=scripts/dongle-module.sh
. "$DONGLE_HELPER"
dongle_module_require_idle || exit 1
if [ -f "$INSTALL_DIR/installer-bundle/binaries/chan_dongle.so" ]; then
    dongle_module_install_bundle "$INSTALL_DIR/installer-bundle/binaries/chan_dongle.so" "$MODULES_DIR"
elif [ -d "$SRC_CHAN_DONGLE" ] && [ -f "$INSTALL_DIR/asterisk/chan_dongle.patch" ]; then
    DONGLE_ORIGIN=$(dongle_module_source_origin "$SRC_CHAN_DONGLE")
    dongle_module_build_source "$DONGLE_ORIGIN" "$SOKRAT_CHAN_DONGLE_COMMIT" "$INSTALL_DIR/asterisk/chan_dongle.patch" "$INSTALL_DIR/asterisk/dongle_rx_condition.h" "$MODULES_DIR" 18.19.0
elif [ ! -f "$MODULES_DIR/chan_dongle.so" ]; then
    echo "  ERROR: No bundled chan_dongle.so, no buildable source tree, and no installed module" >&2
    exit 1
else
    echo "  WARNING: No bundled or buildable chan_dongle.so; existing module left untouched"
fi

if [ -f "$INSTALL_DIR/installer-bundle/binaries/func_rnnoise.so" ]; then
    mkdir -p "$MODULES_DIR"
    if [ ! -f "$MODULES_DIR/func_rnnoise.so" ] || ! cmp -s "$INSTALL_DIR/installer-bundle/binaries/func_rnnoise.so" "$MODULES_DIR/func_rnnoise.so"; then
        cp "$INSTALL_DIR/installer-bundle/binaries/func_rnnoise.so" "$MODULES_DIR/func_rnnoise.so.tmp"
        chmod 755 "$MODULES_DIR/func_rnnoise.so.tmp"
        mv -f "$MODULES_DIR/func_rnnoise.so.tmp" "$MODULES_DIR/func_rnnoise.so"
        echo "  Optimized func_rnnoise.so installed from bundle binary into $MODULES_DIR (atomic update)"
    else
        echo "  Optimized func_rnnoise.so already matches bundle binary in $MODULES_DIR (preserved live inode)"
    fi
elif [ -f "$INSTALL_DIR/asterisk/func_rnnoise.c" ] && [ -f /usr/lib64/librnnoise.so ] && [ -f /usr/include/rnnoise.h ]; then
    gcc -shared -fPIC -O3 -I/usr/include -o "$MODULES_DIR/func_rnnoise.so.tmp" \
        "$INSTALL_DIR/asterisk/func_rnnoise.c" -lrnnoise -lm -lpthread 2>/dev/null || true
    if [ -f "$MODULES_DIR/func_rnnoise.so.tmp" ]; then
        strip "$MODULES_DIR/func_rnnoise.so.tmp" 2>/dev/null || true
        chmod 755 "$MODULES_DIR/func_rnnoise.so.tmp"
        mv -f "$MODULES_DIR/func_rnnoise.so.tmp" "$MODULES_DIR/func_rnnoise.so"
        echo "  Compiled func_rnnoise.so built and installed into $MODULES_DIR (atomic update)"
    fi
fi

# 5. Sanitize Dialplans & Protect Call Transfers
# 5.0 Resolve the global jitter-buffer state and install the per-extension
# resolver. Legacy literal/parameterized global lines are removed from managed
# hooks; inherit now reads the AstDB marker through [sokrat-jb].
JB_LEGACY_ENABLED=0
if python3 - <<'PY_JB_STATE'
from pathlib import Path
import re, sys
path = Path('/etc/asterisk/extensions_custom.conf')
if not path.exists():
    print(0); sys.exit(0)
targets = {'macro-dialout-trunk-predial-hook', 'macro-dialout-one-predial-hook', 'from-dongle-custom'}
current = None
found = 0
for line in path.read_text().splitlines():
    m = re.match(r'^\s*\[([^\]]+)\]', line)
    if m:
        current = m.group(1).strip()
        continue
    if current in targets and re.match(r'^\s*(?:same\s*=>\s*[^,]+|exten\s*=>\s*[^,]+),[^,]*\bSet\(JITTERBUFFER\((?:adaptive|fixed)\)=', line):
        found = 1
print(found)
PY_JB_STATE
then
    JB_LEGACY_ENABLED=1
fi
if ! asterisk -rx "database get AUDIO_GLOBALS dialplan_jitterbuffer_enabled" 2>/dev/null | grep -q "Value:"; then
    asterisk -rx "database put AUDIO_GLOBALS dialplan_jitterbuffer_enabled $JB_LEGACY_ENABLED" 2>/dev/null || true
fi

for audio_conf in /etc/asterisk/extensions_custom.conf /etc/asterisk/extensions_override_issabel.conf; do
    [ -f "$audio_conf" ] || continue
    python3 - "$audio_conf" <<'PY_AUDIO'
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text()
targets = {'macro-dialout-trunk-predial-hook', 'macro-dialout-one-predial-hook', 'from-dongle-custom'}

# Remove every legacy/global JITTERBUFFER line from managed hooks, whether it
# is literal, parameterized, commented, or the old per-dongle line.
out = []
current = None
for line in text.split('\n'):
    m = re.match(r'^\s*\[([^\]]+)\]', line)
    if m:
        current = m.group(1).strip()
    if current in targets and re.match(r'^\s*(?:same\s*=>\s*[^,]+|exten\s*=>\s*[^,]+),[^,]*\bSet\(JITTERBUFFER\((?:adaptive|fixed)\)=', line):
        continue
    out.append(line)
text = '\n'.join(out)

# Enable carrier early media. Capital R keeps ringback but passes early media;
# remove any lower-case r that suppresses it.
marker = 'exten => s,1,NoOp(--- Outbound call via Dongle (CID auto-set by trunk outcid & Extension RNNoise Filter) ---)'
early_media = 'same => n,Set(DIAL_TRUNK_OPTIONS=${STRREPLACE(DIAL_TRUNK_OPTIONS,r)}R)'
legacy_ringback = 'same => n,Set(DIAL_TRUNK_OPTIONS=${DIAL_TRUNK_OPTIONS}r)'
text = text.replace(legacy_ringback, '')
if marker in text and early_media not in text:
    text = text.replace(marker, marker + '\n' + early_media, 1)

# The resolver and its call sites belong in extensions_custom.conf.
if path.name == 'extensions_custom.conf':
    resolver = r"""[sokrat-jb]
; Resolve one extension's jitter-buffer decision in this order:
; explicit extension mode > per-dongle DONGLE_AUDIO/<dongle>/jb >
; AUDIO_GLOBALS/cellular_jitterbuffer > adaptive default.
; mode=off executes no JITTERBUFFER Set at all. Global disabled suppresses
; inherit only; explicit adaptive/fixed still apply.
exten => s,1,NoOp(--- Sokrat jitter buffer for extension ${ARG1} dongle ${ARG2} ---)
same => n,Set(JB_EXT=${IF($["${ARG1}" != ""]?${ARG1}:${CALLERID(num)})})
same => n,GotoIf($["${CHANNEL(name):0:5}" = "PJSIP" | "${CHANNEL(name):0:3}" = "SIP"]?channel_ok)
same => n,Goto(done)
same => n(channel_ok),GotoIf($["${DB_EXISTS(AMPUSER/${JB_EXT}/cidname)}" != "1"]?done)
same => n,Set(JB_DONGLE=${ARG2})
same => n,Set(JB_MODE=${DB(AMPUSER/${JB_EXT}/jb_mode)})
same => n,GotoIf($["${JB_MODE}" = "adaptive" | "${JB_MODE}" = "fixed" | "${JB_MODE}" = "off"]?explicit)
same => n,Set(JB_GLOBAL=${DB(AUDIO_GLOBALS/dialplan_jitterbuffer_enabled)})
same => n,ExecIf($["${JB_GLOBAL}" = ""]?Set(JB_GLOBAL=1))
same => n,GotoIf($["${JB_GLOBAL}" != "1"]?done)
same => n,Set(JB_KIND=)
same => n,GotoIf($["${JB_DONGLE}" = ""]?inherit_default)
same => n,GotoIf($["${DB_EXISTS(DONGLE_SETTINGS/${JB_DONGLE})}" != "1"]?inherit_default)
same => n,Set(JB_KIND=${DB(DONGLE_AUDIO/${JB_DONGLE}/jb)})
same => n,ExecIf($["${JB_KIND}" = ""]?Set(JB_KIND=${DB(AUDIO_GLOBALS/cellular_jitterbuffer)}))
same => n,ExecIf($["${JB_KIND}" = ""]?Set(JB_KIND=${DB(AUDIO_GLOBALS/cellular_jb)}))
same => n,GotoIf($["${JB_KIND}" = ""]?inherit_default)
same => n,GotoIf($["${JB_KIND}" = "off"]?done)
same => n,GotoIf($["${JB_KIND}" = "fixed"]?inherit_fixed:inherit_adaptive)
same => n(inherit_default),Set(JB_KIND=adaptive)
same => n,Goto(inherit_adaptive)
same => n(inherit_fixed),Set(JB_VALUE=default)
same => n,Goto(apply_fixed)
same => n(inherit_adaptive),Set(JB_VALUE=default)
same => n,Goto(apply_adaptive)
same => n(explicit),GotoIf($["${JB_MODE}" = "off"]?done)
same => n,Set(JB_MAX=${DB(AMPUSER/${JB_EXT}/jb_max_ms)})
same => n,ExecIf($["${JB_MAX}" = ""]?Set(JB_MAX=200))
same => n,Set(JB_RESYNC=${DB(AMPUSER/${JB_EXT}/jb_resync_ms)})
same => n,ExecIf($["${JB_RESYNC}" = ""]?Set(JB_RESYNC=1000))
same => n,Set(JB_TARGET=${DB(AMPUSER/${JB_EXT}/jb_target_extra_ms)})
same => n,ExecIf($["${JB_TARGET}" = ""]?Set(JB_TARGET=40))
same => n,GotoIf($["${JB_MODE}" = "fixed"]?explicit_fixed)
same => n,Set(JB_VALUE=${JB_MAX},${JB_RESYNC},${JB_TARGET})
same => n,Goto(apply_adaptive)
same => n(explicit_fixed),Set(JB_VALUE=${JB_MAX},${JB_RESYNC})
same => n,Goto(apply_fixed)
same => n(apply_adaptive),Set(JITTERBUFFER(adaptive)=${JB_VALUE})
same => n,Goto(done)
same => n(apply_fixed),Set(JITTERBUFFER(fixed)=${JB_VALUE})
same => n(done),Return()"""
    if '[sokrat-jb]' not in text:
        insert_at = text.find('[from-dongle-custom]')
        if insert_at == -1:
            text = text.rstrip() + '\n\n' + resolver + '\n'
        else:
            text = text[:insert_at] + resolver + '\n\n' + text[insert_at:]

    # Inbound dongle name is inherited by the callee PJSIP channel.
    if 'Set(__SOKRAT_INBOUND_DONGLE=${DONGLENAME})' not in text:
        text = text.replace(
            'same => n,Set(DONGLE_TARGET=${DONGLENAME})\n',
            'same => n,Set(DONGLE_TARGET=${DONGLENAME})\nsame => n,Set(__SOKRAT_INBOUND_DONGLE=${DONGLENAME})\n',
            1
        )
    # Outbound caller leg (trunk predial hook runs on the caller PJSIP channel).
    if 'Gosub(sokrat-jb,s,1(${REALCALLERIDNUM},${DONGLE_TARGET}))' not in text:
        text = text.replace(
            'same => n,ExecIf($["${DONGLE_TARGET}"=""]?Set(DONGLE_TARGET=${RAW_TARGET}))\n',
            'same => n,ExecIf($["${DONGLE_TARGET}"=""]?Set(DONGLE_TARGET=${RAW_TARGET}))\nsame => n,Gosub(sokrat-jb,s,1(${REALCALLERIDNUM},${DONGLE_TARGET}))\n',
            1
        )
    # The legacy one-predial hook is not called on this FreePBX build, but keep
    # it correct for installations where it is.
    if 'Gosub(sokrat-jb,s,1(${CALLERID(num)}' not in text:
        text = text.replace(
            '[macro-dialout-one-predial-hook]\nexten => s,1,NoOp(--- Dynamic Adaptive Jitter Buffer & RNNoise Filter for Outbound Extension Leg ---)\n',
            '[macro-dialout-one-predial-hook]\nexten => s,1,NoOp(--- Dynamic Adaptive Jitter Buffer & RNNoise Filter for Outbound Extension Leg ---)\nsame => n,Gosub(sokrat-jb,s,1(${CALLERID(num)},))\n',
            1
        )

path.write_text(text)
PY_AUDIO
done


# The callee PJSIP channel needs the resolver before the native SIP-header
# priorities. extensions_override_issabelpbx.conf is loaded before the
# generated file, so this replaces only func-apply-sipheaders s,1; native
# priorities 2..13 still run.
OVERRIDE_CONF=/etc/asterisk/extensions_override_issabelpbx.conf
touch "$OVERRIDE_CONF"
python3 - "$OVERRIDE_CONF" <<'PY_JB_OVERRIDE'
import re
import sys
from pathlib import Path
path = Path(sys.argv[1])
text = path.read_text()
begin = '; BEGIN SOKRAT PER-EXTENSION JITTER BUFFER CALLEE HOOK'
end = '; END SOKRAT PER-EXTENSION JITTER BUFFER CALLEE HOOK'
if begin in text:
    text = re.sub(re.escape(begin) + r'.*?' + re.escape(end) + r'\n?', '', text, flags=re.DOTALL)
text = text.rstrip() + '\n\n' + begin + '\n'
text += '[func-apply-sipheaders]\n'
text += 'exten => s,1,Gosub(sokrat-jb,s,1(${CUT(CUT(CHANNEL(name),-,1),/,2)},${SOKRAT_INBOUND_DONGLE}))\n'
text += end + '\n'
path.write_text(text)
PY_JB_OVERRIDE

# Arabic announcement for a call that cannot use any outbound line. The
# channel is answered before playback so SIP clients and carriers do not cut
# the recording as early media; the generated macro remains untouched.
SOKRAT_NO_LINES_SRC=
for candidate in "$INSTALL_DIR/installer-bundle/sounds" "/tmp/sokrat-repo/installer-bundle/sounds" "/tmp/installer-bundle/sounds" "${SCRIPT_DIR:-}/sounds"; do
    if [ -f "$candidate/sokrat-no-lines-ar.wav" ] && [ -f "$candidate/sokrat-no-lines-silence.wav" ]; then
        SOKRAT_NO_LINES_SRC="$candidate"
        break
    fi
done
if [ -n "$SOKRAT_NO_LINES_SRC" ]; then
    SOKRAT_SOUND_DIR=/var/lib/asterisk/sounds/en
    SOKRAT_SOUND_BACKUP=/var/lib/asterisk/sounds-backup/sokrat-no-lines-original
    mkdir -p "$SOKRAT_SOUND_DIR" "$SOKRAT_SOUND_BACKUP"
    for name in all-circuits-busy-now pls-try-call-later; do
        for suffix in gsm sln ulaw alaw wav; do
            src="$SOKRAT_SOUND_DIR/$name.$suffix"
            if [ -f "$src" ] && [ ! -f "$SOKRAT_SOUND_BACKUP/$name.$suffix" ]; then
                cp -a "$src" "$SOKRAT_SOUND_BACKUP/$name.$suffix"
            fi
        done
    done
    install -o asterisk -g asterisk -m 644 "$SOKRAT_NO_LINES_SRC/sokrat-no-lines-ar.wav" "$SOKRAT_SOUND_DIR/all-circuits-busy-now.wav"
    install -o asterisk -g asterisk -m 644 "$SOKRAT_NO_LINES_SRC/sokrat-no-lines-silence.wav" "$SOKRAT_SOUND_DIR/pls-try-call-later.wav"
    # Leave only WAV so an older English GSM/SLN copy cannot win codec selection.
    for name in all-circuits-busy-now pls-try-call-later; do
        for suffix in gsm sln ulaw alaw; do rm -f "$SOKRAT_SOUND_DIR/$name.$suffix"; done
    done
    python3 - "$OVERRIDE_CONF" <<'PY_NO_LINES_OVERRIDE'
import re
import sys
from pathlib import Path
path = Path(sys.argv[1])
text = path.read_text()
begin = '; BEGIN SOKRAT NO OUTBOUND LINES ANNOUNCEMENT'
end = '; END SOKRAT NO OUTBOUND LINES ANNOUNCEMENT'
if begin in text:
    text = re.sub(re.escape(begin) + r'.*?' + re.escape(end) + r'\n?', '', text, flags=re.DOTALL)
text = text.rstrip() + '\n\n' + begin + '\n'
text += '[macro-outisbusy]\n'
text += 'exten => s,6,Answer()\n'
text += 'exten => s,7,Playback(all-circuits-busy-now&pls-try-call-later)\n'
text += 'exten => s,8,Congestion(20)\n'
text += 'exten => s,9,Hangup()\n'
text += end + '\n'
path.write_text(text)
PY_NO_LINES_OVERRIDE
    echo "  Arabic no-outbound-lines announcement installed"
else
    echo "  Warning: Sokrat no-outbound-lines prompt assets not found; skipped"
fi

# Migrate only the legacy generated audio-default pair (both/1/8000) to safe
# opt-in defaults. Explicit non-default values are left untouched.
for ext in $(asterisk -rx "database show AMPUSER" 2>/dev/null | sed -n 's#^/AMPUSER/\([0-9][0-9]*\)/cidname.*#\1#p' | sort -u || true); do
    ad=$(asterisk -rx "database get AMPUSER $ext/ai_denoise" 2>/dev/null | awk -F': ' '/Value:/{print $2}' || true)
    vg=$(asterisk -rx "database get AMPUSER $ext/vad_gate" 2>/dev/null | awk -F': ' '/Value:/{print $2}' || true)
    ag=$(asterisk -rx "database get AMPUSER $ext/agc" 2>/dev/null | awk -F': ' '/Value:/{print $2}' || true)
    if [ "$ad" = "both" ] && [ "$vg" = "1" ] && [ "$ag" = "8000" ]; then
        asterisk -rx "database put AMPUSER $ext/ai_denoise off" 2>/dev/null || true
        asterisk -rx "database put AMPUSER $ext/vad_gate 0" 2>/dev/null || true
        asterisk -rx "database put AMPUSER $ext/agc off" 2>/dev/null || true
    fi
done

echo "[5/7] Sanitizing dialplan contexts and hangup handlers..."
if [ -f /etc/asterisk/extensions_custom.conf ]; then
    # Remove any rogue automated restart triggers and conflicting 800 extension alias
    sed -i '/dongle restart now/d' /etc/asterisk/extensions*.conf 2>/dev/null || true
    sed -i '/exten => 800,1,Goto(\*800,1)/d' /etc/asterisk/extensions_custom.conf 2>/dev/null || true

    python3 - << 'PYEOF'
import re, os

conf_path = "/etc/asterisk/extensions_custom.conf"
try:
    with open(conf_path, "r", encoding="utf-8") as f:
        content = f.read()

    # Remove all legacy [dongle-hangup-cleanup] contexts
    content = re.sub(r'\[dongle-hangup-cleanup\].*?(?=\n\[|\Z)', '', content, flags=re.DOTALL)

    # Remove legacy 800 alias that collides with queue/extension 800
    content = re.sub(r'exten\s*=>\s*800\s*,\s*1\s*,\s*Goto\(\*800\s*,\s*1\)\r?\n?', '', content)

    # The RNNoise continuous echo test moved from *87 (Issabel owns *87 as its
    # conference-status feature code) to *86, which is free.
    content = content.replace(
        'exten => *87,1,NoOp(--- RNNoise AI Noise Suppression Continuous Echo Test ---)',
        'exten => *86,1,NoOp(--- RNNoise AI Noise Suppression Continuous Echo Test ---)')

    # Fix the *1<ext> / *8<ext> pickup aliases. The old block always stripped
    # the alias prefix, so *107 tried to pick up extension 07 instead of 107
    # (and *1107 still worked as the legacy alias for 107). Route both codes
    # through a shared Gosub handler that prefers the full number when it is a
    # configured extension and falls back to the stripped alias target.
    pickup_handler = (
        '; Shared handler for *1<ext> / *8<ext>: prefer the full number when it is a\n'
        '; configured extension (*107 -> 107); otherwise use the legacy alias target\n'
        '; (*1107 -> 107).\n'
        'exten => sokrat-directed-pickup,1,NoOp(--- Directed Pickup: target ${ARG1} (alias ${ARG2}) ---)\n'
        'same => n,GotoIf($["${DB(DEVICE/${ARG1}/dial)}" = ""]?alias)\n'
        'same => n,PickupChan(PJSIP/${ARG1}&SIP/${ARG1}&Local/${ARG1}@ext-local,p)\n'
        'same => n,Pickup(${ARG1}@ext-local&${ARG1}@from-internal&${ARG1}@from-did-direct&${ARG1}@ext-group)\n'
        'same => n,Return()\n'
        'same => n(alias),PickupChan(PJSIP/${ARG2}&SIP/${ARG2}&Local/${ARG2}@ext-local,p)\n'
        'same => n,Pickup(${ARG2}@ext-local&${ARG2}@from-internal&${ARG2}@from-did-direct&${ARG2}@ext-group)\n'
        'same => n,Return()'
    )
    pickup_alias_re = re.compile(
        r'exten\s*=>\s*_\*1X\.,1,NoOp\(--- Directed Pickup Alias to \* ---\)\s*\r?\n'
        r'\s*same\s*=>\s*n,PickupChan\(PJSIP/\$\{EXTEN:2\}&SIP/\$\{EXTEN:2\}&Local/\$\{EXTEN:2\}@ext-local,p\)\s*\r?\n'
        r'\s*same\s*=>\s*n,Pickup\(\$\{EXTEN:2\}@ext-local&\$\{EXTEN:2\}@from-internal&\$\{EXTEN:2\}@from-did-direct&\$\{EXTEN:2\}@ext-group\)\s*\r?\n'
        r'\s*same\s*=>\s*n,Hangup\(\)\s*\r?\n'
        r'\s*exten\s*=>\s*_\*8X\.,1,NoOp\(--- Directed Pickup Alias to \* ---\)\s*\r?\n'
        r'\s*same\s*=>\s*n,PickupChan\(PJSIP/\$\{EXTEN:2\}&SIP/\$\{EXTEN:2\}&Local/\$\{EXTEN:2\}@ext-local,p\)\s*\r?\n'
        r'\s*same\s*=>\s*n,Pickup\(\$\{EXTEN:2\}@ext-local&\$\{EXTEN:2\}@from-internal&\$\{EXTEN:2\}@from-did-direct&\$\{EXTEN:2\}@ext-group\)\s*\r?\n'
        r'\s*same\s*=>\s*n,Hangup\(\)'
    )
    new_alias_block = (
        'exten => _*1X.,1,Gosub(from-internal-custom,sokrat-directed-pickup,1(${EXTEN:1},${EXTEN:2}))\n'
        'same => n,Hangup()\n'
        'exten => _*8X.,1,Gosub(from-internal-custom,sokrat-directed-pickup,1(${EXTEN:1},${EXTEN:2}))\n'
        'same => n,Hangup()\n\n'
        + pickup_handler
    )
    if 'exten => sokrat-directed-pickup,1,NoOp(--- Directed Pickup: target ${ARG1} (alias ${ARG2}) ---)' not in content:
        content, patched = pickup_alias_re.subn(new_alias_block, content)
        if patched:
            print("  Patched *1<ext> / *8<ext> pickup aliases to prefer the full extension")
        else:
            print("  Warning: legacy pickup alias block not found; *107 may still target 07")

    # Remove hangup handler pushes that trigger dongle cleanup
    content = re.sub(r'^\s*same\s*=>\s*n,Set\(CHANNEL\(hangup_handler_push\)=dongle-hangup-cleanup,s,1\)\r?\n', '', content, flags=re.MULTILINE)

    # Append safe stub
    stub = """
[dongle-hangup-cleanup]
exten => s,1,NoOp(--- Pure Dialplan Dongle Hangup Cleanup (Safely Disabled) ---)
same => n,GotoIf($["${BLINDTRANSFER}"!=""]?done)
same => n,GotoIf($["${ATTENDEDTRANSFER}"!=""]?done)
same => n,GotoIf($["${TRANSFER_CONTEXT}"!=""]?done)
same => n(done),Return()
"""
    content = content.rstrip() + "\n\n" + stub.strip() + "\n"

    # Ensure autodialer contexts exist if missing
    if "[from-autodialer-progressive]" not in content:
        dialer_stub = """
[autodialer-agent-setup]
; sokrat-autodialer-dialplan v2
exten => _X.,1,NoOp(=== Progressive Dialer Agent Setup: ${EXTEN} ===)
same => n,Set(HASH(__SIPHEADERS,Alert-Info)=info=alert-autoanswer)
same => n,Set(HASH(__SIPHEADERS,Call-Info)=<sip:127.0.0.1>\;answer-after=0)
same => n,Set(HASH(__SIPHEADERS,X-Sokrat-AutoDialer)=1)
; An unanswered dialer call must fail back to the dialer (it requeues the lead)
; instead of reaching the agent's voicemail, which would answer the agent leg
; and connect the lead to a voicemail box. Same flag FreePBX ring groups use.
same => n,Set(__BLKVM_CHANNEL=${CHANNEL})
same => n,Set(SHARED(BLKVM,${CHANNEL})=TRUE)
; Never ring an agent who is already on a call (call waiting).
same => n,Set(__CWIGNORE=TRUE)
; Never follow the agent's call forwarding: the lead would be connected to the
; forward target. CFIGNORE covers unconditional/busy forwarding in dial-one;
; a non-empty SCREEN makes macro-exten-vm skip its CFU/CFB redirect.
same => n,Set(__CFIGNORE=TRUE)
same => n,Set(SCREEN=autodialer)
same => n,Goto(from-internal,${EXTEN},1)

[from-autodialer-progressive]
exten => s,1,NoOp(=== Progressive Dialer Outbound Leg: ${LEAD_PHONE} ===)
; The lead leg goes out as if the agent dialed it: the agent's extension is the
; caller, so the outbound route's and the agent's outbound caller-ID rules apply
; and the CDR is attributed to the agent (it used to present the lead's own
; number to the lead).
same => n,Set(CALLERID(num)=${IF($["${AGENT_EXTEN}"!=""]?${AGENT_EXTEN}:${ORIGINATION_CALLER_ID})})
same => n,Set(CALLERID(name)=)
same => n,Set(CHANNEL(hangup_handler_push)=sub-autodialer-progressive-hangup,s,1)
same => n,Set(TARGET_NUM=${IF($["${DIAL_NUM}"!=""]?${DIAL_NUM}:${LEAD_PHONE})})
same => n,GotoIf($["${DIAL_TARGET}"!=""]?dial_target:dial_route)
same => n(dial_target),Dial(${DIAL_TARGET}/${TARGET_NUM},60,U(sub-autodialer-progressive-connect^${ATTEMPT_UUID}^${LEAD_ID}^${TARGET_AGENT}^${CAMPAIGN_ID}))
same => n,Hangup()
; The campaign's outbound route (outrt-<id>) when one is set, else all routes.
same => n(dial_route),Set(ROUTE_CTX=${IF($["${OUTBOUND_CONTEXT}"=""]?outbound-allroutes:${OUTBOUND_CONTEXT})})
same => n,Dial(Local/${TARGET_NUM}@${ROUTE_CTX},60,U(sub-autodialer-progressive-connect^${ATTEMPT_UUID}^${LEAD_ID}^${TARGET_AGENT}^${CAMPAIGN_ID}))
same => n,Hangup()

[sub-autodialer-progressive-connect]
exten => s,1,NoOp(=== Progressive Dialer Connected: ${ARG4} / ${ARG2} ===)
same => n,UserEvent(DialerProgressiveConnect,AttemptUUID: ${IF($["${ARG1}"!=""]?${ARG1}:${ATTEMPT_UUID})},LeadID: ${IF($["${ARG2}"!=""]?${ARG2}:${LEAD_ID})},AgentExtension: ${IF($["${ARG3}"!=""]?${ARG3}:${TARGET_AGENT})},CampaignID: ${IF($["${ARG4}"!=""]?${ARG4}:${CAMPAIGN_ID})},Channel: ${CHANNEL})
same => n,Return()

[sub-autodialer-progressive-hangup]
exten => s,1,NoOp(=== Progressive Dialer Hangup: ${CAMPAIGN_ID} / ${LEAD_ID} ===)
same => n,UserEvent(DialerProgressiveHangup,AttemptUUID: ${ATTEMPT_UUID},CampaignID: ${CAMPAIGN_ID},LeadID: ${LEAD_ID},AgentExtension: ${TARGET_AGENT},DialStatus: ${DIALSTATUS},HangupCause: ${HANGUPCAUSE})
same => n,Return()
"""
        content = content.rstrip() + "\n\n" + dialer_stub.strip() + "\n"

    # Upgrade the existing auto-dialer contexts in place (marker: v2). Older
    # installs lack the X-Sokrat-AutoDialer header the desktop app and Chrome
    # extension use, let an unanswered agent leg reach voicemail or call
    # forwarding (connecting the lead there), ignored the campaign's outbound
    # route and showed the lead its own number as caller ID.
    dialer_ctx_v2 = """[autodialer-agent-setup]
; sokrat-autodialer-dialplan v2
exten => _X.,1,NoOp(=== Progressive Dialer Agent Setup: ${EXTEN} ===)
same => n,Set(HASH(__SIPHEADERS,Alert-Info)=info=alert-autoanswer)
same => n,Set(HASH(__SIPHEADERS,Call-Info)=<sip:127.0.0.1>\\;answer-after=0)
same => n,Set(HASH(__SIPHEADERS,X-Sokrat-AutoDialer)=1)
; An unanswered dialer call must fail back to the dialer (it requeues the lead)
; instead of reaching the agent's voicemail, which would answer the agent leg
; and connect the lead to a voicemail box. Same flag FreePBX ring groups use.
same => n,Set(__BLKVM_CHANNEL=${CHANNEL})
same => n,Set(SHARED(BLKVM,${CHANNEL})=TRUE)
; Never ring an agent who is already on a call (call waiting).
same => n,Set(__CWIGNORE=TRUE)
; Never follow the agent's call forwarding: the lead would be connected to the
; forward target. CFIGNORE covers unconditional/busy forwarding in dial-one;
; a non-empty SCREEN makes macro-exten-vm skip its CFU/CFB redirect.
same => n,Set(__CFIGNORE=TRUE)
same => n,Set(SCREEN=autodialer)
same => n,Goto(from-internal,${EXTEN},1)

[from-autodialer-progressive]
exten => s,1,NoOp(=== Progressive Dialer Outbound Leg: ${LEAD_PHONE} ===)
; The lead leg goes out as if the agent dialed it: the agent's extension is the
; caller, so the outbound route's and the agent's outbound caller-ID rules apply
; and the CDR is attributed to the agent (it used to present the lead's own
; number to the lead).
same => n,Set(CALLERID(num)=${IF($["${AGENT_EXTEN}"!=""]?${AGENT_EXTEN}:${ORIGINATION_CALLER_ID})})
same => n,Set(CALLERID(name)=)
same => n,Set(CHANNEL(hangup_handler_push)=sub-autodialer-progressive-hangup,s,1)
same => n,Set(TARGET_NUM=${IF($["${DIAL_NUM}"!=""]?${DIAL_NUM}:${LEAD_PHONE})})
same => n,GotoIf($["${DIAL_TARGET}"!=""]?dial_target:dial_route)
same => n(dial_target),Dial(${DIAL_TARGET}/${TARGET_NUM},60,U(sub-autodialer-progressive-connect^${ATTEMPT_UUID}^${LEAD_ID}^${TARGET_AGENT}^${CAMPAIGN_ID}))
same => n,Hangup()
; The campaign's outbound route (outrt-<id>) when one is set, else all routes.
same => n(dial_route),Set(ROUTE_CTX=${IF($["${OUTBOUND_CONTEXT}"=""]?outbound-allroutes:${OUTBOUND_CONTEXT})})
same => n,Dial(Local/${TARGET_NUM}@${ROUTE_CTX},60,U(sub-autodialer-progressive-connect^${ATTEMPT_UUID}^${LEAD_ID}^${TARGET_AGENT}^${CAMPAIGN_ID}))
same => n,Hangup()"""
    if "[autodialer-agent-setup]" in content and "; sokrat-autodialer-dialplan v2" not in content:
        for ctx_name in ("autodialer-agent-setup", "from-autodialer-progressive"):
            content = re.sub(r'\n?\[' + re.escape(ctx_name) + r'\]\n.*?(?=\n\[|\Z)', '', content, count=1, flags=re.DOTALL)
        content = content.rstrip() + "\n\n" + dialer_ctx_v2 + "\n"
        print("  Upgraded auto-dialer dialplan to v2 (header, no voicemail/forwarding, campaign route, agent caller ID)")

    # Ensure SIP-hosted AI agent contexts exist if missing.
    if "[ai-agent-connect]" not in content:
        ai_stub = """
[ai-agent]
exten => _[0-9],1,NoOp(=== SIP AI Agent ${EXTEN} inbound ===)
same => n,Set(AI_AGENT_ID=${EXTEN})
same => n,Goto(handler,1)
exten => _X.,1,NoOp(=== SIP AI Agent ${EXTEN} inbound ===)
same => n,Set(AI_AGENT_ID=${EXTEN})
same => n,Goto(handler,1)
exten => handler,1,NoOp(=== SIP AI Agent ${AI_AGENT_ID} inbound ===)
same => n,Set(AI_SIP=${DB(AI_AGENT/${AI_AGENT_ID}/sip_endpoint)})
same => n,GotoIf($["${AI_SIP}"=""]?missing)
same => n,GotoIf($["${DB(AI_AGENT/${AI_AGENT_ID}/active)}"!="1"]?missing)
same => n,GotoIf($["${DB(AI_AGENT/${AI_AGENT_ID}/direction)}"="outbound"]?missing)
same => n,Set(CHANNEL(hangup_handler_push)=ai-agent-hangup,s,1)
same => n,UserEvent(AiSessionEvent,AgentID:${AI_AGENT_ID},Direction:inbound,Status:started,Uniqueid:${UNIQUEID},Caller:${CALLERID(num)})
same => n,Dial(${AI_SIP},60)
same => n,GotoIf($["${DIALSTATUS}"="ANSWER"]?done:fallback)
same => n(fallback),Set(AI_FALLBACK=${DB(AI_AGENT/${AI_AGENT_ID}/fallback_target)})
same => n,GotoIf($["${AI_FALLBACK}"=""]?done)
same => n,Goto(${AI_FALLBACK})
same => n(done),Hangup()
same => n(missing),Playback(ss-noservice)
same => n,Hangup()

[ai-agent-hangup]
exten => s,1,UserEvent(AiSessionEvent,AgentID:${AI_AGENT_ID},Direction:inbound,Status:ended,Uniqueid:${UNIQUEID},DialStatus:${DIALSTATUS},HangupCause:${HANGUPCAUSE})
same => n,Return()

; Outbound lead leg. Originate dials this Local channel first; when the lead
; answers, the Local channel answers and Asterisk starts the Originate context
; [ai-agent-connect], which dials the provider SIP endpoint. No polling flag.
[ai-agent-dial]
exten => s,1,NoOp(=== SIP AI Agent ${AI_AGENT_ID} outbound lead ${LEAD_NUMBER} ===)
same => n,Set(CHANNEL(hangup_handler_push)=sub-ai-outbound-hangup,s,1)
same => n,ExecIf($["${AI_CALLER_ID}"!=""]?Set(CALLERID(num)=${AI_CALLER_ID}))
same => n,Set(__MON_FMT=wav)
same => n,Set(__MIXMON_DIR=/var/spool/asterisk/monitor/)
same => n,Set(MIXMON_OPTS=${IF($["${DB(AUDIO_GLOBALS/recording_mix_opts)}" != ""]?${DB(AUDIO_GLOBALS/recording_mix_opts)}:v(1)V(1))})
same => n,Set(NOW=${EPOCH})
same => n,Set(__DAY=${STRFTIME(${NOW},,%d)})
same => n,Set(__MONTH=${STRFTIME(${NOW},,%m)})
same => n,Set(__YEAR=${STRFTIME(${NOW},,%Y)})
same => n,Set(__TIMESTR=${YEAR}${MONTH}${DAY}-${STRFTIME(${NOW},,%H%M%S)})
same => n,Set(__CALLFILENAME=ai-out-${AI_AGENT_ID}-${LEAD_ID}-${TIMESTR}-${UNIQUEID})
same => n,MixMonitor(${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME}.${MON_FMT},a${MIXMON_OPTS})
same => n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})
same => n,GotoIf($["${DIAL_TARGET}"!=""]?target:route)
same => n(target),Dial(${DIAL_TARGET}/${LEAD_NUMBER},60,U(sub-ai-lead-answered^${ATTEMPT_UUID}))
same => n,Hangup()
same => n(route),Dial(Local/${LEAD_NUMBER}@outbound-allroutes,60,U(sub-ai-lead-answered^${ATTEMPT_UUID}))
same => n,Hangup()

; Post-answer context from Originate. It runs only after the lead-facing Local
; channel has answered, then connects the provider SIP bot to that channel.
[ai-agent-connect]
exten => s,1,NoOp(=== SIP AI Agent ${AI_AGENT_ID} bot leg ===)
same => n,Set(AI_SIP=${DB(AI_AGENT/${AI_AGENT_ID}/sip_endpoint)})
same => n,GotoIf($["${AI_SIP}"=""]?missing)
same => n,ExecIf($["${AI_CALLER_ID}"!=""]?Set(CALLERID(num)=${AI_CALLER_ID}))
same => n,Dial(${AI_SIP},60,U(sub-ai-bot-answered^${ATTEMPT_UUID}))
same => n,Hangup()
same => n(missing),UserEvent(AutoDialerEvent,AttemptUUID:${ATTEMPT_UUID},Status:Abandoned,CampaignID:${CAMPAIGN_ID},LeadID:${LEAD_ID},AgentID:${AI_AGENT_ID})
same => n,Hangup()

[sub-ai-lead-answered]
exten => s,1,UserEvent(AutoDialerEvent,AttemptUUID:${ARG1},Status:LeadAnswered,CampaignID:${CAMPAIGN_ID},LeadID:${LEAD_ID},AgentID:${AI_AGENT_ID},Channel:${CHANNEL},Uniqueid:${UNIQUEID})
same => n,Return()

[sub-ai-bot-answered]
exten => s,1,UserEvent(AutoDialerEvent,AttemptUUID:${ARG1},Status:AgentAnswered,CampaignID:${CAMPAIGN_ID},LeadID:${LEAD_ID},AgentID:${AI_AGENT_ID},Channel:${CHANNEL})
same => n,Return()

[sub-ai-outbound-hangup]
exten => s,1,UserEvent(AutoDialerEvent,AttemptUUID:${ATTEMPT_UUID},Status:ProgressiveCompleted,CampaignID:${CAMPAIGN_ID},LeadID:${LEAD_ID},AgentID:${AI_AGENT_ID},DialStatus:${DIALSTATUS},HangupCause:${HANGUPCAUSE},Uniqueid:${UNIQUEID})
same => n,Return()
"""
        content = content.rstrip() + "\n\n" + ai_stub.strip() + "\n"

    # Ensure Camp-On (Callback When Free) contexts exist if missing
    if "[ext-campon-bridge]" not in content:
        campon_stub = """
[campon-hangup-capture]
exten => s,1,NoOp(--- Sokrat Camp-On Hangup Capture: DIALSTATUS=${DIALSTATUS} HANGUPCAUSE=${HANGUPCAUSE} ---)
same => n,ExecIf($["${DIALSTATUS}" = "BUSY" | "${HANGUPCAUSE}" = "17"]?Set(DB(CAMP_ON_LAST_BUSY/${CALLERID(num)})=${DB(CAMP_ON_LAST_TARGET/${CALLERID(num)})}))
same => n,Return()

[sub-campon-busy-menu]
exten => s,1,NoOp(--- Sokrat Camp-On Busy Menu: Caller ${CALLERID(num)} Target ${EXTTOCALL} ---)
same => n,Set(CALLER_EXT=${IF($["${CALLERID(num)}" != ""]?${CALLERID(num)}:${CUT(CUT(CHANNEL,-,1),/,2)})})
same => n,GotoIf($["${DIRECTION}" = "INBOUND"]?ext_busy)
same => n,GotoIf($["${LEN(${CALLER_EXT})}" > 5]?ext_busy)
same => n,Answer()
same => n,Playtones(busy)
same => n,Read(PRESSED_DIGIT,,1,,,8)
same => n,StopPlaytones()
same => n,GotoIf($["${PRESSED_DIGIT}" = "6"]?activate)
same => n,Busy(15)
same => n,Hangup()
same => n(activate),Goto(sub-campon-activate,s,1)
same => n(ext_busy),Busy(10)
same => n,Hangup()

[macro-exten-vm-custom]
exten => s-BUSY,1,NoOp(--- Sokrat Camp-On: Target ${EXTTOCALL} is BUSY for ${CALLERID(num)} ---)
same => n,Set(CALLER_EXT=${IF($["${CALLERID(num)}" != ""]?${CALLERID(num)}:${CUT(CUT(CHANNEL,-,1),/,2)})})
same => n,Set(DB(CAMP_ON_LAST_BUSY/${CALLER_EXT})=${EXTTOCALL})
same => n,Set(DB(CAMP_ON_LAST_TARGET/${CALLER_EXT})=${EXTTOCALL})
same => n,Goto(sub-campon-busy-menu,s,1)

[sub-campon-activate]
exten => s,1,NoOp(--- Sokrat Camp-On Activated via DTMF 6: ${CALLERID(num)} -> ${EXTTOCALL} ---)
same => n,ExecIf($["${EXTTOCALL}" = ""]?Set(EXTTOCALL=${DB(CAMP_ON_LAST_BUSY/${CALLERID(num)})}))
same => n,GotoIf($["${EXTTOCALL}" = "" | "${EXTTOCALL}" = "${CALLERID(num)}"]?invalid)
same => n,AGI(sokrat-campon.py,register,${CALLERID(num)},${EXTTOCALL})
same => n,Playback(beep)
same => n,Playback(activated)
same => n,Wait(1)
same => n,Hangup()
same => n(invalid),Playback(beeperr)
same => n,Playback(cannot-complete-as-dialed)
same => n,Hangup()

[ext-campon-bridge]
exten => failed,1,NoOp(--- Sokrat Camp-On: Caller ${CALLER_EXT} did not answer callback ring ---)
same => n,Hangup()
exten => _[0-9*#+a-zA-Z]!,1,NoOp(--- Sokrat Camp-On Bridge: Connecting ${CALLER_EXT} to ${EXTEN} ---)
same => n,Set(CALLERID(num)=${CALLER_EXT})
same => n,Set(CALLERID(name)=${DB(AMPUSER/${CALLER_EXT}/cidname)})
same => n,ExecIf($["${CALLERID(name)}" = ""]?Set(CALLERID(name)=${CALLER_EXT}))
same => n,Goto(from-internal,${EXTEN},1)
"""
        content = content.rstrip() + "\n\n" + campon_stub.strip() + "\n"

    # Ensure *82 and *83 exist in [from-internal-custom]
    if "*82" not in content and "[from-internal-custom]" in content:
        campon_fc = """
; === Sokrat Camp-On (Callback When Free) Feature Codes (*82 / *83) ===
exten => *82,1,NoOp(--- Feature Code *82: Camp-On Request from ${CALLERID(num)} Channel: ${CHANNEL} ---)
same => n,Set(CALLER_EXT=${CALLERID(num)})
same => n,ExecIf($["${CALLER_EXT}" = ""]?Set(CALLER_EXT=${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)}))
same => n,ExecIf($["${CALLER_EXT}" = ""]?Set(CALLER_EXT=${CUT(CUT(CHANNEL,-,1),/,2)}))
same => n,Answer()
same => n,Set(EXTTOCALL=${DB(CAMP_ON_LAST_BUSY/${CALLER_EXT})})
same => n,ExecIf($["${EXTTOCALL}" = ""]?Set(EXTTOCALL=${DB(CAMP_ON_LAST_TARGET/${CALLER_EXT})}))
same => n,GotoIf($["${EXTTOCALL}" = "" | "${EXTTOCALL}" = "${CALLER_EXT}"]?no_target)
same => n,AGI(sokrat-campon.py,register,${CALLER_EXT},${EXTTOCALL})
same => n,Playback(beep)
same => n,Playback(activated)
same => n,Wait(1)
same => n,Hangup()
same => n(no_target),Playback(beeperr)
same => n,Playback(cannot-complete-as-dialed)
same => n,Hangup()

exten => *83,1,NoOp(--- Feature Code *83: Camp-On Cancel from ${CALLERID(num)} Channel: ${CHANNEL} ---)
same => n,Set(CALLER_EXT=${CALLERID(num)})
same => n,ExecIf($["${CALLER_EXT}" = ""]?Set(CALLER_EXT=${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)}))
same => n,ExecIf($["${CALLER_EXT}" = ""]?Set(CALLER_EXT=${CUT(CUT(CHANNEL,-,1),/,2)}))
same => n,Answer()
same => n,AGI(sokrat-campon.py,cancel,${CALLER_EXT})
same => n,Playback(beep)
same => n,Playback(cancelled)
same => n,Wait(1)
same => n,Hangup()
"""
        content = re.sub(r'(\[from-internal-custom\][\s\S]*?)(?=\n\[|\Z)', r'\1\n' + campon_fc, content, count=1)

    override_conf = "/etc/asterisk/extensions_override_issabel.conf"
    if os.path.exists(override_conf):
        with open(override_conf, "r", encoding="utf-8") as f:
            ov_content = f.read()
        if "[macro-exten-vm]" not in ov_content:
            exten_vm_override = """
; === Sokrat VoIP: Macro Extension Voicemail & Camp-On Override ===
[macro-exten-vm]
include => macro-exten-vm-custom
exten => s,1,Macro(user-callerid,)
exten => s,n,Set(RingGroupMethod=none)
exten => s,n,Set(__EXTTOCALL=${ARG2})
exten => s,n,Set(__PICKUPMARK=${ARG2})
exten => s,n,Set(DB(CAMP_ON_LAST_TARGET/${CALLERID(num)})=${EXTTOCALL})
exten => s,n,ExecIf($["${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)}" != ""]?Set(DB(CAMP_ON_LAST_TARGET/${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)})=${EXTTOCALL}))
exten => s,n,Set(RT=${IF($["${ARG1}"!="novm" | "${DB(CFU/${EXTTOCALL})}"!="" | "${DB(CFB/${EXTTOCALL})}"!="" | "${ARG3}"="1" | "${ARG4}"="1" | "${ARG5}"="1"]?${RINGTIMER}:)})
exten => s,n(checkrecord),Gosub(sub-record-check,s,1(exten,${EXTTOCALL},))
exten => s,n(macrodial),Macro(dial-one,${RT},${DIAL_OPTIONS},${EXTTOCALL})
exten => s,n,Set(SV_DIALSTATUS=${DIALSTATUS})
exten => s,n(calldocfu),GosubIf($[("${SV_DIALSTATUS}"="NOANSWER"|"${SV_DIALSTATUS}"="CHANUNAVAIL") & "${DB(CFU/${EXTTOCALL})}"!="" & "${SCREEN}"=""]?docfu,1())
exten => s,n(calldocfb),GosubIf($["${SV_DIALSTATUS}"="BUSY" & "${DB(CFB/${EXTTOCALL})}"!="" & "${SCREEN}"=""]?docfb,1())
exten => s,n,Set(DIALSTATUS=${SV_DIALSTATUS})
exten => s,n,ExecIf($[("${DIALSTATUS}"="NOANSWER"&"${ARG3}"="1")|("${DIALSTATUS}"="BUSY"&"${ARG4}"="1")|("${DIALSTATUS}"="CHANUNAVAIL"&"${ARG5}"="1")]?MacroExit())
exten => s,n,GotoIf($["${ARG1}"="novm"]?s-${DIALSTATUS},1)
exten => s,n,Macro(vm,${ARG1},${DIALSTATUS},${IVR_RETVM})

exten => docfu,1(docfu),ExecIf($["${DB(AMPUSER/${EXTTOCALL}/cfringtimer)}"="-1"|("${ARG1}"="novm"&"${ARG3}"="1")]?StackPop())
exten => docfu,n,GotoIf($["${DB(AMPUSER/${EXTTOCALL}/cfringtimer)}"="-1"|("${ARG1}"="novm"&"${ARG3}"="1")]?from-internal,${DB(CFU/${EXTTOCALL})},1)
exten => docfu,n,Set(RTCF=${IF($["${DB(AMPUSER/${EXTTOCALL}/cfringtimer)}"="0"]?${RT}:${DB(AMPUSER/${EXTTOCALL}/cfringtimer)})})
exten => docfu,n,ExecIf($["${DIRECTION}" = "INBOUND"]?Set(DIAL_OPTIONS=${STRREPLACE(DIAL_OPTIONS,T)}))
exten => docfu,n,Dial(Local/${DB(CFU/${EXTTOCALL})}@from-internal/n,${RTCF},${DIAL_OPTIONS})
exten => docfu,n,Return()

exten => docfb,1(docfu),ExecIf($["${DB(AMPUSER/${EXTTOCALL}/cfringtimer)}"="-1"|("${ARG1}"="novm"&"${ARG4}"="1")]?StackPop())
exten => docfb,n,GotoIf($["${DB(AMPUSER/${EXTTOCALL}/cfringtimer)}"="-1"|("${ARG1}"="novm"&"${ARG4}"="1")]?from-internal,${DB(CFB/${EXTTOCALL})},1)
exten => docfb,n,Set(RTCF=${IF($["${DB(AMPUSER/${EXTTOCALL}/cfringtimer)}"="0"]?${RT}:${DB(AMPUSER/${EXTTOCALL}/cfringtimer)})})
exten => docfb,n,ExecIf($["${DIRECTION}" = "INBOUND"]?Set(DIAL_OPTIONS=${STRREPLACE(DIAL_OPTIONS,T)}))
exten => docfb,n,Dial(Local/${DB(CFB/${EXTTOCALL})}@from-internal/n,${RTCF},${DIAL_OPTIONS})
exten => docfb,n,Return()

exten => s-BUSY,1,GotoIf($["${IVR_RETVM}"="RETURN" & "${IVR_CONTEXT}"!=""]?exit,1)
exten => s-BUSY,n,ExecIf($["${DIRECTION}" = "INBOUND"]?Hangup(17))
exten => s-BUSY,n,ExecIf($["${LEN(${CALLERID(num)})}" > 5]?Hangup(17))
exten => s-BUSY,n,NoOp(--- Sokrat Camp-On: Target ${EXTTOCALL} is BUSY for ${CALLERID(num)} ---)
exten => s-BUSY,n,Set(DB(CAMP_ON_LAST_BUSY/${CALLERID(num)})=${EXTTOCALL})
exten => s-BUSY,n,ExecIf($["${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)}" != ""]?Set(DB(CAMP_ON_LAST_BUSY/${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)})=${EXTTOCALL}))
exten => s-BUSY,n,Set(DB(CAMP_ON_LAST_TARGET/${CALLERID(num)})=${EXTTOCALL})
exten => s-BUSY,n,ExecIf($["${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)}" != ""]?Set(DB(CAMP_ON_LAST_TARGET/${DB(DEVICE/${CUT(CUT(CHANNEL,-,1),/,2)}/user)})=${EXTTOCALL}))
exten => s-BUSY,n,Goto(sub-campon-busy-menu,s,1)

exten => _s-!,1,GotoIf($["${IVR_RETVM}"="RETURN" & "${IVR_CONTEXT}"!=""]?exit,1)
exten => _s-!,n,Playtones(congestion)
exten => _s-!,n,Congestion(10)

exten => exit,1,Playback(beep&line-busy-transfer-menu&silence/1)
exten => exit,n,MacroExit()
"""
            ov_content = ov_content.rstrip() + "\n\n" + exten_vm_override.strip() + "\n"
            with open(override_conf, "w", encoding="utf-8") as f:
                f.write(ov_content)

        subrecord_override = """
; === Sokrat VoIP: Recording Volume Balance Override (MixMonitor v(1)V(1)) ===
; Uses neutral gain so the mono MixMonitor file does not clip. This does not alter
; the live call audio.
[sub-record-check]
include => sub-record-check-custom
exten => s,1,Set(REC_POLICY_MODE_SAVE=${REC_POLICY_MODE})
exten => s,n,GotoIf($["${BLINDTRANSFER}" = ""]?check)
exten => s,n,ResetCDR()
exten => s,n,GotoIf($["${REC_STATUS}" != "RECORDING"]?check)
exten => s,n,Set(MIXMON_OPTS=${IF($["${MIXMON_OPTS}"=""]?${IF($["${DB(AUDIO_GLOBALS/recording_mix_opts)}" != ""]?${DB(AUDIO_GLOBALS/recording_mix_opts)}:v(1)V(1))}:${MIXMON_OPTS})})
exten => s,n,MixMonitor(${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME}.${MIXMON_FORMAT},a${MIXMON_OPTS},${MIXMON_POST})
exten => s,n(check),Set(__MON_FMT=${IF($["${MIXMON_FORMAT}"="wav49"]?WAV:${MIXMON_FORMAT})})
exten => s,n,GotoIf($["${REC_STATUS}"!="RECORDING"]?next)
exten => s,n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})
exten => s,n,Return()
exten => s,n(next),ExecIf($[!${LEN(${ARG1})}]?Return())
exten => s,n,ExecIf($["${REC_POLICY_MODE}"="" & "${ARG3}"!=""]?Set(__REC_POLICY_MODE=${ARG3}))
; Sokrat Universal Recording: Default to 'always' unless explicitly 'never'
exten => s,n,ExecIf($["${REC_POLICY_MODE}"="" | "${REC_POLICY_MODE}"="dontcare"]?Set(__REC_POLICY_MODE=always))
exten => s,n,GotoIf($["${REC_STATUS}"!=""]?${ARG1},1)
exten => s,n,Set(__REC_STATUS=INITIALIZED)
exten => s,n,Set(NOW=${EPOCH})
exten => s,n,Set(__DAY=${STRFTIME(${NOW},,%d)})
exten => s,n,Set(__MONTH=${STRFTIME(${NOW},,%m)})
exten => s,n,Set(__YEAR=${STRFTIME(${NOW},,%Y)})
exten => s,n,Set(__TIMESTR=${YEAR}${MONTH}${DAY}-${STRFTIME(${NOW},,%H%M%S)})
exten => s,n,Set(__FROMEXTEN=${IF($[${LEN(${AMPUSER})}]?${AMPUSER}:${IF($[${LEN(${REALCALLERIDNUM})}]?${REALCALLERIDNUM}:${CALLERID(num)})})})
exten => s,n,Set(__CALLFILENAME=${ARG1}-${ARG2}-${FROMEXTEN}-${TIMESTR}-${UNIQUEID})
exten => s,n,Set(__SOKRAT_REC_FILE=${CALLFILENAME}.${MON_FMT})
exten => s,n,Goto(${ARG1},1)

exten => rg,1,ExecIf($["${REC_POLICY_MODE}"!="never"]?Set(__REC_POLICY_MODE=always))
exten => rg,n,GosubIf($["${REC_POLICY_MODE}"="always"]?record,1(${EXTEN},${REC_POLICY_MODE},${FROMEXTEN}))
exten => rg,n,Return()

exten => force,1,GosubIf($["${REC_POLICY_MODE}"="always"]?record,1(${EXTEN},${REC_POLICY_MODE},${FROMEXTEN}))
exten => force,n,Return()

exten => q,1,ExecIf($["${REC_POLICY_MODE}"!="never"]?Set(__REC_POLICY_MODE=always))
exten => q,n,GosubIf($["${REC_POLICY_MODE}"="always"]?recq,1(${EXTEN},${ARG2},${FROMEXTEN}))
exten => q,n,Return()

exten => out,1,ExecIf($["${REC_POLICY_MODE}"=""]?Set(__REC_POLICY_MODE=${DB(AMPUSER/${FROMEXTEN}/recording/out/external)}))
exten => out,n,ExecIf($["${REC_POLICY_MODE}"!="never"]?Set(__REC_POLICY_MODE=always))
exten => out,n,GosubIf($["${REC_POLICY_MODE}"="always"]?record,1(exten,${ARG2},${FROMEXTEN}))
exten => out,n,Return()

exten => exten,1,GotoIf($["${REC_POLICY_MODE}"!=""]?callee)
exten => exten,n,Set(__REC_POLICY_MODE=${IF($[${LEN(${FROM_DID})}]?${DB(AMPUSER/${ARG2}/recording/in/external)}:${DB(AMPUSER/${ARG2}/recording/in/internal)})})
exten => exten,n,GotoIf($["${REC_POLICY_MODE}"="dontcare"]?caller)
exten => exten,n,GotoIf($["${DB(AMPUSER/${FROMEXTEN}/recording/out/internal)}"="dontcare" | "${FROM_DID}"!=""]?callee)
exten => exten,n,ExecIf($[${LEN(${DB(AMPUSER/${FROMEXTEN}/recording/priority)})}]?Set(CALLER_PRI=${DB(AMPUSER/${FROMEXTEN}/recording/priority)}):Set(CALLER_PRI=0))
exten => exten,n,ExecIf($[${LEN(${DB(AMPUSER/${ARG2}/recording/priority)})}]?Set(CALLEE_PRI=${DB(AMPUSER/${ARG2}/recording/priority)}):Set(CALLEE_PRI=0))
exten => exten,n,GotoIf($["${CALLER_PRI}"="${CALLEE_PRI}"]?${REC_POLICY}:${IF($[${CALLER_PRI}>${CALLEE_PRI}]?caller:callee)})
exten => exten,n(callee),ExecIf($["${REC_POLICY_MODE}"!="never"]?Set(__REC_POLICY_MODE=always))
exten => exten,n,GosubIf($["${REC_POLICY_MODE}"="always"]?record,1(${EXTEN},${ARG2},${FROMEXTEN}))
exten => exten,n,Return()
exten => exten,n(caller),Set(__REC_POLICY_MODE=${DB(AMPUSER/${FROMEXTEN}/recording/out/internal)})
exten => exten,n,ExecIf($["${REC_POLICY_MODE}"!="never"]?Set(__REC_POLICY_MODE=always))
exten => exten,n,GosubIf($["${REC_POLICY_MODE}"="always"]?record,1(${EXTEN},${ARG2},${FROMEXTEN}))
exten => exten,n,Return()

exten => conf,1,Gosub(recconf,1(${EXTEN},${ARG2},${ARG2}))
exten => conf,n,Return()

exten => page,1,GosubIf($["${REC_POLICY_MODE}"="always"]?recconf,1(${EXTEN},${ARG2},${FROMEXTEN}))
exten => page,n,Return()

exten => record,1,Set(MIXMON_OPTS=${IF($["${MIXMON_OPTS}"=""]?${IF($["${DB(AUDIO_GLOBALS/recording_mix_opts)}" != ""]?${DB(AUDIO_GLOBALS/recording_mix_opts)}:v(1)V(1))}:${MIXMON_OPTS})})
exten => record,n,MixMonitor(${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME}.${MIXMON_FORMAT},${MIXMON_OPTS},${MIXMON_POST})
exten => record,n,Set(__REC_STATUS=RECORDING)
exten => record,n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})
exten => record,n,Return()

; NOTE: ${MONITOR_OPTIONS} is deliberately NOT passed to MixMonitor here.
; Issabel sets it to 'b' for queues, and Asterisk's 'b' flag only saves audio
; while the monitored channel is bridged - on a queue the monitored leg is
; often never bridged, which produced 44-byte (header-only) recordings.
exten => recq,1,Set(MONITOR_FILENAME=${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME})
exten => recq,n,Set(MIXMON_OPTS=${IF($["${MIXMON_OPTS}"=""]?${IF($["${DB(AUDIO_GLOBALS/recording_mix_opts)}" != ""]?${DB(AUDIO_GLOBALS/recording_mix_opts)}:v(1)V(1))}:${MIXMON_OPTS})})
exten => recq,n,MixMonitor(${MONITOR_FILENAME}.${MIXMON_FORMAT},${MIXMON_OPTS},${MIXMON_POST})
exten => recq,n,Set(__REC_STATUS=RECORDING)
exten => recq,n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})
exten => recq,n,Return()

exten => recconf,1,Set(__CALLFILENAME=${IF($[${CONFBRIDGE_INFO(parties,${ARG2})}]?${DB(RECCONF/${ARG2})}:${ARG1}-${ARG2}-${ARG3}-${TIMESTR}-${UNIQUEID})})
exten => recconf,n,ExecIf($[!${CONFBRIDGE_INFO(parties,${ARG2})}]?Set(DB(RECCONF/${ARG2})=${CALLFILENAME}))
exten => recconf,n,Set(CONFBRIDGE(bridge,record_file)=${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME}.${MON_FMT})
exten => recconf,n,ExecIf($["${REC_POLICY_MODE}"!="always"]?Return())
exten => recconf,n,Set(CONFBRIDGE(bridge,record_conference)=yes)
exten => recconf,n,Set(CONFBRIDGE(bridge,record_file_timestamp)=no)
exten => recconf,n,Set(__REC_STATUS=RECORDING)
exten => recconf,n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})
exten => recconf,n,Return()

;--== end of [sub-record-check] ==--;
"""
        ov_content = re.sub(r'\[sub-record-check\].*?(?=\n\[|\Z)', '', ov_content, flags=re.DOTALL)
        ov_content = ov_content.rstrip() + "\n\n" + subrecord_override.strip() + "\n"

        # Recording continuity across queue hops (see the [sub-record-cancel]
        # block written below). Idempotent: replaces an existing block.
        cancel_override = """
; === Sokrat VoIP: Recording Continuity Across Queue / Ring-Group Hops ===
; Issabel tears the recording down at every queue hop: sub-record-cancel
; stops the MixMonitor, DELETES the file with `rm -f` and clears
; CDR(recordingfile). A call that traverses a queue chain therefore ends up
; with no audio at all, and a CDR that points at a file which no longer
; exists (the app then shows an empty player). Keep the recording running
; instead: one continuous file for the whole call, and the CDR keeps
; pointing at it.
[sub-record-cancel]
include => sub-record-cancel-custom
exten => s,1,Set(__REC_POLICY_MODE=${REC_POLICY_MODE_SAVE})
exten => s,n,Return()
"""
        ov_content = re.sub(r'\[sub-record-cancel\].*?(?=\n\[|\Z)', '', ov_content, flags=re.DOTALL)
        ov_content = ov_content.rstrip() + "\n\n" + cancel_override.strip() + "\n"
        with open(override_conf, "w", encoding="utf-8") as f:
            f.write(ov_content)

        # Drop the "bridged only" MixMonitor flag (${MONITOR_OPTIONS}) from the
        # queue recording path - it produced 44-byte (header-only) recordings.
        # Idempotent, and also fixes servers that already had the block.
        _recq_old = "exten => recq,n,MixMonitor(${MONITOR_FILENAME}.${MIXMON_FORMAT},${MIXMON_OPTS}${MONITOR_OPTIONS},${MIXMON_POST})"
        _recq_new = "exten => recq,n,MixMonitor(${MONITOR_FILENAME}.${MIXMON_FORMAT},${MIXMON_OPTS},${MIXMON_POST})"
        if _recq_old in ov_content:
            ov_content = ov_content.replace(_recq_old, _recq_new)
            with open(override_conf, "w", encoding="utf-8") as f:
                f.write(ov_content)
            print("  Patched queue recording MixMonitor (dropped bridged-only flag)")

        # Patch Issabel Time Groups unclosed <select> tag bug in functions.inc.php
        _tc_php = "/var/www/html/admin/modules/timeconditions/functions.inc.php"
        if os.path.exists(_tc_php):
            try:
                _tc_code = open(_tc_php, "r", encoding="utf-8").read()
                _tc_pat = r'(\$html\s*=\s*\$html\."<option value=\\"sun\\" \$default>" \. __\("Sunday"\);\s*)(?!\$html\s*=\s*\$html\.\'</select>\';)(\$html\s*=\s*\$html\.\'</td>\';)'
                if re.search(_tc_pat, _tc_code):
                    _tc_code = re.sub(_tc_pat, r"\1$html = $html.'</select>';\n    \2", _tc_code)
                    open(_tc_php, "w", encoding="utf-8").write(_tc_code)
                    print("  Patched Issabel Time Groups unclosed select tag in functions.inc.php")
            except Exception:
                pass

    # Update [ext-external-failover] with smart alternate dongle selection
    content = re.sub(r'\[ext-external-failover\].*?(?=\n\[|\Z)', '', content, flags=re.DOTALL)
    failover_stub = """
[ext-external-failover]
; Sokrat Call Center Failover to External Mobile Number (Direct Bridge)
; Supports:
;   1. Explicit Dongle: ext-external-failover,01011719380/dongle1,1 OR ext-external-failover,01011719380@dongle1,1
;   2. Automatic Outbound Routing with Smart Alternate Dongle Selection
exten => _[0-9+*#].!,1,NoOp(=== SOKRAT FAILOVER: Target '${EXTEN}' for Customer '${CALLERID(num)}' ===)
same => n,Set(CUST_NUM=${CALLERID(num)})
same => n,Set(RAW_TARGET=${EXTEN})
same => n,Set(TARGET_NUM=${CUT(RAW_TARGET,/,1)})
same => n,Set(TARGET_NUM=${CUT(TARGET_NUM,@,1)})
same => n,Set(EXPLICIT_DONGLE=${CUT(RAW_TARGET,/,2)})
same => n,ExecIf($["${EXPLICIT_DONGLE}"=""]?Set(EXPLICIT_DONGLE=${CUT(RAW_TARGET,@,2)}))
same => n,Set(__FAILOVER_DEST=${TARGET_NUM})
same => n,Set(CDR(userfield)=Failover: ${RAW_TARGET})
same => n,GotoIf($["${EXPLICIT_DONGLE}"!="" & "${EXPLICIT_DONGLE}"!="auto" & "${EXPLICIT_DONGLE}"!="none"]?dial_explicit:auto_select)

same => n(dial_explicit),NoOp(Dialing explicitly via Dongle/${EXPLICIT_DONGLE}/${TARGET_NUM})
same => n,Dial(Dongle/${EXPLICIT_DONGLE}/${TARGET_NUM},60)
same => n,Hangup()

same => n(auto_select),NoOp(Auto-selecting outbound path for ${TARGET_NUM})
same => n,Set(IN_DONGLE=${CUT(CHANNEL,-,1)})
same => n,Set(IN_DONGLE=${CUT(IN_DONGLE,/,2)})
same => n,Set(TARGET_DONGLE=dongle1)
same => n,ExecIf($["${IN_DONGLE}"="dongle1"]?Set(TARGET_DONGLE=dongle0))
same => n,NoOp(Auto-selected alternate dongle: ${TARGET_DONGLE} (incoming was: ${IN_DONGLE}))
same => n,Dial(Dongle/${TARGET_DONGLE}/${TARGET_NUM},60)
same => n,GotoIf($["${DIALSTATUS}"="ANSWER"]?done)
same => n,Dial(Local/${TARGET_NUM}@outbound-allroutes/n,60)
same => n(done),Hangup()
"""
    content = content.rstrip() + "\n\n" + failover_stub.strip() + "\n"

    # Sanitize [from-dongle-custom] so DONGLE_TARGET and cdr-cause-capture execute for all call entries
    content = re.sub(
        r'exten => s,1,Set\(DONGLE_TARGET=\$\{DONGLENAME\}\)\s*\n\s*same => n,Set\(CHANNEL\(hangup_handler_push\)=cdr-cause-capture,s,1\)\s*\n\s*same => n,ExecIf\(\$\["\$\{MY_SIM_NUMBER\}" = "" \| "\$\{MY_SIM_NUMBER\}" = "\+1234567890"\]\?Set\(MY_SIM_NUMBER=\)\)\s*\n\s*same => n\(process\),NoOp\(--- Incoming call from Dongle \$\{DONGLENAME\} \(EXTEN: \$\{EXTEN\}\) ---\)',
        'exten => s,1,Goto(s,process)\nsame => n(process),NoOp(--- Incoming call from Dongle ${DONGLENAME} (EXTEN: ${EXTEN}) ---)\nsame => n,Set(DONGLE_TARGET=${DONGLENAME})\nsame => n,Set(CHANNEL(hangup_handler_push)=cdr-cause-capture,s,1)\nsame => n,ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "+1234567890"]?Set(MY_SIM_NUMBER=))',
        content
    )

    # Strip the legacy PER-DONGLE DSP block from [from-dongle-custom].
    # Audio filtering (RNNOISE / DENOISE / AGC / JITTERBUFFER) must be derived from
    # the CALLING EXTENSION in the trunk predial hook, never from the dongle that
    # happens to carry the call. Leaving the legacy block in place applies the
    # wrong filter to inbound cellular calls and re-applies it again on the
    # outbound leg, so the call is filtered twice with mismatched settings.
    def _strip_dongle_dsp(match):
        body = match.group(0)
        # Remove the contiguous legacy DSP resolution block only.
        body = re.sub(
            r'\n?same => n,NoOp\(--- Resolving DSP for Inbound Dongle \$\{DONGLENAME\} ---\)'
            r'(?:\n?same => n,[^\n]*)*?'
            r'(?=\n?same => n,ExecIf\(\$?\["\$\{MY_SIM_NUMBER\}" = "")',
            '\n',
            body
        )
        # Safety net: drop any remaining per-dongle audio statements in this context.
        body = re.sub(r'\n?same => n,Set\(D_(?:DENOISE|RNNOISE|THRESH|HANG|MINDB|AGC|JB)=[^\n]*', '', body)
        body = re.sub(r'\n?same => n,ExecIf\(\$?\["\$\{D_[^"]*"[^\n]*', '', body)
        body = re.sub(r'\n?same => n,Set\((?:RNNOISE|DENOISE|AGC|JITTERBUFFER)\([^\n]*', '', body)
        return body

    content = re.sub(
        r'\[from-dongle-custom\].*?(?=\n\[|\Z)',
        _strip_dongle_dsp,
        content,
        flags=re.DOTALL
    )

    # Ensure Sokrat Universal Trunk Recording (Option B) in [from-dongle-custom]
    if 'Option B' not in content:
        content = re.sub(
            r'same => n\(skip_cid\),\s*GotoIf\(\$\["\$\{MY_SIM_NUMBER\}" != "" & "\$\{MY_SIM_NUMBER\}" != "s" & "\$\{MY_SIM_NUMBER\}" != "\+1234567890"\]\?goto_did:goto_s\)',
            'same => n(skip_cid),NoOp(--- Sokrat Universal Trunk Recording (Option B) ---)\n'
            'same => n,Set(NOW=${EPOCH})\n'
            'same => n,Set(__DAY=${STRFTIME(${NOW},,%d)})\n'
            'same => n,Set(__MONTH=${STRFTIME(${NOW},,%m)})'
            '\nsame => n,Set(__YEAR=${STRFTIME(${NOW},,%Y)})'
            '\nsame => n,Set(__TIMESTR=${YEAR}${MONTH}${DAY}-${STRFTIME(${NOW},,%H%M%S)})'
            '\nsame => n,Set(__FROMEXTEN=${IF($[${LEN(${CALLERID(num)})}]?${CALLERID(num)}:unknown)})'
            '\nsame => n,Set(__CALLFILENAME=in-${DONGLENAME}-${FROMEXTEN}-${TIMESTR}-${UNIQUEID})'
            '\nsame => n,Set(__MON_FMT=wav)'
            '\nsame => n,Set(__MIXMON_DIR=/var/spool/asterisk/monitor/)'
            '\nsame => n,Set(MIXMON_OPTS=${IF($["${DB(AUDIO_GLOBALS/recording_mix_opts_dongle)}" != ""]?${DB(AUDIO_GLOBALS/recording_mix_opts_dongle)}:v(1)V(1))})'
            '\nsame => n,MixMonitor(${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME}.${MON_FMT},a${MIXMON_OPTS})'
            '\nsame => n,Set(__REC_STATUS=RECORDING)'
            '\nsame => n,Set(__REC_POLICY_MODE=always)'
            '\nsame => n,Set(__SOKRAT_REC_FILE=${CALLFILENAME}.${MON_FMT})'
            '\nsame => n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})'
            '\nsame => n,GotoIf($["${MY_SIM_NUMBER}" != "" & "${MY_SIM_NUMBER}" != "s" & "${MY_SIM_NUMBER}" != "+1234567890"]?goto_did:goto_s)',
            content
        )

    # Ensure recording file retention in cdr-cause-capture
    if 'SOKRAT_REC_FILE' not in content:
        content = re.sub(
            r'\[cdr-cause-capture\]\s*\n\s*;[^\n]*\s*\n\s*;[^\n]*\s*\n\s*exten => s,1,Set\(CDR\(userfield\)=\$\{HANGUPCAUSE\}\)\s*\n\s*same => n,Return\(\)',
            '[cdr-cause-capture]\n'
            '; Persist the Q.850 hangup cause on monitored channels so Call History can\n'
            '; distinguish busy / no-answer / congestion instead of relying on driver defaults.\n'
            'exten => s,1,Set(CDR(userfield)=${HANGUPCAUSE})\n'
            'same => n,ExecIf($["${CDR(recordingfile)}"="" & "${CALLFILENAME}"!=""]?Set(CDR(recordingfile)=${CALLFILENAME}.wav))\n'
            'same => n,ExecIf($["${CDR(recordingfile)}"="" & "${SOKRAT_REC_FILE}"!=""]?Set(CDR(recordingfile)=${SOKRAT_REC_FILE}))\n'
            'same => n,Return()',
            content
        )

    # Preserve the federation call id in the CDR userfield while appending the
    # Q.850 cause. Calls that cross the federation carry SOKRAT_FED:<id>[:leg]
    # and the union view dedups the mirrored leg by that id.
    if 'FED_UF' not in content:
        def _fed_cause(match):
            return (match.group(1)
                    + 'Set(FED_UF=${CDR(userfield)})\n'
                    + 'same => n,ExecIf($["${FED_UF:0:10}" != "SOKRAT_FED"]?Set(CDR(userfield)=${HANGUPCAUSE}))\n'
                    + 'same => n,ExecIf($["${FED_UF:0:10}" = "SOKRAT_FED"]?Set(CDR(userfield)=${FED_UF}|${HANGUPCAUSE}))')
        content = re.sub(
            r'(\[cdr-cause-capture\][\s\S]*?exten => s,1,)Set\(CDR\(userfield\)=\$\{HANGUPCAUSE\}\)',
            _fed_cause,
            content,
            count=1
        )

    # Ensure supervisor spy codes resolve the live WebRTC/mobile leg. FreePBX
    # stores a forked dial string as "SIP/<ext>&PJSIP/<ext>"; ChanSpy accepts
    # one prefix, so prefer the active PJSIP channel and cut the list to its
    # first entry. Existing installs upgraded from older releases only have
    # the raw DEVICE dial string, so fix each code independently and skip any
    # code that already carries the normalisation.
    for _spy_code in ('222', '223', '224'):
        _spy_need = ('exten => _' + _spy_code + 'X.,n,GotoIf($["${spyee_dial}" = ""]?fallback)')
        if _spy_need not in content:
            continue
        if ('exten => _' + _spy_code + 'X.,n,ExecIf($["${CHANNELS(^PJSIP/${EXTEN:3}-)}"') in content:
            continue
        content = content.replace(
            _spy_need,
            _spy_need + '\n'
            + 'exten => _' + _spy_code + 'X.,n,ExecIf($["${CHANNELS(^PJSIP/${EXTEN:3}-)}" != ""]?Set(spyee_dial=PJSIP/${EXTEN:3}))\n'
            + 'exten => _' + _spy_code + 'X.,n,Set(spyee_dial=${CUT(spyee_dial,&,1)})',
            1
        )

    # Ensure ChanSpy volume boost for supervisor listening (qv(2))
    content = re.sub(r'ChanSpy\(([^,)]+),q\)', r'ChanSpy(\1,qv(2))', content)
    content = re.sub(r'ChanSpy\(([^,)]+),qw\)', r'ChanSpy(\1,qwv(2))', content)
    content = re.sub(r'ChanSpy\(([^,)]+),qB\)', r'ChanSpy(\1,qBv(2))', content)

    with open(conf_path, "w", encoding="utf-8") as f:
        f.write(content)
    print("  Dialplan successfully sanitized in extensions_custom.conf")
except Exception as e:
    print(f"  Warning: Dialplan sanitization encountered: {e}")
PYEOF
    if [ -f "$INSTALL_DIR/scripts/sokrat-campon.py" ]; then
        mkdir -p /var/lib/asterisk/agi-bin
        cp "$INSTALL_DIR/scripts/sokrat-campon.py" /var/lib/asterisk/agi-bin/sokrat-campon.py
        chmod +x /var/lib/asterisk/agi-bin/sokrat-campon.py
        chown asterisk:asterisk /var/lib/asterisk/agi-bin/sokrat-campon.py
    fi

    # Sokrat Dynamic Call Control Codes Include
    touch /etc/asterisk/extensions_sokrat_callcodes.conf
    chown asterisk:asterisk /etc/asterisk/extensions_sokrat_callcodes.conf 2>/dev/null || true
    chmod 644 /etc/asterisk/extensions_sokrat_callcodes.conf 2>/dev/null || true

    if ! grep -qF '#include extensions_sokrat_callcodes.conf' /etc/asterisk/extensions_custom.conf 2>/dev/null; then
        echo '' >> /etc/asterisk/extensions_custom.conf
        echo '; Sokrat Dynamic Call Control Codes' >> /etc/asterisk/extensions_custom.conf
        echo '#include extensions_sokrat_callcodes.conf' >> /etc/asterisk/extensions_custom.conf
    fi
    if ! grep -qF 'include => sokrat-call-codes-custom' /etc/asterisk/extensions_custom.conf 2>/dev/null; then
        sed -i '/\[from-internal-custom\]/a include => sokrat-call-codes-custom' /etc/asterisk/extensions_custom.conf
    fi

    # Sokrat built-in supervisor softphone dialplan include
    touch /etc/asterisk/extensions_sokrat_supervise.conf
    chown asterisk:asterisk /etc/asterisk/extensions_sokrat_supervise.conf 2>/dev/null || true
    chmod 644 /etc/asterisk/extensions_sokrat_supervise.conf 2>/dev/null || true

    if ! grep -qF '#include extensions_sokrat_supervise.conf' /etc/asterisk/extensions_custom.conf 2>/dev/null; then
        echo '' >> /etc/asterisk/extensions_custom.conf
        echo '; Sokrat Built-in Supervisor Softphone' >> /etc/asterisk/extensions_custom.conf
        echo '#include extensions_sokrat_supervise.conf' >> /etc/asterisk/extensions_custom.conf
    fi

    # Hand Issabel's own feature codes back to Issabel. The Sokrat directed-pickup
    # patterns (_*X., _*1X., _*8X.) match every *<code>, and Asterisk drops a
    # literal extension that arrives through an include once the context already
    # holds a matching pattern - so Issabel's codes (*97 my voicemail, *72 call
    # forward, *78 DND, ...) were swallowed by the pickup rule. Each code is
    # declared as a LITERAL inside [from-internal-custom] instead, and a literal
    # always wins over a pattern in the same context. The Issabel codes that
    # take an argument (*98<mailbox>, *72<ext>, ...) need the same fix and are
    # declared as a pattern there as well: a more specific pattern wins over
    # _*X. in the same context, and the Sokrat directed pickup is kept for the
    # numbers that are a registered extension.
    if [ -f "$INSTALL_DIR/lib/feature-code-hand-off.js" ]; then
        (cd "$INSTALL_DIR" && node lib/feature-code-hand-off.js) || echo "  Warning: feature-code hand-off sync failed"
    else
        echo "  Warning: missing $INSTALL_DIR/lib/feature-code-hand-off.js; feature codes may be shadowed"
    fi


    # Tenant gateway readiness: shared push context, installation id and
    # endpoint manifest. The dialplan is reloaded by the block below.
    if [ -x "$INSTALL_DIR/scripts/sokrat-gateway-readiness.sh" ]; then
        "$INSTALL_DIR/scripts/sokrat-gateway-readiness.sh" --apply --no-reload || echo "  Warning: gateway readiness reported problems; see the output above."
    else
        echo "  Warning: missing $INSTALL_DIR/scripts/sokrat-gateway-readiness.sh; gateway readiness was not refreshed."
    fi

    # Ensure Sokrat Reverse Tunnel client (frpc) is available
    if [ -f "$INSTALL_DIR/scripts/install-gateway-media-deps.sh" ]; then
        bash "$INSTALL_DIR/scripts/install-gateway-media-deps.sh" || echo "  Warning: reverse TLS media dependencies require attention before pairing"
    fi
    if [ -f "$INSTALL_DIR/scripts/install-webrtc-wake.py" ]; then
        # Repair managed metadata even when content is unchanged, then test access
        # as Asterisk. Never chmod the root-owned dispatcher to root-only 0750.
        python3 "$INSTALL_DIR/scripts/install-webrtc-wake.py" --apply --no-reload --verify-access || echo "  Warning: mobile incoming wake is NOT verified; review dispatcher/config permissions and compiler output"
        if ! grep -q "post(candidate, '/api/gateway/incoming-call'" /usr/local/bin/sokrat-webrtc-wake-dispatch.py 2>/dev/null; then
            echo "  Warning: installed wake dispatcher is missing the parallel incoming-call push; review compiler output" >&2
        fi
        if [ -f "$INSTALL_DIR/systemd/sokrat-webrtc-wake-apply.path" ]; then
            install -m 0644 "$INSTALL_DIR/systemd/sokrat-webrtc-wake-apply.service" /etc/systemd/system/sokrat-webrtc-wake-apply.service
            install -m 0644 "$INSTALL_DIR/systemd/sokrat-webrtc-wake-apply.path" /etc/systemd/system/sokrat-webrtc-wake-apply.path
            systemctl daemon-reload
            systemctl enable --now sokrat-webrtc-wake-apply.path >/dev/null 2>&1 || echo "  Warning: could not enable the WebRTC wake refresh watcher"
        fi
    fi
    if [ -f "$INSTALL_DIR/systemd/sokrat-dialplan-reload.path" ]; then
        install -m 0644 "$INSTALL_DIR/systemd/sokrat-dialplan-reload.service" /etc/systemd/system/sokrat-dialplan-reload.service
        install -m 0644 "$INSTALL_DIR/systemd/sokrat-dialplan-reload.path" /etc/systemd/system/sokrat-dialplan-reload.path
        systemctl daemon-reload
        systemctl enable --now sokrat-dialplan-reload.path >/dev/null 2>&1 || echo "  Warning: could not enable the dialplan reload watcher"
    fi
    if ! command -v frpc &>/dev/null && [ ! -x /usr/local/bin/frpc ]; then
        echo "  Ensuring Sokrat Reverse Tunnel client (frpc) is installed..."
        FRPC_SRC=""
        for candidate in             "$INSTALL_DIR/installer-bundle/binaries/frpc"             "/tmp/sokrat-repo/installer-bundle/binaries/frpc"; do
            if [ -f "$candidate" ]; then
                FRPC_SRC="$candidate"
                break
            fi
        done
        if [ -n "$FRPC_SRC" ]; then
            install -m 0755 "$FRPC_SRC" /usr/local/bin/frpc
        else
            sokrat_install_frpc_online || true
        fi
    fi
    asterisk -rx "dialplan reload" >/dev/null 2>&1 || true
fi

# 5.1 Repair WebRTC transports and all existing CRM/WebRTC AORs
# 5.1 Ensure Asterisk WebRTC combined certificate contains private key
CERT_PATH="/etc/asterisk/keys/asterisk.pem"
KEY_PATH="/etc/asterisk/keys/asterisk.key"
if [ -f "$CERT_PATH" ] && [ -f "$KEY_PATH" ]; then
    if ! grep -q "PRIVATE KEY" "$CERT_PATH" 2>/dev/null; then
        echo "  Merging private key into $CERT_PATH for WebRTC DTLS compatibility..."
        cat "$KEY_PATH" >> "$CERT_PATH"
        chown asterisk:asterisk "$CERT_PATH" "$KEY_PATH" 2>/dev/null || true
        chmod 640 "$CERT_PATH" "$KEY_PATH" 2>/dev/null || true
    fi
fi

echo "[5.1/7] Repairing WebRTC/PJSIP transports and extension registration settings..."
WEBRTC_REPAIR_SCRIPT="$INSTALL_DIR/scripts/configure-webrtc-pjsip.sh"
if [ -x "$WEBRTC_REPAIR_SCRIPT" ]; then
    SKIP_ASTERISK_RELOAD=1 "$WEBRTC_REPAIR_SCRIPT"
else
    echo "  Warning: missing $WEBRTC_REPAIR_SCRIPT; WebRTC repair skipped."
fi
if [ -f "$INSTALL_DIR/scripts/sanitize-pjsip-transports.sh" ]; then
    bash "$INSTALL_DIR/scripts/sanitize-pjsip-transports.sh" || echo "  Warning: PJSIP transport sanitizer reported an error"
fi
if [ -f "$INSTALL_DIR/systemd/sokrat-pjsip-transport-sanitize.path" ]; then
    install -m 0644 "$INSTALL_DIR/systemd/sokrat-pjsip-transport-sanitize.service" /etc/systemd/system/sokrat-pjsip-transport-sanitize.service
    install -m 0644 "$INSTALL_DIR/systemd/sokrat-pjsip-transport-sanitize.path" /etc/systemd/system/sokrat-pjsip-transport-sanitize.path
    systemctl daemon-reload
    systemctl enable --now sokrat-pjsip-transport-sanitize.path >/dev/null 2>&1 || echo "  Warning: could not enable the PJSIP transport sanitizer watcher"
fi

# 10x — Overlay VPN clients (ZeroTier / Tailscale) for remote management
echo "  [10x] Installing overlay VPN clients (ZeroTier / Tailscale)..."
install_overlay_vpn_clients() {
    # Provider installation is independent from the gateway transport. `auto`
    # preserves the historical default: install providers for legacy PBXs but
    # not for openvpn-frp. `true` installs/starts them even with openvpn-frp;
    # `false` never installs them. Existing providers are never removed.
    case "$SOKRAT_INSTALL_VPN_CLIENTS" in
        false)
            echo "  Overlay VPN provider installation skipped: SOKRAT_INSTALL_VPN_CLIENTS=false"
            return 0
            ;;
        auto)
            if [ "$SOKRAT_TRANSPORT" = "openvpn-frp" ]; then
                echo "  Overlay VPN skipped: SOKRAT_TRANSPORT=openvpn-frp (set SOKRAT_INSTALL_VPN_CLIENTS=true to install providers for other uses)"
                return 0
            fi
            ;;
    esac
    local pkg_mgr=""
    if command -v dnf >/dev/null 2>&1; then
        pkg_mgr="dnf"
    elif command -v yum >/dev/null 2>&1; then
        pkg_mgr="yum"
    else
        echo "  no dnf/yum available - skipping overlay VPN installation"
        return 0
    fi

    # Tailscale is not shipped in the base Rocky/RHEL repositories
    if ! command -v tailscale >/dev/null 2>&1; then
        local os_major="8"
        if [ -r /etc/os-release ]; then
            os_major=$(awk -F= '/^VERSION_ID=/{gsub(/"/,"",$2); split($2,v,"."); print v[1]; exit}' /etc/os-release)
        fi
        if $pkg_mgr config-manager --add-repo "https://pkgs.tailscale.com/stable/rhel/${os_major}/tailscale.repo" >/dev/null 2>&1; then
            echo "  tailscale repository added"
        else
            mkdir -p /etc/yum.repos.d
            cat > /etc/yum.repos.d/sokrat-tailscale.repo << REPOEOF
[tailscale]
name=tailscale
baseurl=https://pkgs.tailscale.com/stable/rhel/${os_major}
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=https://pkgs.tailscale.com/stable/rhel/${os_major}/tailscale.gpg
REPOEOF
            echo "  tailscale repository file written"
        fi
    fi

    if command -v zerotier-cli >/dev/null 2>&1; then
        echo "  zerotier-one already installed"
    elif $pkg_mgr install -y zerotier-one >/dev/null 2>&1; then
        echo "  zerotier-one installed"
    else
        echo "  WARNING: could not install zerotier-one (continuing)"
    fi
    if command -v tailscale >/dev/null 2>&1; then
        echo "  tailscale already installed"
    elif $pkg_mgr install -y tailscale >/dev/null 2>&1; then
        echo "  tailscale installed"
    else
        echo "  WARNING: could not install tailscale (continuing)"
    fi

    # Enable *and start* both services. The bundled zero-touch RPMs carry no
    # post-install scriptlet, so an install that only ran `enable` left the
    # daemons stopped. ZeroTier then had no zerotier-one.port file and every
    # CLI call failed with "missing port and zerotier-one.port not found".
    # Wait for ZeroTier's port file so the GUI can join a network immediately.
    start_overlay_service() {
        local unit="$1" label="$2" port_file="${3:-}"
        local i
        systemctl enable "$unit" >/dev/null 2>&1 || true
        systemctl start "$unit" >/dev/null 2>&1 || true
        for i in $(seq 1 30); do
            if systemctl is-active --quiet "$unit"; then
                if [ -z "$port_file" ] || [ -s "$port_file" ]; then
                    echo "  $label service is running"
                    return 0
                fi
            fi
            sleep 0.5
        done
        echo "  WARNING: $label service is not ready (check: journalctl -u $unit -n 50)"
        return 0
    }
    if command -v zerotier-cli >/dev/null 2>&1; then
        start_overlay_service zerotier-one.service "ZeroTier" /var/lib/zerotier-one/zerotier-one.port
    else
        echo "  WARNING: zerotier-cli is not installed; ZeroTier was not started"
    fi
    if command -v tailscale >/dev/null 2>&1; then
        start_overlay_service tailscaled.service "Tailscale"
    else
        echo "  WARNING: tailscale is not installed; tailscaled was not started"
    fi
    echo "  overlay VPN services running - join the networks from Settings -> Overlay VPN"
}
install_overlay_vpn_clients

# [10w] Embedded WireGuard server for the Sokrat mobile direct-PBX path.
# Upgraded hosts must reach the same state as a fresh install: without
# /etc/sokrat/wg-admission.json the gateway's admission calls fail with 503 and
# the direct path never works. Additive only - an existing wg0.conf, key,
# admission token and firewall layout are preserved.
echo "  [10w] Configuring embedded WireGuard server..."
WIREGUARD_HELPER="$INSTALL_DIR/scripts/wireguard-server.sh"
if [ ! -f "$WIREGUARD_HELPER" ] && [ -n "${SELF_PATH:-}" ] && [ -f "$(dirname "$SELF_PATH")/wireguard-server.sh" ]; then
    WIREGUARD_HELPER="$(dirname "$SELF_PATH")/wireguard-server.sh"
fi
if [ ! -f "$WIREGUARD_HELPER" ]; then
    echo "  ERROR: Missing shared WireGuard server setup: $WIREGUARD_HELPER" >&2
    exit 1
fi
# shellcheck source=scripts/wireguard-server.sh
. "$WIREGUARD_HELPER"
install_wireguard_server

# [10y] NetworkManager - the GUI network manager changes the DHCP / static
# state of the physical interfaces with nmcli, so NetworkManager has to be
# installed and running.
echo "  [10y] Checking NetworkManager..."
if command -v nmcli >/dev/null 2>&1; then
    echo "  NetworkManager already installed"
elif command -v dnf >/dev/null 2>&1; then
    if dnf install -y NetworkManager >/dev/null 2>&1; then
        echo "  NetworkManager installed"
    else
        echo "  WARNING: could not install NetworkManager (continuing)"
    fi
elif command -v yum >/dev/null 2>&1; then
    if yum install -y NetworkManager >/dev/null 2>&1; then
        echo "  NetworkManager installed"
    else
        echo "  WARNING: could not install NetworkManager (continuing)"
    fi
else
    echo "  WARNING: no dnf/yum available - the network manager will be limited"
fi
if systemctl list-unit-files NetworkManager.service >/dev/null 2>&1; then
    systemctl enable NetworkManager >/dev/null 2>&1 || true
    systemctl start NetworkManager >/dev/null 2>&1 || true
    if systemctl is-active --quiet NetworkManager; then
        echo "  NetworkManager enabled and running"
    else
        echo "  WARNING: NetworkManager is not running (continuing)"
    fi
fi


# [10z] Disable the host firewall
# The PBX needs a wide range of ports (SIP signalling, the RTP range, the
# WebRTC softphone, the CRM endpoints and the web UI) and a firewalld rule
# that is one port short silently breaks the calls, so the installers turn
# the local firewall off. The host is then reachable on every port.
echo "  [10z] Disabling the firewall..."
if systemctl list-unit-files firewalld.service >/dev/null 2>&1; then
    firewall-cmd --panic-off >/dev/null 2>&1 || true
    systemctl stop firewalld >/dev/null 2>&1 || true
    systemctl disable firewalld >/dev/null 2>&1 || true
    echo "  firewalld stopped and disabled"
elif command -v firewall-cmd >/dev/null 2>&1; then
    firewall-cmd --panic-off >/dev/null 2>&1 || true
    echo "  firewalld panic mode switched off"
else
    echo "  no firewalld on this host - nothing to disable"
fi
# The legacy iptables services can carry their own rules.
for fwsvc in iptables ip6tables; do
    if systemctl list-unit-files "$fwsvc.service" >/dev/null 2>&1; then
        systemctl stop "$fwsvc" >/dev/null 2>&1 || true
        systemctl disable "$fwsvc" >/dev/null 2>&1 || true
    fi
done
echo "  WARNING: the host firewall is off - every port is exposed to the network"

# 6. Drain/restart Asterisk & Refresh Sokrat Daemons
echo "[6/7] Activating Asterisk binaries and refreshing Sokrat services..."
bash "$(dirname "$DONGLE_HELPER")/enable-dongle-logging.sh" --no-reload
dongle_module_restart_verified 60 asterisk "$MODULES_DIR" || exit 1
systemctl daemon-reload
systemctl start sokrat-asterisk-logrotate.timer

# The media helper scripts are part of the code that was just updated. Restart
# only the Sokrat-managed media units so an already paired PBX runs the new
# helper after the upgrade. The unit file, transport.json, plan, keys and
# credentials are not rewritten, and stopped or unmanaged units are left alone.
# An active managed unit that cannot restart leaves that PBX without media, so
# it is reported as a failure and the upgrade must not claim success.
restart_managed_media_units() {
    local unit_dir="$1" media_unit media_unit_name failed=0
    for media_unit in "$unit_dir"/sokrat-media-*.service; do
        [ -f "$media_unit" ] || continue
        grep -q '^# Managed by Sokrat install-media-link.py' "$media_unit" 2>/dev/null || continue
        media_unit_name=$(basename "$media_unit" .service)
        systemctl is-active --quiet "$media_unit_name" 2>/dev/null || continue
        if systemctl restart "$media_unit_name" >/dev/null 2>&1; then
            echo "  $media_unit_name restarted with the upgraded media helper"
        else
            echo "  ERROR: $media_unit_name did not restart; its saved transport and credentials were not changed" >&2
            failed=1
        fi
    done
    return "$failed"
}
# Paired PBX: refresh the managed frpc unit, watchdog, transport label and
# frpc login retry. Never restarts frpc or media, so live calls are untouched.
if [ -f /etc/sokrat/gateway-tunnel-v2.json ] && [ -f "$INSTALL_DIR/lib/gateway-tunnel.js" ]; then
    SOKRAT_TUNNEL_LIB="$INSTALL_DIR/lib/gateway-tunnel.js" node -e 'console.log("  gateway tunnel upkeep: " + JSON.stringify(require(process.env.SOKRAT_TUNNEL_LIB).upgrade()))' \
        || echo "  Warning: gateway tunnel upkeep failed; the existing tunnel keeps running" >&2
fi

MEDIA_RESTART_FAILED=0
restart_managed_media_units /etc/systemd/system || MEDIA_RESTART_FAILED=1

# Decommission obsolete local whisper service and files
if systemctl is-active --quiet sokrat-whisper.service 2>/dev/null; then
    systemctl stop sokrat-whisper.service 2>/dev/null || true
    systemctl disable sokrat-whisper.service 2>/dev/null || true
fi
rm -f /etc/systemd/system/sokrat-whisper.service 2>/dev/null || true
rm -rf /opt/sokrat-stt /var/lib/sokrat-stt/models 2>/dev/null || true
if [ -f /etc/systemd/system/sokrat-stt.service ]; then
    sed -i 's/ sokrat-whisper\.service//g' /etc/systemd/system/sokrat-stt.service 2>/dev/null || true
fi

# Decommission Webmin service and repo if present
if systemctl is-active --quiet webmin 2>/dev/null || systemctl is-enabled --quiet webmin 2>/dev/null; then
    systemctl stop webmin 2>/dev/null || true
    systemctl disable webmin 2>/dev/null || true
fi
rm -f /etc/systemd/system/webmin.service /usr/lib/systemd/system/webmin.service 2>/dev/null || true

# Retire the removed Python dongle-autoconfig timer. Its slot map is still used
# by the application runtime, but the script and units are gone in this release.
if [ -f /etc/systemd/system/sokrat-dongle-autoconfig.timer ] || [ -f /etc/systemd/system/sokrat-dongle-autoconfig.service ]; then
    systemctl disable --now sokrat-dongle-autoconfig.timer 2>/dev/null || true
    systemctl stop sokrat-dongle-autoconfig.service 2>/dev/null || true
    rm -f /etc/systemd/system/sokrat-dongle-autoconfig.service /etc/systemd/system/sokrat-dongle-autoconfig.timer
    systemctl daemon-reload 2>/dev/null || true
    echo "  Retired legacy dongle autoconfig timer (slot map preserved)"
fi
rm -f /etc/yum.repos.d/webmin.repo /etc/yum.repos.d/sokrat-webmin.repo 2>/dev/null || true

systemctl daemon-reload 2>/dev/null || true

# --- Apache: HTTP/2 + Brotli for the dashboard vhosts (idempotent) ---
if [ -f /etc/httpd/conf.d/ssl.conf ] && ! grep -q 'Protocols h2 http/1.1' /etc/httpd/conf.d/ssl.conf 2>/dev/null; then
    sed -i 's/^SSLEngine on$/SSLEngine on\n    Protocols h2 http\/1.1/' /etc/httpd/conf.d/ssl.conf 2>/dev/null || true
    echo "  Apache: HTTP/2 enabled on the HTTPS vhost"
fi
if [ -f /etc/httpd/conf.d/dashboard.conf ] && ! grep -q 'BROTLI_COMPRESS' /etc/httpd/conf.d/dashboard.conf 2>/dev/null; then
    sed -i '1i <IfModule mod_brotli.c>\n    AddOutputFilterByType BROTLI_COMPRESS text/html text/plain text/css application\/javascript application\/json image\/svg+xml\n    BrotliCompressionQuality 5\n</IfModule>\n' /etc/httpd/conf.d/dashboard.conf 2>/dev/null || true
    echo "  Apache: Brotli compression enabled"
fi
if ! grep -q 'BROTLI_COMPRESS' /etc/httpd/conf.d/ssl.conf 2>/dev/null; then
    sed -i 's/^SSLEngine on$/SSLEngine on\n    <IfModule mod_brotli.c>\n    AddOutputFilterByType BROTLI_COMPRESS text\/html text\/css application\/javascript application\/json image\/svg+xml\n    BrotliCompressionQuality 5\n    <\/IfModule>/' /etc/httpd/conf.d/ssl.conf 2>/dev/null || true
fi
if command -v httpd >/dev/null 2>&1; then
    httpd -t >/dev/null 2>&1 && systemctl reload httpd 2>/dev/null || true
fi

# NTP + UTC hardware clock (idempotent): repairs servers installed with
# --nontp or a local-time RTC, whose clock drifts by the zone offset per boot.
TIME_SYNC_HELPER="$INSTALL_DIR/scripts/time-sync.sh"
[ -f "$TIME_SYNC_HELPER" ] || TIME_SYNC_HELPER="$(dirname "$0")/time-sync.sh"
if [ -f "$TIME_SYNC_HELPER" ]; then
    . "$TIME_SYNC_HELPER"
    sokrat_time_sync_configure
else
    echo "  WARNING: Missing time sync helper: $TIME_SYNC_HELPER" >&2
fi

# Fill only reserved empty slots with modems that are plugged in but were never
# configured; configured sections stay operator-owned and untouched.
echo "  Adopting plugged-in GSM modems into empty dongle slots..."
dongle_config_adopt_present /etc/asterisk/dongle.conf

systemctl restart sokrat-voip.service 2>/dev/null || true
systemctl restart sokrat-stt.service 2>/dev/null || true

# Provision/refresh the recording-only loudness normalizer.
if [ -f "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.service" ] && \
   [ -f "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.timer" ]; then
    install -d -o asterisk -g asterisk -m 0750 /var/lib/sokrat-recording-normalizer
    chmod 0755 "$INSTALL_DIR/scripts/normalize-call-recordings.js" 2>/dev/null || true
    install -m 0644 "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.service" /etc/systemd/system/sokrat-recording-normalize.service
    install -m 0644 "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.timer" /etc/systemd/system/sokrat-recording-normalize.timer
    systemctl daemon-reload
    systemctl enable --now sokrat-recording-normalize.timer 2>/dev/null || true
    echo "  Recording loudness normalizer refreshed"
fi

# Ensure existing trunks prefer carrier early media; new trunks get this from
# the application defaults. This only changes future outbound calls.
if command -v asterisk >/dev/null 2>&1; then
    for trunk_id in $(mysql "${MYSQL_AUTH[@]}" asterisk -Nse "SELECT trunkid FROM trunks" 2>/dev/null || true); do
        asterisk -rx "database put TRUNK ${trunk_id}/dialopts TR" >/dev/null 2>&1 || true
    done
fi

# Provision/refresh Laya without changing the operator's enablement/activity policy.
if [ -f "$INSTALL_DIR/laya/engine.py" ]; then
    chmod +x "$INSTALL_DIR/laya/cli.py" 2>/dev/null || true
    ln -sf "$INSTALL_DIR/laya/cli.py" /usr/local/bin/laya 2>/dev/null || true
    ln -sf "$INSTALL_DIR/laya/cli.py" /usr/local/bin/laya-cli 2>/dev/null || true
    if [ ! -f /etc/systemd/system/sokrat-laya.service ]; then
        cat > /etc/systemd/system/sokrat-laya.service << 'UNIT'
[Unit]
Description=Sokrat Laya GSM Dongle Maintenance & Autonomous Watcher Daemon
After=network.target mariadb.service mysqld.service asterisk.service
Wants=asterisk.service mariadb.service

[Service]
Type=simple
User=root
WorkingDirectory=/opt/sokrat-voip
ExecStart=/usr/bin/python3 /opt/sokrat-voip/laya/engine.py
Restart=always
RestartSec=5
Nice=5
CPUShares=256
Environment=PYTHONPATH=/opt/sokrat-voip
Environment=PYTHONUNBUFFERED=1
Environment=LANG=en_US.UTF-8
Environment=LC_ALL=en_US.UTF-8

[Install]
WantedBy=multi-user.target
UNIT
        systemctl daemon-reload 2>/dev/null || true
        systemctl disable --now sokrat-laya.service
    fi

    dongle_deployment_refresh_laya
fi

# 7. Post-Upgrade Verification
echo "[7/7] Verifying system status..."
sleep 2

echo "--- Asterisk GSM Dongles ---"
if command -v asterisk &>/dev/null && pgrep -x asterisk >/dev/null 2>&1; then
    asterisk -rx "dongle show devices" 2>/dev/null || echo "chan_dongle not yet ready"
fi

# Business customers + per-tenant custom field definitions
mysql "${MYSQL_AUTH[@]}" asterisk -e "
CREATE TABLE IF NOT EXISTS \`sokrat_customer_fields\` (
  \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  \`tenant_id\` INT UNSIGNED NOT NULL,
  \`field_key\` VARCHAR(50) NOT NULL,
  \`label_en\` VARCHAR(100) NOT NULL,
  \`label_ar\` VARCHAR(100) DEFAULT NULL,
  \`field_type\` ENUM('text','textarea','number','date','select','checkbox') NOT NULL DEFAULT 'text',
  \`options_json\` TEXT DEFAULT NULL,
  \`required\` TINYINT(1) NOT NULL DEFAULT 0,
  \`sort_order\` SMALLINT NOT NULL DEFAULT 0,
  \`active\` TINYINT(1) NOT NULL DEFAULT 1,
  \`created_by\` INT UNSIGNED DEFAULT NULL,
  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_sokrat_customer_field\` (\`tenant_id\`, \`field_key\`),
  KEY \`idx_sokrat_customer_fields\` (\`tenant_id\`, \`active\`, \`sort_order\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS \`sokrat_customers\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  \`tenant_id\` INT UNSIGNED NOT NULL,
  \`owner_user_id\` INT UNSIGNED NOT NULL,
  \`name\` VARCHAR(160) NOT NULL,
  \`phone\` VARCHAR(40) DEFAULT NULL,
  \`email\` VARCHAR(255) DEFAULT NULL,
  \`data_json\` JSON DEFAULT NULL,
  \`source\` VARCHAR(40) NOT NULL DEFAULT 'manual',
  \`last_session_id\` CHAR(32) DEFAULT NULL,
  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  \`deleted_at\` DATETIME DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`idx_sokrat_customers_scope\` (\`tenant_id\`, \`owner_user_id\`, \`updated_at\`),
  KEY \`idx_sokrat_customers_phone\` (\`tenant_id\`, \`phone\`),
  KEY \`idx_sokrat_customers_email\` (\`tenant_id\`, \`email\`),
  KEY \`idx_sokrat_customers_session\` (\`last_session_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
" 2>/dev/null || true

echo "--- Sokrat VoIP Service Status ---"
systemctl is-active sokrat-voip.service 2>/dev/null && echo "sokrat-voip: active (running)" || echo "sokrat-voip: inactive"

echo "--- Multi-Server PBX Federation ---"
if [ -f "$INSTALL_DIR/lib/federation-proxy.js" ]; then
    FED_PROXY_HTTP=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/peer/__probe__ 2>/dev/null || true)
    if [ "$FED_PROXY_HTTP" = "302" ] || [ "$FED_PROXY_HTTP" = "401" ]; then
        echo "  Peer panel reverse proxy: ready (HTTP $FED_PROXY_HTTP)"
    else
        echo "  Peer panel reverse proxy: unexpected response (HTTP ${FED_PROXY_HTTP:-none})"
    fi
else
    echo "  Peer panel reverse proxy: module missing"
fi

if [ "$MEDIA_RESTART_FAILED" -eq 1 ]; then
    echo "========================================================"
    echo " ❌ Safe upgrade completed with errors: a managed media service did not restart." >&2
    echo "    Media for that gateway stays offline until the unit is repaired." >&2
    echo "========================================================"
    exit 1
fi
echo "========================================================"
echo " ✅ Safe upgrade completed successfully!"
echo "========================================================"
