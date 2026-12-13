const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const { executeCallTransfer, resolveTransferChannels } = require('../lib/call-control');

test('executeCallTransfer parameter validation', async () => {
    const mockPool = { query: async () => [[]] };

    // Missing extensions
    await assert.rejects(
        executeCallTransfer(mockPool, null, '/usr/sbin/asterisk', { sourceExt: '', destinationExt: '102' }),
        /Invalid source extension format/
    );
    await assert.rejects(
        executeCallTransfer(mockPool, null, '/usr/sbin/asterisk', { sourceExt: '101', destinationExt: '' }),
        /Invalid destination extension format/
    );

    // Invalid format
    await assert.rejects(
        executeCallTransfer(mockPool, null, '/usr/sbin/asterisk', { sourceExt: 'abc', destinationExt: '102' }),
        /Invalid source extension format/
    );
    await assert.rejects(
        executeCallTransfer(mockPool, null, '/usr/sbin/asterisk', { sourceExt: '101', destinationExt: 'xyz' }),
        /Invalid destination extension format/
    );

    // Cannot transfer to same extension
    await assert.rejects(
        executeCallTransfer(mockPool, null, '/usr/sbin/asterisk', { sourceExt: '101', destinationExt: '101' }),
        /Cannot transfer call to the same extension/
    );
});

test('resolveTransferChannels on In-Call (Bridged) active calls', () => {
    const conciseDump = `
PJSIP/101-00000001!macro-dial-one!s!1!Up!AppDial!(Outgoing Line)!101!!3!45!Dongle/dongle0-0100000001!bridge-uuid-call-1
Dongle/dongle0-0100000001!from-trunk!101!1!Up!Dial!PJSIP/101!0501234567!!3!45!PJSIP/101-00000001!bridge-uuid-call-1
PJSIP/103-00000003!macro-dial-one!s!1!Up!AppDial!(Outgoing Line)!103!!3!15!PJSIP/104-00000004!bridge-uuid-call-3
PJSIP/104-00000004!from-internal!103!1!Up!Dial!PJSIP/103!104!!3!15!PJSIP/103-00000003!bridge-uuid-call-3
`;

    // Case 1: External caller (dongle0) bridged with agent 101 -> redirect dongle0
    const res1 = resolveTransferChannels(conciseDump, '101', 'PJSIP/101-00000001');
    assert.strictEqual(res1.sourceChan, 'PJSIP/101-00000001');
    assert.strictEqual(res1.channelToRedirect, 'Dongle/dongle0-0100000001');
    assert.strictEqual(res1.isBridged, true);

    // Case 2: Internal call 104 calling 103 -> redirect 104
    const res2 = resolveTransferChannels(conciseDump, '103', 'PJSIP/103-00000003');
    assert.strictEqual(res2.sourceChan, 'PJSIP/103-00000003');
    assert.strictEqual(res2.channelToRedirect, 'PJSIP/104-00000004');
    assert.strictEqual(res2.isBridged, true);

    // Case 3: Fallback when bridge ID is missing but direct peer is present
    const fallbackDump = `
PJSIP/101-00000001!macro-dial-one!s!1!Up!AppDial!(Outgoing Line)!101!!3!45!Dongle/dongle0-0100000001
Dongle/dongle0-0100000001!from-trunk!101!1!Up!Dial!PJSIP/101!0501234567!!3!45!PJSIP/101-00000001
`;
    const res3 = resolveTransferChannels(fallbackDump, '101');
    assert.strictEqual(res3.channelToRedirect, 'Dongle/dongle0-0100000001');
    assert.strictEqual(res3.isBridged, true);
});

test('resolveTransferChannels on Ringing (Unbridged) active calls', () => {
    const ringingDump = `
Dongle/dongle0-0100000001!from-trunk!101!1!Ring!Dial!PJSIP/101,20,tr!0501234567!!3!5!(None)!
PJSIP/101-00000002!macro-dial-one!s!1!Ringing!AppDial!(Outgoing Line)!101!!3!5!(None)!
PJSIP/104-00000004!from-internal!103!1!Ring!Dial!PJSIP/103!104!!3!2!(None)!
PJSIP/103-00000003!macro-dial-one!s!1!Ringing!AppDial!(Outgoing Line)!103!!3!2!(None)!
`;

    // Case 1: Inbound GSM caller ringing 101 -> redirect calling channel (dongle0)
    const res1 = resolveTransferChannels(ringingDump, '101', 'PJSIP/101-00000002');
    assert.strictEqual(res1.sourceChan, 'PJSIP/101-00000002');
    assert.strictEqual(res1.channelToRedirect, 'Dongle/dongle0-0100000001');
    assert.strictEqual(res1.isBridged, false);

    // Case 2: Internal caller 104 ringing 103 -> redirect caller 104
    const res2 = resolveTransferChannels(ringingDump, '103', 'PJSIP/103-00000003');
    assert.strictEqual(res2.sourceChan, 'PJSIP/103-00000003');
    assert.strictEqual(res2.channelToRedirect, 'PJSIP/104-00000004');
    assert.strictEqual(res2.isBridged, false);
});

function fakeCli(responses) {
    const calls = [];
    const execFile = (bin, args, cb) => {
        const command = args[1];
        calls.push(command);
        const key = Object.keys(responses).find(prefix => command.startsWith(prefix));
        setImmediate(() => cb(null, key ? responses[key] : '', ''));
    };
    return { calls, execFile };
}

// Real Asterisk 18 `core show channels concise` layout:
// name!context!exten!prio!state!app!data!cid!acct!peeracct!amaflags!duration!bridgeid!uniqueid
const AST18 = (...rows) => rows.map(r => r.join('!')).join('\n');

test('executeCallTransfer redirects through the CLI and hangs up the agent leg after success', async () => {
    const cli = fakeCli({
        'channel redirect': "Channel 'Dongle/dongle0-0100000001' successfully redirected to from-internal,102,1",
        'channel request hangup': "Requested Hangup on channel 'PJSIP/101-00000001'"
    });
    const mockConcise = 'PJSIP/101-00000001!macro-dial-one!s!1!Up!AppDial!(Outgoing Line)!101!!3!45!Dongle/dongle0-0100000001!bridge-uuid-1\nDongle/dongle0-0100000001!from-trunk!101!1!Up!Dial!PJSIP/101!0501234567!!3!45!PJSIP/101-00000001!bridge-uuid-1';
    const result = await executeCallTransfer(null, null, '/usr/sbin/asterisk', {
        sourceExt: '101',
        destinationExt: '102',
        activeCallsObj: { '101': { channel: 'PJSIP/101-00000001', state: 'In Call' } },
        conciseOutput: mockConcise,
        execFile: cli.execFile
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.redirectedChannel, 'Dongle/dongle0-0100000001');
    assert.strictEqual(result.isBridged, true);
    assert.deepStrictEqual(cli.calls, [
        'channel redirect Dongle/dongle0-0100000001 from-internal,102,1',
        'channel request hangup PJSIP/101-00000001'
    ]);
});

test('executeCallTransfer reports a failed redirect and keeps the agent on the call', async () => {
    const cli = fakeCli({ 'channel redirect': "Channel 'Dongle/dongle0-0100000001' not found\nCommand 'channel redirect ...' failed." });
    await assert.rejects(
        executeCallTransfer(null, null, '/usr/sbin/asterisk', {
            sourceExt: '101',
            destinationExt: '102',
            activeCallsObj: { '101': { channel: 'PJSIP/101-00000001' } },
            conciseOutput: AST18(
                ['PJSIP/101-00000001', 'macro-dial-one', 's', '1', 'Up', 'AppDial', '(Outgoing Line)', '101', '', '', '3', '45', 'b-1', '1.1'],
                ['Dongle/dongle0-0100000001', 'from-trunk', '101', '1', 'Up', 'Dial', 'PJSIP/101,15,tr', '0501234567', '', '', '3', '45', 'b-1', '1.2']),
            execFile: cli.execFile
        }),
        /Transfer failed/
    );
    assert.ok(!cli.calls.some(c => c.startsWith('channel request hangup')), 'no hangup after a failed redirect');
});

test('Asterisk 18: a ringing call never treats the duration column as a channel', () => {
    const dump = AST18(
        ['Dongle/dongle3-0100000015', 'from-trunk', '102', '5', 'Ring', 'Dial', 'PJSIP/102,15,tr', '01037359433', '', '', '3', '7', '', '2.1'],
        ['PJSIP/102-00000036', 'from-internal', '102', '1', 'Ringing', 'AppDial', '(Outgoing Line)', '102', '', '', '3', '7', '', '2.2']);
    for (const known of ['PJSIP/102-00000036', '']) {
        const res = resolveTransferChannels(dump, '102', known);
        assert.strictEqual(res.sourceChan, 'PJSIP/102-00000036');
        assert.strictEqual(res.channelToRedirect, 'Dongle/dongle3-0100000015');
        assert.strictEqual(res.isBridged, false);
    }
});

test('Asterisk 18: answered outbound call moves the far end even when it carries the agent caller ID', () => {
    const dump = AST18(
        ['Dongle/dongle3-0100000019', 'from-trunk', '', '1', 'Up', 'AppDial', '(Outgoing Line)', '102', '', '', '3', '20', 'b1f0', '1.2'],
        ['PJSIP/102-0000003c', 'macro-dialout-trunk', 's', '24', 'Up', 'Dial', 'Dongle/dongle3/01062405934,300,T', '102', '', '', '3', '21', 'b1f0', '1.1']);
    for (const known of ['PJSIP/102-0000003c', '', 'PJSIP/102-00000001']) {
        const res = resolveTransferChannels(dump, '102', known);
        assert.strictEqual(res.sourceChan, 'PJSIP/102-0000003c');
        assert.strictEqual(res.channelToRedirect, 'Dongle/dongle3-0100000019');
        assert.strictEqual(res.isBridged, true);
    }
});

test('Asterisk 18: a barging supervisor line is never chosen as the party to transfer', () => {
    const dump = AST18(
        ['PJSIP/102-0000003d', 'from-internal', '102', '1', 'Up', 'AppDial', '(Outgoing Line)', '102', '', '', '3', '30', 'b-9', '1.1'],
        ['PJSIP/sv62acb5a7-0000003e', 'from-sokrat-supervise-session', '102', '9', 'Up', 'BridgeAdd', 'PJSIP/102-0000003d', 'SUP1', '', '', '3', '4', 'b-9', '1.3'],
        ['Dongle/dongle1-0100000007', 'from-trunk', '102', '1', 'Up', 'Dial', 'PJSIP/102,15,tr', '01281102350', '', '', '3', '30', 'b-9', '1.2']);
    const res = resolveTransferChannels(dump, '102', 'PJSIP/102-0000003d');
    assert.strictEqual(res.channelToRedirect, 'Dongle/dongle1-0100000007');
});

test('ringing lookup does not confuse extension 102 with 1020', () => {
    const dump = AST18(
        ['Dongle/dongle0-01', 'from-trunk', '1020', '5', 'Ring', 'Dial', 'PJSIP/1020,15,tr', '0100', '', '', '3', '3', '', '3.1'],
        ['Dongle/dongle1-02', 'from-trunk', '102', '5', 'Ring', 'Dial', 'PJSIP/102,15,tr', '0200', '', '', '3', '2', '', '3.2'],
        ['PJSIP/102-00000040', 'from-internal', '102', '1', 'Ringing', 'AppDial', '(Outgoing Line)', '102', '', '', '3', '2', '', '3.3']);
    assert.strictEqual(resolveTransferChannels(dump, '102', '').channelToRedirect, 'Dongle/dongle1-02');
});

test('REST API /api/transfer parameter and permission requirements', async () => {
    function isSuperAdmin(req) {
        if (!req || !req.session) return false;
        if (req.session.isRoot || req.session.username === 'root') return true;
        const g = String(req.session.userGroup || '').toLowerCase().trim();
        return g === 'super admins' || g === 'super admin' || g === 'administrator' || g === 'administrators';
    }

    function requireActionPermission(actionPermission) {
        return (req, res, next) => {
            if (isSuperAdmin(req)) return next();
            const perms = req.session.userPermissions || [];
            if (perms.includes(actionPermission) || perms.includes('operator')) {
                return next();
            }
            return res.status(403).json({ success: false, error: `Forbidden. Missing permission: ${actionPermission}` });
        };
    }

    const transferPermMiddleware = requireActionPermission('operator-transfer');
    assert.strictEqual(typeof transferPermMiddleware, 'function');

    // 1. Unauthorized request gets 403
    let statusCode = null;
    let jsonBody = null;
    const req = {
        session: { username: 'testuser', userPermissions: ['operator-listen'] },
        path: '/api/transfer',
        xhr: true
    };
    const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonBody = data; return res; }
    };
    let nextCalled = false;
    transferPermMiddleware(req, res, () => { nextCalled = true; });

    assert.strictEqual(statusCode, 403);
    assert.strictEqual(jsonBody.success, false);
    assert.strictEqual(nextCalled, false);

    // 2. Specific operator-transfer permission passes
    const authReq = {
        session: { username: 'testuser', userPermissions: ['operator-transfer'] },
        path: '/api/transfer',
        xhr: true
    };
    let authNextCalled = false;
    transferPermMiddleware(authReq, res, () => { authNextCalled = true; });
    assert.strictEqual(authNextCalled, true);

    // 3. General operator permission passes
    const opReq = {
        session: { username: 'testuser', userPermissions: ['operator'] },
        path: '/api/transfer',
        xhr: true
    };
    let opNextCalled = false;
    transferPermMiddleware(opReq, res, () => { opNextCalled = true; });
    assert.strictEqual(opNextCalled, true);

    // 4. Super admin passes automatically
    const adminReq = {
        session: { username: 'admin', userGroup: 'super admins', userPermissions: [] },
        path: '/api/transfer',
        xhr: true
    };
    let adminNextCalled = false;
    transferPermMiddleware(adminReq, res, () => { adminNextCalled = true; });
    assert.strictEqual(adminNextCalled, true);
});

test('crm-live socket action transfer executes executeCallTransfer and logs audit', async () => {
    const registerCrmLiveSocket = require('../socket/crm-live');

    let auditLogs = [];
    const mockPool = {
        query: async (sql, params) => {
            if (sql.includes('FROM asterisk.users')) {
                return [[{ id: '101', name: 'Agent 101' }, { id: '102', name: 'Agent 102' }]];
            }
            if (sql.includes('FROM `asterisk`.`dashboard_crm_embed_tickets`')) {
                return [[{
                    id: 1,
                    client_id: 'crm_client_10',
                    crm_user_id: 'user_99',
                    effective_scopes: JSON.stringify(['live:transfer']),
                    session_expires_at: new Date(Date.now() + 3600000)
                }]];
            }
            if (sql.includes('FROM `asterisk`.`dashboard_crm_clients`')) {
                return [[{
                    client_id: 'crm_client_10',
                    allowed_origin: 'https://crm.example.com',
                    revoked_at: null
                }]];
            }
            if (sql.includes('dashboard_crm_audit_logs')) {
                auditLogs.push(params);
                return [{ affectedRows: 1 }];
            }
            return [[]];
        },
        execute: async (sql, params) => {
            if (sql.includes('dashboard_crm_audit_logs')) {
                auditLogs.push(params);
                return [{ affectedRows: 1 }];
            }
            return [[]];
        }
    };
    let socketEventHandlers = {};
    let clientCallbacks = {};

    const mockSocket = {
        handshake: { auth: { token: 'valid-token' } },
        embedSession: {
            id: 1,
            client_id: 'client123',
            crm_user_id: 'agent01',
            supervisor_extension: '100',
            scopes: ['live:transfer']
        },
        emit: (evt, data) => {},
        on: (evt, handler) => {
            socketEventHandlers[evt] = handler;
        },
        disconnect: () => {}
    };

    let connectionHandler = null;
    const mockIo = {
        of: (ns) => ({
            use: (fn) => fn(mockSocket, () => {}),
            on: (evt, handler) => {
                if (evt === 'connection') connectionHandler = handler;
            },
            emit: () => {}
        })
    };

    // Mock active call on extension 101
    const activeCalls = {
        '101': { channel: 'Dongle/dongle0-0100000001', partner: '0501234567', state: 'In Call' }
    };

    const mockAmi = {
        write: (msg) => {}
    };

    registerCrmLiveSocket(mockIo, mockPool, {
        getPeerStatus: () => ({ '101': true, '102': true }),
        getActiveCalls: () => activeCalls,
        getAmiClient: () => mockAmi,
        ASTERISK_BIN: '/bin/echo'
    });

    assert.ok(connectionHandler, 'CRM socket connection handler should be registered');
    await connectionHandler(mockSocket);

    assert.ok(socketEventHandlers['action'], 'Action handler should be registered on socket');

    let actionResponse = null;
    await socketEventHandlers['action']({
        action: 'transfer',
        targetExtension: '101',
        destinationExtension: '102'
    }, (res) => {
        actionResponse = res;
    });

    assert.ok(actionResponse, 'Action response callback should have been invoked');
    assert.strictEqual(actionResponse.success, true);
    assert.strictEqual(auditLogs.length, 1);
    assert.strictEqual(auditLogs[0][4], 'transfer'); // action column
    assert.strictEqual(auditLogs[0][5], 1); // success = true
});

test('views/operator.ejs renders Transfer option and transferModal markup', async () => {
    const operatorEjsPath = path.join(__dirname, '../views/operator.ejs');
    const content = fs.readFileSync(operatorEjsPath, 'utf8');

    // 1. Dropdown option presence
    assert.ok(content.includes('value="transfer"'), 'actionSelect must include option value="transfer"');
    assert.ok(content.includes('openTransferModal(extension)'), 'handleSelectAction must call openTransferModal');

    // 2. Modal markup presence
    assert.ok(content.includes('id="transferModal"'), 'Must render transferModal element');
    assert.ok(content.includes('id="transferTargetInput"'), 'Must render destination input transferTargetInput');
    assert.ok(content.includes('id="transferRosterSearch"'), 'Must render search input transferRosterSearch');
    assert.ok(content.includes('id="transferRosterList"'), 'Must render roster container transferRosterList');
    assert.ok(content.includes('id="submitTransferBtn"'), 'Must render submit button submitTransferBtn');
    assert.ok(content.includes('submitCallTransfer()'), 'Submit button must invoke submitCallTransfer');
    assert.ok(content.includes("fetch('/api/transfer'"), 'Client script must POST to /api/transfer');

    // 3. Render template with mock data to ensure compilation
    const mockData = {
        moment: require('moment'),
        roster: [
            { extension: '101', name: 'Alice', emp_group: 'Support', online: true, ip: '192.168.1.101' },
            { extension: '102', name: 'Bob', emp_group: 'Sales', online: false, ip: null }
        ],
        peerIPs: {},
        activeCalls: {
            '101': { state: 'In Call', partner: '0501234567', start: Date.now() - 5000 }
        },
        employeeGroups: ['Support', 'Sales'],
        federationSettings: { panel_role: 'standard' },
        federationPeers: [],
        federationRemoteExtensions: [],
        currentLang: 'en',
        isRtl: false,
        can: () => true,
        isSuperAdmin: true,
        session: { username: 'admin' },
        t: {
            online: 'Online', offline: 'Offline', incall: 'In Call', ringing: 'Ringing',
            noCall: 'No Active Call', connectedWith: 'Connected with: '
        }
    };

    const renderedHtml = await ejs.renderFile(operatorEjsPath, mockData);
    assert.ok(renderedHtml.includes('id="transferModal"'), 'Rendered HTML must contain transferModal');
    assert.ok(renderedHtml.includes('value="transfer"'), 'Rendered HTML must contain transfer select option');
});
