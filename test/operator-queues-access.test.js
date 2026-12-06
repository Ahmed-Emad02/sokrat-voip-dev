'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOperatorQueuesAccess } = require('../lib/operator-queues-access');

const canView = createOperatorQueuesAccess({
    isSuperAdmin: req => req.session.isRoot === true,
    getTenantId: req => req.session.tenantId,
    getUserScopedExtensions: req => req.session.allowedExtensions?.length ? req.session.allowedExtensions : null
});

const operator = { userId: 2, userPermissions: ['operator'] };

test('the local queue view follows Live Panel permission for unrestricted dashboard users', () => {
    for (const session of [operator, { userId: 3, userPermissions: ['operator-listen'] }, { userId: -1, isRoot: true }]) {
        assert.equal(canView({ session }), true);
    }
    assert.equal(canView({ session: { userId: 4, userPermissions: ['cdr'] } }), false);
    assert.equal(canView({}), false);
});

test('queue callers cannot leak through scoped or non-dashboard access', () => {
    assert.equal(canView({ session: { ...operator, allowedExtensions: ['101'] } }), false);
    assert.equal(canView({ session: { ...operator, tenantId: 7 } }), false);
    for (const flag of ['isApiKeyAuthenticated', 'isFederationAuthenticated', 'isEmbedAuthenticated']) {
        assert.equal(canView({ session: { userId: -1, isRoot: true }, [flag]: true }), false);
    }
});
