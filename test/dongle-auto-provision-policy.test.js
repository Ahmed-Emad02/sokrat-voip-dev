'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    readLifecyclePolicy,
    autonomousRecoveryAllowed,
    autoProvisionAllowed
} = require('../lib/dongle-lifecycle-policy');

function withPolicyFile(body, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-'));
    const file = path.join(dir, 'policy.json');
    try {
        if (body !== undefined) fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
        return fn(file);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('fresh and missing policy auto-provisions new modems without enabling restarts', () => {
    withPolicyFile(undefined, file => {
        const policy = readLifecyclePolicy(file);
        assert.equal(autoProvisionAllowed(policy), true);
        assert.equal(autonomousRecoveryAllowed(policy), false);
    });
});

test('the shipped manual policy file (no autoProvision key) auto-provisions but still refuses restarts', () => {
    withPolicyFile({ version: 1, mode: 'manual', autonomousRecovery: false, maxRecoveryAttempts: 3 }, file => {
        const policy = readLifecyclePolicy(file);
        assert.equal(autoProvisionAllowed(policy), true);
        assert.equal(autonomousRecoveryAllowed(policy), false);
    });
});

test('an explicit operator opt-out disables auto-provisioning', () => {
    withPolicyFile({ mode: 'manual', autonomousRecovery: false, autoProvision: false }, file => {
        assert.equal(autoProvisionAllowed(readLifecyclePolicy(file)), false);
    });
});

test('authority is typed: any value other than true disables auto-provisioning (fail closed)', () => {
    withPolicyFile({ mode: 'manual', autoProvision: 'false' }, file => {
        assert.equal(autoProvisionAllowed(readLifecyclePolicy(file)), false);
    });
    withPolicyFile({ mode: 'manual', autoProvision: 0 }, file => {
        assert.equal(autoProvisionAllowed(readLifecyclePolicy(file)), false);
    });
});

test('an invalid policy file falls back to the defaults', () => {
    withPolicyFile('{not json', file => {
        const policy = readLifecyclePolicy(file);
        assert.equal(policy.source, 'default-invalid-file');
        assert.equal(autoProvisionAllowed(policy), true);
    });
});
