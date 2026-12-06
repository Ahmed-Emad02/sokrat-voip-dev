'use strict';

function createOperatorQueuesAccess({ isSuperAdmin, getTenantId, getUserScopedExtensions }) {
    return req => {
        // A caller waiting for an agent is not assigned to any extension yet.
        if (!req.session?.userId || req.isApiKeyAuthenticated || req.isFederationAuthenticated ||
            req.isEmbedAuthenticated || getTenantId(req) || getUserScopedExtensions(req)) return false;
        return isSuperAdmin(req) || (req.session.userPermissions || []).some(p => p === 'operator' || p.startsWith('operator-'));
    };
}

module.exports = { createOperatorQueuesAccess };
