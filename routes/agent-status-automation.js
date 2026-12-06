'use strict';

const express = require('express');
const { parseRule } = require('../lib/agent-status-automation-rules');

module.exports = function createAgentStatusAutomationRouter({ rules, canManage, onError }) {
    const router = express.Router();
    router.use((req, res, next) => {
        if (!canManage(req)) {
            return res.status(403).json({ success: false, error: 'PBX administrator access required' });
        }
        res.set('Cache-Control', 'no-store');
        next();
    });

    function handle(handler) {
        return async (req, res) => {
            try {
                return await handler(req, res);
            } catch (error) {
                onError(error);
                return res.status(500).json({ success: false, error: 'Unable to manage agent status automation' });
            }
        };
    }

    router.get('/', handle(async (_req, res) => {
        res.json({ success: true, rules: await rules.list() });
    }));
    router.put('/', handle(async (req, res) => {
        const rule = parseRule(req.body);
        if (!rule) return res.status(400).json({ success: false, error: 'Invalid rule. Duration must be 1–3600 seconds.' });
        const error = await rules.save(rule);
        if (error) return res.status(400).json({ success: false, error });
        res.json({ success: true });
    }));
    router.delete('/:id', handle(async (req, res) => {
        const id = Number(req.params.id);
        if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) || id < 1) {
            return res.status(400).json({ success: false, error: 'Invalid rule ID' });
        }
        if (!await rules.remove(id)) return res.status(404).json({ success: false, error: 'Rule not found' });
        res.json({ success: true });
    }));
    return router;
};
