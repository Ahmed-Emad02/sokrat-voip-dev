'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./fixtures/view-source').fs;
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');


test('WebRTC wake watcher does not watch the files its compiler rewrites', () => {
    const pathUnit = fs.readFileSync(path.join(root, 'systemd/sokrat-webrtc-wake-apply.path'), 'utf8');
    const serviceUnit = fs.readFileSync(path.join(root, 'systemd/sokrat-webrtc-wake-apply.service'), 'utf8');
    assert.doesNotMatch(pathUnit, /extensions\.conf/);
    assert.match(pathUnit, /PathChanged=\/etc\/asterisk\/extensions_additional\.conf/);
    assert.match(serviceUnit, /StartLimitIntervalSec=0/);
});

test('all PBX installation paths install the debounced dialplan reload watcher', () => {
    const script = path.join(root, 'scripts/reload-dialplan.sh');
    assert.equal(fs.existsSync(script), true);
    assert.equal(spawnSync('bash', ['-n', script]).status, 0);
    const pathUnit = fs.readFileSync(path.join(root, 'systemd/sokrat-dialplan-reload.path'), 'utf8');
    assert.match(pathUnit, /PathChanged=\/etc\/asterisk\/extensions_additional\.conf/);
    assert.match(pathUnit, /Unit=sokrat-dialplan-reload\.service/);
    const serviceUnit = fs.readFileSync(path.join(root, 'systemd/sokrat-dialplan-reload.service'), 'utf8');
    assert.match(serviceUnit, /reload-dialplan\.sh/);
    for (const name of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const text = fs.readFileSync(path.join(root, name), 'utf8');
        assert.match(text, /sokrat-dialplan-reload\.path/);
    }
});

test('dialplan reload helper reports Asterisk rejection as failure', () => {
    const script = path.join(root, 'scripts/reload-dialplan.sh');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-dialplan-'));
    const dialplan = path.join(dir, 'asterisk');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(dialplan);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(dialplan, 'extensions_additional.conf'), 'same\n');
    const fake = path.join(bin, 'asterisk');
    fs.writeFileSync(fake, '#!/bin/bash\nprintf "Dialplan reloaded.\\n"\n', { mode: 0o755 });
    const env = { ...process.env, DIALPLAN_DIR: dialplan, ASTERISK_BIN: fake, LOCK_FILE: path.join(dir, 'lock') };
    try {
        assert.equal(spawnSync('bash', [script], { env }).status, 0);
        fs.writeFileSync(fake, '#!/bin/bash\necho boom >&2\nexit 1\n');
        fs.chmodSync(fake, 0o755);
        const failed = spawnSync('bash', [script], { env });
        assert.notEqual(failed.status, 0);
        assert.match(String(failed.stderr), /boom/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('top-level installer defines SCRIPT_DIR before any bundled asset lookup', () => {
    const text = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
    const definition = text.search(/^SCRIPT_DIR=.*$/m);
    const firstUse = text.indexOf('$SCRIPT_DIR');
    assert.ok(definition >= 0, 'SCRIPT_DIR must be defined');
    assert.ok(firstUse > definition, 'SCRIPT_DIR must be defined before it is used');
});

test('safe upgrade preserves the selected branch, credentials and dirty operator work', () => {
    const text = fs.readFileSync(path.join(root, 'scripts/safe-upgrade.sh'), 'utf8');
    assert.match(text, /git fetch origin "\$REPO_BRANCH"/);
    assert.match(text, /git merge --ff-only "origin\/\$REPO_BRANCH"/);
    assert.doesNotMatch(text, /git fetch origin main|git pull --ff-only origin main/);
    assert.ok(text.indexOf('Upgrade refused: preserve/review') < text.indexOf('detect_mysql_auth()'));
    assert.match(text, /for directory in \/etc\/sokrat \/etc\/frp/);
    assert.match(text, /install -d -m 0700 "\$GATEWAY_BACKUP"/);
    assert.match(text, /umask 077; tar/);
});

test('an unreachable remote keeps the local upgrade going; a refused fast-forward stays fatal', () => {
    const text = fs.readFileSync(path.join(root, 'scripts/safe-upgrade.sh'), 'utf8');
    // Air-gapped / offline-bundle PBXs must still get schema, driver and
    // dialplan work done instead of aborting at the fetch.
    assert.match(text, /else\n\s*CODE_UPDATED=0/);
    assert.match(text, /continuing with the on-disk codebase/);
    assert.match(text, /code was NOT updated - schema, driver and dialplan steps still run/);
    // A reachable remote that refuses the fast-forward is still a hard stop.
    assert.match(text, /git merge --ff-only "origin\/\$REPO_BRANCH" \|\| \{ echo 'PBX fast-forward refused; no working changes discarded' >&2; exit 1; \}/);
    assert.doesNotMatch(text, /git fetch origin "\$REPO_BRANCH" >\/dev\/null 2>&1 \|\| \{ echo 'PBX fetch failed; upgrade stopped before migrations' >&2; exit 1; \}/);
});

test('the dashboard pairs with a secure pairing code instead of the legacy token form', () => {
    const sidebar = fs.readFileSync(path.join(root, 'views/sidebar.ejs'), 'utf8');
    // The one-shot pairing field must exist and the dead legacy inputs must not.
    assert.match(sidebar, /id="gwPairingCode"/);
    assert.match(sidebar, /sk_pair_v2_/);
    for (const legacy of ['gwServerAddr', 'gwServerPort', 'gwRemoteWsPort', 'gwRemoteApiPort', 'gwToken']) {
        assert.doesNotMatch(sidebar, new RegExp('id="' + legacy + '"'), legacy + ' must be gone');
    }
    // Only the signed pairing code is posted; the server validates the identity.
    assert.match(sidebar, /const payload = \{ action: 'connect', token: pairingCode \}/);
    const tunnel = fs.readFileSync(path.join(root, 'lib/gateway-tunnel.js'), 'utf8');
    assert.match(tunnel, /if \(requested && requested !== code\.host\)/);
});

test('legacy migration is guarded and refuses ambiguity before readiness continues', () => {
    const text = fs.readFileSync(path.join(root, 'scripts/sokrat-gateway-readiness.sh'), 'utf8');
    assert.match(text, /migrate_legacy_wake_contexts\(\)/);
    for (const context of ['macro-dial-one', 'sokrat-wake-dial', 'macro-dial', 'sokrat-wake-group', 'sub-sokrat-push-hook']) {
        assert.ok(text.includes("'" + context + "'"), context + ' must be recognized');
    }
    // Never delete routing without the replacement context to migrate towards.
    assert.match(text, /names\.count\('sub-sokrat-push-send'\) != 1/);
    assert.match(text, /if ! migrate_legacy_wake_contexts; then[\s\S]*?exit 1/);
    // Private, immutable backup before rewriting the dialplan.
    assert.match(text, /wake-v1-/);
    assert.match(text, /os\.O_EXCL \| os\.O_NOFOLLOW, 0o600/);
});

const legacyWake = fs.readFileSync(path.join(root, 'test/fixtures/legacy-wake-v1.conf'), 'utf8');
const legacyStart = legacyWake.indexOf('[macro-dial-one]');
const legacyEnd = legacyWake.indexOf('[sub-sokrat-push-send]');
const legacyBody = legacyWake.slice(legacyStart, legacyEnd);

// Execute only the real migration function: never run a PBX installer or touch
// /etc, service state, network listeners or Asterisk from these regressions.
function withMigration(original, run) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-wake-migration-'));
    const file = path.join(directory, 'extensions_sokrat.conf');
    const backups = path.join(directory, 'backups');
    fs.writeFileSync(file, original, { mode: 0o640 });
    const source = fs.readFileSync(path.join(root, 'scripts/sokrat-gateway-readiness.sh'), 'utf8');
    const start = source.indexOf('migrate_legacy_wake_contexts() {');
    const end = source.indexOf('\n}\n', start) + 2;
    assert.ok(start > 0 && end > start);
    const script = 'set -e\nchanged=0\nDIALPLAN_FILE="$1"\nBACKUP_DIR="$2"\n' + source.slice(start, end) + '\nmigrate_legacy_wake_contexts\nprintf "changed=%s\\n" "$changed"\n';
    const migrate = () => spawnSync('bash', ['-c', script, 'migration-test', file, backups], { encoding: 'utf8' });
    const backupFiles = () => fs.existsSync(backups) ? fs.readdirSync(backups) : [];
    try { run({ migrate, backupFiles, file, backups }); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

for (const newline of ['\n', '\r\n']) {
    test('exact historical v1 migration preserves all retained bytes and is idempotent (' + JSON.stringify(newline) + ')', () => {
        const prefix = '; operator preamble\n[operator-template](!) ; template\nexten => s,1,Return()\n';
        const suffix = '[operator-feature](+) ; add priorities\nexten => s,1,NoOp(KEEP)\n[inherited](operator-template) ; inherit\nexten => s,1,Return()';
        const original = (prefix + legacyWake + suffix).replace(/\n/g, newline);
        const expected = (prefix + legacyWake.replace(legacyBody, '') + suffix).replace(/\n/g, newline);
        withMigration(original, ({ migrate, backupFiles, file, backups }) => {
            const before = fs.statSync(file);
            const first = migrate();
            assert.equal(first.status, 0, first.stderr);
            assert.match(first.stdout, /Removed legacy blanket wake overrides/);
            assert.match(first.stdout, /changed=1/);
            assert.equal(fs.readFileSync(file, 'utf8'), expected);
            const after = fs.statSync(file);
            assert.equal(after.mode & 0o777, before.mode & 0o777);
            assert.equal(after.uid, before.uid);
            assert.equal(after.gid, before.gid);
            assert.equal(backupFiles().length, 1);
            const backup = path.join(backups, backupFiles()[0]);
            assert.equal(fs.readFileSync(backup, 'utf8'), original);
            assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
            assert.equal(fs.statSync(backups).mode & 0o777, 0o700);
            const second = migrate();
            assert.equal(second.status, 0);
            assert.match(second.stdout, /changed=0/);
            assert.equal(fs.readFileSync(file, 'utf8'), expected);
            assert.equal(fs.statSync(file).ino, after.ino, 'idempotent run must not rewrite');
            assert.equal(backupFiles().length, 1);
        });
    });
}

test('operator-owned macro names and header options are not proof of legacy ownership', () => {
    const original = '; Operator fixture\n[macro-dial-one]\nexten => s,1,NoOp(OPERATOR_OWNED_ROUTE)\n[sub-sokrat-push-send]\nexten => s,1,Return()\n[operator-feature](+) ; keep\nexten => s,1,Return()';
    withMigration(original, ({ migrate, backupFiles, file }) => {
        assert.equal(migrate().status, 0);
        assert.equal(fs.readFileSync(file, 'utf8'), original);
        assert.deepEqual(backupFiles(), []);
    });
});

for (const [name, original] of [
    ['custom macro body', legacyWake.replace('exten => s,1,Gosub(sokrat-wake-dial,s,1(${ARG3}))', 'exten => s,1,NoOp(OPERATOR_OWNED_ROUTE)')],
    ['custom header suffix', legacyWake.replace('[macro-dial]', '[macro-dial](+) ; operator')],
    ['missing helper', legacyWake.replace('[sokrat-wake-dial]', '[operator-helper]')],
    ['missing sender', legacyWake.slice(0, legacyEnd)],
    ['comment mentioning sender is not a context', legacyWake.slice(0, legacyEnd) + '; [sub-sokrat-push-send]\n'],
    ['duplicate macro', legacyWake + '[macro-dial-one]\nexten => s,1,Return()\n'],
    ['duplicate macro with header whitespace', legacyWake + '[macro-dial-one ]\nexten => s,1,Return()\n'],
    ['template sender is not a replacement context', legacyWake.replace('[sub-sokrat-push-send]', '[sub-sokrat-push-send](!)')],
    ['duplicate sender', legacyWake + '[sub-sokrat-push-send](+)\nexten => s,1,Return()\n'],
    ['unrelated context inserted', legacyWake.replace('[sokrat-wake-group]', '[operator-feature](+)\nexten => s,1,Return()\n[sokrat-wake-group]')],
]) {
    test('ambiguous v1 migration refuses without modification or backup: ' + name, () => {
        withMigration(original, ({ migrate, backupFiles, file }) => {
            const result = migrate();
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /Legacy wake migration refused/);
            assert.equal(fs.readFileSync(file, 'utf8'), original);
            assert.deepEqual(backupFiles(), []);
        });
    });
}

test('exact-looking contexts without the historical ownership marker are left alone', () => {
    const original = legacyWake.slice(legacyStart);
    withMigration(original, ({ migrate, backupFiles, file }) => {
        assert.equal(migrate().status, 0);
        assert.equal(fs.readFileSync(file, 'utf8'), original);
        assert.deepEqual(backupFiles(), []);
    });
});

test('apply-config is not blocked by an optional wake-compiler refusal', () => {
    const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    const start = server.indexOf('function reloadPbxConfig(callback)');
    assert.ok(start > 0);
    const body = server.slice(start, server.indexOf('function reloadPbxConfigPromise', start));
    // The wake compiler is attempted, but its failure is a warning only.
    assert.match(body, /wakeWarning = 'WebRTC wake routes were not recompiled/);
    assert.match(body, /callback\(wakeWarning \? \{ success: true, warning: wakeWarning \} : \{ success: true \}\)/);
    assert.doesNotMatch(body, /success: false, error: 'WebRTC wake route configuration requires operator review'/);
    // retrieve_conf only writes files; the dialplan must be reloaded too, via
    // the debounced helper that waits for FreePBX to finish writing.
    assert.match(body, /reload-dialplan\.sh/);
    assert.match(server, /let pbxReloadQueue = Promise\.resolve\(\)/);
});

test('route and ring-group mutations wait for a real Asterisk apply', () => {
    const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    const routeStart = server.indexOf("app.post('/api/config/routes/outbound'");
    const routeEnd = server.indexOf("// --- VOICEMAIL CONFIGURATION APIs ---", routeStart);
    const routeBody = server.slice(routeStart, routeEnd);
    assert.match(routeBody, /const reloadRes = await reloadPbxConfigPromise\(\)/);
    assert.match(routeBody, /applied: reloadRes\.success/);
    assert.match(routeBody, /reloadError: reloadRes\.error/);
    const groupStart = server.indexOf("app.post('/api/config/ringgroups'");
    const groupEnd = server.indexOf('// --- 2.5 QUEUES MANAGEMENT APIs ---', groupStart);
    const groupBody = server.slice(groupStart, groupEnd);
    assert.match(groupBody, /const reloadRes = await reloadPbxConfigPromise\(\)/);
    assert.match(groupBody, /applied: reloadRes\.success/);
    assert.match(groupBody, /reloadError: reloadRes\.error/);
});

test('FRP watchdog can write its state and only revives an enabled frpc that stopped', () => {
    const script = path.join(root, 'scripts/sokrat-frpc-watchdog.sh');
    assert.equal(spawnSync('bash', ['-n', script]).status, 0);
    const unit = fs.readFileSync(path.join(root, 'systemd/sokrat-frpc-watchdog.service'), 'utf8');
    // ProtectSystem=strict makes /run read-only; the state needs its own directory.
    assert.match(unit, /ProtectSystem=strict/);
    assert.match(unit, /RuntimeDirectory=sokrat-frpc-watchdog/);
    assert.match(unit, /RuntimeDirectoryPreserve=yes/);
    const timer = fs.readFileSync(path.join(root, 'systemd/sokrat-frpc-watchdog.timer'), 'utf8');
    assert.match(timer, /OnUnitActiveSec=30s/);
    const frpc = fs.readFileSync(path.join(root, 'systemd/frpc.service'), 'utf8');
    assert.match(frpc, /StartLimitIntervalSec=0/);
    assert.match(frpc, /RestartSec=5/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-frpc-watchdog-'));
    try {
        const conf = path.join(dir, 'frpc.toml');
        fs.writeFileSync(conf, 'serverAddr = "127.0.0.1"\nserverPort = 9\n');
        const log = path.join(dir, 'calls');
        const fake = path.join(dir, 'systemctl');
        fs.writeFileSync(fake, `#!/bin/bash\necho "$*" >> ${log}\ncase "$1" in\n  is-enabled) echo "$ENABLED" ;;\n  is-active) [ "$ACTIVE" = yes ] ;;\nesac\n`, { mode: 0o755 });
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'logger'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const run = (enabled, active) => {
            fs.rmSync(log, { force: true });
            const result = spawnSync('bash', [script], { encoding: 'utf8', env: { ...process.env,
                PATH: bin + ':' + process.env.PATH, SOKRAT_FRPC_CONF: conf, SOKRAT_SYSTEMCTL: fake,
                SOKRAT_FRPC_WATCHDOG_STATE: path.join(dir, 'state'), ENABLED: enabled, ACTIVE: active } });
            assert.equal(result.status, 0, result.stderr);
            return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
        };
        // A running frpc reconnects by itself and is never restarted.
        assert.doesNotMatch(run('enabled', 'yes'), /start|restart/);
        // A dashboard disconnect (disabled) is respected.
        assert.doesNotMatch(run('disabled', 'no'), /start/);
        // Enabled but stopped (e.g. start limit hit): revived even while the
        // FRP server is unreachable, then rate limited for 90 seconds.
        const calls = run('enabled', 'no');
        assert.match(calls, /reset-failed frpc\.service/);
        assert.match(calls, /^start frpc\.service$/m);
        assert.doesNotMatch(run('enabled', 'no'), /^start/m);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('every installer path verifies the online frpc download and records paired transport', () => {
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const text = fs.readFileSync(path.join(root, file), 'utf8');
        assert.match(text, /1d9875210972a5d1a62b2dc4c48df45ab0af05d3ca1b5e494a014428259df803  \$work\/frp\.tar\.gz" \| sha256sum -c/, file);
        assert.doesNotMatch(text, /rm -rf \/tmp\/frp\*/, file);
        assert.match(text, /require\(process\.env\.SOKRAT_TUNNEL_LIB\)\.upgrade\(\)/, file);
    }
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'installer-bundle/setup-issabel-asterisk.sh',
        'scripts/safe-upgrade.sh', 'scripts/sokrat-gateway-readiness.sh']) {
        const text = fs.readFileSync(path.join(root, file), 'utf8');
        const line = text.split('\n').find(l => /^\s*(SOKRAT_)?TRANSPORT="\$\{SOKRAT_TRANSPORT:-/.test(l));
        assert.ok(line, file);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-transport-'));
        try {
            const probe = (paired) => {
                const expr = line.replace('/etc/sokrat/pbx-transport', path.join(dir, 'missing'))
                    .replace('/etc/sokrat/gateway-tunnel-v2.json', path.join(dir, paired ? 'v2' : 'none'));
                fs.writeFileSync(path.join(dir, 'v2'), '{}');
                return spawnSync('bash', ['-c', `unset SOKRAT_TRANSPORT; ${expr}; echo "$SOKRAT_TRANSPORT$TRANSPORT"`], { encoding: 'utf8' }).stdout.trim();
            };
            assert.equal(probe(false), 'legacy', file);
            assert.equal(probe(true), 'openvpn-frp', file);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

test('readiness reports an Asterisk RTP range the gateway media firewall would drop', () => {
    const source = fs.readFileSync(path.join(root, 'scripts/sokrat-gateway-readiness.sh'), 'utf8');
    const fn = source.slice(source.indexOf('rtp_range() {'), source.indexOf('\n}\n', source.indexOf('rtp_range() {')) + 3);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-rtp-'));
    try {
        const range = () => spawnSync('bash', ['-c', fn + 'rtp_range'], { encoding: 'utf8',
            env: { ...process.env, SOKRAT_RTP_CONF_DIR: dir } }).stdout.trim();
        assert.equal(range(), '10000 20000');
        fs.writeFileSync(path.join(dir, 'rtp.conf'), '[general]\nrtpstart=10000\nrtpend=20000\n');
        fs.writeFileSync(path.join(dir, 'rtp_additional.conf'), 'rtpstart = 12000\nrtpend = 30000\n');
        assert.equal(range(), '12000 30000');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.match(source, /outside 10000-20000; gateway calls would have no audio/);
});

// Execute only the version preflight from the real dependency installer: never
// run a package manager, touch /dev/net/tun or install anything.
function withOpenvpnPreflight(run) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-openvpn-preflight-'));
    const source = fs.readFileSync(path.join(root, 'scripts/install-gateway-media-deps.sh'), 'utf8');
    const start = source.indexOf('verify_openvpn_binary() {');
    const end = source.indexOf('\n}\n', start) + 2;
    assert.ok(start > 0 && end > start, 'the preflight function must exist');
    const harness = 'set -euo pipefail\nOPENVPN_MINOR=""\n' + source.slice(start, end)
        + '\nverify_openvpn_binary "$1"\nprintf "minor=%s\\n" "$OPENVPN_MINOR"\n';
    let count = 0;
    const fake = (body) => {
        const file = path.join(directory, 'openvpn-' + (++count));
        fs.writeFileSync(file, '#!/bin/bash\n' + body, { mode: 0o755 });
        fs.chmodSync(file, 0o755);
        return file;
    };
    const check = (body) => spawnSync('bash', ['-c', harness, 'preflight', fake(body)], { encoding: 'utf8' });
    try { run({ check }); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('media dependency preflight accepts Rocky 2.4 but refuses any other failure or unsupported release', () => {
    withOpenvpnPreflight(({ check }) => {
        const rocky = check('echo "OpenVPN 2.4.12 x86_64-redhat-linux-gnu"\nexit 1\n');
        assert.equal(rocky.status, 0, rocky.stderr);
        assert.match(rocky.stdout, /minor=4/);
        const current = check('echo "OpenVPN 2.6.14 x86_64-pc-linux-gnu"\n');
        assert.equal(current.status, 0, current.stderr);
        assert.match(current.stdout, /minor=6/);
        for (const body of ['echo "OpenVPN 2.6.14"\nexit 2\n', 'echo "OpenVPN 2.3.18 x86_64"\n',
            'echo "OpenVPN 3.1.0"\n', 'echo "permission denied"\n', 'exit 1\n']) {
            const failed = check(body);
            assert.notEqual(failed.status, 0, JSON.stringify(body) + ' must be refused');
            assert.match(String(failed.stderr), /OpenVPN 2\.4 or newer 2\.x is required/);
        }
    });
});

// Execute only the managed-media restart helper from the real upgrade script.
function withMediaRestart(run) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-media-restart-'));
    const units = path.join(directory, 'units');
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(units);
    fs.mkdirSync(bin);
    const systemctl = path.join(bin, 'systemctl');
    fs.writeFileSync(systemctl, '#!/bin/bash\ncase "$1" in\n  is-active) exit "${ACTIVE_STATUS:-0}" ;;\n  restart) exit "${RESTART_STATUS:-0}" ;;\nesac\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(systemctl, 0o755);
    const managed = '# Managed by Sokrat install-media-link.py\n[Service]\nExecStart=/bin/true\n';
    fs.writeFileSync(path.join(units, 'sokrat-media-pbx_0123456789abcdef.service'), managed);
    fs.writeFileSync(path.join(units, 'sokrat-media-operator-own.service'), '[Service]\nExecStart=/bin/true\n');
    const source = fs.readFileSync(path.join(root, 'scripts/safe-upgrade.sh'), 'utf8');
    const start = source.indexOf('restart_managed_media_units() {');
    const end = source.indexOf('\n}\n', start) + 2;
    assert.ok(start > 0 && end > start, 'the restart helper must exist');
    const harness = 'set -euo pipefail\n' + source.slice(start, end) + '\nrestart_managed_media_units "$1"\n';
    const check = (env, unitDir = units) => spawnSync('bash', ['-c', harness, 'media-restart', unitDir], {
        encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, ...env } });
    try { run({ check, units }); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('an active managed media unit that cannot restart fails the upgrade', () => {
    withMediaRestart(({ check, units }) => {
        const restarted = check({ ACTIVE_STATUS: '0', RESTART_STATUS: '0' });
        assert.equal(restarted.status, 0, restarted.stderr);
        const refused = check({ ACTIVE_STATUS: '0', RESTART_STATUS: '1' });
        assert.notEqual(refused.status, 0);
        // A stopped managed unit and an operator-owned unit are never touched.
        assert.equal(check({ ACTIVE_STATUS: '1', RESTART_STATUS: '1' }).status, 0);
        const operatorOnly = path.join(units, 'operator-only');
        fs.mkdirSync(operatorOnly);
        fs.copyFileSync(path.join(units, 'sokrat-media-operator-own.service'),
            path.join(operatorOnly, 'sokrat-media-operator-own.service'));
        assert.equal(check({ ACTIVE_STATUS: '0', RESTART_STATUS: '1' }, operatorOnly).status, 0);
    });
});

test('the upgrade exits nonzero instead of reporting success when a managed media restart failed', () => {
    const text = fs.readFileSync(path.join(root, 'scripts/safe-upgrade.sh'), 'utf8');
    const start = text.indexOf('if [ "$MEDIA_RESTART_FAILED" -eq 1 ]; then');
    const end = text.indexOf('\nfi\n', start) + 4;
    assert.ok(start > 0 && end > start, 'the success gate must exist');
    const gate = text.slice(start, end);
    const finish = (failed) => spawnSync('bash', ['-c',
        'set -euo pipefail\nMEDIA_RESTART_FAILED=' + failed + '\n' + gate + '\necho REPORTED_SUCCESS\n'], { encoding: 'utf8' });
    const refused = finish(1);
    assert.equal(refused.status, 1);
    assert.doesNotMatch(refused.stdout, /REPORTED_SUCCESS/);
    const passed = finish(0);
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /REPORTED_SUCCESS/);
});
