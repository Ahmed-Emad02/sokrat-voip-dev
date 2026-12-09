const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./fixtures/view-source').fs;
const path = require('path');
const ejs = require('./fixtures/view-source').ejs;

const operatorEjsPath = path.join(__dirname, '../views/operator.ejs');

test('server-side peer IP normalization strips ports and protocols cleanly', () => {
    function sanitizePeerIp(ip) {
        const cleanIp = String(ip || '').trim().replace(/^sip:/i, '').split(':')[0].replace(/[^0-9.]/g, '');
        return /^\d+\.\d+\.\d+\.\d+$/.test(cleanIp) ? cleanIp : null;
    }

    assert.equal(sanitizePeerIp('192.168.1.105:5060'), '192.168.1.105');
    assert.equal(sanitizePeerIp('sip:10.0.0.42:5060'), '10.0.0.42');
    assert.equal(sanitizePeerIp('172.16.20.1'), '172.16.20.1');
    assert.equal(sanitizePeerIp('dynamic'), null);
    assert.equal(sanitizePeerIp('-none-'), null);
    assert.equal(sanitizePeerIp(''), null);
    assert.equal(sanitizePeerIp(null), null);
});

test('views/operator.ejs renders extension cards with peer IP badges', async () => {
    const html = await ejs.renderFile(operatorEjsPath, {
        currentLang: 'en',
        isRtl: false,
        currentPage: '/operator',
        isSuperAdmin: true,
        user: { username: 'admin' },
        activeCalls: {},
        roster: [
            { extension: '101', name: 'Ahmed Emad', title: 'Tech Lead', emp_group: 'Engineering', online: true, ip: '192.168.1.101', photo: null },
            { extension: '102', name: 'Sara Mohamed', title: 'Support Agent', emp_group: 'Support', online: false, ip: null, photo: null }
        ],
        employeeGroups: ['Engineering', 'Support']
    });

    const card101 = html.match(/<article id="card-101"[\s\S]*?<\/article>/);
    const card102 = html.match(/<article id="card-102"[\s\S]*?<\/article>/);
    assert.ok(card101 && card102, 'Should still render both extension cards');
    assert.match(card101[0], /id="ipText-101"[^>]*dir="ltr"[^>]*>192\.168\.1\.101</, 'Should display the peer IP on the card');
    assert.doesNotMatch(card101[0], /id="ipText-101"[^>]*hidden/);
    assert.match(card102[0], /id="ipText-102"[^>]*hidden/, 'Should hide the IP badge when no peer IP is known');
    assert.ok(html.includes('employee-ip-badge'), 'Agent-status badge styling should remain available');
});

test('views/operator.ejs keeps agent-status badge styling with no extra IP-specific selectors', () => {
    const content = fs.readFileSync(operatorEjsPath, 'utf8');

    assert.ok(content.includes('.employee-ip-badge'), 'Should keep the shared badge CSS class for agent status');
    assert.ok(content.includes('.state-idle .employee-ip-badge'), 'Should keep state-aware status badge styling');
    assert.equal(content.includes('[id^="ipText-"]'), false, 'Should not define IP-specific selectors');
});

test('views/operator.ejs client script listens to peerIPs and updates IP text', () => {
    const content = fs.readFileSync(operatorEjsPath, 'utf8');

    assert.ok(content.includes("socket.on('peerIPs'"), 'Should listen to the peerIPs event');
    assert.ok(content.includes("getElementById('ipText-' + ext)"), 'Should look up IP badge elements');
    assert.ok(content.includes("el.classList.toggle('hidden', !ip)"), 'Should toggle IP badge visibility');
    assert.ok(content.includes('el.textContent = ip;'), 'Should update the shown IP address');
});
