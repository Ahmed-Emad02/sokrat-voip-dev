'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    SupervisorLineService,
    TABLE_SQL,
    PJSIP_BEGIN,
    PJSIP_END,
    normalizeMode,
    isValidExtension,
    buildSupervisorEndpointSection,
    renderSupervisorPjsipBlock,
    renderSupervisorDialplan
} = require('../lib/supervisor-lines');

const rootDir = path.join(__dirname, '..');

// ---------------------------------------------------------------------------
// Fake database pool: enough of the mysql2 query surface for the service.
// ---------------------------------------------------------------------------
class FakeDb {
    constructor(rows = []) {
        this.rows = rows.map(r => ({ ...r }));
        this.nextId = this.rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
        this.commands = [];
    }

    async query(sql, params = []) {
        const s = String(sql).replace(/\s+/g, ' ');
        if (/CREATE TABLE IF NOT EXISTS/i.test(s)) return [[]];
        if (/SELECT COUNT\(\*\) AS total/i.test(s)) return [[{ total: this.rows.length }]];
        if (/SELECT id, sip_username, status, lease_id/i.test(s)) {
            return [this.rows.slice().sort((a, b) => a.id - b.id).map(r => ({ ...r }))];
        }
        if (/SELECT sip_username, sip_secret_enc FROM/i.test(s)) {
            return [this.rows.slice().sort((a, b) => a.id - b.id).map(r => ({ sip_username: r.sip_username, sip_secret_enc: r.sip_secret_enc }))];
        }
        if (/SELECT \* FROM sokrat_supervisor_endpoints WHERE lease_user = \? AND status = 'leased'/i.test(s)) {
            return [this.rows.filter(r => r.lease_user === String(params[0]) && r.status === 'leased').map(r => ({ ...r }))];
        }
        if (/SELECT id, sip_username FROM sokrat_supervisor_endpoints WHERE lease_user = \? AND status = 'leased'/i.test(s)) {
            return [this.rows.filter(r => r.lease_user === String(params[0]) && r.status === 'leased').map(r => ({ id: r.id, sip_username: r.sip_username }))];
        }
        if (/SELECT id, sip_username FROM sokrat_supervisor_endpoints WHERE status = 'leased' AND lease_expires_at/i.test(s)) {
            return [this.rows.filter(r => r.status === 'leased' && r.lease_expires_at && new Date(r.lease_expires_at).getTime() < Date.now()).map(r => ({ id: r.id, sip_username: r.sip_username }))];
        }
        if (/SELECT id, sip_username FROM sokrat_supervisor_endpoints WHERE lease_id = \?/i.test(s)) {
            return [this.rows.filter(r => r.lease_id === String(params[0])).map(r => ({ id: r.id, sip_username: r.sip_username }))];
        }
        if (/SELECT \* FROM sokrat_supervisor_endpoints WHERE lease_id = \?/i.test(s)) {
            return [this.rows.filter(r => r.lease_id === String(params[0])).map(r => ({ ...r }))];
        }
        if (/SELECT \* FROM sokrat_supervisor_endpoints WHERE status = 'free' ORDER BY id ASC LIMIT 1/i.test(s)) {
            const free = this.rows.filter(r => r.status === 'free').sort((a, b) => a.id - b.id)[0];
            return free ? [[{ ...free }]] : [[]];
        }
        if (/INSERT INTO sokrat_supervisor_endpoints/i.test(s)) {
            const row = {
                id: this.nextId++,
                sip_username: String(params[0]),
                sip_secret_enc: String(params[1]),
                status: 'free',
                lease_id: null,
                lease_user: null,
                mode: null,
                target_extension: null,
                lease_expires_at: null,
                last_used_at: null,
                created_at: new Date()
            };
            this.rows.push(row);
            return [{ affectedRows: 1, insertId: row.id }];
        }
        if (/UPDATE sokrat_supervisor_endpoints/i.test(s)) {
            if (/WHERE id = \? AND status = 'free'/i.test(s)) {
                const id = Number(params[5]);
                const r = this.rows.find(r => r.id === id && r.status === 'free');
                if (!r) return [{ affectedRows: 0 }];
                r.status = 'leased';
                r.lease_id = String(params[0]);
                r.lease_user = String(params[1]);
                r.mode = String(params[2]);
                r.target_extension = String(params[3]);
                r.lease_expires_at = new Date(Date.now() + Number(params[4]) * 1000);
                r.last_used_at = new Date();
                return [{ affectedRows: 1 }];
            }
            if (/SET mode = \?/i.test(s)) {
                const id = Number(params[3]);
                const r = this.rows.find(r => r.id === id);
                if (!r) return [{ affectedRows: 0 }];
                r.mode = String(params[0]);
                r.target_extension = String(params[1]);
                r.lease_expires_at = new Date(Date.now() + Number(params[2]) * 1000);
                r.last_used_at = new Date();
                return [{ affectedRows: 1 }];
            }
            if (/SET status = 'free'/i.test(s)) {
                const id = Number(params[0]);
                const r = this.rows.find(r => r.id === id);
                if (!r) return [{ affectedRows: 0 }];
                r.status = 'free';
                r.lease_id = null;
                r.lease_user = null;
                r.mode = null;
                r.target_extension = null;
                r.lease_expires_at = null;
                return [{ affectedRows: 1 }];
            }
            if (/WHERE lease_id = \? AND status = 'leased'/i.test(s)) {
                const leaseId = String(params[1]);
                const r = this.rows.find(r => r.lease_id === leaseId && r.status === 'leased');
                if (!r) return [{ affectedRows: 0 }];
                r.lease_expires_at = new Date(Date.now() + Number(params[0]) * 1000);
                r.last_used_at = new Date();
                return [{ affectedRows: 1 }];
            }
        }
        throw new Error('Unhandled SQL in FakeDb: ' + s);
    }
}

function seedFree(username) {
    return {
        id: 0,
        sip_username: username,
        sip_secret_enc: `secret-${username}`,
        status: 'free',
        lease_id: null,
        lease_user: null,
        mode: null,
        target_extension: null,
        lease_expires_at: null,
        last_used_at: null,
        created_at: new Date()
    };
}

function makeService(rows, overrides = {}) {
    const db = new FakeDb(rows);
    const commands = [];
    const service = new SupervisorLineService({
        db,
        encrypt: value => `e:${value}`,
        decrypt: value => String(value).replace(/^e:/, ''),
        config: {
            sipDomain: 'pbx.example',
            wssUrl: 'wss://pbx.example/ws',
            poolSize: overrides.poolSize || 4,
            leaseTtlSeconds: overrides.leaseTtlSeconds || 7200,
            writeFiles: false,
            reload: false,
            reaper: false,
            execFile: async (file, args) => {
                commands.push(args[1] || '');
                return '';
            },
            asteriskBin: 'asterisk',
            ...(overrides.config || {})
        }
    });
    return { service, db, commands };
}

// ---------------------------------------------------------------------------
// Pure renderers + validators
// ---------------------------------------------------------------------------

test('mode and extension validators are strict', () => {
    assert.equal(normalizeMode('LISTEN'), 'listen');
    assert.equal(normalizeMode(' whisper '), 'whisper');
    assert.equal(normalizeMode('hijack'), 'hijack');
    assert.equal(normalizeMode('explode'), null);
    assert.equal(normalizeMode(''), null);

    assert.equal(isValidExtension('101'), true);
    assert.equal(isValidExtension('7007'), true);
    assert.equal(isValidExtension('1a1'), false);
    assert.equal(isValidExtension(''), false);
    assert.equal(isValidExtension('+101'), false);
});

test('supervisor endpoint section is locked down to the supervisor context', () => {
    const block = buildSupervisorEndpointSection('sv1234abcd', 'secret-1');
    assert.match(block, /context=from-sokrat-supervise/);
    assert.match(block, /accountcode=SUPV/);
    assert.match(block, /callerid="Supervisor" <supervisor>/);
    assert.match(block, /allow_transfer=no/);
    assert.match(block, /allow_subscribe=no/);
    assert.match(block, /max_contacts=1/);
    assert.match(block, /remove_existing=yes/);
    assert.match(block, /auth=sv1234abcd_auth/);
    assert.match(block, /aors=sv1234abcd\n/);
    assert.match(block, /password=secret-1/);
    assert.match(block, /allow=opus,ulaw,alaw/);
    assert.match(block, /dtmf_mode=auto_info/);
    assert.doesNotMatch(block, /telephone-event/);
    assert.doesNotMatch(block, /context=from-internal/);
});

test('managed PJSIP block uses dedicated markers and preserves sibling config', () => {
    const block = renderSupervisorPjsipBlock([{ sip_username: 'sv00000001', secret: 's' }]);
    assert.match(block, new RegExp(PJSIP_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(block, new RegExp(PJSIP_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(block, /\[sv00000001\]\ntype=endpoint/);
});

test('supervisor dialplan renders one-time key read, expiry check, mode blocks and Hangup default', () => {
    const dialplan = renderSupervisorDialplan();
    assert.match(dialplan, /\[from-sokrat-supervise\]/);
    assert.match(dialplan, /exten => supervise,1/);
    assert.match(dialplan, /Set\(SOKRAT_SUP_RAW=\$\{DB\(SOKRAT_SUPERVISE\/\$\{CHANNEL\(endpoint\)\}\)\}\)/);
    assert.match(dialplan, /Set\(SOKRAT_SUP_DEL=\$\{DB_DELETE\(SOKRAT_SUPERVISE\/\$\{CHANNEL\(endpoint\)\}\)\}\)/);
    assert.match(dialplan, /\$\{EPOCH\} > \$\{SOKRAT_SUP_EXP\}/);
    assert.match(dialplan, /FILTER\(0-9,\$\{SOKRAT_SUP_EXT\}\)/);
    assert.match(dialplan, /AGI\(hijack_call\.py,\$\{SOKRAT_SUP_EXT\}\)/);
    // Everything else hangs up with 21.
    assert.match(dialplan, /same => n\(deny\),Hangup\(21\)/);
    assert.match(dialplan, /exten => _X\.,1,Hangup\(21\)/);
    assert.match(dialplan, /exten => _\.,1,Hangup\(21\)/);
});

test('supervision sessions label their own CDR: supervisor, kind and monitored agent', () => {
    const dialplan = renderSupervisorDialplan();
    const local = dialplan.split('[from-sokrat-supervise-session]')[0];
    assert.ok(local.includes('Set(SOKRAT_SUP_UID=${FILTER(0-9,${CUT(SOKRAT_SUP_RAW,|,9)})})'), 'reads the supervisor id from field 9');
    assert.ok(local.includes('Set(CALLERID(num)=SUP${SOKRAT_SUP_UID})'), 'caller ID names the supervisor');
    assert.ok(local.includes('Set(CALLERID(name)=Supervision ${SOKRAT_SUP_MODE})'), 'caller name carries the kind');
    assert.ok(local.indexOf('CALLERID(name)') > local.indexOf('n(checks)'), 'the federated path labels its kind too');
    assert.ok(local.includes('Goto(from-sokrat-supervise-session,${SOKRAT_SUP_EXT},${SOKRAT_SUP_MODE})'),
        'the session runs under the monitored extension so the CDR dst is the agent');
    const session = dialplan.split('[from-sokrat-supervise-session]')[1].split('[from-sokrat-supervise-fed]')[0];
    assert.match(session, /^exten => _X\.,1,Hangup\(21\)/m, 'entering the session context directly is refused');
    for (const label of ['listen', 'whisper', 'barge', 'hijack', 'remote']) {
        assert.ok(session.includes(`same => n(${label}),`), `${label} label lives in the session context`);
    }
    const fed = dialplan.split('[from-sokrat-supervise-fed]')[1];
    assert.ok(fed.includes('Set(CALLERID(num)=SITE${FILTER(0-9A-Za-z_-,${SOKRAT_SUP_FROM_SITE})})'), 'a hub supervisor is labelled by site');
});

// ---------------------------------------------------------------------------
// Service behaviour against the fake db
// ---------------------------------------------------------------------------

test('lease provisions a line, writes a one-time AstDB key and returns credentials', async () => {
    const { service, db, commands } = makeService([
        { ...seedFree('svaaaaaaaa'), id: 1 },
        { ...seedFree('svbbbbbbbb'), id: 2 }
    ]);

    const lease = await service.lease({ user: 'u:7', mode: 'listen', target: '101', targetChannel: 'PJSIP/101-0000000a' });

    assert.equal(lease.success, true);
    assert.match(lease.lease_id, /^[a-f0-9]{32}$/);
    assert.equal(lease.extension, 'svaaaaaaaa');
    assert.equal(lease.password, 'secret-svaaaaaaaa');
    assert.equal(lease.sip_domain, 'pbx.example');
    assert.equal(lease.wss_url, 'wss://pbx.example/ws');
    assert.equal(lease.dial, 'supervise');
    assert.equal(lease.mode, 'listen');
    assert.equal(lease.target, '101');

    assert.equal(db.rows.find(r => r.id === 1).status, 'leased');
    assert.equal(db.rows.find(r => r.id === 1).lease_user, 'u:7');
    assert.equal(lease.allow_mode_switch, false);
    assert.match(lease.call_token, /^[a-f0-9]{32}$/);
    assert.ok(commands.some(c => /^database put SOKRAT_SUPERVISE svaaaaaaaa listen\|101\|\d+\|0\|/.test(c)
        && c.endsWith(`${lease.call_token}|PJSIP/101-0000000a|||7`)), 'local key: empty remote pair, supervisor user id last');
});

test('leasing again for the same user re-points the same line instead of leasing a second', async () => {
    const { service, db } = makeService([
        { ...seedFree('svaaaaaaaa'), id: 1 },
        { ...seedFree('svbbbbbbbb'), id: 2 }
    ]);

    const first = await service.lease({ user: 'u:7', mode: 'listen', target: '101' });
    const second = await service.lease({ user: 'u:7', mode: 'barge', target: '102', allowModeSwitch: true });
    assert.equal(second.allow_mode_switch, true);
    assert.notEqual(second.call_token, first.call_token, 're-point must invalidate the old call token');

    assert.equal(second.lease_id, first.lease_id, 're-point keeps the same lease id');
    assert.equal(second.extension, first.extension);
    assert.equal(second.mode, 'barge');
    assert.equal(second.target, '102');

    const leased = db.rows.filter(r => r.status === 'leased');
    assert.equal(leased.length, 1, 'only one line is leased for the user');
});

test('one line per user is enforced across distinct users while pool has capacity', async () => {
    const { service, db } = makeService([
        { ...seedFree('svaaaaaaaa'), id: 1 },
        { ...seedFree('svbbbbbbbb'), id: 2 }
    ]);

    const a = await service.lease({ user: 'u:1', mode: 'listen', target: '101' });
    const b = await service.lease({ user: 'u:2', mode: 'whisper', target: '103' });
    assert.notEqual(a.extension, b.extension, 'distinct users get distinct lines');

    const leased = db.rows.filter(r => r.status === 'leased');
    assert.equal(leased.length, 2);
});

test('pool exhaustion surfaces a POOL_EXHAUSTED error', async () => {
    const { service } = makeService([
        { ...seedFree('svaaaaaaaa'), id: 1 }
    ]);

    await service.lease({ user: 'u:1', mode: 'listen', target: '101' });
    await assert.rejects(
        service.lease({ user: 'u:2', mode: 'listen', target: '102' }),
        err => err.code === 'POOL_EXHAUSTED' && err.status === 503
    );
});

test('heartbeat extends the lease and release frees the line and clears the key', async () => {
    const { service, db, commands } = makeService([
        { ...seedFree('svaaaaaaaa'), id: 1 }
    ]);

    const lease = await service.lease({ user: 'u:7', mode: 'listen', target: '101' });
    const hb = await service.heartbeat(lease.lease_id);
    assert.equal(hb.success, true);

    const rel = await service.release(lease.lease_id);
    assert.equal(rel.released, true);
    assert.equal(db.rows.find(r => r.id === 1).status, 'free');
    assert.equal(db.rows.find(r => r.id === 1).lease_user, null);
    assert.ok(commands.some(c => c === 'database del SOKRAT_SUPERVISE svaaaaaaaa'));
});

test('reaper releases expired leases and clears their AstDB keys', async () => {
    const expired = {
        ...seedFree('svaaaaaaaa'), id: 1,
        status: 'leased',
        lease_id: 'a'.repeat(32),
        lease_user: 'u:7',
        mode: 'listen',
        target_extension: '101',
        lease_expires_at: new Date(Date.now() - 1000)
    };
    const { service, db, commands } = makeService([expired]);

    const result = await service.reapExpired();
    assert.equal(result.released, 1);
    assert.equal(db.rows.find(r => r.id === 1).status, 'free');
    assert.ok(commands.some(c => c === 'database del SOKRAT_SUPERVISE svaaaaaaaa'));
});

test('a federated lease dials the peer grant over IAX2 instead of spying locally', async () => {
    const { service, commands } = makeService([{ ...seedFree('svaaaaaaaa'), id: 1 }]);
    const key = 'c'.repeat(32);
    const lease = await service.lease({ user: 'u:7', mode: 'whisper', target: '151', targetChannel: 'PJSIP/151-0000001f', remote: { peer: 'fed_out_site30', key } });
    assert.ok(commands.some(c => c.startsWith('database put SOKRAT_SUPERVISE svaaaaaaaa whisper|151|')
        && c.endsWith(`${lease.call_token}|PJSIP/151-0000001f|fed_out_site30|${key}|7`)));

    await assert.rejects(
        service.lease({ user: 'u:8', mode: 'listen', target: '151', remote: { peer: 'fed out;Dial', key } }),
        error => error.code === 'INVALID_REMOTE'
    );
    await assert.rejects(
        service.lease({ user: 'u:8', mode: 'listen', target: '151', remote: { peer: 'fed_out_site30', key: 'zz' } }),
        error => error.code === 'INVALID_REMOTE'
    );

    const dialplan = renderSupervisorDialplan();
    const local = dialplan.split('[from-sokrat-supervise-fed]')[0];
    // The remote branch is taken before the local channel check (the agent is on the peer).
    assert.ok(local.indexOf('?remote)') < local.indexOf('CHANNELS(^'));
    assert.ok(local.includes('Dial(IAX2/${SOKRAT_SUP_RPEER}/SOKRATSUP${SOKRAT_SUP_RKEY},30)'));
});

test('peer grants are one-time, site-bound, short-lived and reaped when never dialed', async () => {
    const stale = 'd'.repeat(32);
    const fresh = 'e'.repeat(32);
    const now = Math.floor(Date.now() / 1000);
    const { service, commands } = makeService([], {
        config: {
            execFile: async (file, args) => {
                commands.push(args[1] || '');
                if (args[1] === 'database show SOKRAT_SUPERVISE_FED') {
                    return { stdout: `/SOKRAT_SUPERVISE_FED/${stale}  : listen|151|${now - 5}|10|PJSIP/151-00000001\n/SOKRAT_SUPERVISE_FED/${fresh}  : listen|151|${now + 60}|10|PJSIP/151-00000002\n2 results found.\n` };
                }
                return { stdout: '' };
            }
        }
    });

    const grant = await service.grantFederated({ site: '10', mode: 'barge', target: '151', targetChannel: 'PJSIP/151-0000001f' });
    assert.match(grant.key, /^[a-f0-9]{32}$/);
    const put = commands.find(c => c.startsWith(`database put SOKRAT_SUPERVISE_FED ${grant.key} `));
    const [mode, target, expires, site, channel] = put.split(' ').pop().split('|');
    assert.deepEqual([mode, target, site, channel], ['barge', '151', '10', 'PJSIP/151-0000001f']);
    assert.ok(Number(expires) > now && Number(expires) <= now + 121);

    await assert.rejects(service.grantFederated({ site: '10|x', mode: 'listen', target: '151', targetChannel: 'PJSIP/151-1' }), e => e.code === 'INVALID_SITE');
    await assert.rejects(service.grantFederated({ site: '10', mode: 'listen', target: '151', targetChannel: 'Local/151@x' }), e => e.code === 'INVALID_CHANNEL');

    const reaped = await service.reapFederatedGrants();
    assert.equal(reaped.released, 1);
    assert.ok(commands.includes(`database del SOKRAT_SUPERVISE_FED ${stale}`));
    assert.ok(!commands.includes(`database del SOKRAT_SUPERVISE_FED ${fresh}`));

    const fed = renderSupervisorDialplan().split('[from-sokrat-supervise-fed]')[1];
    assert.ok(fed.includes('DB_DELETE(SOKRAT_SUPERVISE_FED/${SOKRAT_SUP_KEY})'), 'key is consumed once');
    assert.ok(fed.includes('"${CUT(SOKRAT_SUP_RAW,|,4)}" != "${SOKRAT_SUP_FROM_SITE}"'), 'key only works from the site it was granted to');
    assert.ok(fed.includes('Goto(from-sokrat-supervise,supervise,checks)'), 'shares the local expiry, extension and channel checks');
});

test('releaseByUser frees every line held by a dashboard user', async () => {
    const { service, db } = makeService([
        { ...seedFree('svaaaaaaaa'), id: 1 },
        { ...seedFree('svbbbbbbbb'), id: 2 }
    ]);
    await service.lease({ user: 'u:7', mode: 'listen', target: '101' });
    const result = await service.releaseByUser('u:7');
    assert.equal(result.released, 1);
    assert.equal(db.rows.filter(r => r.status === 'leased').length, 0);
});

test('ensurePool tops the pool up to the configured size', async () => {
    const { service, db } = makeService([{ ...seedFree('svaaaaaaaa'), id: 1 }], { poolSize: 4 });
    const result = await service.ensurePool();
    assert.equal(result.added, 3);
    assert.equal(db.rows.length, 4);
    assert.ok(db.rows.every(r => /^sv[0-9a-f]{8}$/.test(r.sip_username)));
});

// ---------------------------------------------------------------------------
// Installer parity + server wiring (source assertions)
// ---------------------------------------------------------------------------

test('schema exists in install_db.sql and all three installers create the dialplan include', () => {
    const sql = fs.readFileSync(path.join(rootDir, 'backend', 'install_db.sql'), 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `sokrat_supervisor_endpoints`/);
    assert.match(sql, /UNIQUE KEY `uq_sokrat_supervisor_user` \(`lease_user`\)/);

    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const script = fs.readFileSync(path.join(rootDir, file), 'utf8');
        assert.match(script, /extensions_sokrat_supervise\.conf/, `${file} must create extensions_sokrat_supervise.conf`);
        assert.match(script, /#include extensions_sokrat_supervise\.conf/, `${file} must include the supervisor dialplan`);
        assert.match(script, /backend\/install_db\.sql/, `${file} must apply backend/install_db.sql`);
    }
});

test('server wires the supervisor routes, permission mapping and service construction', () => {
    const serverJs = fs.readFileSync(path.join(rootDir, 'server.js'), 'utf8');
    assert.match(serverJs, /SupervisorLineService/);
    assert.match(serverJs, /app\.post\('\/api\/supervise'/);
    assert.match(serverJs, /app\.post\('\/api\/supervise\/:leaseId\/heartbeat'/);
    assert.match(serverJs, /app\.delete\('\/api\/supervise\/:leaseId'/);
    assert.match(serverJs, /app\.get\('\/supervise'/);
    // permission mapping is per-mode
    assert.match(serverJs, /operator-\$\{mode\}/);
    // release lines on logout
    assert.match(serverJs, /releaseByUser/);
});
