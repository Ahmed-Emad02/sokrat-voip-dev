'use strict';

const { describeAuditEntry } = require('./audit-describe');

// Federation trust and API scopes can authorize operational control, but not
// inspection of the local dashboard's action history.
function canViewUserActionAudit(req) {
    return !req.isApiKeyAuthenticated && !req.isFederationAuthenticated && !req.isEmbedAuthenticated &&
        req.session?.isRoot === true && req.session.userId === -1 && req.session.username === 'root';
}

function createUserActionAuditPage({ list, onError }) {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.set('Referrer-Policy', 'no-referrer');
        if (!canViewUserActionAudit(req)) return res.status(403).render('403');

        const filters = {};
        for (const [key, max] of Object.entries({ before: 20, limit: 3, actor: 100, method: 6, resource: 160, from: 32, to: 32 })) {
            const value = req.query[key];
            if (typeof value === 'string') filters[key] = value.trim().slice(0, max);
        }
        try {
            const result = await list(filters);
            const lang = res.locals && res.locals.currentLang === 'ar' ? 'ar' : 'en';
            const entries = (result.entries || []).map((entry) => ({ ...entry, summary: describeAuditEntry(entry, lang) }));
            return res.render('audit-log', { ...result, entries, filters, error: false });
        } catch (err) {
            onError(err);
            return res.status(503).render('audit-log', { entries: [], nextCursor: null, filters, error: true });
        }
    };
}

module.exports = { canViewUserActionAudit, createUserActionAuditPage };
