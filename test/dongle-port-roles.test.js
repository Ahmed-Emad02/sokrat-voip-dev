'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveInterfaceRoles } = require('../lib/dongle-port-roles');

function interfaces(numbers) {
    return new Map(numbers.map(number => [number, `/stable/if${number}`]));
}

test('keeps a known working pair even when the topology map suggests another pair', () => {
    const result = resolveInterfaceRoles({
        byInterface: interfaces([0, 2, 3]),
        roleEntry: { variants: [{ interfaces: [0, 2, 3], audio: 2, data: 3 }] },
        observed: { audioPort: '/stable/if0', dataPort: '/stable/if3' },
        preserveObserved: true
    });
    assert.deepEqual(result, { audioPort: '/stable/if0', dataPort: '/stable/if3', source: 'existing-working' });
});

test('uses a role only when its complete interface topology matches', () => {
    const result = resolveInterfaceRoles({
        byInterface: interfaces([0, 2, 3]),
        roleEntry: { variants: [
            { interfaces: [0, 1, 2], audio: 2, data: 1 },
            { interfaces: [0, 2, 3], audio: 2, data: 3 }
        ] }
    });
    assert.equal(result.audioPort, '/stable/if2');
    assert.equal(result.dataPort, '/stable/if3');
    assert.equal(result.source, 'topology');
});


test('uses the old-server middle/last convention for each known topology', () => {
    const classic = resolveInterfaceRoles({
        byInterface: interfaces([0, 1, 2]),
        roleEntry: { variants: [{ interfaces: [0, 1, 2], audio: 1, data: 2 }] }
    });
    assert.equal(classic.audioPort, '/stable/if1');
    assert.equal(classic.dataPort, '/stable/if2');

    const sparse = resolveInterfaceRoles({
        byInterface: interfaces([0, 2, 3]),
        roleEntry: { variants: [{ interfaces: [0, 2, 3], audio: 2, data: 3 }] }
    });
    assert.equal(sparse.audioPort, '/stable/if2');
    assert.equal(sparse.dataPort, '/stable/if3');
});

test('does not use a product role without a matching topology', () => {
    const result = resolveInterfaceRoles({
        byInterface: interfaces([0, 2, 3]),
        roleEntry: { audio: 2, data: 1 }
    });
    assert.equal(result.source, 'unresolved');
    assert.equal(result.audioPort, null);
});

test('uses the conservative standard only for an exact 0/1/2 topology', () => {
    const standard = resolveInterfaceRoles({ byInterface: interfaces([0, 1, 2]) });
    assert.deepEqual(standard, {
        audioPort: '/stable/if1', dataPort: '/stable/if2',
        audioInterface: 1, dataInterface: 2, source: 'default:0/1/2'
    });
    const nonStandard = resolveInterfaceRoles({ byInterface: interfaces([0, 1, 2, 3]) });
    assert.equal(nonStandard.source, 'unresolved');
});

const { candidateRoles } = require('../lib/dongle-port-roles');

test('probe interface map selects the port that never answers AT as audio', () => {
    const roles = { '12d1:1506': { variants: [{ interfaces: [0, 2, 3], audio: 2, data: 3 }] } };
    const resolved = candidateRoles({
        product: '12d1:1506',
        byInterface: { 0: '/dev/serial/a', 2: '/dev/serial/b', 3: '/dev/serial/c' }
    }, roles);
    assert.deepEqual(resolved, { audioPort: '/dev/serial/b', dataPort: '/dev/serial/c', source: 'topology' });
});

test('a probe without an interface map never produces a role pair', () => {
    const roles = { '12d1:1506': { variants: [{ interfaces: [0, 2, 3], audio: 2, data: 3 }] } };
    assert.equal(candidateRoles({ product: '12d1:1506' }, roles), null);
    assert.equal(candidateRoles({ product: '12d1:1506', byInterface: {} }, roles), null);
});

test('an unknown topology is unresolved instead of guessed', () => {
    const roles = { '12d1:1506': { variants: [{ interfaces: [0, 1, 2], audio: 1, data: 2 }] } };
    assert.equal(candidateRoles({
        product: '12d1:1506',
        byInterface: { 0: '/dev/serial/a', 2: '/dev/serial/b', 3: '/dev/serial/c' }
    }, roles), null);
});

test('12d1:1465 composite sticks resolve voice=3, data=4 from the shipped table', () => {
    const { DEFAULT_PORT_ROLES, candidateRoles } = require('../lib/dongle-port-roles');
    const roles = candidateRoles({
        product: '12d1:1465',
        byInterface: { 0: '/dev/serial/by-path/x:1.0-port0', 3: '/dev/serial/by-path/x:1.3-port0', 4: '/dev/serial/by-path/x:1.4-port0' }
    }, DEFAULT_PORT_ROLES);
    assert.ok(roles, 'product must resolve');

    // The documented fallback applies only to classic 0/1/2; any other layout
    // must stay unresolved rather than be guessed.
    const classic = candidateRoles({
        product: '12d1:1465',
        byInterface: { 0: '/dev/serial/by-path/y:1.0-port0', 1: '/dev/serial/by-path/y:1.1-port0', 2: '/dev/serial/by-path/y:1.2-port0' }
    }, DEFAULT_PORT_ROLES);
    assert.equal(classic.source, 'default:0/1/2');
    assert.equal(candidateRoles({
        product: '12d1:1465',
        byInterface: { 0: '/dev/serial/by-path/z:1.0-port0', 3: '/dev/serial/by-path/z:1.3-port0', 5: '/dev/serial/by-path/z:1.5-port0' }
    }, DEFAULT_PORT_ROLES), null);
});
