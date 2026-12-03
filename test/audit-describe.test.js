const test = require('node:test');
const assert = require('node:assert/strict');
const { describeAuditEntry } = require('../lib/audit-describe');

test('a ring group edit reads as a sentence with the changed field', () => {
    const s = describeAuditEntry({
        actor: 'root', method: 'PUT', route: '/api/config/ringgroups/:grpnum', target: { grpnum: '7000' },
        outcome: 'success', changes: { description: 'audit-test', before: { description: 'test' }, after: { description: 'audit-test' } }
    });
    assert.equal(s.actor, 'root');
    assert.equal(s.verb, 'updated');
    assert.equal(s.subject, 'Ring group 7000');
    assert.equal(s.outcome.label, 'Done');
    assert.deepEqual(s.diff, [{ label: 'Description', before: 'test', after: 'audit-test' }]);
});

test('create, delete, actions, sign-out and Arabic', () => {
    assert.equal(describeAuditEntry({ method: 'POST', route: '/api/config/ringgroups', outcome: 'success' }).verb, 'added');
    const del = describeAuditEntry({ method: 'DELETE', route: '/api/config/queues/:id', target: { id: '800' }, outcome: 'failed',
        changes: { before: { name: 'Sales' }, after: null } });
    assert.equal(del.verb, 'deleted');
    assert.equal(del.subject, 'Queue 800');
    assert.equal(del.outcome.label, 'Failed');
    assert.equal(del.removed, true);
    const act = describeAuditEntry({ method: 'POST', route: '/api/gsm-dongles/:id/restart', target: { id: 'dongle1' }, outcome: 'success' });
    assert.equal(act.verb, 'ran');
    assert.equal(act.subject, '“restart” on GSM dongle dongle1');
    const out = describeAuditEntry({ method: 'GET', route: '/logout', outcome: 'success', actor: 'sara' });
    assert.equal(out.verb, 'signed out');
    assert.equal(out.subject, '');
    const ar = describeAuditEntry({ method: 'PUT', route: '/api/config/ringgroups/:grpnum', target: { grpnum: '600' }, outcome: 'partial' }, 'ar');
    assert.equal(ar.verb, 'عدّل');
    assert.equal(ar.subject, 'مجموعة الاتصال 600');
    assert.equal(ar.outcome.label, 'حُفظ ولم يُطبّق');
});

test('without a snapshot the submitted fields are listed, redactions kept', () => {
    const s = describeAuditEntry({ method: 'POST', route: '/api/admin/users', outcome: 'success',
        changes: { username: 'sara', password: '[redacted]', group: 'support' } });
    assert.deepEqual(s.diff, []);
    assert.deepEqual(s.submitted, [
        { label: 'Username', value: 'sara' },
        { label: 'Password', value: '[redacted]' },
        { label: 'Group', value: 'support' }
    ]);
});
