'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUserActionAuditPage } = require('../lib/user-action-audit-page');

const root = { userId: -1, username: 'root', isRoot: true };

function response() {
    return {
        headers: {}, statusCode: 200,
        set(name, value) { this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        render(view, data) { this.view = view; this.data = data; return this; }
    };
}

test('audit history never queries storage for non-root dashboard or external principals', async () => {
    const page = createUserActionAuditPage({ list() { assert.fail('must not read audit data'); }, onError: assert.fail });
    for (const req of [
        {},
        { session: { userId: 1, username: 'admin', userGroup: 'super admins' } },
        { session: { userId: 1, username: 'root' } },
        { session: root, isFederationAuthenticated: true },
        { session: root, isApiKeyAuthenticated: true },
        { session: root, isEmbedAuthenticated: true }
    ]) {
        const res = response();
        await page({ ...req, query: {} }, res);
        assert.equal(res.statusCode, 403);
        assert.equal(res.view, '403');
        assert.equal(res.headers['Cache-Control'], 'no-store');
    }
});

test('local root gets the filtered page and a cursor without caching', async () => {
    const entries = [{ id: '2' }];
    const page = createUserActionAuditPage({
        async list(filters) {
            assert.deepEqual(filters, { before: '3', actor: 'alice' });
            return { entries, nextCursor: '2' };
        },
        onError: assert.fail
    });
    const res = response();
    await page({ session: root, query: { before: '3', actor: ' alice ', method: ['POST', 'DELETE'] } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.view, 'audit-log');
    const { entries: rendered, ...rest } = res.data;
    assert.deepEqual(rest, { nextCursor: '2', filters: { before: '3', actor: 'alice' }, error: false });
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].id, '2');
    assert.equal(typeof rendered[0].summary.verb, 'string', 'each entry carries a plain-language summary');
});

test('audit storage failures render a generic unavailable state', async () => {
    const failure = new Error('sensitive database diagnostics');
    const page = createUserActionAuditPage({ async list() { throw failure; }, onError: err => assert.equal(err, failure) });
    const res = response();
    await page({ session: root, query: {} }, res);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.data, { entries: [], nextCursor: null, filters: {}, error: true });
});
