'use strict';

/**
 * Extension-scoped agent status API for SIP, PJSIP and WebRTC extensions.
 *
 * The extension is always taken from the verified HMAC signature; the body may
 * contain only the requested status. This keeps one agent from changing
 * another agent's status by spoofing an extension number.
 */

const express = require('express');
const { requireExtensionSignature } = require('../lib/extension-auth');
const agentStatus = require('../lib/agent-status');
const { findCampaignLockForExtension } = require('../lib/dialer-campaign-lock');

const CAMPAIGN_LOCKED_ERROR = 'لا يمكن تغيير الحالة أثناء الحملة';

function errorResponse(res, error, fallback) {
    const status = Number(error && error.statusCode) || 500;
    if (status >= 500) console.error('[extension-agent-status]', error && error.stack || error);
    return res.status(status).json({
        success: false,
        error: (error && error.message) || fallback || 'Agent status request failed.',
        code: (error && error.code) || 'agent_status_error',
    });
}

module.exports = function createExtensionAgentStatusRouter(pool, options = {}) {
    const router = express.Router();
    router.use(requireExtensionSignature(pool));

    const findCampaignLock = typeof options.findCampaignLock === 'function'
        ? options.findCampaignLock
        : (extension) => findCampaignLockForExtension(pool, extension);

    // The campaign lock is advisory: a failed lookup must never block a
    // status change, so every error collapses to "not locked".
    async function campaignLockFor(extension) {
        try {
            return (await findCampaignLock(extension)) || null;
        } catch (error) {
            console.warn('[extension-agent-status] campaign lock lookup failed:', error.message);
            return null;
        }
    }

    router.get('/status', async (req, res) => {
        try {
            const result = await agentStatus.readAgentStatus(pool, req.sokratExtension, {
                getPresence: options.getPresence,
            });
            const campaignLock = await campaignLockFor(req.sokratExtension);
            res.set('Cache-Control', 'no-store');
            return res.json({ ...result, campaign_lock: campaignLock });
        } catch (error) {
            return errorResponse(res, error, 'Failed to read the agent status.');
        }
    });

    router.post('/status', async (req, res) => {
        try {
            const requestedStatus = req.body && req.body.status;
            const campaignLock = await campaignLockFor(req.sokratExtension);
            if (campaignLock
                && String(requestedStatus == null ? '' : requestedStatus).trim().toLowerCase() !== 'available') {
                return res.status(409).json({
                    success: false,
                    code: 'agent_status_campaign_locked',
                    error: CAMPAIGN_LOCKED_ERROR,
                    campaign_lock: campaignLock,
                });
            }

            const result = await agentStatus.setAgentStatus(
                pool,
                req.sokratExtension,
                requestedStatus,
                {
                    getPresence: options.getPresence,
                    execFileAsync: options.execFileAsync,
                },
            );

            if (typeof options.onStatusChanged === 'function') {
                try {
                    options.onStatusChanged({
                        extension: req.sokratExtension,
                        status: result.status,
                        display_name: result.display_name,
                        startTime: result.last_update,
                        expires_at: result.expires_at || null,
                        source: 'extension',
                        warnings: result.warnings,
                    });
                } catch (_) {}
            }

            return res.json({ ...result, campaign_lock: campaignLock });
        } catch (error) {
            return errorResponse(res, error, 'Failed to update the agent status.');
        }
    });

    return router;
};
