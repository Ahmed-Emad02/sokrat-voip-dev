'use strict';

/**
 * Federation clusters: every server linked together shares one extension
 * numbering mode (site-code prefixes or per-server extension ranges).
 *
 * The mode, cluster id, and each member's range form the cluster numbering
 * state. A change is validated on every reachable member first (dry run) and
 * only then applied everywhere, so a cluster never ends up half switched.
 * Members forward the state to their own peers, tracking visited sites, so
 * chains and meshes converge too.
 */

const crypto = require('crypto');
const { federationPost } = require('./federation-client');
const { syncFederationAsteriskConfig } = require('./federation-engine');
const {
    normalizeNumberingMode,
    parseExtensionRange,
    rangeFromRow,
    formatRange,
    loadNumberingInventory,
    validateExtensionRange,
    refreshRemoteDialAliases
} = require('./federation-numbering');

const CLUSTER_NUMBERING_PATH = '/api/federation/v1/cluster/numbering';

async function readSettings(pool) {
    const [rows] = await pool.query('SELECT * FROM `asterisk`.`sokrat_federation_settings` WHERE id = 1');
    return (rows && rows[0]) || { local_site_code: '10', local_node_name: 'Main PBX' };
}

async function readPeers(pool) {
    const [rows] = await pool.query('SELECT * FROM `asterisk`.`sokrat_federation_peers` ORDER BY site_code ASC');
    return rows || [];
}

function rangeToState(range) {
    return range ? { start: range.start, end: range.end } : null;
}

/**
 * Cluster numbering state as stored on this server.
 */
async function readLocalClusterState(pool) {
    const settings = await readSettings(pool);
    const peers = await readPeers(pool);
    const localSite = String(settings.local_site_code || '10').trim();
    const ranges = {
        [localSite]: rangeToState(rangeFromRow(settings.local_ext_range_start, settings.local_ext_range_end))
    };
    for (const peer of peers) {
        ranges[String(peer.site_code).trim()] = rangeToState(rangeFromRow(peer.ext_range_start, peer.ext_range_end));
    }
    return {
        cluster_id: settings.cluster_id || null,
        numbering_mode: normalizeNumberingMode(settings.numbering_mode),
        version: Number(settings.cluster_version) || 0,
        ranges
    };
}

function parseStateRange(value) {
    if (!value) return { range: null };
    return parseExtensionRange(value.start, value.end);
}

/**
 * Validate a cluster state against this server's dialplan.
 * Errors block the change; warnings are reported.
 */
async function validateClusterStateLocally(pool, state, inventory = null) {
    const settings = await readSettings(pool);
    const peers = await readPeers(pool);
    const localSite = String(settings.local_site_code || '10').trim();
    const nodeLabel = settings.local_node_name || `Site ${localSite}`;
    const errors = [];
    const warnings = [];
    const mode = normalizeNumberingMode(state.numbering_mode);

    const parsed = {};
    for (const [site, value] of Object.entries(state.ranges || {})) {
        const result = parseStateRange(value);
        if (result.error) errors.push(`Site ${site}: ${result.error}`);
        else parsed[site] = result.range;
    }

    if (mode === 'range') {
        if (!parsed[localSite]) errors.push(`${nodeLabel} (site ${localSite}) has no extension range.`);
        for (const peer of peers) {
            const site = String(peer.site_code).trim();
            if (Number(peer.allow_internal_dialing) !== 0 && !parsed[site]) {
                errors.push(`Peer "${peer.node_name || 'Site ' + site}" (site ${site}) has no extension range.`);
            }
        }
    }

    const inv = inventory || await loadNumberingInventory(pool);
    const linked = new Map(peers.map(p => [String(p.site_code).trim(), p]));
    const labelFor = (site) => {
        if (site === localSite) return nodeLabel;
        const peer = linked.get(site);
        return peer ? `peer "${peer.node_name || 'Site ' + site}"` : `site ${site}`;
    };
    const sites = Object.keys(parsed).filter(site => parsed[site]);
    for (const site of sites) {
        const isLocal = site === localSite;
        // Overlaps are checked once per pair (against later sites only).
        const claims = sites
            .filter(other => other > site)
            .map(other => ({ label: labelFor(other), range: parsed[other] }));
        // Only this server's own range and directly linked peers are routed
        // here; members further away only need a unique block.
        const routedHere = isLocal || linked.has(site);
        const context = routedHere ? { ...inv, claims, isLocal } : { claims };
        const result = validateExtensionRange(parsed[site], context);
        for (const err of result.errors) errors.push(`${nodeLabel}: ${err}`);
        for (const warn of result.warnings) warnings.push(`${nodeLabel}: ${warn}`);
    }
    return { errors, warnings };
}

/**
 * Write a validated cluster state to this server and regenerate its dialplan.
 */
async function applyClusterStateLocally(pool, state, { decryptFn } = {}) {
    const settings = await readSettings(pool);
    const localSite = String(settings.local_site_code || '10').trim();
    const mode = normalizeNumberingMode(state.numbering_mode);
    const ranges = state.ranges || {};

    if (Object.prototype.hasOwnProperty.call(ranges, localSite)) {
        const own = parseStateRange(ranges[localSite]).range;
        await pool.query(
            'UPDATE `asterisk`.`sokrat_federation_settings` SET numbering_mode = ?, cluster_id = ?, cluster_version = ?, local_ext_range_start = ?, local_ext_range_end = ? WHERE id = 1',
            [mode, state.cluster_id || null, Number(state.version) || 0, own ? own.start : null, own ? own.end : null]
        );
    } else {
        await pool.query(
            'UPDATE `asterisk`.`sokrat_federation_settings` SET numbering_mode = ?, cluster_id = ?, cluster_version = ? WHERE id = 1',
            [mode, state.cluster_id || null, Number(state.version) || 0]
        );
    }
    const peers = await readPeers(pool);
    for (const peer of peers) {
        const site = String(peer.site_code).trim();
        if (!Object.prototype.hasOwnProperty.call(ranges, site)) continue;
        const range = parseStateRange(ranges[site]).range;
        await pool.query(
            'UPDATE `asterisk`.`sokrat_federation_peers` SET ext_range_start = ?, ext_range_end = ? WHERE id = ?',
            [range ? range.start : null, range ? range.end : null, peer.id]
        );
    }
    await refreshRemoteDialAliases(pool);
    await syncFederationAsteriskConfig(pool, decryptFn);
}

/**
 * Validate (dry run) or apply a cluster state on this server and forward it
 * to every peer not visited yet.
 */
async function runClusterNumbering(pool, incoming, { dryRun = true, visited = [], decryptFn, request = federationPost } = {}) {
    const settings = await readSettings(pool);
    const localSite = String(settings.local_site_code || '10').trim();
    const nodeLabel = settings.local_node_name || `Site ${localSite}`;
    const seen = new Set((visited || []).map(String));
    seen.add(localSite);

    // Ranges this server knows but the sender does not (peers further away)
    // stay as stored; everything the sender sent wins.
    const stored = await readLocalClusterState(pool);
    const state = {
        cluster_id: incoming.cluster_id || stored.cluster_id || null,
        numbering_mode: normalizeNumberingMode(incoming.numbering_mode),
        version: Number(incoming.version) || Date.now(),
        ranges: { ...stored.ranges, ...(incoming.ranges || {}) }
    };

    const errors = [];
    const warnings = [];
    const applied = [];

    if (!dryRun && stored.version > state.version) {
        warnings.push(`${nodeLabel}: ignored an older cluster numbering update.`);
        return { success: true, errors, warnings, visited: Array.from(seen), applied };
    }

    const local = await validateClusterStateLocally(pool, state);
    errors.push(...local.errors);
    warnings.push(...local.warnings);

    if (!dryRun && local.errors.length === 0) {
        await applyClusterStateLocally(pool, state, { decryptFn });
        applied.push(localSite);
    }

    const peers = await readPeers(pool);
    for (const peer of peers) {
        const site = String(peer.site_code).trim();
        if (seen.has(site)) continue;
        seen.add(site);
        const peerLabel = `peer "${peer.node_name || 'Site ' + site}"`;
        try {
            const res = await request(peer, CLUSTER_NUMBERING_PATH, {
                state, dry_run: dryRun, visited: Array.from(seen)
            }, { localSiteCode: localSite, decryptFn, timeout: 20000 });
            for (const v of (res && res.visited) || []) seen.add(String(v));
            errors.push(...((res && res.errors) || []));
            warnings.push(...((res && res.warnings) || []));
            applied.push(...((res && res.applied) || []));
            if (res && res.success === false && !(res.errors || []).length) {
                errors.push(`${peerLabel}: ${res.error || 'rejected the cluster numbering change'}`);
            }
        } catch (err) {
            const message = err.status === 404
                ? `${peerLabel} does not support cluster numbering yet; update its Sokrat version first.`
                : `${peerLabel} is unreachable: ${err.message}`;
            if (dryRun) errors.push(message);
            else warnings.push(`${message} It keeps its previous numbering until the change is re-applied.`);
        }
    }

    return { success: errors.length === 0, errors, warnings, visited: Array.from(seen), applied };
}

/**
 * Change this cluster's numbering. Validates on every member, then applies.
 *
 * @param {object} changes { numbering_mode?, ranges?: { [site]: {start,end}|null } }
 */
async function changeClusterNumbering(pool, changes, { decryptFn, request } = {}) {
    const current = await readLocalClusterState(pool);
    // Only linked servers form a cluster; a standalone PBX keeps no cluster id.
    const hasPeers = Object.keys(current.ranges).length > 1;
    const state = {
        cluster_id: current.cluster_id || (hasPeers ? crypto.randomUUID() : null),
        numbering_mode: normalizeNumberingMode(changes.numbering_mode !== undefined ? changes.numbering_mode : current.numbering_mode),
        version: Date.now(),
        ranges: { ...current.ranges, ...(changes.ranges || {}) }
    };
    const preflight = await runClusterNumbering(pool, state, { dryRun: true, decryptFn, request });
    if (!preflight.success) {
        return { success: false, stage: 'validation', errors: preflight.errors, warnings: preflight.warnings };
    }
    const commit = await runClusterNumbering(pool, state, { dryRun: false, decryptFn, request });
    return {
        success: commit.success,
        stage: 'apply',
        errors: commit.errors,
        warnings: [...new Set([...preflight.warnings, ...commit.warnings])],
        applied: commit.applied,
        state
    };
}

/**
 * Validate one range against this server's reserved numbers, local
 * destinations, and every other stored range. `ownerPeerId` null = this PBX.
 */
async function checkRangeClaims(pool, range, ownerPeerId) {
    if (!range) return { errors: [], warnings: [] };
    const settings = await readSettings(pool);
    const peers = await readPeers(pool);
    const claims = [];
    if (ownerPeerId !== null) {
        const localRange = rangeFromRow(settings.local_ext_range_start, settings.local_ext_range_end);
        if (localRange) claims.push({ label: 'this PBX', range: localRange });
    }
    for (const peer of peers) {
        if (ownerPeerId !== null && Number(peer.id) === Number(ownerPeerId)) continue;
        const peerRange = rangeFromRow(peer.ext_range_start, peer.ext_range_end);
        if (peerRange) claims.push({ label: `peer "${peer.node_name || 'Site ' + peer.site_code}"`, range: peerRange });
    }
    const inventory = await loadNumberingInventory(pool);
    return validateExtensionRange(range, { ...inventory, claims, isLocal: ownerPeerId === null });
}

module.exports = {
    CLUSTER_NUMBERING_PATH,
    readLocalClusterState,
    validateClusterStateLocally,
    applyClusterStateLocally,
    runClusterNumbering,
    changeClusterNumbering,
    checkRangeClaims,
    formatRange
};
