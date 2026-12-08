const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('./fixtures/view-source').fs;
const path = require('node:path');
const { execSync } = require('node:child_process');

test('backend/install_db.sql has full schema parity for extension scoping, dongle logs, dynamic dongles, and queues', () => {
    const sqlPath = path.join(__dirname, '..', 'backend', 'install_db.sql');
    assert.ok(fs.existsSync(sqlPath), 'install_db.sql must exist');
    const sql = fs.readFileSync(sqlPath, 'utf8');

    // dashboard_users table
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `dashboard_users`/, 'dashboard_users table must be created');
    assert.match(sql, /`extension` VARCHAR\(512\) DEFAULT NULL/, 'dashboard_users must define a multi-extension column');
    assert.match(sql, /KEY `idx_dash_users_extension` \(`extension`\)/, 'dashboard_users must index extension');

    // dashboard_user_extensions & dashboard_user_preferences
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `dashboard_user_extensions`/, 'dashboard_user_extensions table must be created');
    assert.match(sql, /`extension` VARCHAR\(20\) NOT NULL/, 'dashboard_user_extensions must define extension column');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `dashboard_user_preferences`/, 'dashboard_user_preferences table must be created');
    assert.match(sql, /`preferences_json` LONGTEXT NOT NULL/, 'dashboard_user_preferences must define preferences_json column');

    // gsm_dongles & dongle_state_logs table
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `gsm_dongles`/, 'gsm_dongles table must be created');
    assert.match(sql, /`dynamic_enabled` TINYINT\(1\) NOT NULL DEFAULT 0/, 'gsm_dongles must define dynamic_enabled column');
    assert.match(sql, /`mapping_override` ENUM\('auto','disabled'\) NOT NULL DEFAULT 'auto'/, 'gsm_dongles must define mapping_override');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `sim_inventory`/, 'sim_inventory table must be created');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `dongle_state_logs`/, 'dongle_state_logs table must be created');
    assert.match(sql, /`dongle_name` VARCHAR\(50\) NOT NULL/, 'dongle_state_logs must define dongle_name column');

    // storage_settings table
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `storage_settings`/, 'storage_settings table must be created');
    assert.match(sql, /`queue_provisioned` TINYINT\(1\) DEFAULT 0/, 'storage_settings must define queue_provisioned column');
    assert.match(sql, /INSERT IGNORE INTO `storage_settings` \(`id`\) VALUES \(1\);/, 'storage_settings default row must be seeded');

    // RCONFFAIL notification cleanup
    assert.match(sql, /DELETE FROM `asterisk`\.`notifications` WHERE `id` = 'RCONFFAIL';/, 'install_db.sql must delete stale RCONFFAIL notifications');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `asterisk`\.`sipsettings`/, 'install_db.sql must ensure sipsettings table exists before updates');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `asterisk`\.`pjsipsettings`/, 'install_db.sql must ensure pjsipsettings table exists before updates');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `crm_call_telemetry`/, 'install_db.sql must define crm_call_telemetry table');
});

test('dashboard user extension column is widened for multi-extension users', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'backend', 'install_db.sql'), 'utf8');
    assert.match(sql, /`extension` VARCHAR\(512\) DEFAULT NULL/, 'install_db.sql must allow long comma-separated extension lists');

    const upgrade = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'safe-upgrade.sh'), 'utf8');
    assert.match(
        upgrade,
        /ensure_db_column_width "dashboard_users" "extension" "VARCHAR\(512\) DEFAULT NULL" 512/,
        'safe-upgrade.sh must widen an existing VARCHAR(20) extension column'
    );

    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(
        server,
        /ALTER TABLE dashboard_users MODIFY extension VARCHAR\(512\) DEFAULT NULL/,
        'server startup must widen an existing VARCHAR(20) extension column'
    );

    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh']) {
        const script = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        assert.match(
            script,
            /ensure_db_column_width "dashboard_users" "extension" "VARCHAR\(512\) DEFAULT NULL" 512/,
            `${file} must widen an existing VARCHAR(20) extension column`
        );
    }
});

test('installers enable open voicemail by default without overriding an explicit choice', () => {
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh']) {
        const script = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        assert.match(
            script,
            /^SOKRAT_VOICEMAIL_OPEN_ACCESS=true$/m,
            `${file} must write the open-voicemail default into a new .env`
        );
        assert.match(
            script,
            /grep -q '\^SOKRAT_VOICEMAIL_OPEN_ACCESS=' "\$INSTALL_DIR\/\.env"/,
            `${file} must backfill the setting in an existing .env`
        );
        assert.match(
            script,
            /echo 'SOKRAT_VOICEMAIL_OPEN_ACCESS=true' >> "\$INSTALL_DIR\/\.env"/,
            `${file} must append only when the setting is missing`
        );
    }
});

test('install.sh contains schema migrations, rnnoise builds, and inbound blacklist dialplan', () => {
    const installPath = path.join(__dirname, '..', 'install.sh');
    assert.ok(fs.existsSync(installPath), 'install.sh must exist');
    const script = fs.readFileSync(installPath, 'utf8');

    // Schema migrations & tables
    assert.match(script, /CREATE TABLE IF NOT EXISTS \\`dashboard_user_extensions\\`/, 'install.sh must create dashboard_user_extensions table');
    assert.match(script, /CREATE TABLE IF NOT EXISTS \\`dashboard_user_preferences\\`/, 'install.sh must create dashboard_user_preferences table');
    assert.match(script, /ensure_db_column "dashboard_users" "extension"/, 'install.sh must migrate dashboard_users.extension');
    assert.match(script, /ensure_db_column "gsm_dongles" "dynamic_enabled"/, 'install.sh must migrate gsm_dongles.dynamic_enabled');
    assert.match(script, /ensure_db_column "gsm_dongles" "mapping_override"/, 'install.sh must migrate gsm_dongles.mapping_override');
    assert.match(script, /ensure_db_column "storage_settings" "queue_provisioned"/, 'install.sh must migrate storage_settings.queue_provisioned');

    // Inbound mapping must prefer the SIM inventory over the slot cache.
    const simLookupIndex = script.indexOf('DB(sim_map/${DONGLEIMSI})');
    const slotLookupIndex = script.indexOf('DB(dongle_map/${DONGLENAME})');
    assert.ok(simLookupIndex > -1 && slotLookupIndex > simLookupIndex, 'install.sh dialplan must resolve sim_map before dongle_map');

    // Dialplan blacklist check
    assert.match(script, /CLEAN_CALLER=\$\{FILTER\(0123456789,\$\{CALLER_NUMBER\}\)\}/, 'install.sh must clean caller number');
    assert.match(script, /ExecIf\(\$\["\$\{DB\(blacklist\/\$\{CALLER_NUMBER\}\)\}" != ""/, 'install.sh must check DB(blacklist/...)');
    assert.match(script, /same => n\(blacklisted\),NoOp\(--- INBOUND CALL REJECTED BY BLACKLIST RULE:/, 'install.sh must define blacklisted rejection label');
    assert.match(script, /same => n,Playback\(ss-noservice\)/, 'install.sh must play ss-noservice on blacklist rejection');

    // amportal-reload.service boot race prevention & notification cleanup
    assert.match(script, /DELETE FROM \\`notifications\\` WHERE \\`id\\` = 'RCONFFAIL';/, 'install.sh must clear stale RCONFFAIL notification');
    assert.match(script, /AMPORTAL_SERVICE in \/usr\/lib\/systemd\/system\/amportal-reload\.service \/etc\/systemd\/system\/amportal-reload\.service/, 'install.sh must inspect amportal-reload.service unit locations');
    assert.match(script, /ExecStartPre=\/bin\/bash -c '\\''for i in \$\(seq 1 30\); do if \/usr\/sbin\/asterisk -rx "core show version"/, 'install.sh must configure ExecStartPre readiness check on amportal-reload.service');

    // PicoTTS AGI self-provisioning & DB prerequisites
    assert.match(script, /write_embedded_picotts_agi/, 'install.sh must define write_embedded_picotts_agi fallback');
    assert.match(script, /CREATE TABLE IF NOT EXISTS \\`sipsettings\\`/, 'install.sh must ensure sipsettings table exists before import');

    // Sokrat MOTD installation after cloning in Step 3
    assert.match(script, /MOTD_SCRIPT="\$INSTALL_DIR\/scripts\/sokrat-motd\.sh"/, 'install.sh must define MOTD_SCRIPT relative to INSTALL_DIR');
    assert.match(script, /cp "\$MOTD_SCRIPT" \/etc\/profile\.d\/sokrat-motd\.sh/, 'install.sh must copy MOTD script to profile.d');

    // Call transfer protection & dongle dialplan sanitization
    assert.match(script, /sed -i '\/dongle restart now\/d' \/etc\/asterisk\/extensions\*\.conf/, 'install.sh must sanitize rogue dongle restart commands');
    assert.match(script, /re\.sub\([^)]*dongle-hangup-cleanup[^)]*\)/, 'install.sh must strip dongle-hangup-cleanup');
    assert.doesNotMatch(script, /same => n,Set\(CHANNEL\(hangup_handler_push\)=dongle-hangup-cleanup,s,1\)/, 'install.sh must not push dongle-hangup-cleanup');
    assert.match(script, /exten => s,1,Goto\(s,process\)/, 'install.sh must branch s,1 to process');
    assert.match(script, /same => n,Set\(DONGLE_TARGET=\$\{DONGLENAME\}\)/, 'install.sh must set DONGLE_TARGET under process');
    assert.match(script, /same => n,Set\(CHANNEL\(hangup_handler_push\)=cdr-cause-capture,s,1\)/, 'install.sh must set cdr-cause-capture under process');
});

test('installer-bundle/install-sokrat.sh prevents duplicate cloning and passes bash syntax validation', () => {
    const rootDir = path.join(__dirname, '..');
    const bundleInstallerPath = path.join(rootDir, 'installer-bundle', 'install-sokrat.sh');
    assert.ok(fs.existsSync(bundleInstallerPath), 'install-sokrat.sh must exist');
    assert.doesNotThrow(() => {
        execSync(`bash -n "${bundleInstallerPath}"`, { cwd: rootDir, stdio: 'pipe' });
    }, 'install-sokrat.sh must pass bash -n syntax check');

    const script = fs.readFileSync(bundleInstallerPath, 'utf8');
    assert.match(script, /SCRIPT_DIR=/, 'install-sokrat.sh must define SCRIPT_DIR dynamically');
    assert.match(script, /PARENT_DIR=/, 'install-sokrat.sh must define PARENT_DIR dynamically');
    assert.match(script, /elif \[ -f "\$PARENT_DIR\/server\.js" \]/, 'install-sokrat.sh must detect existing parent source to prevent duplicate cloning');
    assert.match(script, /elif \[ -f "\$SCRIPT_DIR\/binaries\/node" \]/, 'install-sokrat.sh must look for node binary in SCRIPT_DIR');
    assert.match(script, /if \[ -f "\$SCRIPT_DIR\/binaries\/chan_dongle\.so" \]/, 'install-sokrat.sh must look for chan_dongle.so in SCRIPT_DIR');
    assert.match(script, /sokrat_pkg_install git\b/, 'install-sokrat.sh must ensure git from the bundle at the beginning');
    assert.match(script, /packages\/nodejs-\*\.rpm/, 'install-sokrat.sh must check for offline nodejs RPM');
    assert.match(script, /librnnoise\.so/, 'install-sokrat.sh must check for offline rnnoise library');
    assert.match(script, /binaries\/ffmpeg/, 'install-sokrat.sh must check for offline ffmpeg binary');
    assert.match(script, /cand_pico.*binaries/, 'install-sokrat.sh must check for offline pico2wave binary');
    assert.match(script, /sokrat_pkg_install mod_ssl\b/, 'install-sokrat.sh must take mod_ssl from the offline bundle first');
    assert.match(script, /\/boot\/efi\/EFI\/rocky\/grub\.cfg/, 'install-sokrat.sh must support Rocky Linux UEFI grub path');

    // Call transfer protection & dongle dialplan sanitization
    assert.match(script, /sed -i '\/dongle restart now\/d' \/etc\/asterisk\/extensions\*\.conf/, 'install-sokrat.sh must sanitize rogue dongle restart commands');
    assert.match(script, /re\.sub\([^)]*dongle-hangup-cleanup[^)]*\)/, 'install-sokrat.sh must strip dongle-hangup-cleanup');
    assert.doesNotMatch(script, /same => n,Set\(CHANNEL\(hangup_handler_push\)=dongle-hangup-cleanup,s,1\)/, 'install-sokrat.sh must not push dongle-hangup-cleanup');
    assert.match(script, /exten => s,1,Goto\(s,process\)/, 'install-sokrat.sh must branch s,1 to process');
    assert.match(script, /same => n,Set\(DONGLE_TARGET=\$\{DONGLENAME\}\)/, 'install-sokrat.sh must set DONGLE_TARGET under process');
    assert.match(script, /same => n,Set\(CHANNEL\(hangup_handler_push\)=cdr-cause-capture,s,1\)/, 'install-sokrat.sh must set cdr-cause-capture under process');
});

test('all installers and the safe upgrader use the shared WebRTC PJSIP repair', () => {
    const rootDir = path.join(__dirname, '..');
    const repairPath = path.join(rootDir, 'scripts', 'configure-webrtc-pjsip.sh');
    assert.ok(fs.existsSync(repairPath), 'shared WebRTC repair script must exist');
    assert.doesNotThrow(() => {
        execSync(`bash -n "${repairPath}"`, { cwd: rootDir, stdio: 'pipe' });
    }, 'shared WebRTC repair script must pass bash syntax validation');

    const repair = fs.readFileSync(repairPath, 'utf8');
    assert.match(repair, /bind=0\.0\.0\.0:8088/, 'repair must bind WS to port 8088');
    assert.match(repair, /bind=0\.0\.0\.0:8089/, 'repair must bind WSS to port 8089');
    assert.match(repair, /max_contacts\|10\|16/, 'repair must persist max_contacts=10');
    assert.match(repair, /remove_existing\|no\|18/, 'repair must allow simultaneous registrations');
    assert.match(repair, /keyword='transport'.*transport-wss/s, 'repair must discover WSS extensions');
    assert.doesNotMatch(repair, /Admin@123|sss333/, 'repair must not contain hardcoded credentials');

    for (const relativePath of ['install.sh', path.join('installer-bundle', 'install-sokrat.sh'), path.join('scripts', 'safe-upgrade.sh')]) {
        const script = fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
        assert.match(script, /configure-webrtc-pjsip\.sh/, `${relativePath} must invoke the shared WebRTC repair`);
    }

    const offlineInstaller = fs.readFileSync(path.join(rootDir, 'installer-bundle', 'install-sokrat.sh'), 'utf8');
    assert.doesNotMatch(offlineInstaller, /protocol=wss[\s\S]{0,100}bind=0\.0\.0\.0:5066/, 'offline installer must not bind WSS to port 5066');
});

test('installer-bundle/setup-issabel-asterisk.sh passes syntax validation and does not repeat package or binary installation', () => {
    const rootDir = path.join(__dirname, '..');
    const setupScriptPath = path.join(rootDir, 'installer-bundle', 'setup-issabel-asterisk.sh');
    assert.ok(fs.existsSync(setupScriptPath), 'setup-issabel-asterisk.sh must exist');
    assert.doesNotThrow(() => {
        execSync(`bash -n "${setupScriptPath}"`, { cwd: rootDir, stdio: 'pipe' });
    }, 'setup-issabel-asterisk.sh must pass bash -n syntax check');

    const script = fs.readFileSync(setupScriptPath, 'utf8');

    // The whole bundle is synced exactly once, and never by force-reinstalling
    // (--replacepkgs) or downgrading (--oldpackage) the host's packages.
    assert.strictEqual((script.match(/^sokrat_rpm_sync\s*$/gm) || []).length, 1, 'setup-issabel-asterisk.sh must sync the bundle exactly once');
    assert.doesNotMatch(script, /rpm -Uvh[^\n]*--oldpackage[^\n]*(RPM_DIR|all-rpms)[^\n]*\/\*\.rpm/, 'setup-issabel-asterisk.sh must not downgrade the host to the bundle');

    // Verify chan_dongle installation goes through the shared guarded helper.
    assert.match(script, /dongle_module_install_bundle "\$SCRIPT_DIR\/binaries\/chan_dongle\.so"/, 'setup-issabel-asterisk.sh must install chan_dongle through the shared helper');

    // Verify core binary installation is not erroneously nested
    assert.match(script, /packages\/nodejs-\*\.rpm/, 'setup-issabel-asterisk.sh must check for offline nodejs RPM');
    assert.match(script, /librnnoise\.so/, 'setup-issabel-asterisk.sh must install rnnoise libraries');
    assert.match(script, /func_rnnoise\.so/, 'setup-issabel-asterisk.sh must install func_rnnoise.so module');
    assert.match(script, /sokrat_extract_prereqs "\$SCRIPT_DIR"/, 'setup-issabel-asterisk.sh must unpack through the shared helper');
    assert.match(fs.readFileSync(path.join(rootDir, 'installer-bundle', 'bundle-lib.sh'), 'utf8'), /--exclude="binaries\/chan_dongle\.so"/, 'the unpack helper must protect patched chan_dongle.so from tar overwrite');
    assert.match(script, /load => chan_sip\.so/, 'setup-issabel-asterisk.sh must use valid Asterisk load => directive syntax');
    assert.doesNotMatch(script, /if \[ -f "\$SCRIPT_DIR\/binaries\/node" \]; then[\s\S]*if \[ -f "\$SCRIPT_DIR\/binaries\/node" \]; then/, 'setup-issabel-asterisk.sh must not nest binary installations inside duplicate node checks');
});

test('inbound call webhook is wired to the asterisk database and fires on dongle Newchannel', () => {
    const rootDir = path.join(__dirname, '..');
    const serverPath = path.join(rootDir, 'server.js');
    assert.ok(fs.existsSync(serverPath), 'server.js must exist');

    const server = fs.readFileSync(serverPath, 'utf8');

    // Schema + installer seeding of the webhook settings keys
    const sql = fs.readFileSync(path.join(rootDir, 'backend', 'install_db.sql'), 'utf8');
    assert.match(sql, /'webhook_incoming_call_enabled'/, 'install_db.sql must seed webhook_incoming_call_enabled');
    assert.match(sql, /'webhook_incoming_call_url'/, 'install_db.sql must seed webhook_incoming_call_url');
    assert.match(sql, /'webhook_incoming_call_secret'/, 'install_db.sql must seed webhook_incoming_call_secret');

    for (const installer of ['install.sh', path.join('installer-bundle', 'install-sokrat.sh')]) {
        const s = fs.readFileSync(path.join(rootDir, installer), 'utf8');
        assert.match(s, /'webhook_incoming_call_url'/, `${installer} must seed webhook settings`);
    }

    const safeUpgrade = fs.readFileSync(path.join(rootDir, 'scripts', 'safe-upgrade.sh'), 'utf8');
    assert.match(safeUpgrade, /webhook_incoming_call_enabled/, 'safe-upgrade.sh must seed webhook settings idempotently');

    // The reporting pool points at the CDR database, so webhook reads/writes must use
    // a PBX-schema connection (`asteriskPool`) or they would hit the wrong schema.
    const loader = server.match(/async function loadWebhookConfigFromDb\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(loader, 'server.js must define loadWebhookConfigFromDb');
    assert.match(loader[0], /asteriskPool|database:\s*ASTERISK_DB/,
        'loadWebhookConfigFromDb must use the asterisk-schema pool (dashboard_settings lives in the asterisk schema)');

    const saveHandler = server.match(/app\.post\('\/api\/settings\/webhook',[\s\S]*?\n\}\);/);
    assert.ok(saveHandler, 'server.js must define POST /api/settings/webhook');
    assert.match(saveHandler[0], /asteriskPool|database:\s*ASTERISK_DB/,
        'POST /api/settings/webhook must write through the asterisk-schema pool');

    // API surface
    assert.match(server, /app\.get\('\/api\/settings\/webhook', requireAuth/, 'server.js must expose GET /api/settings/webhook');
    assert.match(server, /app\.post\('\/api\/settings\/webhook\/test', requireAuth/, 'server.js must expose POST /api/settings/webhook/test');
    assert.match(saveHandler[0], /isSuperAdmin\(req\)/, 'webhook settings must be restricted to super admin');

    // Trigger on inbound GSM calls
    const newChannelBlock = server.match(/if \(event\.Event === 'Newchannel'\)\s*\{[\s\S]{0,2000}?broadcastTrunkStatus\(\);\s*\}/);
    assert.ok(newChannelBlock, 'server.js must have a Newchannel AMI handler');
    assert.match(newChannelBlock[0], /extractDongleIdFromChannel\(event\.Channel\)/, 'Newchannel handler must detect dongle channels');
    assert.match(newChannelBlock[0], /fireInboundCallWebhook\(/, 'Newchannel handler must fire the inbound call webhook for dongle calls');

    // Payload contract + signing
    const fire = server.match(/function fireInboundCallWebhook\([\s\S]*?\n\}/);
    assert.ok(fire, 'server.js must define fireInboundCallWebhook');
    for (const field of ['event', 'caller_number', 'called_number', 'dongle', 'ring_extensions', 'timestamp']) {
        assert.match(fire[0], new RegExp(field), `webhook payload must include ${field}`);
    }
    // Signing lives in the shared delivery module so both streams and the test
    // button sign identically.
    const delivery = fs.readFileSync(path.join(rootDir, 'lib', 'webhook-delivery.js'), 'utf8');
    assert.match(delivery, /createHmac\('sha256'/, 'webhook must support HMAC-SHA256 signing');
    assert.match(delivery, /X-Sokrat-Signature/, 'webhook must send the X-Sokrat-Signature header');
    assert.match(fire[0], /deliverWebhook\(/, 'the inbound webhook must go through the shared retrying delivery');
    assert.match(fire[0], /recordWebhookDelivery\(/, 'the inbound webhook must record its last delivery result');
    assert.match(server, /resolveInboundRingExtensions/, 'webhook must resolve ring extensions from the inbound route');
    assert.match(server, /\`asterisk\`\.\`ringgroups\`/, 'ring extension resolution must read FreePBX ring groups');

    // Numbers must be forwarded verbatim: the receiving CRM owns normalization,
    // so no E.164/national reformatting may be introduced in the webhook path.
    assert.match(fire[0], /caller_number:\s*callerNumber \|\| ''/, 'caller_number must be forwarded as-is');
    assert.match(fire[0], /called_number:\s*calledNumber \|\| ''/, 'called_number must be forwarded as-is');
    assert.doesNotMatch(fire[0], /normalizeCidNumber|toE164|\+20|replace\([^)]*\\\\D/, 'fireInboundCallWebhook must not normalize or reformat numbers');
    assert.match(newChannelBlock[0], /fireInboundCallWebhook\(event\.CallerIDNum, calledNum, inboundDongleId\)/, 'caller number must be the raw AMI CallerIDNum');
    assert.match(newChannelBlock[0], /event\.Exten \|\| event\.ConnectedLineNum/, 'called number must be the raw AMI dialed value');

    // Cached config must be loaded at boot
    assert.match(server, /await loadWebhookConfigFromDb\(\)/, 'server.js must load webhook config at startup');

    // UI
    const sidebar = fs.readFileSync(path.join(rootDir, 'views', 'sidebar.ejs'), 'utf8');
    assert.match(sidebar, /id="webhookModal"/, 'sidebar must contain the webhook modal');
    assert.match(sidebar, /function openWebhookModal\(\)/, 'sidebar must define openWebhookModal');
    assert.match(sidebar, /function saveWebhookSettings\(event\)/, 'sidebar must define saveWebhookSettings');
    assert.match(sidebar, /function testWebhook\(\)/, 'sidebar must define testWebhook');
    assert.match(sidebar, /\/api\/settings\/webhook/, 'sidebar must call the webhook settings API');
    // Saving with the secret field untouched must keep the stored secret: the API
    // only returns a mask, so posting an empty string would strip the signature.
    assert.match(sidebar, /else if \(!secretSaved\) payload\.secret = '';/, 'saving must not erase a stored webhook secret');
    assert.match(sidebar, /secretEl\.dataset\.secretSaved/, 'the dialog must track whether a secret is stored');
});

test('offline installer packages and binaries are present in installer-bundle', () => {
    const rootDir = path.join(__dirname, '..');
    const packagesDir = path.join(rootDir, 'installer-bundle', 'packages');
    const binariesDir = path.join(rootDir, 'installer-bundle', 'binaries');

    assert.ok(fs.existsSync(packagesDir), 'installer-bundle/packages must exist');
    assert.ok(fs.existsSync(binariesDir), 'installer-bundle/binaries must exist');

    // Check packages
    const pkgFiles = fs.readdirSync(packagesDir);
    assert.ok(pkgFiles.some(f => f.startsWith('nodejs-') && f.endsWith('.rpm')), 'nodejs RPM must be present in packages');
    assert.ok(pkgFiles.some(f => f.startsWith('zerotier-one-') && f.endsWith('.rpm')), 'zerotier-one RPM must be present in packages');
    assert.ok(pkgFiles.some(f => f.startsWith('tailscale') && f.endsWith('.rpm')), 'tailscale RPM must be present in packages');
    assert.ok(pkgFiles.includes('sokrat-softphone.tar.gz'), 'sokrat-softphone.tar.gz must be present in packages');
    assert.ok(pkgFiles.includes('sokrat-push-gateway.tar.gz'), 'sokrat-push-gateway.tar.gz must be present in packages');

    // Check RNNoise and ffmpeg binaries
    const binFiles = fs.readdirSync(binariesDir);
    assert.ok(binFiles.some(f => f.startsWith('librnnoise.so')), 'librnnoise must be present in binaries');
    assert.ok(binFiles.includes('func_rnnoise.so'), 'func_rnnoise.so must be present in binaries');
    assert.ok(binFiles.includes('rnnoise.h'), 'rnnoise.h must be present in binaries');
    assert.ok(binFiles.includes('ffmpeg.tar.gz'), 'ffmpeg.tar.gz must be present in binaries');
});

test('all installers start the overlay VPN daemons and wait for ZeroTier readiness', () => {
    const rootDir = path.join(__dirname, '..');
    for (const rel of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const script = fs.readFileSync(path.join(rootDir, rel), 'utf8');
        assert.match(script, /start_overlay_service zerotier-one\.service "ZeroTier" \/var\/lib\/zerotier-one\/zerotier-one\.port/, `${rel} must start ZeroTier and wait for its port file`);
        assert.match(script, /start_overlay_service tailscaled\.service "Tailscale"/, `${rel} must start Tailscale`);
        assert.match(script, /systemctl start "\$unit"/, `${rel} must start the unit, not only enable it`);
        assert.doesNotMatch(script, /systemctl enable zerotier-one\.service >\/dev\/null 2>&1 \|\| true\n    systemctl enable tailscaled\.service/, `${rel} must not only enable the daemons`);
    }

    const setup = fs.readFileSync(path.join(rootDir, 'installer-bundle/setup-issabel-asterisk.sh'), 'utf8');
    assert.match(setup, /systemctl start zerotier-one\.service/, 'the offline bundle must start ZeroTier');
    assert.match(setup, /systemctl start tailscaled\.service/, 'the offline bundle must start Tailscale');
    assert.match(setup, /\[ -s \/var\/lib\/zerotier-one\/zerotier-one\.port \]/, 'the offline bundle must wait for the ZeroTier port file');
});

test('install.sh and uninstall.sh pass bash syntax validation', () => {
    const rootDir = path.join(__dirname, '..');
    assert.doesNotThrow(() => {
        execSync('bash -n install.sh', { cwd: rootDir, stdio: 'pipe' });
    }, 'install.sh must pass bash -n syntax check');

    assert.doesNotThrow(() => {
        execSync('bash -n uninstall.sh', { cwd: rootDir, stdio: 'pipe' });
    }, 'uninstall.sh must pass bash -n syntax check');
});

test('scripts/safe-upgrade.sh passes bash syntax validation and includes non-destructive schema and dialplan updates', () => {
    const rootDir = path.join(__dirname, '..');
    const upgradeScriptPath = path.join(rootDir, 'scripts', 'safe-upgrade.sh');
    assert.ok(fs.existsSync(upgradeScriptPath), 'safe-upgrade.sh must exist');
    assert.doesNotThrow(() => {
        execSync(`bash -n "${upgradeScriptPath}"`, { cwd: rootDir, stdio: 'pipe' });
    }, 'safe-upgrade.sh must pass bash -n syntax check');

    const script = fs.readFileSync(upgradeScriptPath, 'utf8');
    assert.match(script, /backend\/install_db\.sql/, 'safe-upgrade.sh must apply install_db.sql schema');
    assert.match(script, /ensure_db_column/, 'safe-upgrade.sh must define ensure_db_column migration');
    assert.match(script, /ensure_db_column "gsm_dongles" "dynamic_enabled"/, 'safe-upgrade.sh must ensure gsm_dongles.dynamic_enabled');
    assert.match(script, /ensure_db_column "gsm_dongles" "mapping_override"/, 'safe-upgrade.sh must ensure gsm_dongles.mapping_override');
    assert.match(script, /ensure_db_column "employee_extras" "is_group_admin"/, 'safe-upgrade.sh must ensure employee_extras.is_group_admin');
    assert.match(script, /chan_dongle\.patch/, 'safe-upgrade.sh must apply chan_dongle.patch');
    assert.match(script, /re\.sub\([^)]*dongle-hangup-cleanup[^)]*\)/, 'safe-upgrade.sh must sanitize dongle-hangup-cleanup');
    assert.match(script, /sed -i '\/dongle restart now\/d'/, 'safe-upgrade.sh must strip rogue dongle restart triggers');
    assert.match(script, /exten => s,1,Goto\(s,process\)/, 'safe-upgrade.sh must sanitize from-dongle-custom with process label');
    assert.match(script, /Set\(DONGLE_TARGET=\$\{DONGLENAME\}\)/, 'safe-upgrade.sh must set DONGLE_TARGET');
    assert.match(script, /Set\(CHANNEL\(hangup_handler_push\)=cdr-cause-capture,s,1\)/, 'safe-upgrade.sh must set cdr-cause-capture');
});

test('scripts/retrieve-backups.sh passes bash syntax validation and supports snapshot listing and streaming', () => {
    const rootDir = path.join(__dirname, '..');
    const retrieveScriptPath = path.join(rootDir, 'scripts', 'retrieve-backups.sh');
    assert.ok(fs.existsSync(retrieveScriptPath), 'retrieve-backups.sh must exist');
    assert.doesNotThrow(() => {
        execSync(`bash -n "${retrieveScriptPath}"`, { cwd: rootDir, stdio: 'pipe' });
    }, 'retrieve-backups.sh must pass bash -n syntax check');

    const script = fs.readFileSync(retrieveScriptPath, 'utf8');
    assert.match(script, /--stream/, 'retrieve-backups.sh must support streaming mode');
    assert.match(script, /--list/, 'retrieve-backups.sh must support list mode');
    assert.match(script, /sha256sum/, 'retrieve-backups.sh must generate checksums');
    assert.match(script, /tar -czf/, 'retrieve-backups.sh must compress archives with tar');

    const listOutput = execSync(`bash "${retrieveScriptPath}" --list`, { cwd: rootDir, encoding: 'utf8' });
    assert.match(listOutput, /Available Backup Snapshots/, 'retrieve-backups.sh --list should output snapshot table');
});

test('chan_dongle bundle omits the unsupported CCWA status query', () => {
    const rootDir = path.join(__dirname, '..');
    const binary = fs.readFileSync(path.join(rootDir, 'installer-bundle', 'binaries', 'chan_dongle.so'));

    assert.equal(binary.includes(Buffer.from('AT+CCWA=1,2,1')), false, 'bundle binary must not contain the removed CCWA status query');
});

test('chan_dongle supports a per-device serial baud rate', () => {
    const rootDir = path.join(__dirname, '..');
    const patch = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle.patch'), 'utf8');
    const conf = fs.readFileSync(path.join(rootDir, 'dongle.conf'), 'utf8');
    const binary = fs.readFileSync(path.join(rootDir, 'installer-bundle', 'binaries', 'chan_dongle.so'));

    assert.match(patch, /ast_variable_retrieve \(cfg, cat, "baud"\)/, 'patch must parse a per-device baud setting');
    assert.match(patch, /opentty_baud/, 'patch must open tty ports with the configured baud');
    assert.match(patch, /case 57600: return B57600;/, 'patch must support 57600 baud');
    assert.match(conf, /baud is per-device/, 'template must document the per-device baud option');
    assert.ok(binary.includes(Buffer.from('BaudSetting')), 'bundle binary must expose the configured baud');
});

test('SMS autodelete is disabled in the template and the driver exposes storage indices', () => {
    const rootDir = path.join(__dirname, '..');
    const conf = fs.readFileSync(path.join(rootDir, 'dongle.conf'), 'utf8');
    const patch = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle.patch'), 'utf8');
    const binary = fs.readFileSync(path.join(rootDir, 'installer-bundle', 'binaries', 'chan_dongle.so'));

    assert.match(conf, /^autodeletesms=no\b/m, 'template must keep SMS for app-side deletion');
    assert.match(patch, /Got full SMS from %s: '%s'; \[ref=%d, index=%u\]/, 'patch must log the full SMS index');
    assert.ok(binary.includes(Buffer.from('Got full SMS from %s: \'%s\'; [ref=%d, index=%u]')), 'bundle binary must include the indexed full-SMS log');
});

test('chan_dongle CLCC answer polling is packaged for every install path', () => {
    const rootDir = path.join(__dirname, '..');
    const patchPath = path.join(rootDir, 'asterisk', 'chan_dongle-clcc-poll.patch');
    assert.ok(fs.existsSync(patchPath), 'standalone CLCC polling patch must exist');
    const patch = fs.readFileSync(patchPath, 'utf8');
    assert.match(patch, /AT\+CLCC/, 'patch must poll AT+CLCC');
    assert.match(patch, /Huawei firmware does not reliably emit/, 'patch must document the missing ^CONN event');
    assert.match(patch, /last_clcc_check/, 'patch must rate-limit the CLCC poll');

    const series = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle-series'), 'utf8')
        .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    assert.ok(series.includes('chan_dongle-clcc-poll.patch'), 'mandatory series must include CLCC polling');
    assert.equal(series[0], 'chan_dongle.patch', 'canonical patch must be applied first');

    const binaryPath = path.join(rootDir, 'installer-bundle', 'binaries', 'chan_dongle.so');
    const binary = fs.readFileSync(binaryPath);
    assert.ok(binary.length > 200000, 'bundle binary must be present and non-empty');
});

test('voice activation and the release pin are packaged for all install paths', () => {
    const rootDir = path.join(__dirname, '..');
    const patch = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle-voice-enable.patch'), 'utf8');
    assert.match(patch, /AT\^CVOICE=0/, 'patch must activate voice');
    assert.doesNotMatch(patch, /strstr\(pvt->model, "E173"\)/, 'voice activation must not be E173-only');
    assert.match(patch, /Enabling voice with AT\^CVOICE=0/, 'patch must enable voice for every dongle');
    assert.match(patch, /E173_VOICE_MAX_ATTEMPTS/, 'patch must bound retries');

    const series = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle-series'), 'utf8');
    assert.match(series, /^chan_dongle-voice-enable\.patch$/m, 'mandatory series must include voice enable');

    const helper = fs.readFileSync(path.join(rootDir, 'scripts', 'dongle-module.sh'), 'utf8');
    const pin = helper.match(/SOKRAT_CHAN_DONGLE_BUNDLE_SHA256="([0-9a-f]{64})"/);
    assert.ok(pin, 'shared helper must pin the release bundle digest');
    const binary = fs.readFileSync(path.join(rootDir, 'installer-bundle', 'binaries', 'chan_dongle.so'));
    assert.equal(crypto.createHash('sha256').update(binary).digest('hex'), pin[1],
        'release pin must match the shipped bundle');
    assert.ok(binary.includes(Buffer.from('Enabling voice with AT^CVOICE=0')), 'bundle binary must include generic voice activation');
});


test('chan_dongle forensic logging is packaged and active in the release bundle', () => {
    const rootDir = path.join(__dirname, '..');
    const patch = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle-forensic-logging.patch'), 'utf8');
    assert.match(patch, /AT\+CMEE=1/, 'modem errors must carry numeric CME codes');
    assert.match(patch, /at_trace_dump/, 'patch must dump the AT trace on failures');
    assert.match(patch, /"\+CMGR:", "\+CUSD:"/, 'SMS and USSD content must be redacted from the trace');
    assert.doesNotMatch(patch, /^\+.*ast_log\s*\(\s*[^,"]*\?\s*LOG_/m,
        'LOG_* macros expand to several arguments and must not be chosen with ?:');

    const series = fs.readFileSync(path.join(rootDir, 'asterisk', 'chan_dongle-series'), 'utf8')
        .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    assert.ok(series.indexOf('chan_dongle-forensic-logging.patch') > series.indexOf('chan_dongle-sim-quarantine.patch'),
        'forensic logging applies on top of the SIM quarantine series');

    const binary = fs.readFileSync(path.join(rootDir, 'installer-bundle', 'binaries', 'chan_dongle.so'));
    for (const marker of ['AT trace (', 'modem replied', 'AT+CMEE=1', 'SIM status changed']) {
        assert.ok(binary.includes(Buffer.from(marker)), `bundle binary must include "${marker}"`);
    }
    assert.ok(!binary.includes(Buffer.from('AT+CMEE=0')), 'bundle must not request bare ERROR replies');
});

test('ring group member column is widened so large groups are not truncated by MySQL', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'backend', 'install_db.sql'), 'utf8');
    assert.match(
        sql,
        /ALTER TABLE `asterisk`\.`ringgroups` MODIFY `grplist` VARCHAR\(1024\) NOT NULL/,
        'install_db.sql must widen ringgroups.grplist to 1024'
    );
    assert.match(
        sql,
        /CHARACTER_MAXIMUM_LENGTH[\s\S]{0,400}TABLE_NAME = 'ringgroups'[\s\S]{0,200}COLUMN_NAME = 'grplist'[\s\S]{0,200}BETWEEN 1 AND 1023/,
        'the widen must be conditional so repeated installs and upgrades are no-ops'
    );
    const upgrader = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'safe-upgrade.sh'), 'utf8');
    assert.match(upgrader, /backend\/install_db\.sql/, 'the upgrader must apply the widened schema');
});
