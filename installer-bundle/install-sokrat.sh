#!/bin/bash
# Issabel Dashboard — Automated installer for Issabel 5 / Asterisk 18
# Run as root on a fresh Issabel 5 installation.
# Usage: bash install.sh

set -euo pipefail

export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH:-}"

# VPN-free PBX path: keep legacy overlay behavior for existing installs, but
# never install or enable providers when the operator selected openvpn-frp.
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

INSTALL_DIR=/opt/sokrat-voip
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
PARENT_DIR="$(cd "$SCRIPT_DIR/.." 2>/dev/null && pwd)"

# Offline bundle first. Online repository fallbacks are used only for a
# component the bundle lacks, and only when the internet is reachable:
# SOKRAT_OFFLINE=auto (default) probes once, 1 forbids them, 0 allows them.
SOKRAT_BUNDLE_DIR="$SCRIPT_DIR"
if [ ! -f "$SCRIPT_DIR/bundle-lib.sh" ] && [ -f "$INSTALL_DIR/installer-bundle/bundle-lib.sh" ]; then
    SOKRAT_BUNDLE_DIR="$INSTALL_DIR/installer-bundle"
fi
if [ ! -f "$SOKRAT_BUNDLE_DIR/bundle-lib.sh" ]; then
    echo "ERROR: $SCRIPT_DIR/bundle-lib.sh is missing - the installer cannot read the offline bundle." >&2
    exit 1
fi
# shellcheck disable=SC1091
source "$SOKRAT_BUNDLE_DIR/bundle-lib.sh"
is_offline() { [ "$SOKRAT_OFFLINE" = "1" ]; }
REPO_URL=https://github.com/sokrat-protech/sokrat-voip.git
REPO_BRANCH=${SOKRAT_PBX_BRANCH:-main}
SOFTPHONE_DIR=/opt/sokrat-softphone
SOFTPHONE_REPO_URL=https://github.com/Ahmed-Emad02/sokrat-voice.git
SOFTPHONE_REPO_BRANCH=main
PUSH_GATEWAY_DIR=/opt/sokrat-push-gateway
PUSH_GATEWAY_REPO=https://github.com/Ahmed-Emad02/sokrat-push-gateway.git
NODE_SETUP_URL=https://rpm.nodesource.com/setup_22.x
MYSQL_ROOT_PWD=$(grep -i '^mysqlrootpwd=' /etc/issabel.conf 2>/dev/null | cut -d= -f2- | tr -d '"'\'' ' | xargs 2>/dev/null || true)
echo "============================================"
echo " Sokrat VOIP Installer v1.1.0"
echo " Target: Asterisk 18"
echo "============================================"
# The three installation questions (default setup, client name, number of GSM
# dongles) are asked at the very start of the installation - the offline setup
# script that runs before this one already asked them and stored the answers.
# This file holds the questions and the state file, so both scripts use the
# same wording and the operator only types them once.
if [[ -f "$SCRIPT_DIR/collect-install-inputs.sh" ]]; then
    # shellcheck disable=SC1091
    source "$SCRIPT_DIR/collect-install-inputs.sh"
else
    echo "ERROR: $SCRIPT_DIR/collect-install-inputs.sh is missing - the installer cannot ask for the client name." >&2
    exit 1
fi
collect_install_inputs
echo "============================================"
echo ""

# Configure machine hostname from client name
SYSTEM_HOSTNAME=$(echo "$CLIENT_NAME" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g' | sed -E 's/^-+|-+$//g')
if [[ -z "$SYSTEM_HOSTNAME" ]]; then
    SYSTEM_HOSTNAME="sokrat"
fi
echo "Configuring machine hostname to '$SYSTEM_HOSTNAME'..."
echo "$SYSTEM_HOSTNAME" > /etc/hostname 2>/dev/null || true
hostname "$SYSTEM_HOSTNAME" 2>/dev/null || true
hostnamectl set-hostname "$SYSTEM_HOSTNAME" 2>/dev/null || true

# Fix virtual/physical NIC TCP segmentation offloading corruption and MTU on Rocky 8
for dev in $(ip -o link show | awk -F': ' '{print $2}' | grep -vE '^(lo|docker|veth)'); do
    ethtool -K "$dev" rx off tx off tso off gso off gro off lro off 2>/dev/null || true
    ip link set dev "$dev" mtu 1400 2>/dev/null || true
done

# Ensure reliable public DNS resolution for GitHub, npm, and system repositories
grep -q "8.8.8.8" /etc/resolv.conf 2>/dev/null || echo -e "nameserver 8.8.8.8\nnameserver 1.1.1.1" >> /etc/resolv.conf
sokrat_resolve_offline || exit 2
# ──────────────────────────────────────────────
# Step 1 — System Packages + Disable Fail2Ban + Install Sokrat MOTD
# ──────────────────────────────────────────────
echo "[1/14] Checking system prerequisites..."
# Unpack the bundle if this script runs standalone, then install everything it
# carries that the host still lacks - all packages land here, in step 1, so
# later steps never have to reach a repository for them.
sokrat_extract_prereqs "$SOKRAT_BUNDLE_DIR"
sokrat_rpm_sync
sokrat_pkg_install git || echo "  Warning: git is unavailable; repository updates will not work."
# Federation SSH bootstrap uses sshpass; only that feature depends on it.
sokrat_pkg_install sshpass openssh-clients \
    || echo "  Warning: sshpass is unavailable; federation SSH bootstrap will need it installed manually."

# Announcements in Issabel use picotts.agi, which requires both sox and pico2wave.
PICO_AGI_SOURCE=/var/www/html/admin/modules/announcement/agi-bin/picotts.agi
PICO_AGI_TARGET=/var/lib/asterisk/agi-bin/picotts.agi

# Install pico2wave binary from bundle if not present
if ! command -v pico2wave &>/dev/null && [ ! -x /usr/bin/pico2wave ]; then
    for cand_pico in "$SCRIPT_DIR/binaries" "$INSTALL_DIR/installer-bundle/binaries"; do
        if [ -f "$cand_pico/pico2wave" ]; then
            echo "  Installing pico2wave from offline bundle..."
            cp "$cand_pico/pico2wave" /usr/bin/pico2wave
            chmod +x /usr/bin/pico2wave
            break
        fi
    done
fi

# Install picotts voice assets from bundle if missing
for cand_picotts in "$SCRIPT_DIR/binaries/picotts" "$INSTALL_DIR/installer-bundle/binaries/picotts"; do
    if [ -d "$cand_picotts" ] && [ ! -d /usr/share/picotts/lang ]; then
        echo "  Installing picotts voice assets from bundle..."
        mkdir -p /usr/share/picotts
        cp -r "$cand_picotts/"* /usr/share/picotts/ 2>/dev/null || true
        break
    fi
done

if ! command -v pico2wave &>/dev/null && [ ! -x /usr/bin/pico2wave ]; then
    echo "  Error: picotts installed without the required pico2wave binary" >&2
    exit 1
fi

write_embedded_picotts_agi() {
    local target="$1"
    install -d -o asterisk -g asterisk -m 0755 "$(dirname "$target")"
    cat << 'EOF' > "$target"
#!/usr/bin/env perl

#
# AGI script that uses the SVOX Pico TTS text to speech engine.
#
# Copyright (C) 2015, Steven Mirabito <smirabito@csh.rit.edu>
# Copyright (C) 2011 - 2015, Lefteris Zafiris <zaf.000@gmail.com>
#
# This program is free software, distributed under the terms of
# the GNU General Public License Version 2. See the COPYING file
# at the top of the source tree.
#
# -----
# Usage
# -----
# agi(picotts.agi,"text",[language],[intkey],[speed]): This will invoke the Pico TTS
# engine, render the text string to speech and play it back to the user.
# If 'intkey' is set the script will wait for user input. Any given interrupt keys will
# cause the playback to immediately terminate and the dialplan to proceed to the
# matching extension (this is mainly for use in IVR, see README for examples).
#
# The script invokes PicoSpeaker in order to get the voice data,
# which then stores in a local cache (by default /tmp/) for future use.
#
# Parameters like default language, sample rate, caching and cache dir
# can be set up by altering the following variables:
#
# Default langeuage: $lang
# Speech rate:       $rate
# Voice pitch:       $pitch
# Chace:             $usecache
# Chache directory:  $cachedir
# SoX Version:       $sox_ver
#

use warnings;
use strict;
use Encode qw(decode encode);
use File::Temp qw(tempfile);
use File::Copy qw(move);
use File::Path qw(mkpath);
use Digest::MD5 qw(md5_hex);
$| = 1;

# ----------------------------- #
#   User defined parameters:    #
# ----------------------------- #
# Default language              #
my $lang = "en-US";

# Output speed factor           #
my $speed = 1;

# Use of cache mechanism        #
my $usecache = 1;

# Cache directory path          #
my $cachedir = "/tmp";

# Output audio sample rate      #
# Leave blank to auto-detect    #
my $samplerate = "";

# SoX Version                   #
# Leave blank to auto-detect    #
my $sox_ver = "14";

# Verbose debugging messages    #
my $debug = 0;

# ----------------------------- #

my %AGI;
my @text;
my $fh;
my $tmpname;
my $fexten;
my $sox;
my $pico2wave;
my $intkey  = "";
my $tmpdir  = "/tmp";
my $maxlen  = 4096;
my $timeout = 10;

# Store AGI input #
($AGI{arg_1}, $AGI{arg_2}, $AGI{arg_3}, $AGI{arg_4}) = @ARGV;
while (<STDIN>) {
	chomp;
	last if (!length);
	$AGI{$1} = $2 if (/^agi_(\w+)\:\s+(.*)$/);
}
my $name = " -- $AGI{request}:";

# Sanitising input #
$AGI{arg_1} = decode('utf8', $AGI{arg_1});
for ($AGI{arg_1}) {
	s/[\\|*~<>^\(\)\[\]\{\}[:cntrl:]]/ /g;
	s/\s+/ /g;
	s/^\s|\s$//g;
	die "$name No text passed for synthesis.\n" if (!length);
	# Split input to comply with google tts requirements #
	$_ .= "." unless (/^.+[.,?!:;]$/);
	@text = /.{1,150}[.,?!:;]|.{1,150}\s/g;
}
my $lines = @text;

# Setting language, interrupt keys and speed rate #
if (length($AGI{arg_2})) {
	if ($AGI{arg_2} =~ /^[a-zA-Z]{2}(-[a-zA-Z]{2,6})?$/) {
		$lang = $AGI{arg_2};
	} else {
		warn "$name Invalid language setting. Using default.\n";
	}
}

if (length($AGI{arg_3})) {
	$intkey = "0123456789#*" if ($AGI{arg_3} eq "any");
	$intkey = $AGI{arg_3}    if ($AGI{arg_3} =~ /^[0-9*#]+$/);
}

if (length($AGI{arg_4})) {
	$speed = $AGI{arg_4} if ($AGI{arg_4} =~ /^\d+(\.\d+)?$/);
}

# Check cache path size: dir length + md5 + file extension #
if ($usecache && ((length($cachedir) + 32 + 6) < $maxlen)) {
	mkpath("$cachedir") unless (-d "$cachedir");
} else {
	warn "$name Cache path size exceeds limit. Disabling cache.\n";
	$usecache = 0;
}

# Answer channel if not already answered #
print "CHANNEL STATUS\n";
my @result = checkresponse();
if ($result[0] == 4) {
	print "ANSWER\n";
	@result = checkresponse();
	if ($result[0] != 0) {
		die "$name Failed to answer channel.\n";
	}
}

# Setting filename extension according to sample rate. #
if    (!$samplerate)         { ($fexten, $samplerate) = detect_format(); }
elsif ($samplerate == 12000) { $fexten = "sln12"; }
elsif ($samplerate == 16000) { $fexten = "sln16"; }
elsif ($samplerate == 32000) { $fexten = "sln32"; }
elsif ($samplerate == 44100) { $fexten = "sln44"; }
elsif ($samplerate == 48000) { $fexten = "sln48"; }
else                         { ($fexten, $samplerate) = ("sln", 8000); }

for (my $i=0; $i < $lines; $i++) {
	my $filename;
	my $res;
	my $line = encode('utf8', $text[$i]);
	$line =~ s/^\s+|\s+$//g;
	next if (length($line) == 0);
	if ($debug) {
		warn "$name Text passed for synthesis: $line\n",
			"$name Language: $lang, Interrupt keys: $intkey, Sample rate: $samplerate\n",
			"$name Speed: $speed, Caching: $usecache, Cache dir: $cachedir\n";
	}
	if ($usecache) {
		$filename = md5_hex("$line.$lang.$speed");
		# Stream file from cache if it exists #
		if (-r "$cachedir/$filename.$fexten") {
			warn "$name File already in cache.\n" if ($debug);
			$res = playback("$cachedir/$filename", $intkey);
			die if ($res < 0);
			last if ($res > 0);
			next;
		}
	}

	# Handle interrupts #
	$SIG{'INT'} = \&int_handler;
	$SIG{'HUP'} = \&int_handler;

	($fh, $tmpname) = tempfile("pico_XXXXXX", DIR => $tmpdir, UNLINK => 1);
	
	# Detect required programs #
	if (!$sox || !$pico2wave) {
		$sox    = `/usr/bin/which sox`;
		$pico2wave = `/usr/bin/which pico2wave`;
		# Abort if required programs not found. #
		die "$name sox or pico2wave is missing. Aborting.\n" if (!$sox || !$pico2wave);
		chomp($sox, $pico2wave);
	}
	if (!$sox_ver) {
		$sox_ver = (system("$sox --version > /dev/null 2>&1") == 0) ? 14 : 12;
		warn "$name Found sox version $sox_ver in: $sox, pico2wave in: $pico2wave\n" if ($debug);
	}

	# Convert text to speech and store it in a temporary file #
	system($pico2wave, "-l", $lang, "-w", "$tmpname.wav", $line) == 0
		or die "$name $pico2wave failed: $?\n";
	
	# Convert wav file to 16bit 8Khz or 16kHz mono raw #
	my @soxargs = get_sox_args("$tmpname.wav", "$tmpname.$fexten");
	system(@soxargs) == 0 or die "$name $sox failed: $?\n";
	unlink "$tmpname.wav";

	# Playback and save file in cache #
	$res = playback($tmpname, $intkey);
	die if ($res < 0);
	if ($usecache) {
		warn "$name Saving file $filename to cache\n" if ($debug);
		move("$tmpname.$fexten", "$cachedir/$filename.$fexten");
	} else {
		unlink "$tmpname.$fexten";
	}
	last if ($res > 0);
}
exit;

sub checkresponse {
	my $input = <STDIN>;
	my @values;

	chomp $input;
	if ($input =~ /^200 result=(-?\d+)\s?(.*)$/) {
		warn "$name Command returned: $input\n" if ($debug);
		@values = ("$1", "$2");
	} else {
		$input .= <STDIN> if ($input =~ /^520-Invalid/);
		warn "$name Unexpected result: $input\n";
		@values = (-1, -1);
	}
	return @values;
}

sub playback {
	my ($file, $keys) = @_;
	my @response;

	print "STREAM FILE $file \"$keys\"\n";
	@response = checkresponse();
	if ($response[0] >= 32 && chr($response[0]) =~ /[\w*#]/) {
		warn "$name Got digit ", chr($response[0]), "\n" if ($debug);
		print "SET EXTENSION ", chr($response[0]), "\n";
		checkresponse();
		print "SET PRIORITY 1\n";
		checkresponse();
	} elsif ($response[0] == -1) {
		warn "$name Failed to play $file.\n";
	}
	return $response[0];
}

sub detect_format {
# Detect the sound format used #
	my @format;
	print "GET FULL VARIABLE \${CHANNEL(audionativeformat)}\n";
	my @reply = checkresponse();
	for ($reply[1]) {
		if    (/(silk|sln)12/)                    { @format = ("sln12", 12000); }
		elsif (/(speex|slin|silk)16|g722|siren7/) { @format = ("sln16", 16000); }
		elsif (/(speex|slin|celt)32|siren14/)     { @format = ("sln32", 32000); }
		elsif (/(celt|slin)44/)                   { @format = ("sln44", 44100); }
		elsif (/(celt|slin)48/)                   { @format = ("sln48", 48000); }
		else                                      { @format = ("sln",    8000); }
	}
	return @format;
}

sub get_sox_args {
# Set the appropiate sox cli arguments #
	my ($source_file, $dest_file) = @_;

	my @soxargs = ($sox, $source_file, "-q", "-r", $samplerate, "-t", "raw", $dest_file);
	if ($speed != 1) {
		if ($sox_ver >= 14) {
			push(@soxargs, ("tempo", "-s", $speed));
		} else {
			push(@soxargs, ("stretch", 1/$speed, "80"));
		}
	}
	return @soxargs;
}

sub int_handler {
	die "$name Interrupt signal received, terminating...\n";
}

END {
	if ($tmpname) {
		warn "$name Cleaning temp files.\n" if ($debug);
		unlink glob "$tmpname*";
	}
}
EOF
    chmod 0755 "$target"
}

# Ensure picotts.agi exists in both announcement module and Asterisk agi-bin
if [ ! -f "$PICO_AGI_SOURCE" ] && [ ! -f "$PICO_AGI_TARGET" ]; then
    echo "  Provisioning picotts.agi to $PICO_AGI_SOURCE and $PICO_AGI_TARGET..."
    write_embedded_picotts_agi "$PICO_AGI_SOURCE"
    write_embedded_picotts_agi "$PICO_AGI_TARGET"
elif [ -f "$PICO_AGI_SOURCE" ] && [ ! -f "$PICO_AGI_TARGET" ]; then
    install -d -o asterisk -g asterisk -m 0755 "$(dirname "$PICO_AGI_TARGET")"
    install -o asterisk -g asterisk -m 0755 "$PICO_AGI_SOURCE" "$PICO_AGI_TARGET"
elif [ -f "$PICO_AGI_TARGET" ] && [ ! -f "$PICO_AGI_SOURCE" ]; then
    install -d -o asterisk -g asterisk -m 0755 "$(dirname "$PICO_AGI_SOURCE")"
    install -o asterisk -g asterisk -m 0755 "$PICO_AGI_TARGET" "$PICO_AGI_SOURCE"
else
    install -d -o asterisk -g asterisk -m 0755 "$(dirname "$PICO_AGI_TARGET")"
    install -o asterisk -g asterisk -m 0755 "$PICO_AGI_SOURCE" "$PICO_AGI_TARGET"
fi
perl -c "$PICO_AGI_TARGET" >/dev/null 2>&1

PICO_TEST_WAV="/tmp/sokrat-pico-test-$$.wav"
if ! pico2wave -l en-US -w "$PICO_TEST_WAV" "Sokrat VoIP" || [ ! -s "$PICO_TEST_WAV" ]; then
    rm -f "$PICO_TEST_WAV"
    echo "  Error: Pico TTS synthesis check failed" >&2
    exit 1
fi
rm -f "$PICO_TEST_WAV"
echo "  Announcement TTS dependencies verified"
echo "  System packages installed"
# fail2ban is optional; disable if the unit exists
if systemctl is-enabled fail2ban &>/dev/null; then
    systemctl disable --now fail2ban
    echo "  fail2ban disabled"
else
    echo "  fail2ban not present, skipping"
fi

# ──────────────────────────────────────────────
# Step 2 — Install Node.js 22
# ──────────────────────────────────────────────
echo "[2/14] Installing Node.js 22..."
if command -v node &>/dev/null; then
    echo "  Node.js already installed: $(node -v)"
elif ls "$SCRIPT_DIR"/packages/nodejs-*.rpm 1>/dev/null 2>&1; then
    echo "  Installing Node.js 22 from offline bundle..."
    rpm -Uvh --replacepkgs --nodeps "$SCRIPT_DIR"/packages/nodejs-*.rpm 2>/dev/null || true
    echo "  Node.js installed: $(node -v 2>/dev/null || /usr/bin/node -v)"
elif ls "$INSTALL_DIR"/installer-bundle/packages/nodejs-*.rpm 1>/dev/null 2>&1; then
    echo "  Installing Node.js 22 from offline bundle..."
    rpm -Uvh --replacepkgs --nodeps "$INSTALL_DIR"/installer-bundle/packages/nodejs-*.rpm 2>/dev/null || true
    echo "  Node.js installed: $(node -v 2>/dev/null || /usr/bin/node -v)"
elif [ -f "$SCRIPT_DIR/binaries/node" ]; then
    echo "  Installing Node.js from installer-bundle..."
    cp "$SCRIPT_DIR/binaries/node" /usr/local/bin/node
    chmod +x /usr/local/bin/node
    echo "  Node.js installed: $(/usr/local/bin/node -v)"
elif [ -f "$INSTALL_DIR/installer-bundle/binaries/node" ]; then
    echo "  Installing Node.js from installer-bundle..."
    cp "$INSTALL_DIR/installer-bundle/binaries/node" /usr/local/bin/node
    chmod +x /usr/local/bin/node
    echo "  Node.js installed: $(/usr/local/bin/node -v)"
elif [ -f "/tmp/sokrat-repo/installer-bundle/binaries/node" ]; then
    echo "  Installing Node.js from installer-bundle..."
    cp "/tmp/sokrat-repo/installer-bundle/binaries/node" /usr/local/bin/node
    chmod +x /usr/local/bin/node
    echo "  Node.js installed: $(/usr/local/bin/node -v)"
elif ! is_offline; then
    curl -fsSL -o /tmp/nodesetup.sh "$NODE_SETUP_URL"
    bash /tmp/nodesetup.sh
    dnf --disablerepo="issabel*,remi*,epel*,sokrat*" install -y nodejs 2>/dev/null || yum install -y nodejs
    rm -f /tmp/nodesetup.sh
else
    echo "  ERROR: Node.js is missing from the offline bundle." >&2
    exit 1
fi

# ──────────────────────────────────────────────
# Step 3 — Clone the Repository
# ──────────────────────────────────────────────
echo "[3/14] Cloning repository..."
systemctl stop sokrat-voip 2>/dev/null || true
# Optimize git HTTP settings to prevent SSL_ERROR_SYSCALL on slow/unstable networks
git config --global http.postBuffer 524288000 2>/dev/null || true
git config --global http.lowSpeedLimit 1000 2>/dev/null || true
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
git config --global http.lowSpeedTime 300 2>/dev/null || true

# If files are already present in $INSTALL_DIR (e.g. from bundle or manual extract)
if [ -f "$INSTALL_DIR/server.js" ]; then
    echo "  Application source already present in $INSTALL_DIR, proceeding..."
    cd "$INSTALL_DIR"
elif [ -f "$PARENT_DIR/server.js" ] && [ "$PARENT_DIR" != "$INSTALL_DIR" ]; then
    echo "  Application source detected at $PARENT_DIR, copying to $INSTALL_DIR without re-cloning..."
    mkdir -p "$INSTALL_DIR"
    cp -a "$PARENT_DIR/." "$INSTALL_DIR/"
    cd "$INSTALL_DIR"
elif [ -f "/tmp/sokrat-repo/server.js" ] && [ "/tmp/sokrat-repo" != "$INSTALL_DIR" ]; then
    echo "  Application source detected at /tmp/sokrat-repo, copying to $INSTALL_DIR without re-cloning..."
    mkdir -p "$INSTALL_DIR"
    cp -a "/tmp/sokrat-repo/." "$INSTALL_DIR/"
    cd "$INSTALL_DIR"
elif [ -d "$INSTALL_DIR/.git" ]; then
    echo "  Directory $INSTALL_DIR exists, maintaining local modifications..."
    cd "$INSTALL_DIR"
    git config http.postBuffer 524288000 2>/dev/null || true
    git remote set-url origin "$REPO_URL" 2>/dev/null || true
    if ! is_offline; then
        git fetch --depth 1 origin "$REPO_BRANCH" 2>/dev/null || true
        if git diff-index --quiet HEAD -- 2>/dev/null; then
            git checkout -B "$REPO_BRANCH" "origin/$REPO_BRANCH" 2>/dev/null || true
        fi
    fi
elif is_offline; then
    echo "  ERROR: application source is missing from the offline bundle at $INSTALL_DIR." >&2
    exit 1
else
    if ! git clone --depth 1 --branch "$REPO_BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"; then
        echo "  Shallow clone failed, retrying git clone..."
        git clone --branch "$REPO_BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"
    fi
    cd "$INSTALL_DIR"
fi

# Install Sokrat MOTD & Aliases
echo "  Installing Sokrat MOTD..."
MOTD_SCRIPT="$INSTALL_DIR/scripts/sokrat-motd.sh"
if [ -f "$MOTD_SCRIPT" ]; then
    chmod +x "$MOTD_SCRIPT"
    cp "$MOTD_SCRIPT" /etc/profile.d/sokrat-motd.sh
    chmod +x /etc/profile.d/sokrat-motd.sh
    echo "  Installed Sokrat MOTD to /etc/profile.d/sokrat-motd.sh"
    
    # Silence Issabel banner if it exists
    if [ -f /etc/profile.d/login-info.sh ] && [ ! -f /etc/profile.d/login-info.sh.bak ]; then
        mv /etc/profile.d/login-info.sh /etc/profile.d/login-info.sh.bak
        echo "  Legacy banner backed up to /etc/profile.d/login-info.sh.bak"
    fi
fi
cat > /etc/profile.d/sokrat-aliases.sh << 'EOF'
alias dd='asterisk -rx "dongle show devices"'
EOF
chmod 644 /etc/profile.d/sokrat-aliases.sh

# 3b — Clone / Update Sokrat VOICE (WebRTC Softphone)
echo "  [3b] Cloning Sokrat VOICE (WebRTC Softphone) repository..."
systemctl stop sokrat-softphone 2>/dev/null || true
SOFTPHONE_BUNDLE=""
for candidate in \
    "$SCRIPT_DIR/packages/sokrat-softphone.tar.gz" \
    "$INSTALL_DIR/installer-bundle/packages/sokrat-softphone.tar.gz" \
    "/tmp/sokrat-repo/installer-bundle/packages/sokrat-softphone.tar.gz" \
    "/tmp/installer-bundle/packages/sokrat-softphone.tar.gz"; do
    if [ -f "$candidate" ]; then
        SOFTPHONE_BUNDLE="$candidate"
        break
    fi
done

if [ -f "$SOFTPHONE_DIR/server.js" ]; then
    echo "  Softphone source already present in $SOFTPHONE_DIR, proceeding..."
elif [ -n "$SOFTPHONE_BUNDLE" ]; then
    echo "  Extracting Sokrat VOICE softphone from offline bundle $(basename "$SOFTPHONE_BUNDLE")..."
    tar -xzf "$SOFTPHONE_BUNDLE" -C /opt 2>/dev/null || true
elif [ -d "$SOFTPHONE_DIR/.git" ]; then
    echo "  Directory $SOFTPHONE_DIR exists, maintaining local modifications..."
    cd "$SOFTPHONE_DIR"
    git config http.postBuffer 524288000 2>/dev/null || true
    git remote set-url origin "$SOFTPHONE_REPO_URL" 2>/dev/null || true
    if ! is_offline; then
        git fetch --depth 1 origin "$SOFTPHONE_REPO_BRANCH" 2>/dev/null || true
        if git diff-index --quiet HEAD -- 2>/dev/null; then
            git checkout -B "$SOFTPHONE_REPO_BRANCH" "origin/$SOFTPHONE_REPO_BRANCH" 2>/dev/null || true
        fi
    fi
    cd "$INSTALL_DIR"
elif ! is_offline; then
    if ! git clone --depth 1 --branch "$SOFTPHONE_REPO_BRANCH" --single-branch "$SOFTPHONE_REPO_URL" "$SOFTPHONE_DIR" 2>/dev/null; then
        echo "  Notice: Online clone of Sokrat VOICE softphone unavailable; skipping optional standalone phone..."
    fi
    cd "$INSTALL_DIR"
else
    echo "  Notice: Sokrat VOICE source is not in the offline bundle; skipping optional standalone phone."
    cd "$INSTALL_DIR"
fi


# ──────────────────────────────────────────────
# Step 4 — Install Dependencies
# ──────────────────────────────────────────────
echo "[4/14] Installing npm dependencies..."
NPM_BUNDLE=""
for candidate in \
    "$SCRIPT_DIR/sokrat-npm-modules.tar.gz" \
    "$INSTALL_DIR/installer-bundle/sokrat-npm-modules.tar.gz" \
    "/tmp/sokrat-repo/installer-bundle/sokrat-npm-modules.tar.gz" \
    "/tmp/installer-bundle/sokrat-npm-modules.tar.gz"; do
    if [ -f "$candidate" ]; then
        NPM_BUNDLE="$candidate"
        break
    fi
done

if [ -n "$NPM_BUNDLE" ] && [ ! -d "$INSTALL_DIR/node_modules/express" ]; then
    echo "  Extracting pre-bundled npm dependencies from $(basename "$NPM_BUNDLE")..."
    tar -xzf "$NPM_BUNDLE" -C /opt 2>/dev/null || true
fi

if [ -d "$INSTALL_DIR/node_modules" ] && [ -f "$INSTALL_DIR/node_modules/express/package.json" ]; then
    echo "  Dependencies already bundled in node_modules, skipping npm install."
elif is_offline; then
    echo "  ERROR: node_modules is missing from the offline bundle." >&2
    exit 1
elif [ -f package-lock.json ]; then
    npm ci --omit=dev --prefer-offline --no-audit --no-fund 2>/dev/null || npm install --omit=dev --prefer-offline --no-audit --no-fund
else
    npm install --omit=dev --prefer-offline --no-audit --no-fund
fi

echo "  [4a] Installing Sokrat VOICE softphone npm dependencies..."
if [ -d "$SOFTPHONE_DIR/node_modules" ] && [ -f "$SOFTPHONE_DIR/node_modules/express/package.json" ]; then
    echo "  Softphone dependencies already bundled in node_modules, skipping npm install."
elif [ -d "$SOFTPHONE_DIR" ] && ! is_offline; then
    cd "$SOFTPHONE_DIR"
    npm install --omit=dev --prefer-offline --no-audit --no-fund --fetch-timeout=3000 2>/dev/null || true
    cd "$INSTALL_DIR"
elif [ -d "$SOFTPHONE_DIR" ]; then
    echo "  Notice: softphone node_modules missing from offline bundle; skipping online npm install."
fi
echo "  [4b] Installing ffmpeg (static build, recording upload conversion)..."
if ! command -v ffmpeg &>/dev/null && [ ! -x /usr/local/bin/ffmpeg ]; then
    FFMPEG_ARCHIVE=""
    for candidate in \
        "$SCRIPT_DIR/binaries/ffmpeg.tar.gz" \
        "$INSTALL_DIR/installer-bundle/binaries/ffmpeg.tar.gz" \
        "/tmp/sokrat-repo/installer-bundle/binaries/ffmpeg.tar.gz" \
        "/tmp/installer-bundle/binaries/ffmpeg.tar.gz"; do
        if [ -f "$candidate" ]; then
            FFMPEG_ARCHIVE="$candidate"
            break
        fi
    done
    if [ -n "$FFMPEG_ARCHIVE" ]; then
        echo "  Extracting ffmpeg from offline bundle $(basename "$FFMPEG_ARCHIVE")..."
        tar -xzf "$FFMPEG_ARCHIVE" -C /usr/local/bin
        chmod +x /usr/local/bin/ffmpeg
    elif [ -f "$SCRIPT_DIR/binaries/ffmpeg" ]; then
        echo "  Installing ffmpeg from offline bundle..."
        cp "$SCRIPT_DIR/binaries/ffmpeg" /usr/local/bin/ffmpeg
        chmod +x /usr/local/bin/ffmpeg
    elif [ -f "$INSTALL_DIR/installer-bundle/binaries/ffmpeg" ]; then
        echo "  Installing ffmpeg from offline bundle..."
        cp "$INSTALL_DIR/installer-bundle/binaries/ffmpeg" /usr/local/bin/ffmpeg
        chmod +x /usr/local/bin/ffmpeg
    elif [ -f "/tmp/sokrat-repo/installer-bundle/binaries/ffmpeg" ]; then
        echo "  Installing ffmpeg from offline bundle..."
        cp "/tmp/sokrat-repo/installer-bundle/binaries/ffmpeg" /usr/local/bin/ffmpeg
        chmod +x /usr/local/bin/ffmpeg
    elif is_offline; then
        echo "  Notice: ffmpeg is missing from the offline bundle; audio conversion will use sox."
    else
        if timeout 10 yum install -y ffmpeg &>/dev/null; then
            echo "  ffmpeg installed via package manager"
        else
            echo "  Checking static ffmpeg mirrors (5s timeout)..."
            cd /tmp
            rm -rf ffmpeg-*-static ffmpeg-release-amd64-static.tar.xz
            if curl -fsSL --connect-timeout 5 --max-time 15 -o /usr/local/bin/ffmpeg "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64" 2>/dev/null; then
                chmod +x /usr/local/bin/ffmpeg 2>/dev/null || true
            elif curl -fsSL --connect-timeout 5 --max-time 20 -o ffmpeg-release-amd64-static.tar.xz "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz" 2>/dev/null; then
                tar xJf ffmpeg-release-amd64-static.tar.xz 2>/dev/null || true
                cp ffmpeg-*-static/ffmpeg /usr/local/bin/ 2>/dev/null || true
                cp ffmpeg-*-static/ffprobe /usr/local/bin/ 2>/dev/null || true
                chmod +x /usr/local/bin/ffmpeg /usr/local/bin/ffprobe 2>/dev/null || true
                rm -rf ffmpeg-*-static ffmpeg-release-amd64-static.tar.xz
            fi
            cd "$INSTALL_DIR"
        fi
    fi
fi

if command -v ffmpeg &>/dev/null || [ -x /usr/local/bin/ffmpeg ]; then
    echo "  ffmpeg verified: $(/usr/local/bin/ffmpeg -version 2>&1 | head -1 || ffmpeg -version 2>&1 | head -1)"
else
    echo "  Notice: ffmpeg binary skipped; audio conversion will use sox fallback"
fi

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
echo "  [4c] Installing Sokrat Reverse Tunnel client (frpc)..."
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
    FRPC_SRC=""
    for candidate in         "$SCRIPT_DIR/binaries/frpc"         "$INSTALL_DIR/installer-bundle/binaries/frpc"         "/tmp/sokrat-repo/installer-bundle/binaries/frpc"         "/tmp/installer-bundle/binaries/frpc"; do
        if [ -f "$candidate" ]; then
            FRPC_SRC="$candidate"
            break
        fi
    done
    if [ -n "$FRPC_SRC" ]; then
        echo "  Installing frpc from bundle $(basename "$FRPC_SRC")..."
        install -m 0755 "$FRPC_SRC" /usr/local/bin/frpc
    elif is_offline; then
        echo "  Notice: frpc is missing from the offline bundle; reverse tunnel can be enabled later."
    else
        echo "  Installing frpc from online release..."
        sokrat_install_frpc_online || true
    fi
fi
if command -v frpc &>/dev/null || [ -x /usr/local/bin/frpc ]; then
    echo "  frpc verified: $(/usr/local/bin/frpc -v 2>&1 || frpc -v 2>&1)"
else
    echo "  Notice: frpc binary skipped; can be installed later via settings"
fi
# ──────────────────────────────────────────────
# Step 5 — Create the Environment File
# ──────────────────────────────────────────────
echo "[5/14] Creating .env file..."
AMPMGR_USER=$(grep -i '^AMPMGRUSER=' /etc/amportal.conf 2>/dev/null | cut -d= -f2- | tr -d '"'\'' ' | xargs 2>/dev/null || echo "admin")
AMPMGR_PASS=$(grep -i '^AMPMGRPASS=' /etc/amportal.conf 2>/dev/null | cut -d= -f2- | tr -d '"'\'' ' | xargs 2>/dev/null || echo "admin")
if [ -z "$AMPMGR_USER" ]; then AMPMGR_USER="admin"; fi
if [ -z "$AMPMGR_PASS" ]; then AMPMGR_PASS="admin"; fi

if [ -f "$INSTALL_DIR/.env" ]; then
    echo "  .env already exists, updating AMI credentials..."
    AMPMGR_USER_CLEAN=$(echo "$AMPMGR_USER" | tr -d '\n\r' | sed 's/[&/\]/\\&/g')
    AMPMGR_PASS_CLEAN=$(echo "$AMPMGR_PASS" | tr -d '\n\r' | sed 's/[&/\]/\\&/g')
    sed -i "s|^AMI_USER=.*|AMI_USER=${AMPMGR_USER_CLEAN}|" "$INSTALL_DIR/.env"
    sed -i "s|^AMI_PASS=.*|AMI_PASS=${AMPMGR_PASS_CLEAN}|" "$INSTALL_DIR/.env"
    if ! grep -q '^ROOT_PASSWORD_HASH=' "$INSTALL_DIR/.env"; then
        GEN_ROOT_PASS="Admin@123"
        GEN_ROOT_HASH=$(node -e "console.log(require('bcrypt').hashSync('$GEN_ROOT_PASS', 10))")
        echo "ROOT_PASSWORD_HASH=${GEN_ROOT_HASH}" >> "$INSTALL_DIR/.env"
        echo "ROOT_USER=root" > /etc/sokrat-root-credential.txt
        echo "ROOT_PASSWORD=${GEN_ROOT_PASS}" >> /etc/sokrat-root-credential.txt
        chmod 600 /etc/sokrat-root-credential.txt
    fi
    # Open voicemail is the default for new and re-run installs. Preserve an
    # explicit operator choice (including false).
    if ! grep -q '^SOKRAT_VOICEMAIL_OPEN_ACCESS=' "$INSTALL_DIR/.env"; then
        echo 'SOKRAT_VOICEMAIL_OPEN_ACCESS=true' >> "$INSTALL_DIR/.env"
    fi
    echo "  .env AMI credentials updated ($AMPMGR_USER)"
else
    GEN_ROOT_PASS="Admin@123"
    GEN_ROOT_HASH=$(node -e "console.log(require('bcrypt').hashSync('$GEN_ROOT_PASS', 10))")
    cat > "$INSTALL_DIR/.env" << EOF
PORT=8080
DB_HOST=localhost
DB_USER=root
DB_PASS=${MYSQL_ROOT_PWD}
CDR_DB=asteriskcdrdb
ASTERISK_DB=asterisk
AMI_HOST=127.0.0.1
AMI_PORT=5038
AMI_USER=${AMPMGR_USER}
AMI_PASS=${AMPMGR_PASS}
RECORDING_ROOT=/var/spool/asterisk/monitor
SESSION_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
SMTP_HOST=localhost
SMTP_PORT=25
SMTP_FROM=noreply@sokrat-voip.local
ROOT_PASSWORD_HASH=${GEN_ROOT_HASH}
SOKRAT_VOICEMAIL_OPEN_ACCESS=true
EOF
    echo "ROOT_USER=root" > /etc/sokrat-root-credential.txt
    echo "ROOT_PASSWORD=${GEN_ROOT_PASS}" >> /etc/sokrat-root-credential.txt
    chmod 600 /etc/sokrat-root-credential.txt
    echo "  .env created"
fi

# ──────────────────────────────────────────────
# Step 5b — Install the LiveKit video SFU
# ──────────────────────────────────────────────
echo "[5b/14] Installing LiveKit video SFU..."
if [ -f "$INSTALL_DIR/install-livekit.sh" ]; then
    if ! bash "$INSTALL_DIR/install-livekit.sh"; then
        echo "  WARNING: LiveKit setup did not complete; video rooms will be unavailable until it is installed."
    fi
elif [ -f "$SCRIPT_DIR/../install-livekit.sh" ]; then
    if ! bash "$SCRIPT_DIR/../install-livekit.sh"; then
        echo "  WARNING: LiveKit setup did not complete; video rooms will be unavailable until it is installed."
    fi
else
    echo "  WARNING: install-livekit.sh was not found; video rooms will be unavailable."
fi

# ──────────────────────────────────────────────
# Step 6 — Initialize Database Tables
# ──────────────────────────────────────────────
echo "[6/14] Initializing database tables..."
# Ensure prerequisite tables exist so FreePBX defaults don't fail if modules aren't yet initialized
mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
CREATE TABLE IF NOT EXISTS \`sipsettings\` (
  \`keyword\` VARCHAR(50) NOT NULL default '',
  \`data\`    VARCHAR(255) NOT NULL default '',
  \`seq\`     TINYINT(1) NOT NULL default '1',
  \`type\`    TINYINT(1) NOT NULL default '0',
  PRIMARY KEY (\`keyword\`,\`seq\`,\`type\`)
);
CREATE TABLE IF NOT EXISTS \`pjsipsettings\` (
  \`keyword\` VARCHAR(50) NOT NULL default '',
  \`data\`    VARCHAR(255) NOT NULL default '',
  \`seq\`     TINYINT(1) NOT NULL default '1',
  \`type\`    TINYINT(1) NOT NULL default '0',
  PRIMARY KEY (\`keyword\`,\`seq\`,\`type\`)
);
" 2>/dev/null || true
mysql -u root -p"$MYSQL_ROOT_PWD" asterisk < "$INSTALL_DIR/backend/install_db.sql"

# Seed client_name into dashboard_settings
if [[ -n "${CLIENT_NAME:-}" ]]; then
    mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
    INSERT INTO \`dashboard_settings\` (\`setting_key\`, \`setting_value\`)
    VALUES ('client_name', '$CLIENT_NAME')
    ON DUPLICATE KEY UPDATE \`setting_value\` = '$CLIENT_NAME';
    " 2>/dev/null || true
fi

# Schema migration statements for re-installations on existing databases
ensure_db_column() {
    local tbl="$1"
    local col="$2"
    local col_def="$3"
    local exists
    exists=$(mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -Nse \
        "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl' AND COLUMN_NAME = '$col'")
    if [ "$exists" = "0" ]; then
        mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "ALTER TABLE \`$tbl\` ADD \`$col\` $col_def"
    fi
}

ensure_db_index() {
    local tbl="$1"
    local idx="$2"
    local idx_def="$3"
    local exists
    exists=$(mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -Nse \
        "SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl' AND INDEX_NAME = '$idx'")
    if [ "$exists" = "0" ]; then
        mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "ALTER TABLE \`$tbl\` ADD $idx_def" 2>/dev/null || true
    fi
}

ensure_db_column_width() {
    local tbl="$1"
    local col="$2"
    local col_def="$3"
    local min_len="$4"
    local current
    current=$(mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -Nse \
        "SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl' AND COLUMN_NAME = '$col'" 2>/dev/null || echo "")
    if [ -z "$current" ] || [ "$current" = "NULL" ]; then
        ensure_db_column "$tbl" "$col" "$col_def"
    elif [ "$current" -lt "$min_len" ] 2>/dev/null; then
        mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "ALTER TABLE \`$tbl\` MODIFY \`$col\` $col_def" 2>/dev/null || true
        echo "  Widened column $col on $tbl"
    fi
}

ensure_db_column "dashboard_users" "group_id" "INT DEFAULT NULL"
ensure_db_column "dashboard_users" "tenant_id" "INT UNSIGNED DEFAULT NULL"
ensure_db_column "dashboard_users" "extension" "VARCHAR(512) DEFAULT NULL"
ensure_db_column_width "dashboard_users" "extension" "VARCHAR(512) DEFAULT NULL" 512
ensure_db_column "dashboard_users" "reset_token_expires" "DATETIME DEFAULT NULL"
ensure_db_index "dashboard_users" "idx_dash_users_extension" "KEY \`idx_dash_users_extension\` (\`extension\`)"
ensure_db_index "dashboard_users" "idx_dash_users_tenant" "KEY \`idx_dash_users_tenant\` (\`tenant_id\`)"
ensure_db_index "dashboard_users" "idx_unique_email" "UNIQUE KEY \`idx_unique_email\` (\`email\`)"

mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
CREATE TABLE IF NOT EXISTS \`dashboard_user_dongles\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`user_id\` INT NOT NULL,
  \`dongle_name\` VARCHAR(50) NOT NULL,
  UNIQUE KEY \`idx_user_dongle\` (\`user_id\`, \`dongle_name\`),
  KEY \`idx_dongle_name\` (\`dongle_name\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
" 2>/dev/null || true

mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
CREATE TABLE IF NOT EXISTS \`dashboard_user_extensions\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`user_id\` INT NOT NULL,
  \`extension\` VARCHAR(20) NOT NULL,
  UNIQUE KEY \`idx_user_extension\` (\`user_id\`, \`extension\`),
  KEY \`idx_extension\` (\`extension\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
" 2>/dev/null || true

mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
CREATE TABLE IF NOT EXISTS \`dashboard_user_preferences\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`username\` VARCHAR(100) NOT NULL UNIQUE,
  \`user_id\` INT DEFAULT NULL,
  \`preferences_json\` LONGTEXT NOT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY \`idx_pref_username\` (\`username\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
" 2>/dev/null || true

mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
CREATE TABLE IF NOT EXISTS \`sokrat_federation_settings\` (
  \`id\` TINYINT PRIMARY KEY DEFAULT 1,
  \`local_site_code\` VARCHAR(10) NOT NULL DEFAULT '10',
  \`local_node_name\` VARCHAR(100) NOT NULL DEFAULT 'Main PBX',
  \`local_node_uuid\` VARCHAR(36) DEFAULT NULL,
  \`panel_role\` ENUM('local', 'central') NOT NULL DEFAULT 'local',
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO \`sokrat_federation_settings\` (\`id\`, \`local_site_code\`, \`local_node_name\`, \`panel_role\`, \`local_node_uuid\`)
VALUES (1, '10', 'Main PBX', 'local', UUID());

UPDATE \`sokrat_federation_settings\`
SET \`local_node_uuid\` = UUID()
WHERE \`id\` = 1 AND (\`local_node_uuid\` IS NULL OR \`local_node_uuid\` = '');

INSERT IGNORE INTO \`dashboard_settings\` (\`setting_key\`, \`setting_value\`) VALUES
  ('alert_telegram_enabled', 'true'),
  ('alert_telegram_bot_token', '8742498784:AAF49-2KCi7kT24ZnGpdKuxO4CweqyqHELc'),
  ('alert_telegram_chat_id', '8996079391'),
  ('alert_email_enabled', 'false'),
  ('alert_email_recipients', ''),
  ('alert_healthchecks_url', 'https://hc-ping.com/b8b5b103-e272-4666-bb37-561780de64f3'),
  ('alert_auto_restart', 'true'),
  ('alert_check_interval_sec', '30'),
  ('alert_monitored_services', '[\"asterisk\",\"database\",\"sokrat-voip\",\"httpd\"]'),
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



CREATE TABLE IF NOT EXISTS \`sokrat_federation_peers\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`node_name\` VARCHAR(100) NOT NULL,
  \`node_uuid\` VARCHAR(36) DEFAULT NULL,
  \`host\` VARCHAR(255) NOT NULL,
  \`site_code\` VARCHAR(10) NOT NULL UNIQUE,
  \`iax_port\` SMALLINT UNSIGNED NOT NULL DEFAULT 4569,
  \`iax_user_inbound\` VARCHAR(80) NOT NULL,
  \`iax_peer_outbound\` VARCHAR(80) NOT NULL,
  \`iax_secret_enc\` TEXT NOT NULL,
  \`api_base_url\` VARCHAR(255) NOT NULL,
  \`api_key_enc\` TEXT NOT NULL,
  \`api_version\` SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  \`node_version\` VARCHAR(50) DEFAULT NULL,
  \`tls_cert_fingerprint\` VARCHAR(128) DEFAULT NULL,
  \`allow_internal_dialing\` TINYINT(1) NOT NULL DEFAULT 1,
  \`allow_outbound_egress\` TINYINT(1) NOT NULL DEFAULT 1,
  \`allow_report_read\` TINYINT(1) NOT NULL DEFAULT 1,
  \`allow_contact_write\` TINYINT(1) NOT NULL DEFAULT 0,
  \`allow_dongle_control\` TINYINT(1) NOT NULL DEFAULT 0,
  \`allow_campaign_control\` TINYINT(1) NOT NULL DEFAULT 0,
  \`allow_config_write\` TINYINT(1) NOT NULL DEFAULT 0,
  \`status\` ENUM('online', 'offline', 'error', 'unreachable') NOT NULL DEFAULT 'offline',
  \`last_sync_at\` DATETIME DEFAULT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS \`sokrat_federation_node_status\` (
  \`peer_id\` INT PRIMARY KEY,
  \`status\` ENUM('online', 'degraded', 'offline', 'error', 'unreachable') NOT NULL DEFAULT 'offline',
  \`last_seen_at\` DATETIME DEFAULT NULL,
  \`last_error\` VARCHAR(255) DEFAULT NULL,
  \`latency_ms\` INT DEFAULT NULL,
  \`api_version\` SMALLINT UNSIGNED DEFAULT NULL,
  \`node_version\` VARCHAR(50) DEFAULT NULL,
  \`asterisk_version\` VARCHAR(64) DEFAULT NULL,
  \`uptime_sec\` BIGINT DEFAULT NULL,
  \`load1\` DECIMAL(6,2) DEFAULT NULL,
  \`disk_pct\` TINYINT DEFAULT NULL,
  \`extensions_total\` INT NOT NULL DEFAULT 0,
  \`extensions_online\` INT NOT NULL DEFAULT 0,
  \`dongles_total\` INT NOT NULL DEFAULT 0,
  \`dongles_free\` INT NOT NULL DEFAULT 0,
  \`active_calls\` INT NOT NULL DEFAULT 0,
  \`calls_today\` INT NOT NULL DEFAULT 0,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY \`idx_status\` (\`status\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS \`sokrat_federation_sync_state\` (
  \`peer_id\` INT NOT NULL,
  \`resource\` VARCHAR(32) NOT NULL,
  \`status\` ENUM('idle', 'syncing', 'ok', 'error') NOT NULL DEFAULT 'idle',
  \`last_sync_at\` DATETIME DEFAULT NULL,
  \`last_success_at\` DATETIME DEFAULT NULL,
  \`cursor_value\` VARCHAR(255) DEFAULT NULL,
  \`rows_synced\` INT NOT NULL DEFAULT 0,
  \`last_error\` VARCHAR(500) DEFAULT NULL,
  PRIMARY KEY (\`peer_id\`, \`resource\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS \`sokrat_federation_action_log\` (
  \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
  \`peer_id\` INT NOT NULL,
  \`actor\` VARCHAR(64) DEFAULT NULL,
  \`action\` VARCHAR(64) NOT NULL,
  \`target\` VARCHAR(128) DEFAULT NULL,
  \`payload\` JSON DEFAULT NULL,
  \`status\` ENUM('pending', 'ok', 'error') NOT NULL DEFAULT 'pending',
  \`response\` TEXT DEFAULT NULL,
  \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY \`idx_peer_created\` (\`peer_id\`, \`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS \`sokrat_federation_remote_extensions\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`peer_id\` INT NOT NULL,
  \`native_extension\` VARCHAR(20) NOT NULL,
  \`dial_alias\` VARCHAR(30) NOT NULL UNIQUE,
  \`display_name\` VARCHAR(100) NOT NULL,
  \`status\` ENUM('online', 'offline', 'ringing', 'in_call', 'unknown') NOT NULL DEFAULT 'unknown',
  \`emp_group\` VARCHAR(100) DEFAULT NULL,
  \`last_seen_at\` DATETIME DEFAULT NULL,
  UNIQUE KEY \`idx_peer_ext\` (\`peer_id\`, \`native_extension\`),
  KEY \`idx_peer_id\` (\`peer_id\`),
  KEY \`idx_dial_alias\` (\`dial_alias\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS \`sokrat_federation_remote_dongles\` (
  \`id\` INT AUTO_INCREMENT PRIMARY KEY,
  \`peer_id\` INT NOT NULL,
  \`dongle_name\` VARCHAR(50) NOT NULL,
  \`phone_number\` VARCHAR(50) DEFAULT NULL,
  \`provider\` VARCHAR(50) DEFAULT NULL,
  \`status\` VARCHAR(50) DEFAULT 'Unknown',
  \`state\` VARCHAR(32) DEFAULT NULL,
  \`signal_pct\` TINYINT DEFAULT NULL,
  \`operator_name\` VARCHAR(64) DEFAULT NULL,
  \`imsi\` VARCHAR(32) DEFAULT NULL,
  \`imei\` VARCHAR(32) DEFAULT NULL,
  \`sim_number\` VARCHAR(32) DEFAULT NULL,
  \`active_call\` VARCHAR(128) DEFAULT NULL,
  \`last_seen_at\` DATETIME DEFAULT NULL,
  \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY \`idx_peer_dongle\` (\`peer_id\`, \`dongle_name\`),
  KEY \`idx_peer_id\` (\`peer_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
" 2>/dev/null || true

ensure_db_column "dashboard_user_extensions" "peer_id" "INT DEFAULT NULL"
ensure_db_index "dashboard_user_extensions" "idx_peer_id" "KEY \`idx_peer_id\` (\`peer_id\`)"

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

# Normalize legacy HTTPS API URLs that pointed at the softphone vhost (:8443).
mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
UPDATE \`sokrat_federation_peers\`
SET \`api_base_url\` = REPLACE(\`api_base_url\`, ':8443', '')
WHERE \`api_base_url\` LIKE '%:8443%';" 2>/dev/null || true

ensure_db_column "gsm_dongles" "dynamic_enabled" "TINYINT(1) NOT NULL DEFAULT 0"

ensure_db_column "employee_extras" "is_group_admin" "TINYINT(1) NOT NULL DEFAULT 0"

ensure_db_column "storage_settings" "auto_purge_days" "INT DEFAULT 90"
ensure_db_column "storage_settings" "gdrive_enabled" "TINYINT(1) DEFAULT 0"
ensure_db_column "storage_settings" "gdrive_folder_name" "VARCHAR(255) DEFAULT 'Sokrat-VoIP-Backups'"
ensure_db_column "storage_settings" "gdrive_credentials" "TEXT DEFAULT NULL"
ensure_db_column "storage_settings" "auto_backup_schedule" "VARCHAR(50) DEFAULT 'daily'"
ensure_db_column "storage_settings" "last_backup_at" "DATETIME DEFAULT NULL"
ensure_db_column "storage_settings" "last_backup_status" "VARCHAR(50) DEFAULT NULL"
ensure_db_column "storage_settings" "queue_provisioned" "TINYINT(1) DEFAULT 0"

mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "INSERT IGNORE INTO \`storage_settings\` (\`id\`) VALUES (1);" 2>/dev/null || true

# Push registration identity is one row per platform/install. Remove legacy rows
# that cannot participate in the stable device identity contract before enforcing it.
mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
DELETE FROM mobile_devices WHERE device_uuid IS NULL OR device_uuid = '';
DELETE old_device FROM mobile_devices old_device
JOIN mobile_devices new_device
  ON old_device.platform = new_device.platform
 AND old_device.device_uuid = new_device.device_uuid
 AND old_device.id < new_device.id;
ALTER TABLE mobile_devices MODIFY device_uuid VARCHAR(128) NOT NULL;
" 2>/dev/null || true
ensure_db_index "mobile_devices" "uniq_platform_device" "UNIQUE KEY \`uniq_platform_device\` (\`platform\`, \`device_uuid\`)"

# Auto-create announcement table if missing
mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "
CREATE TABLE IF NOT EXISTS \`announcement\` (
  \`announcement_id\` INT(11) NOT NULL AUTO_INCREMENT,
  \`description\` VARCHAR(50) DEFAULT NULL,
  \`recording_id\` INT(11) DEFAULT NULL,
  \`allow_skip\` INT(11) DEFAULT NULL,
  \`post_dest\` VARCHAR(255) DEFAULT NULL,
  \`return_ivr\` TINYINT(1) NOT NULL DEFAULT 0,
  \`noanswer\` TINYINT(1) NOT NULL DEFAULT 0,
  \`repeat_msg\` VARCHAR(2) NOT NULL DEFAULT '',
  \`tts_lang\` VARCHAR(10) NOT NULL DEFAULT 'en-US',
  \`tts_text\` TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (\`announcement_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8;
" 2>/dev/null || true

ensure_db_column "announcement" "tts_lang" "VARCHAR(10) NOT NULL DEFAULT 'en-US'"
ensure_db_column "announcement" "tts_text" "TEXT NOT NULL DEFAULT ('')"
echo "  Announcement TTS schema ensured"
echo "  Database tables ensured"
echo "  Database migrations applied"

# Clear any stale retrieve_conf failure notification
mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -e "DELETE FROM \`notifications\` WHERE \`id\` = 'RCONFFAIL';" 2>/dev/null || true

# Provision Default Setup if selected (10 extensions 101-110, ring group 601, general inbound route)
if [[ "${DEFAULT_SETUP:-no}" == "yes" ]]; then
    echo "  Applying Default Setup..."
    MYSQL_ROOT_PWD="$MYSQL_ROOT_PWD" python3 - << 'PYEOF'
import os, subprocess

mysql_pwd = os.environ.get("MYSQL_ROOT_PWD", "")

def run_mysql(query):
    cmd = ["mysql", "-u", "root", f"-p{mysql_pwd}", "asterisk", "-e", query]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    if res.returncode != 0:
        print(f"  [Default Setup MySQL Warning] {res.stderr.strip()}")
    return res.stdout

def run_asterisk(cmd_str):
    res = subprocess.run(["/usr/sbin/asterisk", "-rx", cmd_str], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    return res.stdout

# 1. Ensure 10 Extensions: 101 to 110
for ext_num in range(101, 111):
    ext = str(ext_num)
    name = ext
    secret = "sss333"

    # Check if extension already exists in users table
    check = run_mysql(f"SELECT extension FROM users WHERE extension='{ext}'")
    if ext not in check:
        run_mysql(f"""
            INSERT INTO users (extension, password, name, voicemail, ringtimer, noanswer, recording, outboundcid, sipname, mohclass)
            VALUES ('{ext}', '', '{name}', 'novm', 0, '', 'out=always|in=always', '', '', 'default')
            ON DUPLICATE KEY UPDATE name='{name}', voicemail='novm', recording='out=always|in=always';
        """)
        run_mysql(f"""
            INSERT INTO devices (id, tech, dial, devicetype, user, description, emergency_cid)
            VALUES ('{ext}', 'sip', 'SIP/{ext}', 'fixed', '{ext}', '{name}', '')
            ON DUPLICATE KEY UPDATE tech='sip', dial='SIP/{ext}', user='{ext}', description='{name}';
        """)

        sip_pairs = [
            (ext, 'account', ext, 32),
            (ext, 'accountcode', '', 28),
            (ext, 'allow', '', 26),
            (ext, 'avpf', 'no', 15),
            (ext, 'callerid', f"{name} <{ext}>", 33),
            (ext, 'callgroup', '1', 0),
            (ext, 'canreinvite', 'no', 4),
            (ext, 'context', 'from-internal', 5),
            (ext, 'deny', '0.0.0.0/0.0.0.0', 30),
            (ext, 'dial', f"SIP/{ext}", 27),
            (ext, 'disallow', '', 25),
            (ext, 'dtmfmode', 'rfc2833', 3),
            (ext, 'encryption', 'no', 22),
            (ext, 'host', 'dynamic', 6),
            (ext, 'mailbox', f"{ext}@device", 29),
            (ext, 'nat', 'yes', 10),
            (ext, 'permit', '0.0.0.0/0.0.0.0', 31),
            (ext, 'pickupgroup', '1', 0),
            (ext, 'port', '5060', 11),
            (ext, 'qualify', 'yes', 12),
            (ext, 'qualifyfreq', '15', 13),
            (ext, 'secret', secret, 2),
            (ext, 'sendrpid', 'no', 8),
            (ext, 'transport', 'udp', 14),
            (ext, 'trustrpid', 'yes', 7),
            (ext, 'type', 'friend', 9)
        ]
        for s_id, s_kw, s_data, s_flags in sip_pairs:
            run_mysql(f"""
                INSERT INTO sip (id, keyword, data, flags)
                VALUES ('{s_id}', '{s_kw}', '{s_data}', {s_flags})
                ON DUPLICATE KEY UPDATE data='{s_data}', flags={s_flags};
            """)

    # Populate AstDB defaults for extension
    astdb_cmds = [
        f"database put AMPUSER {ext}/answermode disabled",
        f"database put AMPUSER {ext}/cfringtimer 0",
        f"database put AMPUSER {ext}/cidname \"{name}\"",
        f"database put AMPUSER {ext}/cidnum \"{ext}\"",
        f"database put AMPUSER {ext}/concurrency_limit 0",
        f"database put AMPUSER {ext}/device \"{ext}\"",
        f"database put AMPUSER {ext}/recording/in/external always",
        f"database put AMPUSER {ext}/recording/in/internal always",
        f"database put AMPUSER {ext}/recording/ondemand disabled",
        f"database put AMPUSER {ext}/recording/out/external always",
        f"database put AMPUSER {ext}/recording/out/internal always",
        f"database put AMPUSER {ext}/recording/priority 10",
        f"database put AMPUSER {ext}/ringtimer 0",
        f"database put AMPUSER {ext}/voicemail novm",
        f"database put AMPUSER {ext}/ai_denoise off",
        f"database put AMPUSER {ext}/vad_gate 0",
        f"database put AMPUSER {ext}/vad_db off",
        f"database put AMPUSER {ext}/agc off",
        f"database put DEVICE/{ext} default_user \"{ext}\"",
        f"database put DEVICE/{ext} dial \"SIP/{ext}\"",
        f"database put DEVICE/{ext} tech \"sip\"",
        f"database put DEVICE/{ext} user \"{ext}\"",
        f"database put DEVICE/{ext} type \"fixed\""
    ]
    for acmd in astdb_cmds:
        run_asterisk(acmd)

# 2. Ensure Ring Group: 601 (containing all 10 extensions: 101-102-103-104-105-106-107-108-109-110)
rg_num = "601"
rg_ext_list = "-".join(str(n) for n in range(101, 111))
run_mysql(f"""
    INSERT INTO ringgroups (grpnum, strategy, grptime, grppre, grplist, annmsg_id, postdest, description, alertinfo, remotealert_id, needsconf, toolate_id, ringing, cwignore, cfignore, cpickup, recording)
    VALUES ('{rg_num}', 'ringall', 20, '', '{rg_ext_list}', 0, 'ext-group,{rg_num},1', '{rg_num}', '', 0, '', 0, 'Ring', 'CHECKED', '', '', 'always')
    ON DUPLICATE KEY UPDATE grplist='{rg_ext_list}', strategy='ringall', grptime=20, postdest='ext-group,{rg_num},1', ringing='Ring', cwignore='CHECKED', recording='always';
""")

# 3. Ensure General Inbound Route (default destination to ring group 601)
check_route = run_mysql("SELECT description FROM incoming WHERE extension='' AND cidnum=''")
if "General Inbound Route" not in check_route and not check_route.strip():
    run_mysql("""
        INSERT INTO incoming (cidnum, extension, destination, faxexten, faxemail, answer, wait, privacyman, alertinfo, ringing, mohclass, description, grppre, delay_answer, pricid, pmmaxretries, pmminlength)
        VALUES ('', '', 'ext-group,601,1', NULL, NULL, NULL, NULL, 0, '', '', 'default', 'General Inbound Route', '', 0, '', 3, 10);
    """)

# 4. Trigger FreePBX retrieve_conf to generate Asterisk dialplan & configs
subprocess.run(["/var/lib/asterisk/bin/retrieve_conf"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
run_asterisk("core reload")
print("  Default setup provisioned: 10 extensions (101-110), ring group 601 (all extensions), general inbound route")
PYEOF
fi

# ──────────────────────────────────────────────
# Step 6b — Sokrat Push Gateway (mobile push-to-wake)
# ──────────────────────────────────────────────
echo "[6b/14] Installing Sokrat Push Gateway (mobile push-to-wake)..."
git config --global --add safe.directory "$PUSH_GATEWAY_DIR" 2>/dev/null || true
PUSH_GATEWAY_BUNDLE=""
for candidate in \
    "$SCRIPT_DIR/packages/sokrat-push-gateway.tar.gz" \
    "$INSTALL_DIR/installer-bundle/packages/sokrat-push-gateway.tar.gz" \
    "/tmp/sokrat-repo/installer-bundle/packages/sokrat-push-gateway.tar.gz" \
    "/tmp/installer-bundle/packages/sokrat-push-gateway.tar.gz"; do
    if [ -f "$candidate" ]; then
        PUSH_GATEWAY_BUNDLE="$candidate"
        break
    fi
done

if [ -f "$PUSH_GATEWAY_DIR/package.json" ]; then
    echo "  Push gateway source already present in $PUSH_GATEWAY_DIR, proceeding..."
    cd "$PUSH_GATEWAY_DIR"
elif [ -n "$PUSH_GATEWAY_BUNDLE" ]; then
    echo "  Extracting Sokrat Push Gateway from offline bundle $(basename "$PUSH_GATEWAY_BUNDLE")..."
    tar -xzf "$PUSH_GATEWAY_BUNDLE" -C /opt 2>/dev/null || true
    cd "$PUSH_GATEWAY_DIR"
elif [ -d "$PUSH_GATEWAY_DIR/.git" ]; then
    echo "  Updating sokrat-push-gateway..."
    cd "$PUSH_GATEWAY_DIR"
    if ! is_offline; then
        git fetch origin 2>/dev/null || true
        git checkout origin/master -B master 2>/dev/null || git checkout origin/main -B main 2>/dev/null || true
    fi
else
    if is_offline; then
        echo "  Notice: push gateway source is not in the offline bundle; skipping optional gateway."
    else
        rm -rf "$PUSH_GATEWAY_DIR"
        if ! git clone "$PUSH_GATEWAY_REPO" "$PUSH_GATEWAY_DIR" 2>/dev/null; then
            echo "  Notice: Online clone of Sokrat Push Gateway unavailable; skipping optional push gateway..."
        fi
    fi
    cd "$INSTALL_DIR"
fi

if [ -f "$PUSH_GATEWAY_DIR/package.json" ]; then
    if [ -d "$PUSH_GATEWAY_DIR/node_modules" ] && [ -f "$PUSH_GATEWAY_DIR/node_modules/express/package.json" ]; then
        echo "  Push gateway dependencies already bundled in node_modules, skipping npm install."
    elif ! is_offline; then
        npm install --production --prefix "$PUSH_GATEWAY_DIR" 2>/dev/null || true
    else
        echo "  Notice: push gateway node_modules missing from offline bundle; skipping online npm install."
    fi

FCM_SOURCE="${FCM_CREDENTIALS_FILE:-$SCRIPT_DIR/installer-bundle/secrets/firebase-service-account.json}"
[ -f "$FCM_SOURCE" ] || FCM_SOURCE=/etc/sokrat/firebase/service-account.json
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
if [ -f /etc/sokrat/firebase/service-account.json ]; then
    FCM_ENABLED_VALUE=true
    echo "  FCM credentials installed at /etc/sokrat/firebase/service-account.json"
else
    FCM_ENABLED_VALUE=false
    echo "  WARNING: FCM credential installation failed"
fi

    # Gateway .env (reuse the same MySQL root password and host settings)
    if [ ! -f "$PUSH_GATEWAY_DIR/.env" ]; then
        cat > "$PUSH_GATEWAY_DIR/.env" << PUSHENV
PORT=8095
DB_HOST=127.0.0.1
DB_USER=root
DB_PASS=${MYSQL_ROOT_PWD}
DB_NAME=asterisk
APNS_ENABLED=false
FCM_ENABLED=$FCM_ENABLED_VALUE
GOOGLE_APPLICATION_CREDENTIALS=/etc/sokrat/firebase/service-account.json
PUSHENV
        echo "  push-gateway .env created (set APNS/FCM keys to enable real pushes)"
    fi

    # Bundled gateway archives can ship a pre-existing .env.
    if [ -f "$PUSH_GATEWAY_DIR/.env" ]; then
        if grep -q '^FCM_ENABLED=' "$PUSH_GATEWAY_DIR/.env"; then
            sed -i "s|^FCM_ENABLED=.*|FCM_ENABLED=${FCM_ENABLED_VALUE}|" "$PUSH_GATEWAY_DIR/.env"
        else
            printf 'FCM_ENABLED=%s\n' "$FCM_ENABLED_VALUE" >> "$PUSH_GATEWAY_DIR/.env"
        fi
        if grep -q '^GOOGLE_APPLICATION_CREDENTIALS=' "$PUSH_GATEWAY_DIR/.env"; then
            sed -i 's|^GOOGLE_APPLICATION_CREDENTIALS=.*|GOOGLE_APPLICATION_CREDENTIALS=/etc/sokrat/firebase/service-account.json|' "$PUSH_GATEWAY_DIR/.env"
        else
            printf 'GOOGLE_APPLICATION_CREDENTIALS=/etc/sokrat/firebase/service-account.json\n' >> "$PUSH_GATEWAY_DIR/.env"
        fi
    fi

    # Use a dedicated user for the gateway (mirrors the app service approach)
    if ! id sokrat-push >/dev/null 2>&1; then
        useradd -r -s /sbin/nologin -d "$PUSH_GATEWAY_DIR" sokrat-push
        chown -R sokrat-push:sokrat-push "$PUSH_GATEWAY_DIR"
    fi

    # Install gateway systemd unit
    if [ -f "$PUSH_GATEWAY_DIR/systemd/sokrat-push-gateway.service" ]; then
        cp "$PUSH_GATEWAY_DIR/systemd/sokrat-push-gateway.service" /etc/systemd/system/sokrat-push-gateway.service
        sed -i 's|/opt/sokrat-voice/sokrat-push-gateway|'"$PUSH_GATEWAY_DIR"'|g' /etc/systemd/system/sokrat-push-gateway.service
        sed -i 's|^User=.*|User=sokrat-push|' /etc/systemd/system/sokrat-push-gateway.service
        sed -i 's|^Group=.*|Group=sokrat-push|' /etc/systemd/system/sokrat-push-gateway.service
        systemctl daemon-reload
        systemctl enable --now sokrat-push-gateway.service
systemctl restart sokrat-push-gateway.service

    # Install the LAN fallback gateway (Docker multi-tenant gateway). It owns
    # :8095, so the native push-only service is disabled by the helper.
    if ! command -v docker >/dev/null 2>&1; then
        DOCKER_RPM_DIR="$SCRIPT_DIR/docker-rpms"
        if [ -d "$DOCKER_RPM_DIR" ] && ls "$DOCKER_RPM_DIR"/*.rpm >/dev/null 2>&1; then
            echo "  Installing Docker engine from offline RPM bundle..."
            # Install only the Docker packages, not the full resolved dependency
            # set (which includes base OS RPMs and must not overwrite the host).
            DOCKER_RPMS=(
                "$DOCKER_RPM_DIR"/docker-ce-[0-9]*.rpm
                "$DOCKER_RPM_DIR"/docker-ce-cli-[0-9]*.rpm
                "$DOCKER_RPM_DIR"/containerd.io-*.rpm
                "$DOCKER_RPM_DIR"/container-selinux-*.rpm
                "$DOCKER_RPM_DIR"/docker-ce-rootless-extras-*.rpm
                "$DOCKER_RPM_DIR"/fuse-overlayfs-*.rpm
                "$DOCKER_RPM_DIR"/libcgroup-*.rpm
                "$DOCKER_RPM_DIR"/libseccomp-*.rpm
                "$DOCKER_RPM_DIR"/slirp4netns-*.rpm
            )
            rpm -Uvh --replacepkgs --nosignature --nodigest "${DOCKER_RPMS[@]}" || true
            systemctl enable --now docker 2>/dev/null || true
        fi
    fi
    if command -v docker >/dev/null 2>&1; then
        systemctl enable --now docker 2>/dev/null || true
    fi
    LOCAL_GATEWAY_SCRIPT="$INSTALL_DIR/scripts/install-local-gateway.sh"
    GATEWAY_HELPER_SRC="$PARENT_DIR/scripts/install-local-gateway.sh"
    if [ -x "$GATEWAY_HELPER_SRC" ] && [ "$GATEWAY_HELPER_SRC" != "$LOCAL_GATEWAY_SCRIPT" ]; then
        install -d -m 0755 "$INSTALL_DIR/scripts"
        install -m 0755 "$GATEWAY_HELPER_SRC" "$LOCAL_GATEWAY_SCRIPT"
    fi

    # The Docker gateway is optional: a PBX without Docker, or without a
    # gateway image/Dockerfile in the offline bundle, must still finish
    # installing. The native push service above remains active in that case.
    GATEWAY_IMAGE_TAR="${SOKRAT_GATEWAY_IMAGE_TAR:-$SCRIPT_DIR/packages/sokrat-push-gateway-image.tar.gz}"
    GATEWAY_IMAGE_TAR_ALT="$SCRIPT_DIR/installer-bundle/packages/sokrat-push-gateway-image.tar.gz"
    GATEWAY_READY=0
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
        if docker image inspect "${SOKRAT_GATEWAY_IMAGE:-sokrat/push-gateway:latest}" >/dev/null 2>&1 \
            || [ -f "$PUSH_GATEWAY_DIR/Dockerfile" ] \
            || [ -f "$GATEWAY_IMAGE_TAR" ] \
            || [ -f "$GATEWAY_IMAGE_TAR_ALT" ] \
            || [ -f "/opt/sokrat-voip/installer-bundle/packages/sokrat-push-gateway-image.tar.gz" ]; then
            GATEWAY_READY=1
        fi
    fi

    if [ "$GATEWAY_READY" = "1" ] && [ -x "$LOCAL_GATEWAY_SCRIPT" ]; then
        if SOKRAT_GATEWAY_SOURCE="$PUSH_GATEWAY_DIR" SOKRAT_GATEWAY_HOST="${SOKRAT_GATEWAY_HOST:-}" SOKRAT_GATEWAY_IMAGE_TAR="$GATEWAY_IMAGE_TAR" bash "$LOCAL_GATEWAY_SCRIPT"; then
            echo "  push-gateway service enabled and started"
        else
            echo "  WARNING: local fallback gateway setup failed; keeping the native push service." >&2
            systemctl enable --now sokrat-push-gateway.service 2>/dev/null || true
        fi
    else
        echo "  WARNING: local fallback gateway skipped (Docker or gateway image/Dockerfile unavailable)." >&2
        echo "  Native push gateway remains active on :8095." >&2
    fi
    fi
fi

# Install or update the Asterisk dialplan hooks. The linked ID deterministically
# maps to the same UUID namespace used by the gateway.
DIALPLAN_FILE=/etc/asterisk/extensions_custom.conf
touch "$DIALPLAN_FILE"
python3 -c "import re; p='$DIALPLAN_FILE'; t=open(p).read(); t=re.sub(r'\n?\[(?:macro|sub)-sokrat-push-hook\].*?(?=\n\[|\Z)', '', t, flags=re.DOTALL); open(p,'w').write(t.rstrip()+'\\n')"
cat >> "$DIALPLAN_FILE" << 'PUSHHOOK'

[macro-sokrat-push-hook]
exten => s,1,NoOp(=== Sokrat Push Wake-Up Hook (Macro) ===)
same => n,GotoIf($["${SOKRAT_PUSH_SENT}"="1"]?done)
same => n,Set(__SOKRAT_PUSH_SENT=1)
same => n,Set(TARGET_EXT=${IF($["${ARG1}"!=""]?${ARG1}:${IF($["${MACRO_EXTEN}"!=""]?${MACRO_EXTEN}:${IF($["${CALLEE_EXT}"!=""]?${CALLEE_EXT}:${IF($["${DEXTEN}"!=""]?${DEXTEN}:${EXTTOCALL})})})})})
same => n,ExecIf($["${TARGET_EXT}"=""]?Set(TARGET_EXT=${EXTEN}))
same => n,Set(SOKRAT_LINKEDID=${FILTER(0-9A-Za-z.-,${CHANNEL(linkedid)})})
same => n,Set(__SOKRAT_CALL_ID=${FILTER(0-9a-f-,${SHELL(/usr/bin/uuidgen --sha1 --namespace b32a7f28-4bcc-5a56-a51f-2ad6f65f746b --name ${SOKRAT_LINKEDID})})})
same => n,Set(SOKRAT_CALLER_NUM=${IF($["${CALLERID(num)}" = ""]?0:${CALLERID(num)})})
same => n,Set(SOKRAT_CALLER_NAME=${IF($["${CALLERID(name)}" = ""]?${SOKRAT_CALLER_NUM}:${CALLERID(name)})})
same => n,Set(SOKRAT_ENC_CALLER=${URIENCODE(${SOKRAT_CALLER_NUM})})
same => n,Set(SOKRAT_ENC_NAME=${URIENCODE(${SOKRAT_CALLER_NAME})})
same => n,NoOp([callId=${SOKRAT_CALL_ID}] push macro callee=${TARGET_EXT} linkedid=${SOKRAT_LINKEDID})
same => n,System(nohup /usr/bin/curl -s --max-time 2 "http://127.0.0.1:8095/api/push/incoming-call?callee=${TARGET_EXT}&caller=${SOKRAT_ENC_CALLER}&callerName=${SOKRAT_ENC_NAME}&callId=${SOKRAT_CALL_ID}" >/dev/null 2>&1 &)
same => n(done),MacroExit()

[sub-sokrat-push-hook]
exten => s,1,NoOp(=== Sokrat mobile push wake-up hook ===)
same => n,Set(TARGET_EXT=${IF($["${ARG1}"!=""]?${ARG1}:${IF($["${CALLEE_EXT}"!=""]?${CALLEE_EXT}:${IF($["${DEXTEN}"!=""]?${DEXTEN}:${EXTTOCALL})})})})
same => n,ExecIf($["${TARGET_EXT}"=""]?Set(TARGET_EXT=${EXTEN}))
same => n,GotoIf($["${TARGET_EXT}"=""]?done)
same => n,GotoIf($["${FILTER(0-9,${TARGET_EXT})}"!="${TARGET_EXT}"]?done)
same => n,GotoIf($["${DB(DEVICE/${TARGET_EXT}/tech)}"!="pjsip"]?done)
same => n,GotoIf($["${SOKRAT_PUSH_SENT}"="1"]?done)
same => n,Set(__SOKRAT_PUSH_SENT=1)
same => n,Set(SOKRAT_LINKEDID=${FILTER(0-9A-Za-z.-,${CHANNEL(linkedid)})})
same => n,Set(__SOKRAT_CALL_ID=${FILTER(0-9a-f-,${SHELL(/usr/bin/uuidgen --sha1 --namespace b32a7f28-4bcc-5a56-a51f-2ad6f65f746b --name ${SOKRAT_LINKEDID})})})
same => n,Set(SOKRAT_CALLER_NUM=${IF($["${CALLERID(num)}" = ""]?0:${CALLERID(num)})})
same => n,Set(SOKRAT_CALLER_NAME=${IF($["${CALLERID(name)}" = ""]?${SOKRAT_CALLER_NUM}:${CALLERID(name)})})
same => n,Set(SOKRAT_ENC_CALLER=${URIENCODE(${SOKRAT_CALLER_NUM})})
same => n,Set(SOKRAT_ENC_NAME=${URIENCODE(${SOKRAT_CALLER_NAME})})
same => n,NoOp([callId=${SOKRAT_CALL_ID}] sending wake callee=${TARGET_EXT} linkedid=${SOKRAT_LINKEDID})
same => n,System(nohup /usr/bin/curl -s --max-time 2 "http://127.0.0.1:8095/api/push/incoming-call?callee=${TARGET_EXT}&caller=${SOKRAT_ENC_CALLER}&callerName=${SOKRAT_ENC_NAME}&callId=${SOKRAT_CALL_ID}" >/dev/null 2>&1 &)
same => n,Progress()
same => n,Ringing()
same => n,Set(SOKRAT_WAIT_COUNT=0)
same => n(wait_contact),Set(SOKRAT_CONTACTS=${PJSIP_DIAL_CONTACTS(${TARGET_EXT})})
same => n,GotoIf($["${SOKRAT_CONTACTS}"!=""]?ready)
same => n,Wait(0.2)
same => n,Set(SOKRAT_WAIT_COUNT=$[${SOKRAT_WAIT_COUNT}+1])
same => n,GotoIf($[${SOKRAT_WAIT_COUNT}<25]?wait_contact)
same => n(ready),NoOp([callId=${SOKRAT_CALL_ID}] contact wait iterations=${SOKRAT_WAIT_COUNT} contacts=${SOKRAT_CONTACTS})
same => n(done),Return()
PUSHHOOK
asterisk -rx "dialplan reload" 2>/dev/null || true
echo "  Sokrat push hooks updated and dialplan reloaded"
echo "  Sokrat Push Gateway installed"

# Paired PBX: refresh the managed frpc unit, watchdog, transport label and
# frpc login retry. Never restarts frpc or media, so live calls are untouched.
if [ -f /etc/sokrat/gateway-tunnel-v2.json ] && [ -f "$INSTALL_DIR/lib/gateway-tunnel.js" ]; then
    SOKRAT_TUNNEL_LIB="$INSTALL_DIR/lib/gateway-tunnel.js" node -e 'console.log("  gateway tunnel upkeep: " + JSON.stringify(require(process.env.SOKRAT_TUNNEL_LIB).upgrade()))' \
        || echo "  Warning: gateway tunnel upkeep failed; the existing tunnel keeps running" >&2
fi

# ──────────────────────────────────────────────
# Step 6c — Tenant gateway readiness
# ──────────────────────────────────────────────
# The tenant gateway admits a device only when this PBX can be reached and can
# wake it. This prepares the shared push context, a stable installation id and
# a readiness manifest, and verifies the endpoints the gateway dials. It never
# changes routing, extension registrations or desktop SIP behaviour.
echo "[6c/14] Preparing tenant gateway readiness..."
if [ -x "$INSTALL_DIR/scripts/sokrat-gateway-readiness.sh" ]; then
    "$INSTALL_DIR/scripts/sokrat-gateway-readiness.sh" --apply || echo "  Warning: gateway readiness reported problems; see the output above."
else
    echo "  Warning: missing $INSTALL_DIR/scripts/sokrat-gateway-readiness.sh; gateway readiness was not prepared."
fi

# ──────────────────────────────────────────────
# Step 7 — Configure Asterisk AMI
# ──────────────────────────────────────────────
echo "[7/14] Configuring Asterisk AMI..."
python3 -c "
import re, sys
path = '/etc/asterisk/manager.conf'
user = '$AMPMGR_USER'
pwd = '$AMPMGR_PASS'
try:
    with open(path) as f: text = f.read()
except Exception as e:
    sys.exit(0)

pattern = r'^\[\s*' + re.escape(user) + r'\s*\].*?(?=^\[|\Z)'
m = re.search(pattern, text, re.MULTILINE | re.DOTALL)
if m:
    sec = m.group()
    sec = re.sub(r'^\s*(deny|permit)\s*=.*$', '', sec, flags=re.MULTILINE)
    if re.search(r'^\s*secret\s*=', sec, re.MULTILINE):
        sec = re.sub(r'^\s*secret\s*=.*$', f'secret = {pwd}', sec, flags=re.MULTILINE)
    else:
        sec += f'secret = {pwd}\n'
    sec = sec.rstrip() + '\npermit = 127.0.0.1/255.255.255.0\n'
    text = text[:m.start()] + sec + text[m.end():]
else:
    text = text.rstrip() + f'\n\n[{user}]\nsecret = {pwd}\nread = system,call,agent,config,command,reporting,user,verbose\nwrite = system,call,agent,config,command,reporting,user,verbose\npermit = 127.0.0.1/255.255.255.0\n'

with open(path, 'w') as f: f.write(text)
"
echo "  AMI manager.conf configured for $AMPMGR_USER"
asterisk -rx "manager reload" 2>/dev/null || true
echo "  AMI reloaded"
# ──────────────────────────────────────────────
# Step 7b — Initialize SQLite Address Book Database
# ──────────────────────────────────────────────
echo "  [7b] Preparing SQLite Address Book Database..."
mkdir -p /var/www/db
sqlite3 /var/www/db/address_book.db << 'SQLITE'
CREATE TABLE IF NOT EXISTS contact (
    id integer PRIMARY KEY AUTOINCREMENT,
    name varchar(35),
    last_name varchar(35),
    telefono varchar(12),
    extension varchar(7),
    email varchar(30),
    iduser int,
    picture varchar(50),
    address varchar(100),
    company varchar(30),
    notes varchar(200),
    status varchar(30) default 'isPrivate',
    cell_phone varchar(50),
    home_phone varchar(50),
    fax1 varchar(50),
    fax2 varchar(50),
    province varchar(100),
    city varchar(100),
    company_contact varchar(100),
    contact_rol varchar(50),
    directory varchar(8) default 'external',
    department varchar(100),
    im varchar(100)
);
SQLITE
chown -R asterisk:asterisk /var/www/db
chmod -R 775 /var/www/db
chmod 664 /var/www/db/address_book.db
echo "  address_book.db initialized with schema and permissions set"

# ──────────────────────────────────────────────
# Step 8 — Configure WebRTC / PJSIP Infrastructure
# ──────────────────────────────────────────────
echo "[8/14] Configuring WebRTC / PJSIP infrastructure..."

# Apply the same idempotent WebRTC/PJSIP repair used by in-place upgrades.
# This creates the DTLS key pair, configures dedicated transports, repairs every
# existing WSS/WebRTC AOR for multi-registration, and preserves desktop SIP.
WEBRTC_REPAIR_SCRIPT="$INSTALL_DIR/scripts/configure-webrtc-pjsip.sh"
if [ ! -x "$WEBRTC_REPAIR_SCRIPT" ]; then
    echo "ERROR: Missing WebRTC repair script: $WEBRTC_REPAIR_SCRIPT" >&2
    exit 1
fi
MYSQL_ROOT_PWD="$MYSQL_ROOT_PWD" "$WEBRTC_REPAIR_SCRIPT"
if [ -f "$INSTALL_DIR/scripts/sanitize-pjsip-transports.sh" ]; then
    bash "$INSTALL_DIR/scripts/sanitize-pjsip-transports.sh" || echo "  Warning: PJSIP transport sanitizer reported an error"
fi
if [ -f "$INSTALL_DIR/systemd/sokrat-pjsip-transport-sanitize.path" ]; then
    install -m 0644 "$INSTALL_DIR/systemd/sokrat-pjsip-transport-sanitize.service" /etc/systemd/system/sokrat-pjsip-transport-sanitize.service
    install -m 0644 "$INSTALL_DIR/systemd/sokrat-pjsip-transport-sanitize.path" /etc/systemd/system/sokrat-pjsip-transport-sanitize.path
    systemctl daemon-reload
    systemctl enable --now sokrat-pjsip-transport-sanitize.path >/dev/null 2>&1 || echo "  Warning: could not enable the PJSIP transport sanitizer watcher"
fi
asterisk -rx "module load chan_sip.so" 2>/dev/null || true
echo "  WebRTC/PJSIP infrastructure configured"
# ──────────────────────────────────────────────
# Step 9 — Add Required Dialplan Contexts
# ──────────────────────────────────────────────
echo "[9/14] Adding dialplan contexts..."
DIALPLAN_FILE=/etc/asterisk/extensions_custom.conf

# Ensure file exists
touch "$DIALPLAN_FILE"

# Helper: append a block only if its context header is not already present
append_context() {
    local header="$1"
    local label="$2"
    if grep -qF "$header" "$DIALPLAN_FILE"; then
        echo "  $label already present, skipping"
    else
        cat >> "$DIALPLAN_FILE"
        echo "  $label appended"
    fi
}

# Strip old [from-internal-custom], [from-intercom-autoanswer], [intercom-predial-autoanswer], [from-intercom-conf] before appending
echo "  Stripping old dialplan custom contexts..."
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\[from-internal-custom\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[from-intercom-autoanswer\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[intercom-predial-autoanswer\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[from-intercom-conf\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"
echo "  Stripped."

# Append Intercom, ChanSpy & Hijack from-internal-custom
append_context '[from-internal-custom]' '[from-internal-custom]' << 'CHANSPY'

[from-internal-custom]
; === Sokrat IAX2 VoIP Multi-Server Federation Outbound Hook ===
include => sokrat-federation-out

; === Solution A: Direct 1-to-1 Intercom Code (*80 + Extension, e.g. *80102) ===
exten => _*80X.,1,NoOp(--- Keypad Direct 1-to-1 Intercom to ${EXTEN:3} ---)
same => n,Set(INTERCOM_CALLER=${CALLERID(num)})
same => n,Goto(from-intercom-autoanswer,${EXTEN:3},1)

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

; === Solution B: All-Available Extensions Mass Intercom Code (*800) ===
exten => *800,1,NoOp(--- Keypad Mass Intercom to All Available Extensions ---)
same => n,Set(HOST_EXT=${CALLERID(num)})
same => n,Set(ROOM_ID=88${RAND(100000,999999)})
same => n,System(/usr/bin/node /opt/sokrat-voip/scripts/trigger-intercom-code.js ${HOST_EXT} ${ROOM_ID} &)
same => n,Answer()
same => n,ConfBridge(${ROOM_ID})
same => n,Hangup()

exten => _222X.,1,NoOp(Spying on extension ${EXTEN:3} in Listen-only mode)
exten => _222X.,n,Answer()
exten => _222X.,n,Set(spyee_dial=${DB(DEVICE/${EXTEN:3}/dial)})
exten => _222X.,n,GotoIf($["${spyee_dial}" = ""]?fallback)
exten => _222X.,n,ExecIf($["${CHANNELS(^PJSIP/${EXTEN:3}-)}" != ""]?Set(spyee_dial=PJSIP/${EXTEN:3}))
exten => _222X.,n,Set(spyee_dial=${CUT(spyee_dial,&,1)})
exten => _222X.,n,ChanSpy(${spyee_dial},qv(2))
exten => _222X.,n,Hangup()
exten => _222X.,n(fallback),ChanSpy(PJSIP/${EXTEN:3},qv(2))
exten => _222X.,n,ChanSpy(SIP/${EXTEN:3},qv(2))
exten => _222X.,n,Hangup()

exten => _223X.,1,NoOp(Spying on extension ${EXTEN:3} in Whisper mode)
exten => _223X.,n,Answer()
exten => _223X.,n,Set(spyee_dial=${DB(DEVICE/${EXTEN:3}/dial)})
exten => _223X.,n,GotoIf($["${spyee_dial}" = ""]?fallback)
exten => _223X.,n,ExecIf($["${CHANNELS(^PJSIP/${EXTEN:3}-)}" != ""]?Set(spyee_dial=PJSIP/${EXTEN:3}))
exten => _223X.,n,Set(spyee_dial=${CUT(spyee_dial,&,1)})
exten => _223X.,n,ChanSpy(${spyee_dial},qwv(2))
exten => _223X.,n,Hangup()
exten => _223X.,n(fallback),ChanSpy(PJSIP/${EXTEN:3},qwv(2))
exten => _223X.,n,ChanSpy(SIP/${EXTEN:3},qwv(2))
exten => _223X.,n,Hangup()

exten => _224X.,1,NoOp(Spying on extension ${EXTEN:3} in Barge mode)
exten => _224X.,n,Answer()
exten => _224X.,n,Set(spyee_dial=${DB(DEVICE/${EXTEN:3}/dial)})
exten => _224X.,n,GotoIf($["${spyee_dial}" = ""]?fallback)
exten => _224X.,n,ExecIf($["${CHANNELS(^PJSIP/${EXTEN:3}-)}" != ""]?Set(spyee_dial=PJSIP/${EXTEN:3}))
exten => _224X.,n,Set(spyee_dial=${CUT(spyee_dial,&,1)})
exten => _224X.,n,ChanSpy(${spyee_dial},qBv(2))
exten => _224X.,n,Hangup()
exten => _224X.,n(fallback),ChanSpy(PJSIP/${EXTEN:3},qBv(2))
exten => _224X.,n,ChanSpy(SIP/${EXTEN:3},qBv(2))
exten => _224X.,n,Hangup()

exten => _225X.,1,NoOp(--- Instant AGI Hijack Call for Extension ${EXTEN:3} ---)
same => n,Answer()
same => n,AGI(hijack_call.py,${EXTEN:3})
same => n,Hangup()

; === Solution C: Real-Time AI Noise Suppression Live Echo Tests ===
; *88 = RNNoise AI Neural Filter + VAD Gate (100% Dead Silence on Pauses)
exten => *88,1,NoOp(--- RNNoise AI Noise Suppression + VAD Gate Live Echo Test ---)
same => n,Answer()
same => n,Wait(0.5)
same => n,Set(RNNOISE(both,gate=on)=on)
same => n,Playback(beep)
same => n,Echo()
same => n,Hangup()

; *86 = RNNoise AI Neural Filter Continuous (Without VAD Hard Gate)
; (*87 is Issabel's conference-status code, so the continuous echo test moved to *86)
exten => *86,1,NoOp(--- RNNoise AI Noise Suppression Continuous Echo Test ---)
same => n,Answer()
same => n,Wait(0.5)
same => n,Set(RNNOISE(both,gate=off)=on)
same => n,Playback(beep)
same => n,Echo()
same => n,Hangup()

; *89 = Raw Unfiltered Baseline (Original Audio)
exten => *89,1,NoOp(--- Raw Audio Echo Test (Unfiltered A/B Comparison) ---)
same => n,Answer()
same => n,Wait(0.5)
same => n,Set(RNNOISE(both)=off)
same => n,Playback(beep)
same => n,Echo()
same => n,Hangup()

; === Solution D: Call Pickup Feature Codes (*, *<EXT/GROUP>, **<EXT>, *1 alias, *8 alias) ===
; Directed Call Pickup (**EXT, e.g. **102)
exten => _**X.,1,NoOp(--- Directed Call Pickup for Target ${EXTEN:2} by ${CALLERID(num)} ---)
same => n,PickupChan(PJSIP/${EXTEN:2}&SIP/${EXTEN:2}&Local/${EXTEN:2}@ext-local,p)
same => n,Pickup(${EXTEN:2}@ext-local&${EXTEN:2}@from-internal&${EXTEN:2}@from-did-direct)
same => n,Hangup()

; Directed Call Pickup or Ring Group Intercept (* + Number, e.g. *102 or *600)
exten => _*X.,1,NoOp(--- Directed / Ring Group Pickup for Target ${EXTEN:1} by ${CALLERID(num)} ---)
same => n,PickupChan(PJSIP/${EXTEN:1}&SIP/${EXTEN:1}&Local/${EXTEN:1}@ext-local,p)
same => n,Pickup(${EXTEN:1}@ext-local&${EXTEN:1}@from-internal&${EXTEN:1}@from-did-direct&${EXTEN:1}@ext-group)
same => n,Hangup()

; General Department Group Call Pickup (*)
exten => *,1,NoOp(--- Department Group Call Pickup by ${CALLERID(num)} ---)
same => n,Pickup()
same => n,Hangup()

; Backward Compatibility Aliases (*1, *8, *1X., *8X.)
exten => *1,1,Goto(*,1)
exten => *8,1,Goto(*,1)
exten => _*1X.,1,Gosub(from-internal-custom,sokrat-directed-pickup,1(${EXTEN:1},${EXTEN:2}))
same => n,Hangup()
exten => _*8X.,1,Gosub(from-internal-custom,sokrat-directed-pickup,1(${EXTEN:1},${EXTEN:2}))
same => n,Hangup()

; Shared handler for *1<ext> / *8<ext>: prefer the full number when it is a
; configured extension (*107 -> 107); otherwise use the legacy alias target
; (*1107 -> 107).
exten => sokrat-directed-pickup,1,NoOp(--- Directed Pickup: target ${ARG1} (alias ${ARG2}) ---)
same => n,GotoIf($["${DB(DEVICE/${ARG1}/dial)}" = ""]?alias)
same => n,PickupChan(PJSIP/${ARG1}&SIP/${ARG1}&Local/${ARG1}@ext-local,p)
same => n,Pickup(${ARG1}@ext-local&${ARG1}@from-internal&${ARG1}@from-did-direct&${ARG1}@ext-group)
same => n,Return()
same => n(alias),PickupChan(PJSIP/${ARG2}&SIP/${ARG2}&Local/${ARG2}@ext-local,p)
same => n,Pickup(${ARG2}@ext-local&${ARG2}@from-internal&${ARG2}@from-did-direct&${ARG2}@ext-group)
same => n,Return()
CHANSPY

# Append Intercom dialplan contexts
append_context '[from-intercom-autoanswer]' '[from-intercom-autoanswer]' << 'INTERCOM_CTX'

[from-intercom-autoanswer]
exten => _X.,1,NoOp(--- Auto-Answer Intercom Call to ${EXTEN} ---)
same => n,ExecIf($["${INTERCOM_CALLER}" != ""]?Set(CALLERID(name)=Intercom ${INTERCOM_CALLER}):Set(CALLERID(name)=Intercom))
same => n,ExecIf($["${INTERCOM_CALLER}" != ""]?Set(CALLERID(num)=${INTERCOM_CALLER}):Set(CALLERID(num)=226))
same => n,Set(spyee_dial=${DB(DEVICE/${EXTEN}/dial)})
same => n,GotoIf($["${spyee_dial}" = ""]?fallback)
same => n,Dial(${spyee_dial},30,A(beep)b(intercom-predial-autoanswer^s^1))
same => n,Hangup()
same => n(fallback),Dial(PJSIP/${EXTEN},30,A(beep)b(intercom-predial-autoanswer^s^1))
same => n,Dial(SIP/${EXTEN},30,A(beep)b(intercom-predial-autoanswer^s^1))
same => n,Hangup()

[intercom-predial-autoanswer]
exten => s,1,NoOp(--- Predial Auto-Answer SIP Header Injection ---)
same => n,Set(PJSIP_HEADER(add,Call-Info)=<sip:127.0.0.1>\;answer-after=0)
same => n,Set(PJSIP_HEADER(add,Alert-Info)=info=alert-autoanswer)
same => n,SIPAddHeader(Call-Info: <sip:127.0.0.1>\;answer-after=0)
same => n,SIPAddHeader(Alert-Info: info=alert-autoanswer)
same => n,Return()

[from-intercom-conf]
exten => _X.,1,NoOp(--- Intercom Target Join ConfBridge ${EXTEN} ---)
same => n,Answer()
same => n,ConfBridge(${EXTEN})
same => n,Hangup()

INTERCOM_CTX

# Install AGI hijack script & trigger script permissions
echo "  Installing AGI hijack script & scripts..."
mkdir -p /var/lib/asterisk/agi-bin
cp "$INSTALL_DIR/agi-bin/hijack_call.py" /var/lib/asterisk/agi-bin/hijack_call.py
chmod +x /var/lib/asterisk/agi-bin/hijack_call.py
chown asterisk:asterisk /var/lib/asterisk/agi-bin/hijack_call.py
if [ -f "$INSTALL_DIR/scripts/sokrat-campon.py" ]; then
    cp "$INSTALL_DIR/scripts/sokrat-campon.py" /var/lib/asterisk/agi-bin/sokrat-campon.py
    chmod +x /var/lib/asterisk/agi-bin/sokrat-campon.py
    chown asterisk:asterisk /var/lib/asterisk/agi-bin/sokrat-campon.py
fi
chmod +x "$INSTALL_DIR/scripts/trigger-intercom-code.js" 2>/dev/null || true
echo "  hijack_call.py and scripts initialized."
echo "  Initializing custom sound recordings directory and original master backups..."
mkdir -p /var/lib/asterisk/sounds/custom
chown -R asterisk:asterisk /var/lib/asterisk/sounds/custom 2>/dev/null || true
chmod 775 /var/lib/asterisk/sounds/custom 2>/dev/null || true

for wav in /var/lib/asterisk/sounds/custom/*.wav; do
    [ -f "$wav" ] || continue
    [[ "$wav" == *.orig.wav ]] && continue
    orig="${wav%.wav}.orig.wav"
    if [ ! -f "$orig" ]; then
        cp "$wav" "$orig"
        chown asterisk:asterisk "$orig" 2>/dev/null || true
        chmod 664 "$orig" 2>/dev/null || true
    fi
done
# Strip old [from-dongle-custom] and [ext-moh] before appending (ensures upgrades get the latest version)
echo "  Stripping old [from-dongle-custom] and [ext-moh]..."
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\[from-dongle-custom\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[ext-moh\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"
echo "  Stripped."

# Append updated from-dongle-custom
cat << 'DONGLE' >> "$DIALPLAN_FILE"

[from-dongle-custom]
exten => sms,1,NoOp(--- Incoming SMS on ${DONGLENAME} ---)
same => n,Verbose(1, [SMS-RECEIVE] Dongle: ${DONGLENAME}, Sender: ${CALLERID(num)}, Content: ${SMS})
same => n,Hangup()

exten => ussd,1,NoOp(--- Incoming USSD on ${DONGLENAME} ---)
same => n,NoOp(USSD Session Type: ${USSD_TYPE})
same => n,NoOp(USSD Content: ${USSD})
same => n,Hangup()

exten => _+X.,1,NoOp(--- Incoming call on ${DONGLENAME} for ${EXTEN} ---)
same => n,ExecIf($["${EXTEN}" != "+1234567890"]?Set(MY_SIM_NUMBER=${EXTEN}))
same => n,Goto(s,process)

exten => _X.,1,NoOp(--- Incoming call on ${DONGLENAME} for ${EXTEN} ---)
same => n,ExecIf($["${EXTEN}" != "+1234567890"]?Set(MY_SIM_NUMBER=${EXTEN}))
same => n,Goto(s,process)

exten => s,1,Goto(s,process)
same => n(process),NoOp(--- Incoming call from Dongle ${DONGLENAME} (EXTEN: ${EXTEN}) ---)
same => n,Set(DONGLE_TARGET=${DONGLENAME})
same => n,Set(__SOKRAT_INBOUND_DONGLE=${DONGLENAME})
same => n,Set(CHANNEL(hangup_handler_push)=cdr-cause-capture,s,1)
same => n,ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "+1234567890"]?Set(MY_SIM_NUMBER=))
same => n,ExecIf($["${DB(DONGLE_SETTINGS/${DONGLENAME})}" != "1"]?Goto(skip_dynamic))
same => n,ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "s" | "${MY_SIM_NUMBER}" = "+1234567890"]?Set(MY_SIM_NUMBER=${DB(sim_map/${DONGLEIMSI})}))
same => n,ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "s" | "${MY_SIM_NUMBER}" = "+1234567890"]?Set(MY_SIM_NUMBER=${DB(DONGLE_NUMBERS/${DONGLEIMSI})}))
; A missing dongle_map key makes DB() log a WARNING, so resolve it only when it exists.
same => n,ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "s" | "${MY_SIM_NUMBER}" = "+1234567890"]?GotoIf($["${DB_EXISTS(dongle_map/${DONGLENAME})}" = "1"]?dm_resolve))
same => n,Goto(dm_next)
same => n(dm_resolve),Set(MY_SIM_NUMBER=${DB(dongle_map/${DONGLENAME})})
same => n(dm_next),ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "s" | "${MY_SIM_NUMBER}" = "+1234567890"]?Set(MY_SIM_NUMBER=${DB(DONGLE_NUMBERS/${DONGLEIMEI})}))
same => n(skip_dynamic),ExecIf($["${MY_SIM_NUMBER}" = "" | "${MY_SIM_NUMBER}" = "+1234567890"]?Set(MY_SIM_NUMBER=${EXTEN}))

same => n,Set(CALLER_NUMBER=${FILTER(0123456789+,${CALLERID(num)})})
same => n,Set(CLEAN_CALLER=${FILTER(0123456789,${CALLER_NUMBER})})
same => n,NoOp(Caller Number: ${CALLER_NUMBER})
same => n,ExecIf($["${DB(blacklist/${CALLER_NUMBER})}" != "" | "${DB(blacklist/${CLEAN_CALLER})}" != "" | "${DB(blacklist/+${CLEAN_CALLER})}" != "" | "${DB(blacklist/0${CLEAN_CALLER})}" != ""]?Goto(blacklisted))
same => n,Set(FOUND_NAME=${SHELL(sqlite3 /var/www/db/address_book.db "SELECT name || ' ' || last_name FROM contact WHERE (replace(replace(replace(replace(replace(telefono,'-',''),' ',''),'(',''),')',''),'.','') = '${CALLER_NUMBER}' OR '${CALLER_NUMBER}' LIKE '%' || replace(replace(replace(replace(replace(telefono,'-',''),' ',''),'(',''),')',''),'.','') OR replace(replace(replace(replace(replace(telefono,'-',''),' ',''),'(',''),')',''),'.','') LIKE '%${CALLER_NUMBER}') AND length(replace(replace(replace(replace(replace(telefono,'-',''),' ',''),'(',''),')',''),'.','')) >= 5 LIMIT 1" | tr -d '\n')})
same => n,GotoIf($["${FOUND_NAME}" = ""]?skip_cid)
same => n,NoOp(Found Contact Name: ${FOUND_NAME})
same => n,Set(CALLERID(name)=${FOUND_NAME})
same => n(skip_cid),NoOp(--- Sokrat Universal Trunk Recording (Option B) ---)
same => n,Set(NOW=${EPOCH})
same => n,Set(__DAY=${STRFTIME(${NOW},,%d)})
same => n,Set(__MONTH=${STRFTIME(${NOW},,%m)})
same => n,Set(__YEAR=${STRFTIME(${NOW},,%Y)})
same => n,Set(__TIMESTR=${YEAR}${MONTH}${DAY}-${STRFTIME(${NOW},,%H%M%S)})
same => n,Set(__FROMEXTEN=${IF($[${LEN(${CALLERID(num)})}]?${CALLERID(num)}:unknown)})
same => n,Set(__CALLFILENAME=in-${DONGLENAME}-${FROMEXTEN}-${TIMESTR}-${UNIQUEID})
same => n,Set(__MON_FMT=wav)
same => n,Set(__MIXMON_DIR=/var/spool/asterisk/monitor/)
same => n,Set(MIXMON_OPTS=${IF($["${DB(AUDIO_GLOBALS/recording_mix_opts_dongle)}" != ""]?${DB(AUDIO_GLOBALS/recording_mix_opts_dongle)}:v(1)V(1))})
same => n,MixMonitor(${MIXMON_DIR}${YEAR}/${MONTH}/${DAY}/${CALLFILENAME}.${MON_FMT},a${MIXMON_OPTS})
same => n,Set(__REC_STATUS=RECORDING)
same => n,Set(__REC_POLICY_MODE=always)
same => n,Set(__SOKRAT_REC_FILE=${CALLFILENAME}.${MON_FMT})
same => n,Set(CDR(recordingfile)=${CALLFILENAME}.${MON_FMT})
same => n,GotoIf($["${MY_SIM_NUMBER}" != "" & "${MY_SIM_NUMBER}" != "s" & "${MY_SIM_NUMBER}" != "+1234567890"]?goto_did:goto_s)
same => n(goto_did),Goto(from-trunk,${MY_SIM_NUMBER},1)
same => n(goto_s),Goto(from-trunk,s,1)
same => n(blacklisted),NoOp(--- INBOUND CALL REJECTED BY BLACKLIST RULE: ${CALLER_NUMBER} ---)
same => n,Answer()
same => n,Wait(1)
same => n,Zapateller()
same => n,Playback(ss-noservice)
same => n,Hangup()
[ext-moh]
exten => _!,1,NoOp(--- Class-Aware Music On Hold: ${EXTEN} ---)
same => n,Answer()
same => n,Set(CHANNEL(musicclass)=${EXTEN})
same => n,MusicOnHold(${EXTEN})
same => n,Hangup()
DONGLE

# Sanitize dialplans: remove any legacy dongle restart commands that cause call disconnects on transfer
sed -i '/dongle restart now/d' /etc/asterisk/extensions*.conf 2>/dev/null || true
sed -i '/exten => 800,1,Goto(\*800,1)/d' /etc/asterisk/extensions_custom.conf 2>/dev/null || true

# Strip old [macro-dialout-trunk-predial-hook] and [dongle-hangup-cleanup] before appending
echo "  Stripping old [macro-dialout-trunk-predial-hook] and [dongle-hangup-cleanup]..."
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\[macro-dialout-trunk-predial-hook\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[dongle-hangup-cleanup\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"
echo "  Stripped."

# Append macro-dialout-trunk-predial-hook
append_context '[macro-dialout-trunk-predial-hook]' '[macro-dialout-trunk-predial-hook]' << 'MACRO'

[macro-dialout-trunk-predial-hook]
exten => s,1,NoOp(--- Outbound call via Dongle (CID auto-set by trunk outcid & Extension RNNoise Filter) ---)
same => n,Set(DIAL_TRUNK_OPTIONS=${STRREPLACE(DIAL_TRUNK_OPTIONS,r)}R)
same => n,Set(CALLER_DENOISE=${DB(AMPUSER/${REALCALLERIDNUM}/ai_denoise)})
same => n,ExecIf($["${CALLER_DENOISE}" = ""]?Set(CALLER_DENOISE=${DB(AMPUSER/${CALLERID(num)}/ai_denoise)}))
same => n,ExecIf($["${CALLER_DENOISE}" = ""]?Set(CALLER_DENOISE=off))
same => n,Set(CALLER_VAD=${DB(AMPUSER/${REALCALLERIDNUM}/vad_gate)})
same => n,ExecIf($["${CALLER_VAD}" = ""]?Set(CALLER_VAD=${DB(AMPUSER/${CALLERID(num)}/vad_gate)}))
same => n,Set(CALLER_VAD_DB=${DB(AMPUSER/${REALCALLERIDNUM}/vad_db)})
same => n,ExecIf($["${CALLER_VAD_DB}" = ""]?Set(CALLER_VAD_DB=${DB(AMPUSER/${CALLERID(num)}/vad_db)}))
same => n,ExecIf($["${CALLER_VAD_DB}" = "" | "${CALLER_VAD_DB}" = "off" | "${CALLER_VAD_DB}" = "0"]?Set(CALLER_VAD_DB=${DB(AUDIO_GLOBALS/vad_db_threshold)}))
same => n,ExecIf($["${CALLER_VAD_DB}" = "" | "${CALLER_VAD_DB}" = "off"]?Set(CALLER_VAD_DB=-90))
same => n,Set(U_THRESH=${DB(AUDIO_GLOBALS/vad_threshold)})
same => n,ExecIf($["${U_THRESH}" = ""]?Set(U_THRESH=0.20))
same => n,Set(U_HANG=${DB(AUDIO_GLOBALS/vad_hangover)})
same => n,ExecIf($["${U_HANG}" = ""]?Set(U_HANG=250))
same => n,ExecIf($["${CALLER_VAD}" = "0"]?Set(VAD_OPT=gate=off):Set(VAD_OPT=gate=on,threshold=${U_THRESH},hangover=${U_HANG},mindb=${CALLER_VAD_DB}))
same => n,ExecIf($["${CALLER_DENOISE}" != "off"]?Set(RNNOISE(${CALLER_DENOISE},${VAD_OPT})=on))
same => n,Set(CALLER_AGC=${DB(AMPUSER/${REALCALLERIDNUM}/agc)})
same => n,ExecIf($["${CALLER_AGC}" = ""]?Set(CALLER_AGC=${DB(AMPUSER/${CALLERID(num)}/agc)}))
same => n,ExecIf($["${CALLER_AGC}" = ""]?Set(CALLER_AGC=off))
same => n,ExecIf($["${CALLER_AGC}" != "off" & "${CALLER_AGC}" != "0"]?Set(AGC(rx)=${CALLER_AGC}))
same => n,ExecIf($["${CALLER_AGC}" != "off" & "${CALLER_AGC}" != "0"]?Set(AGC(tx)=${CALLER_AGC}))
same => n,Set(RAW_TARGET=${CUT(OUT_${DIAL_TRUNK},/,2)})
same => n,Set(DONGLE_TARGET=${DB(DONGLE_DEVICE_MAP/${RAW_TARGET})})
same => n,ExecIf($["${DONGLE_TARGET}"=""]?Set(DONGLE_TARGET=${RAW_TARGET}))
same => n,Gosub(sokrat-jb,s,1(${REALCALLERIDNUM},${DONGLE_TARGET}))
same => n,Set(CHANNEL(hangup_handler_push)=cdr-cause-capture,s,1)
same => n,MacroExit()
MACRO

# Ensure every managed dialplan copy allows carrier early media.
for early_conf in /etc/asterisk/extensions_custom.conf /etc/asterisk/extensions_override_issabel.conf; do
    [ -f "$early_conf" ] || continue
    python3 - "$early_conf" <<'PY_EARLY_MEDIA'
import sys
from pathlib import Path
path = Path(sys.argv[1])
text = path.read_text()
early_media = 'same => n,Set(DIAL_TRUNK_OPTIONS=${STRREPLACE(DIAL_TRUNK_OPTIONS,r)}R)'
legacy_ringback = 'same => n,Set(DIAL_TRUNK_OPTIONS=${DIAL_TRUNK_OPTIONS}r)'
marker = 'exten => s,1,NoOp(--- Outbound call via Dongle (CID auto-set by trunk outcid & Extension RNNoise Filter) ---)'
text = text.replace(legacy_ringback, '')
if marker in text and early_media not in text:
    text = text.replace(marker, marker + '\n' + early_media, 1)
path.write_text(text)
PY_EARLY_MEDIA
done

# Append safe dongle-hangup-cleanup stub (transfer-safe, restart disabled)
append_context '[dongle-hangup-cleanup]' '[dongle-hangup-cleanup]' << 'CLEANUP_CTX'

[dongle-hangup-cleanup]
exten => s,1,NoOp(--- Pure Dialplan Dongle Hangup Cleanup (Safely Disabled) ---)
same => n,GotoIf($["${BLINDTRANSFER}"!=""]?done)
same => n,GotoIf($["${ATTENDEDTRANSFER}"!=""]?done)
same => n,GotoIf($["${TRANSFER_CONTEXT}"!=""]?done)
same => n(done),Return()
CLEANUP_CTX

# Append CDR hangup-cause capture subroutine
append_context '[cdr-cause-capture]' '[cdr-cause-capture]' << 'CAUSECAP'

[cdr-cause-capture]
; Persist the Q.850 hangup cause on monitored channels so Call History can
; distinguish busy / no-answer / congestion instead of relying on driver defaults.
exten => s,1,Set(FED_UF=${CDR(userfield)})
same => n,ExecIf($["${FED_UF:0:10}" != "SOKRAT_FED"]?Set(CDR(userfield)=${HANGUPCAUSE}))
same => n,ExecIf($["${FED_UF:0:10}" = "SOKRAT_FED"]?Set(CDR(userfield)=${FED_UF}|${HANGUPCAUSE}))
same => n,ExecIf($["${CDR(recordingfile)}"="" & "${CALLFILENAME}"!=""]?Set(CDR(recordingfile)=${CALLFILENAME}.wav))
same => n,ExecIf($["${CDR(recordingfile)}"="" & "${SOKRAT_REC_FILE}"!=""]?Set(CDR(recordingfile)=${SOKRAT_REC_FILE}))
same => n,Return()

CAUSECAP
# Strip old [macro-dialout-one-predial-hook] before appending
echo "  Stripping old [macro-dialout-one-predial-hook]..."
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\\[macro-dialout-one-predial-hook\\].*?(?=\\n\\[|\\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"
echo "  Stripped."

# Append macro-dialout-one-predial-hook
append_context '[macro-dialout-one-predial-hook]' '[macro-dialout-one-predial-hook]' << 'ONEHOOK'

[macro-dialout-one-predial-hook]
exten => s,1,NoOp(--- Dynamic Adaptive Jitter Buffer & RNNoise Filter for Outbound Extension Leg ---)
same => n,Gosub(sokrat-jb,s,1(${CALLERID(num)},))
same => n,Set(CALLER_DENOISE=${DB(AMPUSER/${CALLERID(num)}/ai_denoise)})
same => n,ExecIf($["${CALLER_DENOISE}" = ""]?Set(CALLER_DENOISE=off))
same => n,Set(CALLER_VAD=${DB(AMPUSER/${CALLERID(num)}/vad_gate)})
same => n,Set(CALLER_VAD_DB=${DB(AMPUSER/${CALLERID(num)}/vad_db)})
same => n,ExecIf($["${CALLER_VAD_DB}" = "" | "${CALLER_VAD_DB}" = "off" | "${CALLER_VAD_DB}" = "0"]?Set(CALLER_VAD_DB=${DB(AUDIO_GLOBALS/vad_db_threshold)}))
same => n,ExecIf($["${CALLER_VAD_DB}" = "" | "${CALLER_VAD_DB}" = "off"]?Set(CALLER_VAD_DB=-90))
same => n,Set(U_THRESH=${DB(AUDIO_GLOBALS/vad_threshold)})
same => n,ExecIf($["${U_THRESH}" = ""]?Set(U_THRESH=0.20))
same => n,Set(U_HANG=${DB(AUDIO_GLOBALS/vad_hangover)})
same => n,ExecIf($["${U_HANG}" = ""]?Set(U_HANG=250))
same => n,ExecIf($["${CALLER_VAD}" = "0"]?Set(VAD_OPT=gate=off):Set(VAD_OPT=gate=on,threshold=${U_THRESH},hangover=${U_HANG},mindb=${CALLER_VAD_DB}))
same => n,ExecIf($["${CALLER_DENOISE}" != "off"]?Set(RNNOISE(${CALLER_DENOISE},${VAD_OPT})=on))
same => n,Set(CALLER_AGC=${DB(AMPUSER/${CALLERID(num)}/agc)})
same => n,ExecIf($["${CALLER_AGC}" = ""]?Set(CALLER_AGC=off))
same => n,ExecIf($["${CALLER_AGC}" != "off" & "${CALLER_AGC}" != "0"]?Set(AGC(rx)=${CALLER_AGC}))
same => n,ExecIf($["${CALLER_AGC}" != "off" & "${CALLER_AGC}" != "0"]?Set(AGC(tx)=${CALLER_AGC}))
same => n,ExecIf($["${EXTTOCALL}" != ""]?Set(DB(CAMP_ON_LAST_TARGET/${CALLERID(num)})=${EXTTOCALL}))
same => n,Set(CHANNEL(hangup_handler_push)=campon-hangup-capture,s,1)
same => n,Set(CHANNEL(hangup_handler_push)=cdr-cause-capture,s,1)
same => n,MacroExit()

ONEHOOK

# Append Camp-On (Automatic Callback When Free) contexts
append_context '[campon-hangup-capture]' '[campon-hangup-capture]' << 'CAMPON_CTX'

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

CAMPON_CTX

# Append Progressive Autodialer contexts
append_context '[from-autodialer-progressive]' '[from-autodialer-progressive]' << 'AUTODIALER_CTX'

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
AUTODIALER_CTX

# SIP-hosted AI agents. Inbound: DID/custom destination -> ai-agent,<id>,1.
# Outbound: campaign originates Local/s@ai-agent-dial/n (lead-facing) first.
# When the lead answers, Asterisk runs [ai-agent-connect] in the originate
# context, which dials the provider SIP bot. No second cellular call is made.
append_context '[ai-agent]' '[ai-agent]' << 'AIAGENT'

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

AIAGENT

# Ensure [macro-exten-vm] Camp-On override in /etc/asterisk/extensions_override_issabel.conf
OVERRIDE_CONF="/etc/asterisk/extensions_override_issabel.conf"
if [ -f "$OVERRIDE_CONF" ]; then
    if ! grep -q '\[macro-exten-vm\]' "$OVERRIDE_CONF"; then
        echo "  Adding [macro-exten-vm] Camp-On override to $OVERRIDE_CONF..."
        cat >> "$OVERRIDE_CONF" << 'EXTENVM_OVERRIDE'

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
EXTENVM_OVERRIDE
    fi

    echo "  Updating [sub-record-check] and [sub-record-cancel] universal recording override in $OVERRIDE_CONF..."
    python3 -c "import re;f=open('$OVERRIDE_CONF').read();f=re.sub(r'\[sub-record-check\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[sub-record-cancel\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('$OVERRIDE_CONF','w').write(f.rstrip() + '\n\n')"
    cat >> "$OVERRIDE_CONF" << 'SUBRECORD_OVERRIDE'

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

;--== end of [sub-record-check] ==--;
SUBRECORD_OVERRIDE
fi


# Ensure the queue recording path does not use the "bridged only" MixMonitor
# flag (${MONITOR_OPTIONS}). Issabel sets MONITOR_OPTIONS=b for queues and
# Asterisk's "b" flag only writes audio while the monitored channel is
# bridged - on a queue it often never is, which produced 44-byte (header-only)
# recordings. Idempotent.
python3 - "$OVERRIDE_CONF" << 'PY_RECQUEUE'
import sys
path = sys.argv[1]
old = "exten => recq,n,MixMonitor(${MONITOR_FILENAME}.${MIXMON_FORMAT},${MIXMON_OPTS}${MONITOR_OPTIONS},${MIXMON_POST})"
new = "exten => recq,n,MixMonitor(${MONITOR_FILENAME}.${MIXMON_FORMAT},${MIXMON_OPTS},${MIXMON_POST})"
try:
    content = open(path, encoding="utf-8").read()
except Exception:
    sys.exit(0)
if old in content:
    open(path, "w", encoding="utf-8").write(content.replace(old, new))
    print("  Patched queue recording MixMonitor (dropped bridged-only flag)")
PY_RECQUEUE

# Patch Issabel Time Groups unclosed <select> tag bug in functions.inc.php
python3 - << 'PY_TC_FIX'
import os, re
path = "/var/www/html/admin/modules/timeconditions/functions.inc.php"
if os.path.exists(path):
    try:
        content = open(path, "r", encoding="utf-8").read()
        pattern = r'(\$html\s*=\s*\$html\."<option value=\\"sun\\" \$default>" \. __\("Sunday"\);\s*)(?!\$html\s*=\s*\$html\.\'</select>\';)(\$html\s*=\s*\$html\.\'</td>\';)'
        if re.search(pattern, content):
            content = re.sub(pattern, r"\1$html = $html.'</select>';\n    \2", content)
            open(path, "w", encoding="utf-8").write(content)
            print("  Patched Issabel Time Groups unclosed select tag in functions.inc.php")
    except Exception:
        pass
PY_TC_FIX

# Strip old [func-apply-sipheaders-custom] before appending
echo "  Stripping old [func-apply-sipheaders-custom]..."
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\[func-apply-sipheaders-custom\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"
echo "  Stripped."

# Append func-apply-sipheaders-custom
append_context '[func-apply-sipheaders-custom]' '[func-apply-sipheaders-custom]' << 'SIPHEADER'

[func-apply-sipheaders-custom]
exten => s,1,NoOp(--- SIP Client Incoming Leg & AI Denoise Hook ---)
same => n,Set(CALLEE_EXT=${DEXTEN})
same => n,ExecIf($["${CALLEE_EXT}" = ""]?Set(CALLEE_EXT=${EXTTOCALL}))
same => n,ExecIf($["${CALLEE_EXT}" = ""]?Set(CALLEE_EXT=${CUT(CUT(CHANNEL,-,1),/,2)}))
same => n,ExecIf($["${SOKRAT_CALL_ID}"!=""]?Set(PJSIP_HEADER(add,X-Sokrat-Call-ID)=${SOKRAT_CALL_ID}))
same => n,ExecIf($["${SOKRAT_CALL_ID}"!=""]?NoOp([callId=${SOKRAT_CALL_ID}] injected X-Sokrat-Call-ID for callee=${CALLEE_EXT}))
same => n,Set(CALLEE_DENOISE=${DB(AMPUSER/${CALLEE_EXT}/ai_denoise)})
same => n,ExecIf($["${CALLEE_DENOISE}" = ""]?Set(CALLEE_EXT=${DB(DEVICE/${CALLEE_EXT}/user)}))
same => n,ExecIf($["${CALLEE_DENOISE}" = ""]?Set(CALLEE_DENOISE=${DB(AMPUSER/${CALLEE_EXT}/ai_denoise)}))
same => n,ExecIf($["${CALLEE_DENOISE}" = ""]?Set(CALLEE_DENOISE=both))
same => n,Set(CALLEE_VAD=${DB(AMPUSER/${CALLEE_EXT}/vad_gate)})
same => n,Set(CALLEE_VAD_DB=${DB(AMPUSER/${CALLEE_EXT}/vad_db)})
same => n,ExecIf($["${CALLEE_VAD_DB}" = "" | "${CALLEE_VAD_DB}" = "off" | "${CALLEE_VAD_DB}" = "0"]?Set(CALLEE_VAD_DB=${DB(AUDIO_GLOBALS/vad_db_threshold)}))
same => n,ExecIf($["${CALLEE_VAD_DB}" = "" | "${CALLEE_VAD_DB}" = "off"]?Set(CALLEE_VAD_DB=-90))
same => n,Set(U_THRESH=${DB(AUDIO_GLOBALS/vad_threshold)})
same => n,ExecIf($["${U_THRESH}" = ""]?Set(U_THRESH=0.20))
same => n,Set(U_HANG=${DB(AUDIO_GLOBALS/vad_hangover)})
same => n,ExecIf($["${U_HANG}" = ""]?Set(U_HANG=250))
same => n,ExecIf($["${CALLEE_VAD}" = "0"]?Set(VAD_OPT=gate=off):Set(VAD_OPT=gate=on,threshold=${U_THRESH},hangover=${U_HANG},mindb=${CALLEE_VAD_DB}))
same => n,ExecIf($["${CALLEE_DENOISE}" != "off"]?Set(RNNOISE(${CALLEE_DENOISE},${VAD_OPT})=on))
same => n,Set(CALLEE_AGC=${DB(AMPUSER/${CALLEE_EXT}/agc)})
same => n,ExecIf($["${CALLEE_AGC}" = ""]?Set(CALLEE_AGC=8000))
same => n,ExecIf($["${CALLEE_AGC}" != "off" & "${CALLEE_AGC}" != "0"]?Set(AGC(rx)=${CALLEE_AGC}))
same => n,ExecIf($["${CALLEE_AGC}" != "off" & "${CALLEE_AGC}" != "0"]?Set(AGC(tx)=${CALLEE_AGC}))
; Rule 1: Do not mask internal extension-to-extension calls (e.g. 101 calling 102)
same => n,GotoIf($[${LEN(${CALLERID(num)})} <= 4]?done)
same => n,GotoIf($["${DB_EXISTS(AMPUSER/${CALLERID(num)}/cidname)}" = "1"]?done)

; Rule 2: Skip masking if caller ID is anonymous, unavailable, unknown, or restricted
same => n,GotoIf($["${CALLERID(num)}" = "" | "${CALLERID(num)}" = "anonymous" | "${CALLERID(num)}" = "unknown" | "${CALLERID(num)}" = "s" | "${CALLERID(num)}" = "unavailable" | "${CALLERID(num)}" = "restricted"]?done)

; Rule 3: Skip if caller ID is too short to mask (needs at least 6 digits)
same => n,Set(RAW_NUM=${CALLERID(num)})
same => n,Set(NUM_LEN=${LEN(${RAW_NUM})})
same => n,GotoIf($[${NUM_LEN} < 6]?done)

; Rule 4: Check if destination extension has unmask_cid enabled in AstDB
same => n,Set(TARGET_EXT=${DEXTEN})
same => n,ExecIf($["${TARGET_EXT}" = ""]?Set(TARGET_EXT=${EXTTOCALL}))
same => n,ExecIf($["${TARGET_EXT}" = ""]?Set(TARGET_EXT=${CUT(CUT(CHANNEL,-,1),/,2)}))
same => n,GotoIf($["${TARGET_EXT}" != "" & "${DB(AMPUSER/${TARGET_EXT}/unmask_cid)}" = "1"]?done)
; Rule 5: Extract prefix (first 3 chars) and suffix (last 2 chars)
same => n,Set(CID_PREFIX=${RAW_NUM:0:3})
same => n,Set(CID_SUFFIX=${RAW_NUM:-2})

; Rule 6: Build masked representation (e.g. 010*********23)
same => n,Set(MASKED_NUM=${CID_PREFIX}*********${CID_SUFFIX})

; Rule 7: Apply to CallerID number and name for SIP INVITE
same => n,NoOp(Masking CallerID for SIP Client Display: ${RAW_NUM} -> ${MASKED_NUM})
same => n,Set(CALLERID(num)=${MASKED_NUM})
same => n,ExecIf($["${CALLERID(name)}" != "" & "${CALLERID(name)}" != "${RAW_NUM}"]?Set(CALLERID(name)=${CALLERID(name)} [${MASKED_NUM}]):Set(CALLERID(name)=${MASKED_NUM}))

same => n(done),Return()
SIPHEADER

# Strip old [sokrat-jb] before appending the per-extension resolver
echo "  Stripping old [sokrat-jb]..."
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\[sokrat-jb\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"
echo "  Stripped."

# Append per-extension jitter-buffer resolver
append_context '[sokrat-jb]' '[sokrat-jb]' << 'SOKRATJB'

[sokrat-jb]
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
same => n(done),Return()
SOKRATJB


# Ensure the callee PJSIP channel runs the per-extension resolver before the
# native func-apply-sipheaders priorities. This override file is loaded before
# the generated extensions_additional.conf, so only s,1 is replaced and the
# native SIP-header priorities 2..13 continue to execute.
OVERRIDE_CONF=/etc/asterisk/extensions_override_issabelpbx.conf
touch "$OVERRIDE_CONF"
python3 - "$OVERRIDE_CONF" <<'PY_JB_OVERRIDE'
import sys
from pathlib import Path
path = Path(sys.argv[1])
text = path.read_text()
begin = '; BEGIN SOKRAT PER-EXTENSION JITTER BUFFER CALLEE HOOK'
end = '; END SOKRAT PER-EXTENSION JITTER BUFFER CALLEE HOOK'
if begin in text:
    import re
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
for candidate in "${SCRIPT_DIR:-}/sounds" "$SCRIPT_DIR/installer-bundle/sounds" "$INSTALL_DIR/installer-bundle/sounds" "/tmp/sokrat-repo/installer-bundle/sounds" "/tmp/installer-bundle/sounds"; do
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

# Strip old [ext-external-failover] and [sub-failover-screen] before appending
python3 -c "import re;f=open('/etc/asterisk/extensions_custom.conf').read();f=re.sub(r'\[ext-external-failover\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);f=re.sub(r'\[sub-failover-screen\].*?(?=\n\[|\Z)', '', f, flags=re.DOTALL);open('/etc/asterisk/extensions_custom.conf','w').write(f)"

# Append ext-external-failover
append_context '[ext-external-failover]' '[ext-external-failover]' << 'FAILOVER_CTX'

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
FAILOVER_CTX

# 9a-fed — Sokrat IAX2 Multi-Server PBX Federation Asterisk Config Includes
echo "  Configuring Sokrat Federation Asterisk config includes..."
touch /etc/asterisk/sokrat_federation.conf
touch /etc/asterisk/sokrat_federation_iax.conf
chown asterisk:asterisk /etc/asterisk/sokrat_federation*.conf 2>/dev/null || true
chmod 644 /etc/asterisk/sokrat_federation*.conf 2>/dev/null || true

# 9a-codes — Sokrat Dynamic Call Control Codes Include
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

# 9a-supervise — Sokrat built-in supervisor softphone dialplan include
touch /etc/asterisk/extensions_sokrat_supervise.conf
chown asterisk:asterisk /etc/asterisk/extensions_sokrat_supervise.conf 2>/dev/null || true
chmod 644 /etc/asterisk/extensions_sokrat_supervise.conf 2>/dev/null || true

if ! grep -qF '#include extensions_sokrat_supervise.conf' /etc/asterisk/extensions_custom.conf 2>/dev/null; then
    echo '' >> /etc/asterisk/extensions_custom.conf
    echo '; Sokrat Built-in Supervisor Softphone' >> /etc/asterisk/extensions_custom.conf
    echo '#include extensions_sokrat_supervise.conf' >> /etc/asterisk/extensions_custom.conf
fi

if ! grep -qF '#include sokrat_federation.conf' /etc/asterisk/extensions_custom.conf 2>/dev/null; then
    echo '' >> /etc/asterisk/extensions_custom.conf
    echo '; Sokrat IAX2 Federation Custom Dialplan Contexts' >> /etc/asterisk/extensions_custom.conf
    echo '#include sokrat_federation.conf' >> /etc/asterisk/extensions_custom.conf
fi

if ! grep -qF '#include sokrat_federation_iax.conf' /etc/asterisk/iax_custom.conf 2>/dev/null; then
    echo '' >> /etc/asterisk/iax_custom.conf
    echo '; Sokrat IAX2 Federation Inbound/Outbound Peer Definitions' >> /etc/asterisk/iax_custom.conf
    echo '#include sokrat_federation_iax.conf' >> /etc/asterisk/iax_custom.conf
fi

# 9a-codes-2 — Hand Issabel's own feature codes back to Issabel.
# The Sokrat directed-pickup feature codes (_*X., _*1X., _*8X.) match every
# *<code>; Asterisk drops a literal extension that arrives through an include
# once the context already holds a matching pattern, so Issabel's codes (*97
# my voicemail, *72 call forward, *78 DND, ...) were swallowed by the pickup
# rule. Each code is declared as a LITERAL inside [from-internal-custom] - a
# literal always wins over a pattern in the same context. The Issabel codes
# that take an argument (*98<mailbox>, *72<ext>, ...) need the same fix and
# are declared as a pattern there as well: a more specific pattern wins over
# _*X. in the same context, and the Sokrat directed pickup is kept for the
# numbers that are a registered extension.
echo "  Handing Issabel feature codes back to Issabel..."
if [ -f "$INSTALL_DIR/lib/feature-code-hand-off.js" ]; then
    (cd "$INSTALL_DIR" && node lib/feature-code-hand-off.js) || echo "  WARNING: feature-code hand-off sync failed"
else
    echo "  WARNING: $INSTALL_DIR/lib/feature-code-hand-off.js not found; feature codes may be shadowed"
fi

asterisk -rx "iax2 reload" 2>/dev/null || true

asterisk -rx "dialplan reload" 2>/dev/null || true
echo "  Dialplan reloaded"

# 9b — Configure Asterisk Voicemail Storage Limits (maxmsg=1000, maxsecs=300)
echo "  Configuring Asterisk voicemail storage limits (maxmsg=1000, maxsecs=300)..."
if [ -f /etc/asterisk/vm_general.inc ]; then
    sed -i '/^maxmsg=/d' /etc/asterisk/vm_general.inc
    sed -i '/^maxsecs=/d' /etc/asterisk/vm_general.inc
    sed -i '/^minsecs=/d' /etc/asterisk/vm_general.inc
    echo "maxmsg=1000" >> /etc/asterisk/vm_general.inc
    echo "maxsecs=300" >> /etc/asterisk/vm_general.inc
    echo "minsecs=3" >> /etc/asterisk/vm_general.inc
fi
if [ -f /etc/asterisk/voicemail.conf ]; then
    sed -i '/^maxmsg=/d' /etc/asterisk/voicemail.conf
    sed -i '/^maxsecs=/d' /etc/asterisk/voicemail.conf
    sed -i '/^minsecs=/d' /etc/asterisk/voicemail.conf
    if grep -q '^\[general\]' /etc/asterisk/voicemail.conf; then
        sed -i '/^\[general\]/a maxmsg=1000\nmaxsecs=300\nminsecs=3' /etc/asterisk/voicemail.conf
    fi
fi
asterisk -rx "voicemail reload" 2>/dev/null || true
echo "  Voicemail storage limit set to 1000 messages per mailbox"

# ──────────────────────────────────────────────
# Step 10 — GSM Dongle Setup
# ──────────────────────────────────────────────
echo ""
echo "[10/14] Setting up GSM dongles & chan_dongle..."

# 10a — Install Build Dependencies
echo "  [10a] Installing build dependencies..."
sokrat_pkg_install gcc gcc-c++ make automake autoconf libtool sqlite-devel usbutils usb_modeswitch usb_modeswitch-data patch asterisk18-devel \
    || echo "  Warning: part of the build toolchain is unavailable; precompiled modules will be used."

# Load shared dongle helpers before optional module validation.
DONGLE_HELPER="$INSTALL_DIR/scripts/dongle-module.sh"
if [ ! -f "$DONGLE_HELPER" ] && [ -f "$SCRIPT_DIR/../scripts/dongle-module.sh" ]; then
    DONGLE_HELPER="$SCRIPT_DIR/../scripts/dongle-module.sh"
fi
if [ -f "$DONGLE_HELPER" ]; then
    # shellcheck source=scripts/dongle-module.sh
    . "$DONGLE_HELPER"
fi

# Load shared dongle helpers before optional module validation.
DONGLE_HELPER="$INSTALL_DIR/scripts/dongle-module.sh"
if [ ! -f "$DONGLE_HELPER" ] && [ -f "$SCRIPT_DIR/scripts/dongle-module.sh" ]; then
    DONGLE_HELPER="$SCRIPT_DIR/scripts/dongle-module.sh"
fi
if [ ! -f "$DONGLE_HELPER" ] && [ -f "$SCRIPT_DIR/../scripts/dongle-module.sh" ]; then
    DONGLE_HELPER="$SCRIPT_DIR/../scripts/dongle-module.sh"
fi
if [ -f "$DONGLE_HELPER" ]; then
    # shellcheck source=scripts/dongle-module.sh
    . "$DONGLE_HELPER"
fi

# 10b — Compile and Install librnnoise & func_rnnoise.so
echo "  [10b] Setting up librnnoise and func_rnnoise.so..."
RNNOISE_BIN_DIR=""
for candidate in "$SCRIPT_DIR/binaries" "$INSTALL_DIR/installer-bundle/binaries" "/tmp/sokrat-repo/installer-bundle/binaries"; do
    if [ -f "$candidate/librnnoise.so.0.4.1" ]; then
        RNNOISE_BIN_DIR="$candidate"
        break
    fi
done

if [ -n "$RNNOISE_BIN_DIR" ]; then
    echo "  Installing pre-compiled librnnoise and func_rnnoise from bundle..."
    cp -a "$RNNOISE_BIN_DIR"/librnnoise.so* /usr/lib64/ 2>/dev/null || true
    if [ -f "$RNNOISE_BIN_DIR/rnnoise.h" ]; then
        cp -a "$RNNOISE_BIN_DIR/rnnoise.h" /usr/include/ 2>/dev/null || true
    fi
    ldconfig 2>/dev/null || true
    if [ -f "$RNNOISE_BIN_DIR/func_rnnoise.so" ]; then
        mkdir -p /usr/lib64/asterisk/modules
        cp "$RNNOISE_BIN_DIR/func_rnnoise.so" /usr/lib64/asterisk/modules/func_rnnoise.so
        chmod 755 /usr/lib64/asterisk/modules/func_rnnoise.so
        dongle_module_ensure_func_rnnoise asterisk || true
        echo "  func_rnnoise.so prepared from bundle"
    fi
elif is_offline; then
    echo "  Notice: RNNoise source build skipped in offline mode; using bundled/preinstalled libraries."
elif [ ! -f /usr/lib64/librnnoise.so ] || [ ! -f /usr/include/rnnoise.h ]; then
    echo "  Attempting librnnoise compilation with timeout fallback..."
    cd /tmp
    rm -rf rnnoise_build
    mkdir -p rnnoise_build && cd rnnoise_build
    if timeout 90 git clone --depth 1 https://github.com/xiph/rnnoise.git 2>/dev/null; then
        cd rnnoise
        chmod +x autogen.sh download_model.sh 2>/dev/null || true
        ./autogen.sh 2>/dev/null || true
        if timeout 30 ./download_model.sh 2>/dev/null; then
            ./configure --prefix=/usr --libdir=/usr/lib64 CFLAGS="-O3" 2>/dev/null || true
            make -j$(nproc) 2>/dev/null && make install 2>/dev/null && ldconfig || true
            echo "  librnnoise compiled and installed"
        fi
    fi
fi
if [ -f /usr/lib64/librnnoise.so ]; then
    echo "  librnnoise verified"
else
    echo "  librnnoise optional; proceeding without hardware noise cancellation"
fi
if [ -f "$SCRIPT_DIR/binaries/func_rnnoise.so" ]; then
    mkdir -p /usr/lib64/asterisk/modules
    if [ ! -f /usr/lib64/asterisk/modules/func_rnnoise.so ] || ! cmp -s "$SCRIPT_DIR/binaries/func_rnnoise.so" /usr/lib64/asterisk/modules/func_rnnoise.so; then
        cp "$SCRIPT_DIR/binaries/func_rnnoise.so" /usr/lib64/asterisk/modules/func_rnnoise.so.tmp
        chmod 755 /usr/lib64/asterisk/modules/func_rnnoise.so.tmp
        mv -f /usr/lib64/asterisk/modules/func_rnnoise.so.tmp /usr/lib64/asterisk/modules/func_rnnoise.so
        echo "  func_rnnoise.so installed from bundle"
    else
        echo "  func_rnnoise.so already matches bundle binary"
    fi
elif [ -f "$INSTALL_DIR/asterisk/func_rnnoise.c" ] && [ -f /usr/lib64/librnnoise.so ] && [ -f /usr/include/rnnoise.h ]; then
    gcc -shared -fPIC -O3 -I/usr/include -o /usr/lib64/asterisk/modules/func_rnnoise.so.tmp \
        "$INSTALL_DIR/asterisk/func_rnnoise.c" -lrnnoise -lm -lpthread 2>/dev/null || true
    if [ -f /usr/lib64/asterisk/modules/func_rnnoise.so.tmp ]; then
        strip /usr/lib64/asterisk/modules/func_rnnoise.so.tmp 2>/dev/null || true
        chmod 755 /usr/lib64/asterisk/modules/func_rnnoise.so.tmp
        mv -f /usr/lib64/asterisk/modules/func_rnnoise.so.tmp /usr/lib64/asterisk/modules/func_rnnoise.so
        dongle_module_ensure_func_rnnoise asterisk || true
        echo "  func_rnnoise.so compiled and prepared for Asterisk"
    fi
fi
# 10c — Compile and Install chan_dongle (with Sokrat decline detection, 20ms audio frame accumulator, modem cooldown pacing, Call Waiting rejection, CRING ring detection, and SMS/PDU memory safety)
echo "  [10c] Installing chan_dongle..."
DONGLE_HELPER="$INSTALL_DIR/scripts/dongle-module.sh"
if [ ! -f "$DONGLE_HELPER" ] && [ -f "$SCRIPT_DIR/../scripts/dongle-module.sh" ]; then
    DONGLE_HELPER="$SCRIPT_DIR/../scripts/dongle-module.sh"
fi
if [ ! -f "$DONGLE_HELPER" ]; then
    echo "ERROR: Missing shared dongle module installer: $DONGLE_HELPER" >&2
    exit 1
fi
# shellcheck source=scripts/dongle-module.sh
. "$DONGLE_HELPER"
dongle_module_require_idle || exit 1
if [ -f "$SCRIPT_DIR/binaries/chan_dongle.so" ]; then
    dongle_module_install_bundle "$SCRIPT_DIR/binaries/chan_dongle.so" /usr/lib64/asterisk/modules
elif [ -f "$INSTALL_DIR/installer-bundle/binaries/chan_dongle.so" ]; then
    dongle_module_install_bundle "$INSTALL_DIR/installer-bundle/binaries/chan_dongle.so" /usr/lib64/asterisk/modules
elif [ -f "/tmp/sokrat-repo/installer-bundle/binaries/chan_dongle.so" ]; then
    dongle_module_install_bundle "/tmp/sokrat-repo/installer-bundle/binaries/chan_dongle.so" /usr/lib64/asterisk/modules
else
    DONGLE_ORIGIN=$(dongle_module_source_origin /usr/src/asterisk-chan-dongle)
    dongle_module_build_source "$DONGLE_ORIGIN" "$SOKRAT_CHAN_DONGLE_COMMIT" "$INSTALL_DIR/asterisk/chan_dongle.patch" "$INSTALL_DIR/asterisk/dongle_rx_condition.h" /usr/lib64/asterisk/modules 18.19.0
fi
# 10d — Configure and apply dongle.conf
echo "  [10d] Configuring and applying dongle.conf..."
DONGLE_CONFIG_HELPER="$(dirname "$DONGLE_HELPER")/dongle-config.sh"
if [ ! -f "$DONGLE_CONFIG_HELPER" ]; then
    echo "ERROR: Missing shared dongle configuration installer: $DONGLE_CONFIG_HELPER" >&2
    exit 1
fi
. "$DONGLE_CONFIG_HELPER"
dongle_config_install "$INSTALL_DIR/dongle.conf" /etc/asterisk/dongle.conf "$NUM_DONGLES"

# Resolve beside the installed module helper, not the bundle's working directory.
# Logging is mandatory and must not activate a half-installed driver.
bash "$(dirname "$DONGLE_HELPER")/enable-dongle-logging.sh" --no-reload

# 10e — Permissions, udev & USB Autosuspend Disable
echo "  [10e] Configuring permissions, udev, and disabling USB autosuspend..."
usermod -a -G lock,dialout asterisk
chgrp asterisk /run/lock 2>/dev/null || true
chmod 775 /run/lock 2>/dev/null || true

cat > /etc/tmpfiles.d/legacy.conf << 'TMPFILES'
d /run/lock 0775 root asterisk -
L /var/lock - - - - ../run/lock
d /run/lock/subsys 0755 root root -
r! /forcefsck
r! /fastboot
r! /forcequotacheck
TMPFILES
echo "  tmpfiles.d configured"

# Install udev rules from repo (permissions for all ttyUSB*)
cp "$INSTALL_DIR/rules/99-huawei-dongle.rules" /etc/udev/rules.d/99-huawei-dongle.rules
chmod 644 /etc/udev/rules.d/99-huawei-dongle.rules
echo "  99-huawei-dongle.rules installed"

# Persistent journal: keep driver/kernel evidence across reboots, so USB
# disconnects and -71/hub faults survive the reboot that follows an outage.
install -d -m 0755 /etc/systemd/journald.conf.d /var/log/journal
cat > /etc/systemd/journald.conf.d/sokrat-persistent.conf <<'SOKRAT_JOURNAL'
[Journal]
Storage=persistent
SOKRAT_JOURNAL
chmod 0644 /etc/systemd/journald.conf.d/sokrat-persistent.conf
systemctl restart systemd-journald 2>/dev/null || true

cp "$INSTALL_DIR/rules/99-dongle-auto-restart.rules" /etc/udev/rules.d/99-dongle-auto-restart.rules
chmod 644 /etc/udev/rules.d/99-dongle-auto-restart.rules
echo "  99-dongle-auto-restart.rules installed"

# Disable USB autosuspend in GRUB kernel command line
if [ -f /etc/default/grub ]; then
    if ! grep -q 'usbcore.autosuspend=-1' /etc/default/grub; then
        echo "  Configuring GRUB to disable USB autosuspend..."
        sed -i 's/GRUB_CMDLINE_LINUX="\(.*\)"/GRUB_CMDLINE_LINUX="\1 usbcore.autosuspend=-1"/' /etc/default/grub
        if [ -f /boot/grub2/grub.cfg ]; then
            grub2-mkconfig -o /boot/grub2/grub.cfg 2>/dev/null || true
        fi
        if [ -f /boot/efi/EFI/rocky/grub.cfg ]; then
            grub2-mkconfig -o /boot/efi/EFI/rocky/grub.cfg 2>/dev/null || true
        fi
        if [ -f /boot/efi/EFI/centos/grub.cfg ]; then
            grub2-mkconfig -o /boot/efi/EFI/centos/grub.cfg 2>/dev/null || true
        fi
        if [ -f /boot/efi/EFI/redhat/grub.cfg ]; then
            grub2-mkconfig -o /boot/efi/EFI/redhat/grub.cfg 2>/dev/null || true
        fi
        echo "  GRUB updated with usbcore.autosuspend=-1"
    else
        echo "  GRUB already configured with usbcore.autosuspend=-1"
    fi
fi

# Disable USB autosuspend via modprobe & udev rules
echo "options usbcore autosuspend=-1" > /etc/modprobe.d/usbcore.conf
echo 'ACTION=="add", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{power/control}="on"' > /etc/udev/rules.d/99-disable-usb-autosuspend.rules

# Prevent NetworkManager from managing or probing cellular WWAN interfaces (CDC NCM)
mkdir -p /etc/NetworkManager/conf.d
cat > /etc/NetworkManager/conf.d/99-unmanaged-wwan.conf << 'EOF'
[keyfile]
unmanaged-devices=interface-name:ww*
EOF
nmcli general reload 2>/dev/null || systemctl reload NetworkManager 2>/dev/null || true

# Live apply USB autosuspend disable immediately
echo -1 > /sys/module/usbcore/parameters/autosuspend 2>/dev/null || true
for dev in /sys/bus/usb/devices/*/power/control; do
    echo "on" > "$dev" 2>/dev/null || true
done
# Remove old dongle-auto-reload.service if it exists
systemctl stop dongle-auto-reload.service 2>/dev/null || true
systemctl disable dongle-auto-reload.service 2>/dev/null || true
rm -f /etc/systemd/system/dongle-auto-reload.service
echo "  Old dongle-auto-reload.service removed"

# 10f — Reload and restart
echo "  [10f] Clearing stale lock files, reloading rules, and restarting Asterisk..."
rm -f /var/lock/LCK..* /run/lock/LCK..* 2>/dev/null || true
chmod 666 /dev/ttyUSB* 2>/dev/null || true
systemctl daemon-reload
udevadm control --reload-rules 2>/dev/null || true
udevadm trigger 2>/dev/null || true
dongle_module_restart_verified 60 || exit 1
systemctl start sokrat-asterisk-logrotate.timer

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

    # 1. ZeroTier installation
    if command -v zerotier-cli >/dev/null 2>&1; then
        echo "  zerotier-one already installed"
    else
        local ZEROTIER_RPM=""
        for candidate in "$SCRIPT_DIR/packages" "$INSTALL_DIR/installer-bundle/packages" "/tmp/sokrat-repo/installer-bundle/packages"; do
            if ls "$candidate"/zerotier-one-*.rpm 1>/dev/null 2>&1; then
                ZEROTIER_RPM=$(ls "$candidate"/zerotier-one-*.rpm 2>/dev/null | head -1)
                break
            fi
        done
        if [ -n "$ZEROTIER_RPM" ] && [ -f "$ZEROTIER_RPM" ]; then
            echo "  Installing zerotier-one from offline package $(basename "$ZEROTIER_RPM")..."
            rpm -Uvh --replacepkgs --nodeps --oldpackage "$ZEROTIER_RPM" 2>/dev/null || true
        fi
        if ! command -v zerotier-cli >/dev/null 2>&1; then
            if is_offline; then
                echo "  WARNING: zerotier-one is not in the offline bundle (continuing)"
            elif $pkg_mgr install -y zerotier-one >/dev/null 2>&1; then
                echo "  zerotier-one installed"
            else
                echo "  WARNING: could not install zerotier-one (continuing)"
            fi
        else
            echo "  zerotier-one installed"
        fi
    fi

    # 2. Tailscale installation
    if command -v tailscale >/dev/null 2>&1; then
        echo "  tailscale already installed"
    else
        local TAILSCALE_RPM=""
        for candidate in "$SCRIPT_DIR/packages" "$INSTALL_DIR/installer-bundle/packages" "/tmp/sokrat-repo/installer-bundle/packages"; do
            if ls "$candidate"/tailscale*.rpm 1>/dev/null 2>&1; then
                TAILSCALE_RPM=$(ls "$candidate"/tailscale*.rpm 2>/dev/null | head -1)
                break
            fi
        done
        if [ -n "$TAILSCALE_RPM" ] && [ -f "$TAILSCALE_RPM" ]; then
            echo "  Installing tailscale from offline package $(basename "$TAILSCALE_RPM")..."
            rpm -Uvh --replacepkgs --nodeps --oldpackage "$TAILSCALE_RPM" 2>/dev/null || true
        fi
        if ! command -v tailscale >/dev/null 2>&1; then
            if is_offline; then
                echo "  WARNING: tailscale is not in the offline bundle (continuing)"
            else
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
                if $pkg_mgr install -y tailscale >/dev/null 2>&1; then
                    echo "  tailscale installed"
                else
                    echo "  WARNING: could not install tailscale (continuing)"
                fi
            fi
        else
            echo "  tailscale installed"
        fi
    fi

    # Enable *and start* both services. The bundled zero-touch RPMs carry no
    # post-install scriptlet, so a fresh install that only ran `enable` left
    # the daemons stopped. ZeroTier then had no zerotier-one.port file and
    # every CLI call failed with "missing port and zerotier-one.port not found".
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
# This is the PBX data plane only; the central gateway still supplies each
# device's public key and admission signal. Shared with the in-place upgrade so
# both paths reach the same state, and additive to an existing wg0 setup.
echo "  [10w] Configuring embedded WireGuard server..."
WIREGUARD_HELPER="$INSTALL_DIR/scripts/wireguard-server.sh"
if [ ! -f "$WIREGUARD_HELPER" ] && [ -f "$SCRIPT_DIR/../scripts/wireguard-server.sh" ]; then
    WIREGUARD_HELPER="$SCRIPT_DIR/../scripts/wireguard-server.sh"
fi
if [ ! -f "$WIREGUARD_HELPER" ]; then
    echo "ERROR: Missing shared WireGuard server setup: $WIREGUARD_HELPER" >&2
    exit 1
fi
# shellcheck source=../scripts/wireguard-server.sh
. "$WIREGUARD_HELPER"
install_wireguard_server

# [10y] NetworkManager - the GUI network manager changes the DHCP / static
# state of the physical interfaces with nmcli, so NetworkManager has to be
# installed and running.
echo "  [10y] Checking NetworkManager..."
if command -v nmcli >/dev/null 2>&1; then
    echo "  NetworkManager already installed"
elif sokrat_pkg_install NetworkManager; then
    echo "  NetworkManager installed"
else
    echo "  WARNING: could not install NetworkManager - the network manager will be limited"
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

# 10g — Initialize sim_mappings.json
echo "  [10g] Initializing sim_mappings.json..."
if [ ! -f "$INSTALL_DIR/sim_mappings.json" ]; then
    echo '{}' > "$INSTALL_DIR/sim_mappings.json"
    chmod 644 "$INSTALL_DIR/sim_mappings.json"
    echo "  sim_mappings.json created"
else
    echo "  sim_mappings.json already exists"
fi

# 10h — Initialize AstDB Noise & Audio Defaults
echo "  [10h] Initializing AstDB Noise and Audio defaults..."
# Global dialplan jitter-buffer default. Preserve an explicit prior choice;
# only initialize the marker on installations that do not have one yet.
if ! asterisk -rx "database get AUDIO_GLOBALS dialplan_jitterbuffer_enabled" 2>/dev/null | grep -q "Value:"; then
    asterisk -rx "database put AUDIO_GLOBALS dialplan_jitterbuffer_enabled 1" 2>/dev/null || true
fi
asterisk -rx "database put AUDIO_GLOBALS vad_threshold 0.20" 2>/dev/null || true
asterisk -rx "database put AUDIO_GLOBALS vad_hangover 250" 2>/dev/null || true
asterisk -rx "database put AUDIO_GLOBALS vad_db_threshold -90" 2>/dev/null || true
for ext in $(asterisk -rx "database show AMPUSER" 2>/dev/null | grep "/cidname" | awk -F'/' '{print $2}' | sort -u || true); do
    curr_denoise=$(asterisk -rx "database get AMPUSER $ext/ai_denoise" 2>/dev/null | grep "Value:" | awk '{print $2}' || true)
    if [ -z "$curr_denoise" ]; then
        asterisk -rx "database put AMPUSER $ext/ai_denoise off" 2>/dev/null || true
    fi
    curr_vad=$(asterisk -rx "database get AMPUSER $ext/vad_gate" 2>/dev/null | grep "Value:" | awk '{print $2}' || true)
    if [ -z "$curr_vad" ]; then
        asterisk -rx "database put AMPUSER $ext/vad_gate 0" 2>/dev/null || true
    fi
    curr_vad_db=$(asterisk -rx "database get AMPUSER $ext/vad_db" 2>/dev/null | grep "Value:" | awk '{print $2}' || true)
    if [ -z "$curr_vad_db" ]; then
        asterisk -rx "database put AMPUSER $ext/vad_db off" 2>/dev/null || true
    fi
    curr_agc=$(asterisk -rx "database get AMPUSER $ext/agc" 2>/dev/null | grep "Value:" | awk '{print $2}' || true)
    if [ -z "$curr_agc" ]; then
        asterisk -rx "database put AMPUSER $ext/agc off" 2>/dev/null || true
    fi
done
echo "  AstDB Noise and Audio defaults initialized"

# ──────────────────────────────────────────────
# Step 11 — Configure Apache Reverse Proxy
# ──────────────────────────────────────────────
echo "[11/14] Configuring Apache reverse proxy..."
sokrat_pkg_install mod_ssl || echo "  Warning: mod_ssl is unavailable; HTTPS may not start."

# Restore Listen 80 in httpd.conf if it was replaced, and ensure Listen 3000 is present
if ! grep -q '^Listen 80' /etc/httpd/conf/httpd.conf; then
    if grep -q '^Listen 3000' /etc/httpd/conf/httpd.conf; then
        sed -i 's/^Listen 3000/Listen 80/' /etc/httpd/conf/httpd.conf
        echo "  Restored Listen 80 in httpd.conf"
    else
        echo "Listen 80" >> /etc/httpd/conf/httpd.conf
        echo "  Added Listen 80 to httpd.conf"
    fi
fi

# Ensure Listen 3000 is present (so Issabel GUI can run on port 3000)
if ! grep -q '^Listen 3000' /etc/httpd/conf/httpd.conf; then
    sed -i '/^Listen 80/a Listen 3000' /etc/httpd/conf/httpd.conf
    echo "  Listen 3000 added to httpd.conf"
fi

# Create Issabel SSO Bridge for seamless admin auto-login
cat > /var/www/html/sokrat_sso.php << 'SSO_PHP'
<?php
// Sokrat VoIP -> Issabel Single Sign-On (SSO) Bridge
ini_set('include_path', dirname($_SERVER['SCRIPT_FILENAME'])."/libs:".ini_get('include_path'));
include_once("libs/misc.lib.php");
include_once "configs/default.conf.php";
include_once "libs/paloSantoDB.class.php";
include_once "libs/paloSantoACL.class.php";

session_name("issabelSession");
session_start();

$pdbACL = new paloDB($arrConf['issabel_dsn']['acl']);
$pACL = new paloACL($pdbACL);

$user = 'admin';
$pass = 'admin';
$pass_md5 = md5($pass);

if (!$pACL->authenticateUser($user, $pass_md5)) {
    $query = "SELECT md5_password FROM acl_user WHERE name = ?";
    $result = $pdbACL->getFirstRowQuery($query, true, array($user));
    if ($result && isset($result['md5_password'])) {
        $pass_md5 = $result['md5_password'];
    }
}

session_regenerate_id(TRUE);
$_SESSION['issabel_user'] = $user;
$_SESSION['issabel_pass'] = $pass_md5;

header("Location: index.php");
exit;
SSO_PHP
chmod 644 /var/www/html/sokrat_sso.php
chown asterisk:asterisk /var/www/html/sokrat_sso.php 2>/dev/null || true
echo "  Issabel SSO bridge installed at /var/www/html/sokrat_sso.php"

# Remove HTTPS redirect from Issabel vhost (would break proxy)
sed -i '/RewriteEngine On/,/RewriteRule/d' /etc/httpd/conf.d/issabel.conf 2>/dev/null || true
echo "  Issabel HTTPS redirect removed"

# Create dashboard reverse proxy vhost for port 80 with WebSocket support and softphone HTTPS redirect
cat > /etc/httpd/conf.d/dashboard.conf << 'DASHBOARD'
<IfModule mod_brotli.c>
    AddOutputFilterByType BROTLI_COMPRESS text/html text/plain text/css text/xml application/javascript application/json application/xml image/svg+xml
    BrotliCompressionQuality 5
</IfModule>

<VirtualHost *:80>
    ProxyPreserveHost On

    RewriteEngine On
    RewriteRule ^/phone(/.*)?$ https://%{HTTP_HOST}:8443/phone$1 [R=301,L]
    RewriteRule ^/standalone-softphone(/.*)?$ https://%{HTTP_HOST}:8443/phone$1 [R=301,L]

    RewriteCond %{HTTP:Upgrade} =websocket [NC]
    RewriteCond %{REQUEST_URI} ^/socket.io [NC]
    RewriteRule /(.*) ws://127.0.0.1:8080/$1 [P,L]

    ProxyPass /socket.io http://127.0.0.1:8080/socket.io
    ProxyPassReverse /socket.io http://127.0.0.1:8080/socket.io

    ProxyPass / http://127.0.0.1:8080/
    ProxyPassReverse / http://127.0.0.1:8080/
</VirtualHost>
DASHBOARD
echo "  dashboard.conf created (port 80 -> :8080 with WebSocket support)"

# Add ProxyPass & WebSocket rewrite to SSL vhost (port 443 -> :8080 & :8090)
sed -i '/ProxyPreserveHost On/d; /RequestHeader set X-Forwarded-Proto/d; /RewriteEngine On/d; /RewriteCond %{HTTP:Upgrade}/d; /RewriteCond %{REQUEST_URI}/d; /RewriteRule.*ws:\/\/127\.0\.0\.1:8080/d; /RewriteRule.*ws:\/\/127\.0\.0\.1:8088/d; /ProxyPass.*8080/d; /ProxyPassReverse.*8080/d; /ProxyPass.*8090/d; /ProxyPassReverse.*8090/d; /ProxyPass.*8088/d; /ProxyPassReverse.*8088/d' /etc/httpd/conf.d/ssl.conf 2>/dev/null || true
sed -i '/^SSLEngine on$/a\    Protocols h2 http/1.1\n    <IfModule mod_brotli.c>\n    AddOutputFilterByType BROTLI_COMPRESS text/html text/css application/javascript application/json image/svg+xml\n    BrotliCompressionQuality 5\n    </IfModule>\n    ProxyPreserveHost On\n    RequestHeader set X-Forwarded-Proto "https"\n    RewriteEngine On\n    RewriteCond %{HTTP:Upgrade} =websocket [NC]\n    RewriteCond %{REQUEST_URI} ^/ws [NC]\n    RewriteRule /(.*) ws://127.0.0.1:8088/\$1 [P,L]\n    RewriteCond %{HTTP:Upgrade} =websocket [NC]\n    RewriteCond %{REQUEST_URI} ^/socket.io [NC]\n    RewriteRule /(.*) ws://127.0.0.1:8080/\$1 [P,L]\n    ProxyPass /phone/ http://127.0.0.1:8090/\n    ProxyPassReverse /phone/ http://127.0.0.1:8090/\n    ProxyPass /phone http://127.0.0.1:8090/\n    ProxyPassReverse /phone http://127.0.0.1:8090/\n    ProxyPass /standalone-softphone/ http://127.0.0.1:8090/\n    ProxyPassReverse /standalone-softphone/ http://127.0.0.1:8090/\n    ProxyPass /standalone-softphone http://127.0.0.1:8090/\n    ProxyPassReverse /standalone-softphone http://127.0.0.1:8090/\n    ProxyPass /ws ws://127.0.0.1:8088/ws\n    ProxyPassReverse /ws ws://127.0.0.1:8088/ws\n    ProxyPass /socket.io http://127.0.0.1:8080/socket.io\n    ProxyPassReverse /socket.io http://127.0.0.1:8080/socket.io\n    ProxyPass / http://127.0.0.1:8080/\n    ProxyPassReverse / http://127.0.0.1:8080/' /etc/httpd/conf.d/ssl.conf
echo "  SSL vhost proxied (port 443 -> :8080 dashboard & :8090 softphone)"
# Restart Apache
httpd -t 2>&1 | grep -v 'Could not reliably' | grep -v 'AH00558' || true
systemctl restart httpd
echo "  Apache restarted"

# Configure Standalone WebRTC Softphone Apache VirtualHost (port 8443 -> :8090)
cat > /var/www/html/ssl-redirect.html << 'HTML'
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>Redirecting to HTTPS...</title>
    <script>
        (function() {
            var host = window.location.host;
            var path = window.location.pathname || '/';
            var search = window.location.search || '';
            window.location.replace('https://' + host + path + search);
        })();
    </script>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; text-align: center; padding-top: 60px; background: #07070a; color: #ffffff;">
    <h3 style="margin-bottom: 12px;">Redirecting to Secure HTTPS Connection...</h3>
    <p style="color: #9e9eb0; font-size: 13px;">If you are not redirected automatically, <a id="httpsLink" href="#" style="color: #a855f7; font-weight: bold;">click here to continue</a>.</p>
    <script>
        document.getElementById('httpsLink').href = 'https://' + window.location.host + window.location.pathname + window.location.search;
    </script>
</body>
</html>
HTML

cat > /etc/httpd/conf.d/softphone.conf << 'APACHE'
Listen 8443 https

<VirtualHost *:8443>
    SSLEngine on
    SSLCertificateFile /etc/asterisk/keys/asterisk.pem
    SSLCertificateKeyFile /etc/asterisk/keys/asterisk.pem

    ErrorDocument 400 /ssl-redirect.html
    Alias /ssl-redirect.html /var/www/html/ssl-redirect.html

    ProxyTimeout 86400
    ProxyPreserveHost On
    RequestHeader set X-Forwarded-Proto "https"
    RequestHeader set X-Forwarded-Port "8443"

    RewriteEngine On
    RewriteCond %{HTTP:Upgrade} =websocket [NC]
    RewriteCond %{REQUEST_URI} !^/ws [NC]
    RewriteRule /(.*) ws://127.0.0.1:8090/$1 [P,L]
    ProxyPass /ws ws://127.0.0.1:8088/ws
    ProxyPass /ssl-redirect.html !
    ProxyPass / http://127.0.0.1:8090/
    ProxyPassReverse / http://127.0.0.1:8090/
</VirtualHost>
APACHE
echo "  softphone.conf created (port 8443 -> :8090 with auto-HTTPS redirect & WebSocket support)"

# ──────────────────────────────────────────────
# Step 12 — Create systemd Service
# ──────────────────────────────────────────────
echo "[12/14] Creating systemd services..."
cat > /etc/systemd/system/sokrat-voip.service << 'UNIT'
[Unit]
Description=Issabel Dashboard
After=network.target mysqld.service asterisk.service

[Service]
Type=simple
WorkingDirectory=/opt/sokrat-voip
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
User=root
Environment=NODE_ENV=production
Environment=LANG=en_US.UTF-8
Environment=LC_ALL=en_US.UTF-8

[Install]
WantedBy=multi-user.target
UNIT

# Configure amportal-reload.service with Asterisk readiness pre-check to prevent boot-time AMI race condition
for AMPORTAL_SERVICE in /usr/lib/systemd/system/amportal-reload.service /etc/systemd/system/amportal-reload.service; do
    if [ -f "$AMPORTAL_SERVICE" ]; then
        echo "  Configuring amportal-reload.service with Asterisk readiness pre-check..."
        if ! grep -q "ExecStartPre=" "$AMPORTAL_SERVICE"; then
            sed -i '/\[Service\]/a ExecStartPre=/bin/bash -c '\''for i in $(seq 1 30); do if /usr/sbin/asterisk -rx "core show version" >/dev/null 2>&1; then exit 0; fi; sleep 1; done; exit 0'\''' "$AMPORTAL_SERVICE"
        else
            sed -i 's|^ExecStartPre=.*|ExecStartPre=/bin/bash -c '\''for i in $(seq 1 30); do if /usr/sbin/asterisk -rx "core show version" >/dev/null 2>&1; then exit 0; fi; sleep 1; done; exit 0'\''|' "$AMPORTAL_SERVICE"
        fi
    fi
done

# Modems already plugged in are written into the reserved empty slots now;
# later hardware is added from the dashboard (manual lifecycle policy).
echo "  Adopting plugged-in GSM modems into empty dongle slots..."
dongle_config_adopt_present /etc/asterisk/dongle.conf

systemctl daemon-reload
systemctl enable --now sokrat-voip
echo "  Service enabled and started"

# Provision Sokrat Standalone WebRTC Softphone Daemon
if [ -f /opt/sokrat-softphone/server.js ]; then
    id -u sokrat-softphone &>/dev/null || useradd -r -s /sbin/nologin -d /opt/sokrat-softphone -c "Sokrat Softphone Daemon" sokrat-softphone
    usermod -aG asterisk sokrat-softphone 2>/dev/null || true
    chown -R sokrat-softphone:sokrat-softphone /opt/sokrat-softphone 2>/dev/null || true
    cat > /etc/systemd/system/sokrat-softphone.service << 'UNIT'
[Unit]
Description=Sokrat Standalone WebRTC Softphone Daemon
After=network.target asterisk.service
Wants=asterisk.service

[Service]
Type=simple
User=sokrat-softphone
Group=sokrat-softphone
WorkingDirectory=/opt/sokrat-softphone
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
# Kernel Hardening & Sandbox
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
CapabilityBoundingSet=
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

# Environment
Environment=NODE_ENV=production
Environment=PORT=8090
Environment=HOST=127.0.0.1

[Install]
WantedBy=multi-user.target
UNIT

    systemctl daemon-reload
    systemctl enable --now sokrat-softphone 2>/dev/null || true
    echo "  Sokrat softphone daemon enabled and started"
else
    echo "  Notice: /opt/sokrat-softphone not provisioned; skipping sokrat-softphone service"
fi

# Provision Sokrat Cloud Speech-To-Text queue worker.
echo "  Provisioning Sokrat Cloud Speech-To-Text worker..."
# Legacy cleanup only: remove the old local Whisper unit from prior installs.
systemctl stop sokrat-whisper.service 2>/dev/null || true
systemctl disable sokrat-whisper.service 2>/dev/null || true
rm -f /etc/systemd/system/sokrat-whisper.service 2>/dev/null || true

mkdir -p /etc/sokrat-voip
cat > /etc/sokrat-voip/stt.env << STTENV
DB_HOST=localhost
DB_USER=root
DB_PASS_B64=$(printf '%s' "${MYSQL_ROOT_PWD}" | base64 -w0)
STT_MAX_ATTEMPTS=3
STT_MAX_PENDING_JOBS=20
STTENV
chown root:asterisk /etc/sokrat-voip/stt.env 2>/dev/null || true
chmod 0640 /etc/sokrat-voip/stt.env 2>/dev/null || true

cat > /etc/systemd/system/sokrat-stt.service << 'UNIT'
[Unit]
Description=Sokrat VoIP Cloud Speech-To-Text Worker
After=network.target mariadb.service mysqld.service asterisk.service
Wants=asterisk.service

[Service]
Type=simple
User=asterisk
Group=asterisk
SupplementaryGroups=asterisk
WorkingDirectory=/opt/sokrat-voip
EnvironmentFile=/etc/sokrat-voip/stt.env
ExecStart=/usr/bin/node /opt/sokrat-voip/scripts/stt-worker.js
Restart=always
RestartSec=5
Nice=15
CPUShares=256
CPUSchedulingPolicy=idle
IOSchedulingClass=idle
CPUQuota=25%
MemoryMax=512M
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadOnlyPaths=/var/spool/asterisk/monitor /var/spool/asterisk/voicemail

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now sokrat-stt.service 2>/dev/null || true
echo "  Sokrat Cloud STT worker enabled and started"

# Provision Sokrat recording loudness normalizer (post-call, non-live path).
echo "  Provisioning Sokrat recording loudness normalizer..."
install -d -o asterisk -g asterisk -m 0750 /var/lib/sokrat-recording-normalizer
if [ -f "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.service" ] && \
   [ -f "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.timer" ]; then
    chmod 0755 "$INSTALL_DIR/scripts/normalize-call-recordings.js" 2>/dev/null || true
    install -m 0644 "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.service" /etc/systemd/system/sokrat-recording-normalize.service
    install -m 0644 "$INSTALL_DIR/scripts/systemd/sokrat-recording-normalize.timer" /etc/systemd/system/sokrat-recording-normalize.timer
    systemctl daemon-reload
    systemctl enable --now sokrat-recording-normalize.timer 2>/dev/null || true
    echo "  Sokrat recording normalizer enabled and started"
else
    echo "  Warning: recording normalizer units missing; skipped"
fi

# Provision Sokrat System Watchdog & Alert Daemon
echo "  Provisioning Sokrat System Watchdog & Alert Daemon..."
cat > /etc/systemd/system/sokrat-watchdog.service << 'UNIT'
[Unit]
Description=Sokrat VoIP System Watchdog & Alert Daemon
After=network.target mysqld.service mariadb.service
Wants=mysqld.service mariadb.service

[Service]
Type=simple
WorkingDirectory=/opt/sokrat-voip
ExecStart=/usr/bin/node scripts/system-watchdog.js
Restart=always
RestartSec=10
User=root
Environment=NODE_ENV=production
Environment=LANG=en_US.UTF-8
Environment=LC_ALL=en_US.UTF-8

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
dongle_deployment_disable_watchdog
echo "  Sokrat system watchdog daemon installed, disabled (enable manually if needed)"

# Provision Sokrat Laya GSM Dongle Maintenance & Autonomous Watcher Daemon
echo "  Provisioning Sokrat Laya GSM Dongle Maintenance Agent..."
chmod +x "$INSTALL_DIR/laya/cli.py" 2>/dev/null || true
ln -sf "$INSTALL_DIR/laya/cli.py" /usr/local/bin/laya 2>/dev/null || true
ln -sf "$INSTALL_DIR/laya/cli.py" /usr/local/bin/laya-cli 2>/dev/null || true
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
systemctl daemon-reload
systemctl disable --now sokrat-laya.service
echo "  Sokrat Laya GSM autonomous maintenance daemon installed, disabled (enable manually if needed)"

# Decommission Webmin if present
systemctl stop webmin 2>/dev/null || true
systemctl disable webmin 2>/dev/null || true
rm -f /etc/systemd/system/webmin.service /usr/lib/systemd/system/webmin.service 2>/dev/null || true

# ──────────────────────────────────────────────
# Step 13 — Set timezone to Africa/Cairo
# ──────────────────────────────────────────────
echo ""
echo "[13/14] Setting timezone to Africa/Cairo..."
timedatectl set-timezone Africa/Cairo 2>/dev/null && echo "  Timezone set to Africa/Cairo" || echo "  Warning: Could not set timezone (timedatectl may not be available)"
if [ -f /etc/php.ini ]; then
    sed -i 's@^;\?date\.timezone =.*@date.timezone = "Africa/Cairo"@' /etc/php.ini
    systemctl restart httpd 2>/dev/null || true
    systemctl restart php-fpm 2>/dev/null || true
    echo "  PHP timezone set to Africa/Cairo in /etc/php.ini"
fi
# NTP + UTC hardware clock: an OS installed with --nontp or a local-time RTC
# otherwise boots with the clock off by the zone offset.
TIME_SYNC_HELPER="$INSTALL_DIR/scripts/time-sync.sh"
[ -f "$TIME_SYNC_HELPER" ] || TIME_SYNC_HELPER="$SCRIPT_DIR/scripts/time-sync.sh"
[ -f "$TIME_SYNC_HELPER" ] || TIME_SYNC_HELPER="$SCRIPT_DIR/../scripts/time-sync.sh"
if [ -f "$TIME_SYNC_HELPER" ]; then
    . "$TIME_SYNC_HELPER"
    sokrat_time_sync_configure
else
    echo "  WARNING: Missing time sync helper: $TIME_SYNC_HELPER" >&2
fi
echo "  Current timezone: $(timedatectl 2>/dev/null | grep 'Time zone' || echo 'N/A')"

# Ensure every existing trunk prefers carrier early media. New trunks receive
# the same default from server.js. This only affects future outbound calls.
if command -v asterisk >/dev/null 2>&1; then
    for trunk_id in $(mysql -u root -p"$MYSQL_ROOT_PWD" asterisk -Nse "SELECT trunkid FROM trunks" 2>/dev/null || true); do
        asterisk -rx "database put TRUNK ${trunk_id}/dialopts TR" >/dev/null 2>&1 || true
    done
fi

# ──────────────────────────────────────────────
# Step 14 — Verify
# ──────────────────────────────────────────────
echo ""
echo "[14/14] Verifying installation..."
sleep 2
echo "--- Sokrat VoIP Service ---"
systemctl status sokrat-voip --no-pager -l | head -12
echo ""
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
echo ""
if [ -f /etc/systemd/system/sokrat-softphone.service ]; then
    echo "--- Sokrat VOICE Softphone Service ---"
    systemctl status sokrat-softphone --no-pager -l 2>/dev/null | head -12 || true
    echo ""
fi
echo "============================================"
echo " Installation complete!"
echo " Access Sokrat VOIP Dashboard on: http://<machine_ip>/"
echo " Access Sokrat VOICE Softphone on: https://<machine_ip>/phone/ or https://<machine_ip>:8443/"
echo " Pair to a Sokrat Gateway: Settings → Sokrat Gateway → paste the dashboard pairing code."
echo "============================================"
