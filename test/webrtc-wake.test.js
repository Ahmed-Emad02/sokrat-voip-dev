'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const installer = path.join(root, 'scripts/install-webrtc-wake.py');

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webrtc-wake-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const put = (name, text) => {
        const p = path.join(dir, name);
        fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
        fs.writeFileSync(p, text, { mode: 0o600 });
    };
    const route = extension => [
        `exten => ${extension},1,Set(__RINGTIMER=10)`,
        `exten => ${extension},n,Macro(exten-vm,novm,${extension},0,0,0)`,
        `exten => ${extension},n(dest),Set(__PICKUPMARK=)`,
        `exten => ${extension},n,Goto(\${IVR_CONTEXT},return,1)`,
        `exten => ${extension},hint,PJSIP/${extension},CustomPresence:${extension}`,
    ].join('\n');
    put('etc/asterisk/extensions_additional.conf', '[ext-local]\n' + route('404') + '\n' + route('405') + '\n[macro-dial-one]\nexten => s,1,NoOp(desktop preserved)\n');
    put('etc/asterisk/pjsip_custom_post.conf', '[404](+)\nwebrtc=yes\n[405](+)\nwebrtc=no\n');
    put('etc/asterisk/extensions.conf', '#include extensions_override_issabelpbx.conf\n#include extensions_additional.conf\n'
        + '[macro-dial]\nexten => s,1,GotoIf($["${MOHCLASS}" = ""]?dial)\n'
        + 'exten => s,n,AGI(dialparties.agi)\n'
        + 'exten => s,n,NoOp(Returned from dialparties)\n'
        + 'exten => s,n+2(normdial),Dial(${ds})\n');
    put('etc/asterisk/extensions_override_issabelpbx.conf', '; operator anchor\n#include extensions_override_issabel.conf\n');
    put('etc/asterisk/extensions_override_issabel.conf', '[custom-context]\nexten => 9,1,NoOp(unchanged)\n');
    put('etc/sokrat/gateway-hook.json', JSON.stringify({ pbxId: 'pbx_' + 'a'.repeat(16), gatewayUrl: 'https://gateway.example:7443', caFile: '/etc/frp/gateway-ca.crt' }));
    put('etc/sokrat/gateway-tunnel-v2.json', JSON.stringify({ pbxId: 'pbx_' + 'a'.repeat(16) }));
    const run = (apply = true) => spawnSync('python3', [installer, '--root', dir, '--no-reload', ...(apply ? ['--apply'] : [])], { encoding: 'utf8' });
    const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
    return { dir, put, run, read, route, output: path.join(dir, 'etc/asterisk/extensions_sokrat_webrtc_wake.conf') };
}

test('dry-run is read-only; apply compiles only exact WebRTC entries and preserves generated/desktop files', t => {
    const f = fixture(t);
    const generated = f.read('etc/asterisk/extensions_additional.conf');
    const custom = f.read('etc/asterisk/extensions_override_issabel.conf');
    const anchor = path.join(f.dir, 'etc/asterisk/extensions_override_issabelpbx.conf');
    fs.chmodSync(anchor, 0o664);
    let result = f.run(false);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(f.output), false);
    result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const text = fs.readFileSync(f.output, 'utf8');
    assert.match(text, /exten => 404,n,Gosub\(sub-sokrat-webrtc-wake,s,1\(\$\{EXTEN\}\)\)/);
    assert.doesNotMatch(text, /exten => 405|\[macro-|\[from-internal-custom\]|exten => _|Progress\(|VOLUME\(/);
    assert.match(text, /Macro\(exten-vm,novm,404,0,0,0\)/);
    assert.match(text, /\[sub-sokrat-group-wake\]/);
    // A later ring stage retires the cancelled call id and wakes under a new one.
    const group = text.slice(text.indexOf('[sub-sokrat-group-wake]'), text.indexOf('[sub-sokrat-webrtc-wake-cancel]'));
    assert.match(group, /GotoIf\(\$\["\$\{SOKRAT_PUSH_SENT\}"!="1" \| "\$\{DIALSTATUS\}"=""\]\?stage\)/);
    assert.match(group, /Gosub\(sub-sokrat-webrtc-wake-cancel,s,1\)/);
    assert.match(group, /Set\(__SOKRAT_WAKE_SENT_\$\{SOKRAT_RESET_CALLEE\}=\)/);
    assert.ok(group.indexOf('(renew),Set(__SOKRAT_WAKE_CALLEES=)') < group.indexOf('Set(__SOKRAT_CALL_ID='));
    assert.ok(group.indexOf('(stage)') < group.indexOf('(identified),Set(HASH(__SIPHEADERS,X-Sokrat-Call-ID)'));
    const core = f.read('etc/asterisk/extensions.conf');
    assert.match(core, /exten => s,n,Gosub\(sub-sokrat-group-wake,s,1\(\$\{ARG3\}\)\)/);
    // Ring-group INVITEs carry X-Sokrat-Call-ID (macro-dial has no
    // func-apply-sipheaders): the call id handler joins the dial options.
    const predial = 'exten => s,n,Set(ARG2=${ARG2}b(sub-sokrat-callid-header^s^1))';
    assert.ok(core.includes(predial));
    assert.ok(core.indexOf('Gosub(sub-sokrat-group-wake') < core.indexOf(predial));
    assert.ok(core.indexOf(predial) < core.indexOf('AGI(dialparties.agi)'));
    const header = text.slice(text.indexOf('[sub-sokrat-callid-header]'), text.indexOf('[sub-sokrat-webrtc-wake-cancel]'));
    assert.match(header, /"\$\{CHANNEL\(channeltype\)\}"!="PJSIP"\]\?done/);
    assert.match(header, /PJSIP_ENDPOINT\(\$\{CHANNEL\(endpoint\)\},webrtc\)\}"!="yes"\]\?done/);
    assert.match(header, /Set\(PJSIP_HEADER\(add,X-Sokrat-Call-ID\)=\$\{SOKRAT_CALL_ID\}\)/);
    assert.match(header, /\(done\),Return\(\)/);
    assert.equal(f.read('etc/asterisk/extensions_additional.conf'), generated);
    assert.equal(f.read('etc/asterisk/extensions_override_issabel.conf'), custom);
    assert.equal(fs.statSync(anchor).mode & 0o777, 0o664, 'existing anchor permissions preserved');
    assert.equal(fs.statSync(f.output).mode & 0o777, 0o640);
    assert.equal(fs.statSync(f.output).gid, fs.statSync(path.dirname(f.output)).gid);
    assert.match(f.read('etc/asterisk/extensions_override_issabelpbx.conf'), /^; operator anchor\n#include extensions_override_issabel.conf\n/);
    assert.equal(JSON.parse(f.run().stdout).changed, false);
    assert.equal(fs.statSync(path.join(f.dir, 'usr/local/bin/sokrat-webrtc-wake-dispatch.py')).mode & 0o777, 0o755);
});

test('unchanged dispatcher content still repairs permission drift that blocks the Asterisk user', t => {
    const f = fixture(t);
    assert.equal(f.run().status, 0);
    const dispatcher = path.join(f.dir, 'usr/local/bin/sokrat-webrtc-wake-dispatch.py');
    const source = fs.readFileSync(dispatcher, 'utf8');
    const routing = fs.readFileSync(f.output, 'utf8');
    fs.chmodSync(dispatcher, 0o750);
    const dry = f.run(false);
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(JSON.parse(dry.stdout).changedFiles, ['sokrat-webrtc-wake-dispatch.py']);
    assert.equal(fs.statSync(dispatcher).mode & 0o777, 0o750, 'dry-run stays read-only');
    const applied = f.run();
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).changed, true);
    assert.equal(fs.statSync(dispatcher).mode & 0o777, 0o755, 'root-owned dispatcher must be readable by Asterisk');
    assert.equal(fs.readFileSync(dispatcher, 'utf8'), source);
    assert.equal(fs.readFileSync(f.output, 'utf8'), routing, 'permission repair does not alter routing');
    assert.equal(JSON.parse(f.run().stdout).changed, false, 'repair is idempotent');
});

test('wake preparation preserves DND/forwarding and bounds a CRM-safe new-contact wait', t => {
    const f = fixture(t); assert.equal(f.run().status, 0);
    const text = fs.readFileSync(f.output, 'utf8');
    for (const term of ['DB(DND/${ARG1})', 'DB(CF/${ARG1})', 'DB(CFU/${ARG1})', 'HASH(__SIPHEADERS,X-Sokrat-Call-ID)',
        'URIENCODE(${CALLERID(num)})', 'SOKRAT_BEFORE_COUNT', '${FIELDQTY(SOKRAT_AFTER_DIAL,&)}>${SOKRAT_BEFORE_COUNT}',
        'Wait(0.2)', '${SOKRAT_WAKE_ITER}<60']) assert.ok(text.includes(term), term);
    assert.ok(text.indexOf('DB(DND/') < text.indexOf('sokrat-webrtc-wake-dispatch.py'));
    assert.match(text, /SOKRAT_WAKE_WAIT.*!="1"/);
    assert.ok(text.includes('SOKRAT_WS_CONTACT=${REGEX("transport=W" ${PJSIP_DIAL_CONTACTS(${ARG1})})}'));
    assert.ok(text.includes('"${SOKRAT_WS_CONTACT}"'));
    assert.ok(text.includes('SOKRAT_GROUP_HAS_WS=${REGEX("transport=W" ${PJSIP_DIAL_CONTACTS(${SOKRAT_GROUP_MEMBER})})}'));
    assert.ok(!text.includes('GotoIf($["${PJSIP_DIAL_CONTACTS(${ARG1})}"!=""]?done)'));
    assert.ok(!text.includes('${REGEX("transport=W" ${PJSIP_DIAL_CONTACTS(${ARG1})})}=1]?done'));
    assert.doesNotMatch(text, /Dial\(|Answer\(|Hangup\(/);
});

test('removing/converting a WebRTC extension removes only its managed interception', t => {
    const f = fixture(t); assert.equal(f.run().status, 0);
    f.put('etc/asterisk/pjsip_custom_post.conf', '[404](+)\nwebrtc=no\n');
    const result = f.run(); assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(fs.readFileSync(f.output, 'utf8'), /\[ext-local\]|404|sub-sokrat-webrtc-wake/);
});

test('stale WebRTC post-config cannot intercept a standard SIP extension', t => {
    const f = fixture(t);
    f.put('etc/asterisk/extensions_additional.conf', f.read('etc/asterisk/extensions_additional.conf').replace('hint,PJSIP/404,', 'hint,SIP/404,'));
    const result = f.run(); assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(fs.readFileSync(f.output, 'utf8'), /exten => 404/);
    assert.deepEqual(JSON.parse(result.stdout).extensions, []);
});

test('unpaired PBX does not install or intercept any call path', t => {
    const f = fixture(t);
    fs.unlinkSync(path.join(f.dir, 'etc/sokrat/gateway-hook.json'));
    const result = f.run(); assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(f.output), false);
    assert.equal(JSON.parse(result.stdout).changed, false);
});

test('custom route conflicts, unsupported generated templates and unmanaged output refuse before writes', async t => {
    for (const scenario of ['custom', 'template', 'output', 'enrollment', 'symlink']) {
        await t.test(scenario, t => {
            const f = fixture(t);
            if (scenario === 'custom') f.put('etc/asterisk/extensions_override_issabel.conf', '[ext-local]\n' + f.route('404'));
            if (scenario === 'template') f.put('etc/asterisk/extensions_additional.conf', '[ext-local]\nexten => 404,1,Dial(PJSIP/404)\nexten => 404,hint,PJSIP/404,CustomPresence:404\n');
            if (scenario === 'output') f.put('etc/asterisk/extensions_sokrat_webrtc_wake.conf', '; operator-owned');
            if (scenario === 'enrollment') f.put('etc/sokrat/gateway-hook.json', JSON.stringify({ pbxId: 'pbx_' + 'b'.repeat(16) }));
            if (scenario === 'symlink') fs.symlinkSync(path.join(f.dir, 'etc/asterisk/extensions_additional.conf'), f.output);
            const anchor = f.read('etc/asterisk/extensions_override_issabelpbx.conf');
            assert.notEqual(f.run().status, 0);
            assert.equal(f.read('etc/asterisk/extensions_override_issabelpbx.conf'), anchor);
            assert.equal(fs.existsSync(path.join(f.dir, 'usr/local/bin/sokrat-webrtc-wake-dispatch.py')), false);
        });
    }
});

test('all installers, enrollment and post-retrieve_conf lifecycle include the scoped compiler', () => {
    for (const name of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh', 'lib/gateway-tunnel.js', 'server.js']) {
        assert.match(fs.readFileSync(path.join(root, name), 'utf8'), /install-webrtc-wake\.py/);
    }
    const readiness = fs.readFileSync(path.join(root, 'scripts/sokrat-gateway-readiness.sh'), 'utf8');
    // The migration compares the historical template; it does not install it.
    const emitted = readiness.split('cat >> "$DIALPLAN_FILE" <<\'EOF\'\n')[1].split('\nEOF')[0];
    assert.doesNotMatch(emitted, /^\[macro-dial(?:-one)?\]$/m);
});

test('installers and upgraders select the gateway-authoritative wake guard', () => {
    for (const name of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const source = fs.readFileSync(path.join(root, name), 'utf8');
        assert.match(source, /python3 "\$INSTALL_DIR\/scripts\/install-webrtc-wake\.py" --apply --no-reload --verify-access/);
    }
    const source = fs.readFileSync(path.join(root, 'scripts/install-webrtc-wake.py'), 'utf8');
    assert.match(source, /SOKRAT_WS_CONTACT/);
    assert.match(source, /SOKRAT_GROUP_HAS_WS/);
    const dispatcher = fs.readFileSync(path.join(root, 'scripts/webrtc-wake-dispatch.py'), 'utf8');
    assert.match(dispatcher, /post\(candidate, '\/api\/gateway\/incoming-call'/);
    assert.doesNotMatch(dispatcher, /incoming-call-live/);
    for (const name of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        assert.match(fs.readFileSync(path.join(root, name), 'utf8'), /post\(candidate, '\/api\/gateway\/incoming-call'/);
    }
});

test('online, offline and upgrade entry points all require service-user wake access verification', () => {
    for (const name of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const source = fs.readFileSync(path.join(root, name), 'utf8');
        assert.match(source, /python3 "\$INSTALL_DIR\/scripts\/install-webrtc-wake\.py" --apply --no-reload --verify-access/);
        assert.match(source, /mobile incoming wake is NOT verified/);
    }
});

test('service-user access verification is no-push, fail-closed and never logs private child errors', () => {
    const script = `import importlib.util,subprocess,types
from pathlib import Path
spec=importlib.util.spec_from_file_location('installer',${JSON.stringify(installer)})
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
calls=[]
def runner(args,**kwargs):
 calls.append((args,kwargs));return types.SimpleNamespace(returncode=0,stdout=b'0',stderr=b'')
assert module.verify_access(Path('/'),[],runner)=='not-required'
assert calls==[]
assert module.verify_access(Path('/'),['404'],runner)=='passed'
args,kwargs=calls[0]
assert args[:6]==['runuser','-u','asterisk','--','/usr/bin/python3','-c']
for path in ('/etc/sokrat/gateway-hook.json','/etc/frp/gateway-ca.crt','/etc/asterisk/extensions_sokrat_webrtc_wake.conf'):
 assert path in args[6]
assert "'/usr/local/bin/sokrat-webrtc-wake-dispatch.py']" in args[6]
assert kwargs==dict(stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=15)
for reply in (types.SimpleNamespace(returncode=2,stdout=b'',stderr=b'private credential'),
              types.SimpleNamespace(returncode=0,stdout=b'0\\n',stderr=b''),
              types.SimpleNamespace(returncode=0,stdout=b'0',stderr=b'private credential')):
 try: module.verify_access(Path('/'),['404'],lambda *a,**kw:reply)
 except ValueError as error: assert 'private credential' not in str(error)
 else: raise AssertionError('bad access probe was accepted')
def unavailable(*args,**kwargs):raise FileNotFoundError('private path')
try: module.verify_access(Path('/'),['404'],unavailable)
except ValueError as error: assert 'private path' not in str(error)
else: raise AssertionError('missing runuser was accepted')
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('dispatcher pushes even with a live contact but only waits for contact-less wakes', () => {
    const script = `import importlib.util,json,ssl,unittest.mock as mock
spec=importlib.util.spec_from_file_location('wake',${JSON.stringify(path.join(root, 'scripts/webrtc-wake-dispatch.py'))})
wake=importlib.util.module_from_spec(spec);spec.loader.exec_module(wake)
config={'gatewayUrl':'https://gateway.example:7443','caFile':'/etc/frp/gateway-ca.crt','pbxId':'pbx_'+'a'*16,'token':${JSON.stringify(crypto.randomBytes(32).toString('base64url'))}}
calls=[]
class Reply:
 status=200
 closed=False
 def __enter__(self):return self
 def __exit__(self,*args):self.closed=True
 def read(self,size):
  if self.closed:return b''
  return json.dumps(result).encode()
def opener(request,**kwargs):
 calls.append((request,kwargs));return Reply()
args=['404','%2B442012345678','Caller%20Name','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']
with mock.patch.object(ssl,'create_default_context',return_value='pinned-context') as tls, mock.patch.object(wake,'read_config',side_effect=RuntimeError('no local config')):
 for result,expected in [({'status':'dispatched','count':1},True),({'status':'partial','count':1},True),({'status':'dispatched','count':0},False),({'status':'dispatched','count':True},False),({'status':'already_connected','count':0},False)]:
  assert wake.dispatch(config,args,opener)==expected
 request,options=calls[0]
 assert options=={'timeout':6,'context':'pinned-context'}
 assert request.headers['Authorization'].startswith('Bearer ')
 assert json.loads(request.data)['caller']=='+442012345678'
 assert 'token' not in request.full_url
 assert request.full_url.endswith('/api/gateway/incoming-call')
 result={'status':'dispatched','count':1}
 assert wake.dispatch(config,args+['1'],opener) is False
 request,options=calls[-1]
 assert request.full_url.endswith('/api/gateway/incoming-call')
 assert wake.dispatch(config,args+['0'],opener) is True
 request,options=calls[-1]
 assert request.full_url.endswith('/api/gateway/incoming-call')
 assert not wake.dispatch(config,args+['2'],opener)
 assert not wake.dispatch(dict(config,gatewayUrl='http://gateway.example'),args,opener)
 assert not wake.dispatch(config,['404','caller','name','invalid'],opener)
 tls.assert_called_with(cafile='/etc/frp/gateway-ca.crt')
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('dispatcher stdout is exactly one decision byte for Asterisk SHELL comparisons', () => {
    const script = `import contextlib,importlib.util,io,json,stat,sys,types,unittest.mock as mock
spec=importlib.util.spec_from_file_location('wake',${JSON.stringify(path.join(root, 'scripts/webrtc-wake-dispatch.py'))})
wake=importlib.util.module_from_spec(spec);spec.loader.exec_module(wake)
info=types.SimpleNamespace(st_mode=stat.S_IFREG|0o640,st_uid=0,st_size=2)
dispatch_argv=['script','404','caller','name','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']
central=json.dumps({'gatewayUrl':'https://gateway.example:7443','caFile':'/etc/frp/gateway-ca.crt','pbxId':'pbx_'+'a'*16,'token':'a'*64})
with mock.patch.object(wake.Path,'lstat',return_value=info), mock.patch.object(wake.Path,'read_text',return_value=central):
 for decision,expected in [(True,'1'),(False,'0')]:
  output=io.StringIO()
  with mock.patch.object(wake,'dispatch',return_value=decision),mock.patch.object(sys,'argv',dispatch_argv),contextlib.redirect_stdout(output):wake.main()
  assert output.getvalue()==expected,repr(output.getvalue())
 output=io.StringIO()
 with mock.patch.object(wake,'dispatch',side_effect=RuntimeError('private error')),mock.patch.object(sys,'argv',dispatch_argv),contextlib.redirect_stdout(output):wake.main()
 assert output.getvalue()=='0',repr(output.getvalue())
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('cancel dispatcher posts to cancel-call endpoint with 3s timeout and returns True on 200', () => {
    const script = `import importlib.util,json,ssl,unittest.mock as mock
spec=importlib.util.spec_from_file_location('wake',${JSON.stringify(path.join(root, 'scripts/webrtc-wake-dispatch.py'))})
wake=importlib.util.module_from_spec(spec);spec.loader.exec_module(wake)
config={'gatewayUrl':'https://gateway.example:7443','caFile':'/etc/frp/gateway-ca.crt','pbxId':'pbx_'+'a'*16,'token':${JSON.stringify(crypto.randomBytes(32).toString('base64url'))}}
call_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
callee='223'
calls=[]
class Reply:
 status=200
 def __enter__(self):return self
 def __exit__(self,*args):pass
def opener(request,**kwargs):
 calls.append((request,kwargs));return Reply()
with mock.patch.object(ssl,'create_default_context',return_value='pinned-context') as tls, mock.patch.object(wake,'read_config',side_effect=RuntimeError('no local config')):
 assert wake.cancel(config,['223',call_id],opener)==True
 request,options=calls[0]
 assert options=={'timeout':3,'context':'pinned-context'}
 assert '/api/gateway/cancel-call' in request.full_url
 assert request.headers['Authorization'].startswith('Bearer ')
 assert request.headers['X-sokrat-pbx']==config['pbxId']
 assert 'X-sokrat-timestamp' in request.headers
 assert 'X-sokrat-nonce' in request.headers
 assert json.loads(request.data)=={'callee':'223','callId':call_id}
 assert 'token' not in request.full_url
 tls.assert_called_with(cafile='/etc/frp/gateway-ca.crt')
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('cancel returns False on non-200, network error, and invalid call_id', () => {
    const script = `import importlib.util,json,ssl,unittest.mock as mock
spec=importlib.util.spec_from_file_location('wake',${JSON.stringify(path.join(root, 'scripts/webrtc-wake-dispatch.py'))})
wake=importlib.util.module_from_spec(spec);spec.loader.exec_module(wake)
config={'gatewayUrl':'https://gateway.example:7443','caFile':'/etc/frp/gateway-ca.crt','pbxId':'pbx_'+'a'*16,'token':${JSON.stringify(crypto.randomBytes(32).toString('base64url'))}}
valid_id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'
class Reply500:
 status=500
 def __enter__(self):return self
 def __exit__(self,*args):pass
def opener_500(request,**kwargs):return Reply500()
def opener_err(request,**kwargs):raise ConnectionError('network down')
with mock.patch.object(ssl,'create_default_context',return_value='ctx'), mock.patch.object(wake,'read_config',side_effect=RuntimeError('no local config')):
 assert wake.cancel(config,['223',valid_id],opener_500)==False
 assert wake.cancel(config,['223',valid_id],opener_err)==False
 assert wake.cancel(config,['223','not-a-uuid'])==False
 assert wake.cancel(config,['223','gggggggg-gggg-4ggg-8ggg-gggggggggggg'])==False
 assert wake.cancel(config,['223',''])==False
 assert wake.cancel(dict(config,gatewayUrl='http://gateway.example'),['223',valid_id])==False
 assert wake.cancel(config,[])==False
 assert wake.cancel(config,['only-one'])==False
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('dispatcher reaches loopback when central config is unavailable and cancels through every configured gateway', () => {
    const script = `import importlib.util,json,ssl,unittest.mock as mock
spec=importlib.util.spec_from_file_location('wake',${JSON.stringify(path.join(root, 'scripts/webrtc-wake-dispatch.py'))})
wake=importlib.util.module_from_spec(spec);spec.loader.exec_module(wake)
local={'gatewayUrl':'http://127.0.0.1:18080','pbxId':'pbx_'+'a'*16,'token':'a'*64}
central=dict(local,gatewayUrl='https://central.example:7443',caFile='/etc/frp/gateway-ca.crt')
calls=[]
class Reply:
 status=200
 def __enter__(self):return self
 def __exit__(self,*args):pass
 def read(self,size):return json.dumps({'status':'dispatched','count':1}).encode()
def opener(request,**kwargs):
 calls.append(request.full_url);return Reply()
args=['404','Caller','Name','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']
with mock.patch.object(wake,'read_config',return_value=local), mock.patch.object(ssl,'create_default_context',return_value='pinned-context'):
 assert wake.dispatch(None,args,opener) is True
 assert calls==['http://127.0.0.1:18080/api/gateway/incoming-call'],calls
 calls.clear()
 assert wake.cancel(central,['404',args[3]],opener) is True
 assert calls==['https://central.example:7443/api/gateway/cancel-call','http://127.0.0.1:18080/api/gateway/cancel-call'],calls
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('main routes two-arg cancel and emits correct stdout decision byte', () => {
    const script = `import contextlib,importlib.util,io,json,stat,sys,types,unittest.mock as mock
spec=importlib.util.spec_from_file_location('wake',${JSON.stringify(path.join(root, 'scripts/webrtc-wake-dispatch.py'))})
wake=importlib.util.module_from_spec(spec);spec.loader.exec_module(wake)
info=types.SimpleNamespace(st_mode=stat.S_IFREG|0o640,st_uid=0,st_size=2)
cancel_argv=['script','223','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']
central=json.dumps({'gatewayUrl':'https://gateway.example:7443','caFile':'/etc/frp/gateway-ca.crt','pbxId':'pbx_'+'a'*16,'token':'a'*64})
with mock.patch.object(wake.Path,'lstat',return_value=info), mock.patch.object(wake.Path,'read_text',return_value=central):
 for decision,expected in [(True,'1'),(False,'0')]:
  output=io.StringIO()
  with mock.patch.object(wake,'cancel',return_value=decision),mock.patch.object(sys,'argv',cancel_argv),contextlib.redirect_stdout(output):wake.main()
  assert output.getvalue()==expected,repr(output.getvalue())
 output=io.StringIO()
 with mock.patch.object(sys,'argv',['script','a','b','c']),contextlib.redirect_stdout(output):wake.main()
 assert output.getvalue()=='0','wrong arg count should emit 0'
print('PASS')
`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
});

test('wake compiler supports the exact FreePBX voicemail route variant', t => {
    const f = fixture(t);
    const extension = '406';
    const route = [
        `exten => ${extension},1,Set(__RINGTIMER=10)`,
        `exten => ${extension},n,Macro(exten-vm,${extension},${extension},0,0,0)`,
        `exten => ${extension},n(dest),Set(__PICKUPMARK=)`,
        `exten => ${extension},n,Macro(vm,${extension},\${DIALSTATUS},\${IVR_RETVM})`,
        `exten => ${extension},n,Goto(vmret,1)`,
        `exten => ${extension},hint,PJSIP/${extension},CustomPresence:${extension}`
    ].join('\n');
    f.put('etc/asterisk/extensions_additional.conf',
        '[ext-local]\n' + f.route('404') + '\n' + route + '\n');
    f.put('etc/asterisk/pjsip_custom_post.conf',
        '[404](+)\nwebrtc=yes\n[406](+)\nwebrtc=yes\n');
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const text = fs.readFileSync(f.output, 'utf8');
    assert.match(text, new RegExp(`exten => ${extension},n,Gosub\\(sub-sokrat-webrtc-wake,s,1\\(\\$\\{EXTEN\\}\\)\\)`));
    assert.match(text, /Macro\(vm,406,\$\{DIALSTATUS\},\$\{IVR_RETVM\}\)/);
    assert.match(text, /Goto\(vmret,1\)/);
});

test('quoted local override includes are inspected instead of refused', t => {
    const f = fixture(t);
    f.put('etc/asterisk/extensions_override_issabelpbx.conf',
        '#include "extensions_override_issabel.conf"\n');
    f.put('etc/asterisk/extensions_override_issabel.conf',
        '#include "sokrat_federation.conf"\n[custom-context]\nexten => 9,1,NoOp(unchanged)\n');
    f.put('etc/asterisk/sokrat_federation.conf',
        '[federation-probe]\nexten => 42,1,NoOp(peer)\n');
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(f.output, 'utf8'), /exten => 404,n,Gosub\(sub-sokrat-webrtc-wake/);
});

test('upgrades a PBX that already has the ring-group wake with the call id handler', t => {
    const f = fixture(t);
    const conf = path.join(f.dir, 'etc/asterisk/extensions.conf');
    const old = fs.readFileSync(conf, 'utf8').replace('exten => s,n,AGI(dialparties.agi)\n',
        'exten => s,n,Gosub(sub-sokrat-group-wake,s,1(${ARG3})) ; Sokrat occupancy wake before dialparties.agi\nexten => s,n,AGI(dialparties.agi)\n');
    fs.writeFileSync(conf, old);
    let result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const core = f.read('etc/asterisk/extensions.conf');
    assert.equal(core.split('Gosub(sub-sokrat-group-wake').length, 2, 'wake hook not duplicated');
    const lines = core.split('\n');
    const gosub = lines.findIndex(line => line.includes('Gosub(sub-sokrat-group-wake'));
    assert.match(lines[gosub + 1], /^exten => s,n,Set\(ARG2=\$\{ARG2\}b\(sub-sokrat-callid-header\^s\^1\)\)/);
    assert.match(lines[gosub + 2], /AGI\(dialparties\.agi\)/);
    result = f.run();
    assert.equal(JSON.parse(result.stdout).changed, false);
});

test('patches the FreePBX extensions.conf symlink target without replacing the link', t => {
    const f = fixture(t);
    const link = path.join(f.dir, 'etc/asterisk/extensions.conf');
    const target = path.join(f.dir, 'etc/asterisk/extensions-module.conf');
    const content = fs.readFileSync(link, 'utf8');
    fs.unlinkSync(link);
    fs.writeFileSync(target, content, { mode: 0o664 });
    fs.symlinkSync(target, link);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.match(fs.readFileSync(target, 'utf8'),
        /exten => s,n,Gosub\(sub-sokrat-group-wake,s,1\(\$\{ARG3\}\)\)/);
});
