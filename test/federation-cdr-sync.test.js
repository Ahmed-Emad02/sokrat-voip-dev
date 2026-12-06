'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Stub the signed transport before loading the aggregator: it destructures
// federationGet at require time.
const clientPath = require.resolve('../lib/federation-client');
const requests = [];
let feed = () => ({ rows: [] });
require.cache[clientPath] = {
    id: clientPath,
    filename: clientPath,
    loaded: true,
    exports: {
        federationGet: async (peer, path) => {
            requests.push(path);
            return feed(path);
        },
        federationPost: async () => ({})
    }
};

const { syncPeerCdr, toMysqlDateTime } = require('../lib/federation-aggregator');

/** Minimal pool: sync-state bookkeeping plus captured CDR inserts. */
function makePool() {
    const syncState = new Map();
    const cdrRows = [];
    return {
        syncState,
        cdrRows,
        async query(sql, params = []) {
            if (/INSERT INTO `asterisk`\.`sokrat_federation_sync_state`/.test(sql)) {
                const [peerId, resource, status, , , cursor, rows, error] = params;
                const key = `${peerId}:${resource}`;
                const prev = syncState.get(key) || {};
                syncState.set(key, {
                    peer_id: peerId,
                    resource,
                    status,
                    // The production upsert keeps the previous cursor when the
                    // new one is NULL (COALESCE(VALUES(cursor), cursor)).
                    cursor_value: cursor != null ? cursor : (prev.cursor_value ?? null),
                    rows_synced: rows,
                    last_error: error ?? null
                });
                return [{ affectedRows: 1 }];
            }
            if (/SELECT cursor_value FROM `asterisk`\.`sokrat_federation_sync_state`/.test(sql)) {
                const row = syncState.get(`${params[0]}:${params[1]}`);
                return [row ? [{ cursor_value: row.cursor_value }] : []];
            }
            if (/DELETE FROM `asterisk`\.`sokrat_federation_sync_state`/.test(sql)) {
                syncState.delete(`${params[0]}:${params[1]}`);
                return [{ affectedRows: 1 }];
            }
            if (/INSERT INTO `asteriskcdrdb`\.`sokrat_federation_remote_cdr`/.test(sql)) {
                cdrRows.push({ uniqueid: params[1], calldate: params[4] });
                return [{ affectedRows: 1 }];
            }
            throw new Error(`Unexpected query: ${sql.trim().slice(0, 100)}`);
        }
    };
}

const peer = { id: 7, site_code: '20', api_base_url: 'https://pbx.example', api_key_enc: 'enc' };

function windowOf(path) {
    const url = new URL(`http://federation.test${path}`);
    return {
        since: new Date(url.searchParams.get('since')),
        until: url.searchParams.has('until') ? new Date(url.searchParams.get('until')) : null
    };
}

test('Federation CDR: a never-synced peer is mirrored from the recent window first', async () => {
    requests.length = 0;
    feed = () => ({ rows: [] });
    const pool = makePool();
    const started = Date.now();

    await syncPeerCdr(pool, peer, { recentOnly: true });

    assert.equal(requests.length, 1, 'recentOnly must not start the older backfill');
    const { since, until } = windowOf(requests[0]);
    assert.ok(until, 'the recent window must be bounded so it stays small');
    assert.ok(Math.abs(until.getTime() - started) < 5000, 'recent window must end at now');
    const spanHours = (until - since) / 3600000;
    assert.ok(spanHours >= 47 && spanHours <= 49, `recent window was ${spanHours}h, expected ~48h`);

    // The cursor is set even without rows, or every cycle would re-request the
    // same empty recent window.
    const cursor = pool.syncState.get('7:cdr');
    assert.ok(cursor && cursor.cursor_value, 'cdr cursor must be created on the first sync');
    // The older part of the backfill window is queued for the next cycles.
    const frontier = pool.syncState.get('7:cdr_backfill');
    assert.ok(frontier, 'backfill frontier must be created on the first sync');
    const backfillStart = new Date(frontier.cursor_value);
    assert.ok(started - backfillStart.getTime() > 29 * 24 * 3600000);
});

test('Federation CDR: rows advance the cursor and later runs are incremental', async () => {
    requests.length = 0;
    const calldate = toMysqlDateTime(new Date(Date.now() - 60000));
    feed = () => ({ rows: [{ uniqueid: 'u1', calldate }], has_more: false });
    const pool = makePool();

    await syncPeerCdr(pool, peer, { recentOnly: true });
    assert.equal(pool.cdrRows.length, 1);
    assert.equal(pool.syncState.get('7:cdr').cursor_value, calldate);

    feed = () => ({ rows: [] });
    await syncPeerCdr(pool, peer, { recentOnly: true });

    const { since, until } = windowOf(requests[1]);
    assert.equal(until, null, 'incremental runs read up to now, not a fixed window');
    // 15 minute overlap so late-written rows are not lost.
    assert.ok(Math.abs(new Date(calldate) - since - 15 * 60000) < 2000);
});

test('Federation CDR: the backfill frontier advances and is dropped when it meets the recent window', async () => {
    requests.length = 0;
    feed = () => ({ rows: [] });
    const pool = makePool();

    await syncPeerCdr(pool, peer, { recentOnly: true });
    const cursor = pool.syncState.get('7:cdr').cursor_value;
    const frontierBefore = pool.syncState.get('7:cdr_backfill').cursor_value;
    requests.length = 0;

    const oldCalldate = toMysqlDateTime(new Date(Date.now() - 20 * 24 * 3600000));
    feed = (path) => (path.includes('until=')
        ? { rows: [{ uniqueid: 'old1', calldate: oldCalldate }], has_more: false }
        : { rows: [] });

    await syncPeerCdr(pool, peer);

    const backfillRequest = requests.find(path => path.includes('until='));
    assert.ok(backfillRequest, 'older history must be requested as a bounded window');
    const backfillWindow = windowOf(backfillRequest);
    assert.equal(toMysqlDateTime(backfillWindow.since), frontierBefore);
    assert.equal(toMysqlDateTime(backfillWindow.until), cursor);
    assert.equal(pool.cdrRows.length, 1, 'the older row must be mirrored');
    assert.equal(pool.syncState.has('7:cdr_backfill'), false, 'a consumed backfill must not be retried');
});

test('Federation hub: syncPeerCdrNow mirrors a peer outside the poll cadence', async () => {
    const FederationHub = require('../lib/federation-hub');
    const pool = makePool();
    const hub = new FederationHub({ pool, decryptFn: () => 'key' });
    hub.localSettings = { local_site_code: '10', node_name: 'Main PBX', panel_role: 'central' };
    hub.peersMap.set(7, peer);

    requests.length = 0;
    const calldate = toMysqlDateTime(new Date(Date.now() - 30000));
    feed = () => ({ rows: [{ uniqueid: 'hub1', calldate }], has_more: false });

    const synced = await hub.syncPeerCdrNow(7, { recentOnly: true });

    assert.equal(synced.success, true);
    assert.equal(synced.rows, 1);
    assert.equal(requests.length, 1, 'the recent window is fetched immediately');
    assert.ok(hub.lastCdrSync.has(7), 'the poll must not repeat the same window right after');

    assert.equal((await hub.syncPeerCdrNow(99)).success, false, 'an unknown peer must not throw');
});

test('Federation hub: removing a peer drops its cached sync state', async () => {
    const FederationHub = require('../lib/federation-hub');
    let peerRows = [
        { id: 7, site_code: '20' },
        { id: 8, site_code: '30' }
    ];
    const pool = {
        async query(sql) {
            if (/sokrat_federation_settings/.test(sql)) {
                return [[{ local_site_code: '10', node_name: 'Main PBX', panel_role: 'central' }]];
            }
            if (/sokrat_federation_peers/.test(sql)) return [peerRows];
            return [[]];
        }
    };
    const hub = new FederationHub({ pool, decryptFn: () => 'key' });
    hub.isRunning = true; // keep startPolling from arming a real timer
    hub.lastCdrSync.set(7, Date.now());
    hub.lastCdrSync.set(8, Date.now());
    hub.lastInventorySync.set(7, Date.now());
    hub.lastInventorySync.set(8, Date.now());
    hub.peerLive.set(8, { extensions: [] });

    peerRows = [peerRows[0]];
    await hub.reloadSettingsAndPeers();

    assert.equal(hub.lastCdrSync.has(7), true, 'the remaining peer keeps its sync cadence');
    assert.equal(hub.lastCdrSync.has(8), false, 'a removed peer must not keep a CDR cursor slot');
    assert.equal(hub.lastInventorySync.has(8), false);
    assert.equal(hub.peerLive.has(8), false, 'removed peer live state must not linger');
});

test('Federation bootstrap: the first connected PBX turns the panel into the hub and mirrors its CDR', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const start = src.indexOf("app.post('/api/config/federation/bootstrap'");
    assert.ok(start !== -1, 'bootstrap route must exist');
    const next = src.indexOf('\napp.', start + 10);
    const body = src.slice(start, next === -1 ? undefined : next);
    assert.match(body, /SET panel_role = 'central'/, 'connecting the first PBX must enable aggregation');
    assert.match(body, /syncPeerCdrNow\(result\.peerId/, 'the new peer CDR must be mirrored before the response');
});
