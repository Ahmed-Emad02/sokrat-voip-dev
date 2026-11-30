'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pinned = '7db8e75bc2b7c81b173e1bb465e376e64a70319a';
function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...options });
  assert.equal(result.error, undefined, `${program}: ${result.error?.message}`);
  assert.equal(result.status, 0, `${program} ${args.join(' ')}\n${result.stdout || ''}${result.stderr || ''}`);
  return result.stdout;
}
function withoutIncludes(source) {
  return source.replace(/^\s*#\s*include[^\n]*$/gm, '');
}
// Extract complete definitions, byte-for-byte, rather than copying business
// logic into the fixture. Strings/comments are masked only for brace matching.
function definition(source, name) {
  source = source.replace('__attribute__ ((format(printf, 4, 5))) ', '').replace('__attribute__ ((format(printf, 2, 3))) ', '');
  const masked = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    match => match.replace(/[^\n]/g, ' '));
  const signature = new RegExp(`^[^\\n;{}()]*\\b${name}\\s*\\([^;{}]*?\\)\\s*\\{`, 'm').exec(masked);
  assert.ok(signature, `Missing compiled driver definition: ${name}`);
  const start = signature.index;
  let index = masked.indexOf('{', start), depth = 1;
  for (++index; index < masked.length && depth; ++index) {
    if (masked[index] === '{') ++depth;
    if (masked[index] === '}') --depth;
  }
  assert.equal(depth, 0, `Unbalanced driver definition: ${name}`);
  return source.slice(start, index) + '\n';
}

test('lifecycle hardening regressions from the compiled released functions', { timeout: 60000 }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-lifecycle-evidence-'));
  console.log('evidence directory: ' + temp);
  const source = path.join(temp, 'source');
  fs.mkdirSync(source);
  const origin = process.env.DONGLE_SOURCE_REPO || '/usr/src/asterisk-chan-dongle';
  assert.ok(fs.existsSync(origin), `Set DONGLE_SOURCE_REPO to a local checkout containing ${pinned}; no network or modem is used`);
  const archive = spawnSync('git', ['-C', origin, 'archive', pinned], { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(archive.status, 0, archive.stderr?.toString());
  run('tar', ['-xf', '-', '-C', source], { input: archive.stdout });
  // These misleading legacy markers must never skip a real patch.
  fs.appendFileSync(path.join(source, 'chan_dongle.c'), '\n/* skipping this poll; pvt->restart_time = when; */\n');
  run('bash', ['-c', 'source "$1"; cd "$2"; dongle_module_apply_source_patches "$3" "$4"', 'driver-behavior',
    path.join(root, 'scripts/dongle-module.sh'), source,
    path.join(root, 'asterisk/chan_dongle.patch'), path.join(temp, 'patch.log')]);
  const read = file => fs.readFileSync(path.join(source, file), 'utf8');
  const headers = ['ringbuffer.h', 'mixbuffer.h', 'dc_config.h', 'at_command.h', 'at_response.h', 'at_queue.h', 'cpvt.h', 'chan_dongle.h'];
  fs.writeFileSync(path.join(temp, 'driver-types.inc'), headers.map(file => withoutIncludes(read(file))).join('\n'));
  const functions = [
    ['chan_dongle.c', ['restate_name', 'pvt_time4restate', 'pvt_try_restate', 'pvt_on_remove_last_channel', 'pvt_dsp_setup', 'pvt_reconfigure', 'pvt_enabled', 'pvt_state_base', 'monitor_timeout']],
    ['at_command.c', ['at_write_teardown', 'at_abort_pending_sms', 'at_hangup_immediality', 'at_sim_check_if_idle', 'at_enqueue_ping', 'at_enqueue_pdu', 'at_enqueue_clcc', 'at_fill_generic_cmd_va', 'at_fill_generic_cmd', 'at_enqueue_generic', 'at_enqueue_dtmf', 'at_enqueue_initialization']],
    ['cpvt.c', ['init_pipe', 'cpvt_alloc', 'cpvt_free', 'pvt_find_cpvt']],
    ['channel.c', ['queue_control_channel', 'queue_hangup', 'disactivate_call', 'activate_call', 'change_channel_state']],
    ['at_response.c', ['request_clcc', 'at_response_busy', 'at_response_sms_prompt', 'at_response_clcc', 'at_response_conn', 'at_init_complete', 'at_response_ok', 'log_cmd_response_error', 'at_response_error', 'at_sim_status', 'at_sim_check_response', 'at_response']],
    ['at_parse.c', ['mark_line', 'at_parse_csq', 'at_parse_clcc']],
  ];
  let code = ['ringbuffer.c', 'mixbuffer.c', 'at_queue.c'].map(file => withoutIncludes(read(file))).join('\n');
  for (const [file, names] of functions) for (const name of names) code += definition(read(file), name);
  fs.writeFileSync(path.join(temp, 'driver-code.inc'), code);
  const executable = path.join(temp, 'behavior');
  run(process.env.CC || 'cc', ['-std=gnu11', '-O1', '-g', '-Werror=implicit-function-declaration', '-fsanitize=address,undefined', '-fno-omit-frame-pointer', '-I', temp,
    path.join(__dirname, 'fixtures/review-lifecycle-repro.c'), '-o', executable]);
  const output = run(executable, [], { env: { ...process.env, ASAN_OPTIONS: 'detect_leaks=1:halt_on_error=1', UBSAN_OPTIONS: 'halt_on_error=1' } });
  assert.equal(output.trim(), 'lifecycle hardening: ok');
});
