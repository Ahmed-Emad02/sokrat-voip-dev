'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Generated dialplans go to a scratch dir; Asterisk CLI calls are no-ops.
process.env.ASTERISK_CONF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-cluster-'));
process.env.ASTERISK_BIN = '/bin/true';

const { changeClusterNumbering, runClusterNumbering } = require('../lib/federation-cluster');
const { planClusterJoin } = require('../lib/federation-bootstrap');

// In-memory stand-in for one PBX's MySQL, covering the queries the cluster
// numbering path issues. Everything else returns no rows.
function makeNode({ site, name, users = [], featureCodes = {}, peers = [] }) {
    const db = {
        settings: { id: 1, local_site_code: site, local_node_name: name, numbering_mode: 'site_code', cluster_id: null, cluster_version: 0, local_ext_range_start: null, local_ext_range_end: null },
        peers: peers.map((p, i) => ({ id: i + 1, allow_internal_dialing: 1, allow_outbound_egress: 1, ext_range_start: null, ext_range_end: null, ...p }))
    };
    const pool = {
        db,
        async query(sql, params = []) {
            if (/FROM `asterisk`\.`sokrat_federation_settings`/.test(sql) && /^\s*SELECT/i.test(sql)) return [[{ ...db.settings }]];
            if (/FROM `asterisk`\.`sokrat_federation_peers` WHERE id = \?/.test(sql)) return [db.peers.filter(p => p.id === Number(params[0])).map(p => ({ ...p }))];
            if (/FROM `asterisk`\.`sokrat_federation_peers` WHERE site_code <> \?/.test(sql)) return [db.peers.filter(p => p.site_code !== params[0])];
            if (/FROM `asterisk`\.`sokrat_federation_peers` WHERE site_code = \?/.test(sql)) return [db.peers.filter(p => p.site_code === params[0])];
            if (/FROM `asterisk`\.`sokrat_federation_peers`/.test(sql) && /^\s*SELECT/i.test(sql)) return [db.peers.map(p => ({ ...p }))];
            // Remote (SSH) reads use unqualified table names.
            if (/^SELECT numbering_mode, cluster_id/.test(sql)) return [[{ ...db.settings }]];
            if (/^SELECT COUNT\(\*\) AS c FROM sokrat_federation_peers WHERE site_code <> '\d+'/.test(sql)) {
                const other = sql.match(/'(\d+)'/)[1];
                return [[{ c: String(db.peers.filter(p => p.site_code !== other).length) }]];
            }
            if (/FROM `asterisk`\.`featurecodes`/.test(sql)) {
                return [Object.entries(featureCodes).map(([code, featurename]) => ({ code, featurename, enabled: 1 }))];
            }
            if (/FROM `asterisk`\.`parkplus`/.test(sql)) return [[]];
            if (/SELECT extension AS num FROM `asterisk`\.`users`/.test(sql)) return [users.map(num => ({ num }))];
            if (/SELECT extension FROM `asterisk`\.`users`/.test(sql)) return [users.map(extension => ({ extension }))];
            if (/^\s*UPDATE `asterisk`\.`sokrat_federation_settings` SET numbering_mode/.test(sql)) {
                const [mode, clusterId, version, start, end] = params;
                Object.assign(db.settings, { numbering_mode: mode, cluster_id: clusterId, cluster_version: version });
                if (params.length === 5) Object.assign(db.settings, { local_ext_range_start: start, local_ext_range_end: end });
                return [{}];
            }
            if (/^\s*UPDATE `asterisk`\.`sokrat_federation_peers` SET ext_range_start/.test(sql)) {
                const peer = db.peers.find(p => p.id === Number(params[2]));
                Object.assign(peer, { ext_range_start: params[0], ext_range_end: params[1] });
                return [{}];
            }
            return [[]];
        }
    };
    return pool;
}

// Two linked PBXs; signed HTTP between them is replaced by a direct call.
function makeCluster({ aFeatures = {}, bFeatures = {}, bReachable = true } = {}) {
    const a = makeNode({ site: '10', name: 'HQ', users: ['1001', '1002'], featureCodes: aFeatures, peers: [{ site_code: '20', node_name: 'Branch' }] });
    const b = makeNode({ site: '20', name: 'Branch', users: ['2001'], featureCodes: bFeatures, peers: [{ site_code: '10', node_name: 'HQ' }] });
    const nodes = { 10: a, 20: b };
    const request = async (peer, _path, body) => {
        if (peer.site_code === '20' && !bReachable) {
            const err = new Error('not found');
            err.status = 404;
            throw err;
        }
        return runClusterNumbering(nodes[peer.site_code], body.state, { dryRun: body.dry_run !== false, visited: body.visited, request });
    };
    return { a, b, request };
}

const toRange = { numbering_mode: 'range', ranges: { 10: { start: '1000', end: '1999' }, 20: { start: '2000', end: '2999' } } };

test('Cluster numbering: a mode change is applied on every linked server', async () => {
    const { a, b, request } = makeCluster();
    const result = await changeClusterNumbering(a, toRange, { request });

    assert.equal(result.success, true, result.errors.join(' '));
    assert.equal(a.db.settings.numbering_mode, 'range');
    assert.equal(b.db.settings.numbering_mode, 'range');
    assert.ok(a.db.settings.cluster_id, 'a linked server gets a cluster id');
    assert.equal(b.db.settings.cluster_id, a.db.settings.cluster_id, 'both servers share the cluster id');
    assert.equal(b.db.settings.local_ext_range_start, '2000', 'remote stores its own range');
    assert.equal(b.db.peers[0].ext_range_start, '1000', 'remote stores the originator range');
    assert.equal(a.db.peers[0].ext_range_end, '2999', 'originator stores the remote range');
});

test('Cluster numbering: a clash on any member blocks the change everywhere', async () => {
    // 2555 is a feature code on the branch, inside the range proposed for it.
    const { a, b, request } = makeCluster({ bFeatures: { 2555: 'custom' } });
    const result = await changeClusterNumbering(a, toRange, { request });

    assert.equal(result.success, false);
    assert.equal(result.stage, 'validation');
    assert.match(result.errors.join(' '), /Branch: .*2555/);
    assert.equal(a.db.settings.numbering_mode, 'site_code', 'originator unchanged');
    assert.equal(b.db.settings.numbering_mode, 'site_code', 'remote unchanged');
});

test('Cluster numbering: a member that cannot take part blocks the change', async () => {
    const { a, request } = makeCluster({ bReachable: false });
    const result = await changeClusterNumbering(a, toRange, { request });

    assert.equal(result.success, false);
    assert.match(result.errors.join(' '), /does not support cluster numbering/);
    assert.equal(a.db.settings.numbering_mode, 'site_code');
});

test('Cluster numbering: range mode requires a range for every linked server', async () => {
    const { a, b, request } = makeCluster();
    const result = await changeClusterNumbering(a, { numbering_mode: 'range', ranges: { 10: { start: '1000', end: '1999' } } }, { request });

    assert.equal(result.success, false);
    assert.match(result.errors.join(' '), /Branch.*has no extension range/);
    assert.equal(b.db.settings.numbering_mode, 'site_code');
});

test('Cluster join: the first link picks the mode and validates both servers', async () => {
    const local = makeNode({ site: '10', name: 'HQ', users: ['1001'] });
    const remote = makeNode({ site: '20', name: 'Branch', users: ['2001'], featureCodes: { 2555: 'custom' } });
    const base = { pool: local, localSettings: local.db.settings, localSiteCode: '10', remoteSiteCode: '20', remoteDb: remote, numberingMode: 'range' };

    await assert.rejects(
        planClusterJoin({ ...base, requestedLocalRange: { start: '1000', end: '1999' }, requestedRemoteRange: { start: '2000', end: '2999' } }),
        /Remote PBX: .*2555/,
        'a range swallowing a remote feature code is refused before linking'
    );
    await assert.rejects(
        planClusterJoin({ ...base, requestedLocalRange: { start: '1000', end: '1999' }, requestedRemoteRange: { start: '1500', end: '1599' } }),
        /overlaps/
    );
    const plan = await planClusterJoin({ ...base, requestedLocalRange: { start: '1000', end: '1999' }, requestedRemoteRange: { start: '3000', end: '3999' } });
    assert.equal(plan.mode, 'range');
    assert.ok(plan.clusterId);
    assert.match(plan.warnings.join(' '), /Remote PBX: .*2001/, 'remote extensions outside its range are reported');
});

test('Cluster join: a server joining a cluster must use its mode; clusters never merge', async () => {
    const local = makeNode({ site: '10', name: 'HQ', peers: [{ site_code: '30', node_name: 'Other' }] });
    Object.assign(local.db.settings, { numbering_mode: 'site_code', cluster_id: 'cluster-a' });
    const lone = makeNode({ site: '20', name: 'Branch' });
    const base = { pool: local, localSettings: local.db.settings, localSiteCode: '10', remoteSiteCode: '20' };

    await assert.rejects(
        planClusterJoin({ ...base, remoteDb: lone, numberingMode: 'range' }),
        /uses site-code numbering; a server joining it must use the same mode/
    );
    const joined = await planClusterJoin({ ...base, remoteDb: lone, numberingMode: 'site_code' });
    assert.equal(joined.clusterId, 'cluster-a', 'the new server joins the existing cluster');

    const clustered = makeNode({ site: '20', name: 'Branch', peers: [{ site_code: '40', node_name: 'Far' }] });
    Object.assign(clustered.db.settings, { cluster_id: 'cluster-b' });
    await assert.rejects(
        planClusterJoin({ ...base, remoteDb: clustered, numberingMode: 'site_code' }),
        /Merging clusters is not supported/
    );
});
