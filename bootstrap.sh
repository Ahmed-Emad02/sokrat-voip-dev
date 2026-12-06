#!/bin/bash
# ==============================================================================
# Sokrat VOIP — 1-Command Automated Bootstrap Installer
# Target OS: Rocky Linux 8.x
#
# This bootstrap script collects all user configuration questions FIRST,
# before downloading git, cloning the repository, or installing any packages.
# Once inputs are entered, the entire installation runs unattended.
#
# Usage (run as root on fresh Rocky Linux 8):
#   export SOKRAT_GITHUB_TOKEN=<GitHub token with read access to sokrat-protech/sokrat-voip>
#   curl -fsSL -H "Authorization: token $SOKRAT_GITHUB_TOKEN" \
#     https://raw.githubusercontent.com/sokrat-protech/sokrat-voip/main/bootstrap.sh | SOKRAT_GITHUB_TOKEN=$SOKRAT_GITHUB_TOKEN bash
# ==============================================================================
set -euo pipefail

export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH:-}"

INSTALL_DIR="/opt/sokrat-voip"
REPO_URL="https://github.com/sokrat-protech/sokrat-voip.git"
REPO_BRANCH="main"
SOKRAT_INPUTS_FILE="${SOKRAT_INPUTS_FILE:-/var/lib/sokrat/install-inputs.env}"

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

echo "=================================================================="
echo " Sokrat VOIP — Master Appliance Setup"
echo " Target OS: Rocky Linux 8.x (Issabel 5 & Asterisk 18)"
echo "=================================================================="

# ──────────────────────────────────────────────────────────────────────────────
# Step 1: Collect all interactive input FIRST before downloading anything
# ──────────────────────────────────────────────────────────────────────────────
collect_client_name() {
    local input_fd
    local user_val=""
    local default_name="sokrat"

    if [[ -n "${CLIENT_NAME:-}" ]]; then
        return 0
    fi

    local current_host
    current_host=$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo "")
    if [[ -n "$current_host" && "$current_host" != "localhost" && "$current_host" != "issabel" && "$current_host" != "issabel.local" ]]; then
        default_name="$current_host"
    fi

    if [[ -t 0 ]]; then
        input_fd=0
    elif { exec 3<>/dev/tty; } 2>/dev/null; then
        input_fd=3
    elif [[ -t 1 ]] && { exec 3<>/proc/self/fd/1; } 2>/dev/null; then
        input_fd=3
    elif [[ -t 2 ]] && { exec 3<>/proc/self/fd/2; } 2>/dev/null; then
        input_fd=3
    else
        CLIENT_NAME="$default_name"
        return 0
    fi

    while true; do
        printf "Enter the client name for this server [default: %s]: " "$default_name"
        if ! IFS= read -r -u "$input_fd" user_val; then
            if [[ "$input_fd" -eq 3 ]]; then
                exec 3>&-
            fi
            CLIENT_NAME="$default_name"
            break
        fi

        user_val="$(echo "$user_val" | xargs)"
        if [[ -z "$user_val" ]]; then
            CLIENT_NAME="$default_name"
            break
        fi

        CLIENT_NAME="$user_val"
        break
    done

    if [[ "$input_fd" -eq 3 ]]; then
        exec 3>&-
    fi
}

collect_dongle_count() {
    local input_fd
    local user_val=""
    local default_count=1

    if [[ -n "${NUM_DONGLES:-}" ]]; then
        if [[ "$NUM_DONGLES" =~ ^([0-9]|1[0-9]|2[0-5])$ ]]; then
            return 0
        fi
        echo "Error: NUM_DONGLES must be a number between 0 and 25." >&2
        return 1
    fi

    if [[ -t 0 ]]; then
        input_fd=0
    elif { exec 3<>/dev/tty; } 2>/dev/null; then
        input_fd=3
    elif [[ -t 1 ]] && { exec 3<>/proc/self/fd/1; } 2>/dev/null; then
        input_fd=3
    elif [[ -t 2 ]] && { exec 3<>/proc/self/fd/2; } 2>/dev/null; then
        input_fd=3
    else
        echo "Error: no interactive terminal is available for the dongle count prompt." >&2
        return 1
    fi

    while true; do
        printf "Enter the number of GSM dongles to activate on this server (0-25, 0 = none) [default: %s]: " "$default_count"
        if ! IFS= read -r -u "$input_fd" user_val; then
            if [[ "$input_fd" -eq 3 ]]; then
                exec 3>&-
            fi
            echo >&2
            echo "Error: could not read the GSM dongle count; installation stopped." >&2
            return 1
        fi

        user_val="${user_val//[[:space:]]/}"
        if [[ -z "$user_val" ]]; then
            NUM_DONGLES=$default_count
            break
        fi
        if [[ "$user_val" =~ ^([0-9]|1[0-9]|2[0-5])$ ]]; then
            NUM_DONGLES=$user_val
            break
        fi

        echo "Invalid input '$user_val'. Please enter a number between 0 and 25."
    done

    if [[ "$input_fd" -eq 3 ]]; then
        exec 3>&-
    fi
}

collect_default_setup() {
    local input_fd
    local user_val=""

    if [[ -n "${DEFAULT_SETUP:-}" ]]; then
        case "$(echo "$DEFAULT_SETUP" | tr '[:upper:]' '[:lower:]')" in
            y|yes|1|true)
                DEFAULT_SETUP="yes"
                return 0
                ;;
            n|no|0|false)
                DEFAULT_SETUP="no"
                return 0
                ;;
            *)
                DEFAULT_SETUP="no"
                return 0
                ;;
        esac
    fi

    if [[ -t 0 ]]; then
        input_fd=0
    elif { exec 3<>/dev/tty; } 2>/dev/null; then
        input_fd=3
    elif [[ -t 1 ]] && { exec 3<>/proc/self/fd/1; } 2>/dev/null; then
        input_fd=3
    elif [[ -t 2 ]] && { exec 3<>/proc/self/fd/2; } 2>/dev/null; then
        input_fd=3
    else
        DEFAULT_SETUP="no"
        return 0
    fi

    while true; do
        printf "Apply default setup (10 extensions 101-110, ring group 601, general inbound route)? [y/N]: "
        if ! IFS= read -r -u "$input_fd" user_val; then
            if [[ "$input_fd" -eq 3 ]]; then
                exec 3>&-
            fi
            DEFAULT_SETUP="no"
            break
        fi

        user_val="$(echo "$user_val" | tr '[:upper:]' '[:lower:]' | xargs)"
        if [[ -z "$user_val" || "$user_val" == "n" || "$user_val" == "no" ]]; then
            DEFAULT_SETUP="no"
            break
        elif [[ "$user_val" == "y" || "$user_val" == "yes" ]]; then
            DEFAULT_SETUP="yes"
            break
        fi

        echo "Invalid input '$user_val'. Please enter 'y' for yes or 'n' for no."
    done

    if [[ "$input_fd" -eq 3 ]]; then
        exec 3>&-
    fi
}

# Ask the 3 questions immediately
collect_default_setup
echo " Default setup: $DEFAULT_SETUP"
collect_client_name
echo " Client name: $CLIENT_NAME"
collect_dongle_count
echo " GSM dongles selected: $NUM_DONGLES"

# Save answers to the shared state file so subsequent scripts reuse them
mkdir -p "$(dirname "$SOKRAT_INPUTS_FILE")" 2>/dev/null || true
{
    echo "CLIENT_NAME='${CLIENT_NAME:-}'"
    echo "NUM_DONGLES='${NUM_DONGLES:-}'"
    echo "DEFAULT_SETUP='${DEFAULT_SETUP:-}'"
} > "$SOKRAT_INPUTS_FILE" 2>/dev/null || true
chmod 600 "$SOKRAT_INPUTS_FILE" 2>/dev/null || true

echo "=================================================================="
echo " Inputs saved! Starting unattended automated setup..."
echo " No further interaction is required."
echo "=================================================================="
echo ""

# ──────────────────────────────────────────────────────────────────────────────
# Step 2: Install git and clone repository
# ──────────────────────────────────────────────────────────────────────────────
if ! command -v git &>/dev/null; then
    echo "--> Installing git..."
    dnf install -y git 2>/dev/null || yum install -y git
fi

echo "--> Preparing Sokrat VOIP repository..."
VALID_CLONE=0
if [ -d "$INSTALL_DIR/.git" ] \
   && git -C "$INSTALL_DIR" rev-parse --git-dir >/dev/null 2>&1 \
   && git -C "$INSTALL_DIR" rev-parse --verify HEAD >/dev/null 2>&1 \
   && git -C "$INSTALL_DIR" cat-file -e "HEAD:installer-bundle/install-sokrat.sh" >/dev/null 2>&1; then
    VALID_CLONE=1
fi

if [ "$VALID_CLONE" = "1" ]; then
    echo "  Updating existing clone in $INSTALL_DIR..."
    git -C "$INSTALL_DIR" fetch --depth 1 origin "+refs/heads/$REPO_BRANCH:refs/remotes/origin/$REPO_BRANCH" || exit 1
    git -C "$INSTALL_DIR" checkout -B "$REPO_BRANCH" "origin/$REPO_BRANCH" || exit 1
else
    if [ -e "$INSTALL_DIR" ]; then
        FAILED_DIR="${INSTALL_DIR}.failed-$(date +%Y%m%dT%H%M%SZ)"
        echo "  Moving incomplete checkout to $FAILED_DIR"
        mv "$INSTALL_DIR" "$FAILED_DIR" || exit 1
    fi
    mkdir -p "$(dirname "$INSTALL_DIR")"
    # Only the current tree: the history holds old copies of the offline
    # bundle archives and would roughly double the download.
    command -v git >/dev/null && sokrat_github_auth
    git clone --depth 1 --single-branch --branch "$REPO_BRANCH" "$REPO_URL" "$INSTALL_DIR" || exit 1
fi

if [ ! -f "$INSTALL_DIR/installer-bundle/install-sokrat.sh" ]; then
    echo "ERROR: checkout is missing $INSTALL_DIR/installer-bundle/install-sokrat.sh" >&2
    exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
# Step 3: Run Master Appliance Installer & Sokrat Setup
# ──────────────────────────────────────────────────────────────────────────────
# Prefer the local bundle; allow repository fallback only if a bundled
# component is missing and the internet answers (auto). Set SOKRAT_OFFLINE=1 to
# forbid fallback entirely, or 0 to always allow it.
export SOKRAT_OFFLINE="${SOKRAT_OFFLINE:-auto}"
cd "$INSTALL_DIR/installer-bundle"

echo "--> Launching Master Issabel 5 & Asterisk 18 Setup..."
bash setup-issabel-asterisk.sh

echo "--> Launching Sokrat VOIP Application Setup..."
bash install-sokrat.sh

echo ""
echo "=================================================================="
echo " Sokrat VOIP Appliance Setup Complete!"
echo " Server IP: $(hostname -I | awk '{print $1}' || echo '<your_ip>')"
echo " Dashboard: http://$(hostname -I | awk '{print $1}' || echo '<your_ip>')/"
echo "=================================================================="
