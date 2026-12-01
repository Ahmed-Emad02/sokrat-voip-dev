'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUNDLE = path.join(ROOT, 'installer-bundle');
const LIB = path.join(BUNDLE, 'bundle-lib.sh');
const SYNC = path.join(BUNDLE, 'rpm-sync.py');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PY = fs.existsSync('/usr/libexec/platform-python') ? '/usr/libexec/platform-python' : 'python3';

function bash(script, env = {}) {
    return spawnSync('bash', ['-c', `source "${LIB}"; ${script}`], {
        encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000
    });
}

test('rpm-sync installs only missing or newer packages, never downgrades or swaps kernels', () => {
    const out = execFileSync(PY, ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location('rs', ${JSON.stringify(SYNC)})
rs = importlib.util.module_from_spec(spec); spec.loader.exec_module(rs)
bundle = {
    ('missing', 'x86_64'): (('0', '1.0', '1'), 'missing.rpm'),
    ('same', 'x86_64'): (('0', '2.0', '1'), 'same.rpm'),
    ('older', 'x86_64'): (('0', '1.0', '1'), 'older.rpm'),
    ('newer', 'noarch'): (('0', '3.0', '2'), 'newer.rpm'),
    ('kernel-devel', 'x86_64'): (('0', '5.0', '1'), 'kernel-devel.rpm'),
    ('multilib', 'i686'): (('0', '1.0', '1'), 'multilib.rpm'),
}
present = {
    ('same', 'x86_64'): ('0', '2.0', '1'),
    ('older', 'x86_64'): ('0', '1.0', '9'),
    ('newer', 'noarch'): ('0', '3.0', '1'),
    ('kernel-devel', 'x86_64'): ('0', '4.0', '1'),
    ('multilib', 'x86_64'): ('0', '1.0', '1'),
}
print(json.dumps([rs.select(bundle, present), rs.select(bundle, present, {'newer', 'same'})]))
`], { encoding: 'utf8' });
    const [all, only] = JSON.parse(out);
    assert.deepEqual(all, ['missing.rpm', 'multilib.rpm', 'newer.rpm']);
    assert.deepEqual(only, ['newer.rpm']);
});

test('rpm-sync reads real bundled packages and only lists files from the bundle', () => {
    const dir = path.join(BUNDLE, 'extra-rpms');
    const result = spawnSync(PY, [SYNC, dir], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /rpm-sync: \d+ bundled, \d+ to install/);
    for (const line of result.stdout.split('\n').filter(Boolean)) {
        assert.ok(line.startsWith(dir + path.sep) && line.endsWith('.rpm'), line);
    }
});

test('offline mode is detected once, and explicit settings win', () => {
    const probe = 'http://127.0.0.1:9/';
    assert.match(bash('sokrat_resolve_offline >/dev/null; echo "$SOKRAT_OFFLINE"', { SOKRAT_OFFLINE: 'auto', SOKRAT_ONLINE_PROBE_URL: probe }).stdout, /^1$/m);
    assert.match(bash('sokrat_resolve_offline; echo "$SOKRAT_OFFLINE"', { SOKRAT_OFFLINE: '0', SOKRAT_ONLINE_PROBE_URL: probe }).stdout, /^0$/m);
    assert.match(bash('sokrat_resolve_offline; echo "$SOKRAT_OFFLINE"', { SOKRAT_OFFLINE: 'yes' }).stdout, /^1$/m);
    assert.equal(bash('sokrat_resolve_offline', { SOKRAT_OFFLINE: 'maybe' }).status, 2);
});

test('the prerequisite archive unpacks from plain or gzip parts and spares chan_dongle.so', () => {
    for (const gzip of [false, true]) {
        const src = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-src-'));
        fs.mkdirSync(path.join(src, 'all-rpms'));
        fs.mkdirSync(path.join(src, 'binaries'));
        fs.writeFileSync(path.join(src, 'all-rpms', 'a.rpm'), 'x');
        fs.writeFileSync(path.join(src, 'binaries', 'chan_dongle.so'), 'stale');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-dst-'));
        fs.mkdirSync(path.join(dir, 'binaries'));
        fs.writeFileSync(path.join(dir, 'binaries', 'chan_dongle.so'), 'patched');
        const archive = path.join(dir, gzip ? 'sokrat-prereqs.tar.gz' : 'sokrat-prereqs.tar');
        execFileSync('tar', [gzip ? '-czf' : '-cf', archive, '-C', src, 'all-rpms', 'binaries']);
        execFileSync('split', ['-b', '200', archive, `${archive}.part-`]);
        fs.unlinkSync(archive);
        const result = bash(`sokrat_extract_prereqs "${dir}"`);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(fs.existsSync(path.join(dir, 'all-rpms', 'a.rpm')), `unpacked (${gzip ? 'gzip' : 'plain'})`);
        assert.equal(fs.readFileSync(path.join(dir, 'binaries', 'chan_dongle.so'), 'utf8'), 'patched');
    }
});

test('offline, a package outside the bundle fails fast and never calls a repository', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-dnf-'));
    const marker = path.join(bin, 'called');
    for (const name of ['dnf', 'yum']) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/bash\ntouch "${marker}"\n`, { mode: 0o755 });
    }
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-bundle-'));
    const result = bash('sokrat_pkg_install sokrat-no-such-package-xyz', {
        SOKRAT_OFFLINE: '1', SOKRAT_BUNDLE_DIR: empty, PATH: `${bin}:${process.env.PATH}`
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not in the offline bundle: sokrat-no-such-package-xyz/);
    assert.equal(fs.existsSync(marker), false, 'no repository call while offline');
});

test('every package the installers need late is installed from the bundle first', () => {
    const installer = read('installer-bundle/install-sokrat.sh');
    for (const pkg of ['git', 'sshpass', 'gcc', 'NetworkManager', 'mod_ssl']) {
        assert.match(installer, new RegExp(`sokrat_pkg_install[^\\n]*\\b${pkg}\\b`), pkg);
    }
    assert.doesNotMatch(installer, /\b(yum|dnf)\b[^\n]*install[^\n]*\b(NetworkManager|mod_ssl|gcc|sshpass)\b/);
    assert.match(read('scripts/time-sync.sh'), /sokrat_pkg_install chrony/);
    assert.match(read('scripts/install-gateway-media-deps.sh'), /sokrat_pkg_install openvpn iptables python3-cryptography/);

    const extras = fs.readdirSync(path.join(BUNDLE, 'extra-rpms'));
    for (const pkg of ['chrony', 'openvpn', 'pkcs11-helper', 'sshpass', 'usb_modeswitch', 'usb_modeswitch-data', 'sqlite-devel']) {
        assert.ok(extras.some(file => file.startsWith(`${pkg}-`) && /^\d/.test(file.slice(pkg.length + 1))), `${pkg} is bundled`);
    }
});

test('LiveKit comes from the bundle, and the server only downloads it when online', () => {
    const script = read('install-livekit.sh');
    const version = /LIVEKIT_VERSION="\$\{LIVEKIT_VERSION:-([^}]+)\}"/.exec(script)[1];
    assert.ok(fs.existsSync(path.join(BUNDLE, 'packages', `livekit_${version}_linux_amd64.tar.gz`)), 'bundled LiveKit matches the pinned version');
    assert.ok(script.indexOf('from the offline bundle') < script.indexOf('curl -fsSL'), 'bundle is tried before the download');
    assert.match(script, /SOKRAT_OFFLINE:-0\}" == "1"/);
});

test('a fresh bootstrap clones only the current tree and lets the installers auto-detect offline', () => {
    const bootstrap = read('bootstrap.sh');
    assert.match(bootstrap, /git clone --depth 1 --single-branch --branch "\$REPO_BRANCH"/);
    assert.match(bootstrap, /fetch --depth 1 origin/);
    assert.match(bootstrap, /SOKRAT_OFFLINE="\$\{SOKRAT_OFFLINE:-auto\}"/);
});
