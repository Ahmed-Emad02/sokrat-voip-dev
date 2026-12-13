'use strict';

/**
 * Agent-status lock while a progressive dialer campaign is running.
 *
 * The pacer in server.js owns availability during a campaign: it reads each
 * agent's status row and hands out leads only to agents that are idle. An
 * agent who switches to break or meeting mid-campaign would silently stop
 * receiving leads, so the desktop app and the Chrome extension freeze status
 * changes during the campaign. Returning to `available` stays allowed so an
 * agent can always rejoin after a break.
 *
 * Only running progressive human campaigns lock status:
 *   - status = 'running'
 *   - mode = 'progressive' (NULL means progressive, matching the ENUM default)
 *   - agent_kind != 'ai' (NULL means human)
 * A campaign covers an agent when `assigned_agents` is empty (all agents, the
 * same rule the pacer applies) or lists the extension.
 */

const CAMPAIGNS_SQL = 'SELECT id, name, status, mode, agent_kind, assigned_agents '
    + 'FROM `asterisk`.`dialer_campaigns` ORDER BY id';

/**
 * Parse `dialer_campaigns.assigned_agents` exactly like the dialer pacer.
 * JSON array, else comma-separated string; values are trimmed strings.
 * An empty set means "all agents".
 */
function parseAssignedAgents(raw) {
    const assigned = new Set();
    if (raw == null) return assigned;

    if (Array.isArray(raw)) {
        addAssignments(assigned, raw);
        return assigned;
    }

    const text = String(raw).trim();
    if (!text) return assigned;

    try {
        const parsed = JSON.parse(text);
        // A non-array JSON value carries no assignment list, as in the pacer.
        if (Array.isArray(parsed)) addAssignments(assigned, parsed);
        return assigned;
    } catch (_) {
        // Not JSON: the campaign stores a comma-separated extension list.
    }

    addAssignments(assigned, text.split(','));
    return assigned;
}

function addAssignments(assigned, values) {
    for (const value of values) {
        const extension = String(value).trim();
        if (extension) assigned.add(extension);
    }
}

function isRunningProgressiveHuman(row) {
    if (!row) return false;
    if (String(row.status || '').trim().toLowerCase() !== 'running') return false;

    const mode = row.mode == null ? 'progressive' : String(row.mode).trim().toLowerCase();
    if (mode !== 'progressive') return false;

    const agentKind = row.agent_kind == null ? 'human' : String(row.agent_kind).trim().toLowerCase();
    return agentKind !== 'ai';
}

/**
 * First running progressive human campaign that covers the extension.
 * Returns { campaign_id, campaign_name } or null. Any lookup error yields
 * null: an unreadable campaign table must never block a status change.
 */
async function findCampaignLockForExtension(pool, extension) {
    const ext = String(extension == null ? '' : extension).trim();
    if (!ext || !pool || typeof pool.query !== 'function') return null;

    try {
        const [rows] = await pool.query(CAMPAIGNS_SQL);
        for (const row of Array.isArray(rows) ? rows : []) {
            if (!isRunningProgressiveHuman(row)) continue;
            const assigned = parseAssignedAgents(row.assigned_agents);
            if (assigned.size === 0 || assigned.has(ext)) {
                return { campaign_id: row.id, campaign_name: row.name };
            }
        }
    } catch (error) {
        console.warn('[dialer-campaign-lock] campaign lookup failed:', error.message);
        return null;
    }

    return null;
}

module.exports = { parseAssignedAgents, findCampaignLockForExtension };
