'use strict';

// Source-level regressions for the call startup / teardown review: run against
// the pinned upstream tree with the complete mandatory patch series applied.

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

// Comments and strings masked so assertions see only code.
function code(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"/g, match => match.replace(/[^\n]/g, ' '));
}

function body(source, name) {
  const masked = code(source);
  // Allow #if/#else signature variants between the name and the body.
  const signature = new RegExp(`^[^\\n;{}()]*\\b${name}\\s*\\([^;{}]*?\\)\\s*(?:#[^\\n]*\\n[^\\n#{;]*)*\\{`, 'm').exec(masked);
  assert.ok(signature, `missing definition ${name}`);
  let index = masked.indexOf('{', signature.index), depth = 1;
  for (++index; index < masked.length && depth; ++index) {
    if (masked[index] === '{') ++depth;
    if (masked[index] === '}') --depth;
  }
  return masked.slice(signature.index, index);
}

function patchedSource(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-lock-order-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const origin = process.env.DONGLE_SOURCE_REPO || '/usr/src/asterisk-chan-dongle';
  if (!fs.existsSync(origin)) return null;
  const archive = spawnSync('git', ['-C', origin, 'archive', pinned], { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(archive.status, 0, archive.stderr?.toString());
  run('tar', ['-xf', '-', '-C', temp], { input: archive.stdout });
  run('bash', ['-c', 'source "$1"; cd "$2"; dongle_module_apply_source_patches "$3" "$4"', 'lock-order',
    path.join(root, 'scripts/dongle-module.sh'), temp,
    path.join(root, 'asterisk/chan_dongle.patch'), path.join(temp, 'patch.log')]);
  return file => fs.readFileSync(path.join(temp, file), 'utf8');
}

test('channel callbacks invoked with the channel locked never block on pvt->lock', t => {
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const channel = read('channel.c');
  for (const name of ['channel_hangup', 'channel_answer', 'channel_digit_begin', 'channel_call', 'channel_read', 'channel_write']) {
    const fn = body(channel, name);
    assert.doesNotMatch(fn, /ast_mutex_lock\s*\(\s*&pvt->lock\s*\)/, `${name} must not block on pvt->lock while the channel is locked`);
    assert.match(fn, /ast_mutex_trylock\s*\(\s*&pvt->lock\s*\)[\s\S]*CHANNEL_DEADLOCK_AVOIDANCE\s*\(\s*channel\s*\)/, `${name} must back off the channel lock`);
  }
  for (const name of ['channel_hangup', 'channel_answer', 'channel_digit_begin', 'channel_call']) {
    assert.match(body(channel, name), /ast_channel_tech_pvt\s*\(\s*channel\s*\)\s*!=\s*cpvt/, `${name} must re-check ownership after backing off`);
  }
  const call = body(channel, 'channel_call');
  const sleep = call.indexOf('usleep');
  assert.ok(sleep > 0 && call.lastIndexOf('ast_mutex_unlock', sleep) > call.lastIndexOf('ast_mutex_trylock', sleep),
    'the post-hangup settle wait must run without pvt->lock');
});

test('hold never writes audio outside the device lock', t => {
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const indicate = body(read('channel.c'), 'channel_indicate');
  assert.doesNotMatch(indicate, /timing_write\s*\(/, 'channel_indicate must not write frames itself');
});

test('connect cancels stale SMS input on a non-blocking port before the monitor starts', t => {
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const start = body(read('chan_dongle.c'), 'pvt_start');
  const nonblock = start.indexOf('O_NONBLOCK');
  const cancel = start.indexOf('write_all_ex');
  const monitor = start.indexOf('start_monitor');
  assert.ok(nonblock > 0 && cancel > nonblock && monitor > cancel, 'O_NONBLOCK, then ESC CR, then start_monitor');
  assert.match(read('chan_dongle.c'), /cancel_input\[\] = "\\x1b\\r"/);
});

test('an incoming call whose PBX fails to start is released on the radio', t => {
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const fn = body(read('at_response.c'), 'start_pbx');
  const failure = fn.slice(fn.indexOf('ast_pbx_start'));
  assert.match(failure, /PVT_NO_CHANS\s*\(\s*pvt\s*\)[\s\S]*at_enqueue_hangup\s*\(\s*&pvt->sys_chan\s*,\s*call_idx\s*\)/,
    'CHUP only when no other call is tracked');
});

test('lock-order patch is mandatory and shipped in the bundle', () => {
  const series = fs.readFileSync(path.join(root, 'asterisk', 'chan_dongle-series'), 'utf8')
    .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  assert.ok(series.indexOf('chan_dongle-call-lock-order.patch') > series.indexOf('chan_dongle-forensic-logging.patch'));
  const binary = fs.readFileSync(path.join(root, 'installer-bundle', 'binaries', 'chan_dongle.so'));
  assert.ok(binary.includes(Buffer.from('call already released by the device during hangup')));
  assert.ok(binary.includes(Buffer.from('Unowned incoming call idx')));
});

test('a garbled call event or unqueueable SMS notification never tears the session down', t => {
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const source = read('at_response.c');
  for (const name of ['at_response_orig', 'at_response_conn']) {
    const fn = body(source, name);
    const parse = fn.slice(fn.indexOf('sscanf'));
    const failure = parse.slice(0, parse.indexOf('}') + 1);
    assert.doesNotMatch(failure, /return\s+-1/, `${name} parse failure must not end the session`);
    assert.match(failure, /return\s+0/);
  }
  assert.match(body(source, 'at_response_orig').slice(body(source, 'at_response_orig').indexOf('sscanf')), /request_clcc\s*\(\s*pvt\s*\)/);
  for (const name of ['at_response_cmti', 'at_response_cdsi']) {
    const fn = body(source, name);
    const failure = fn.slice(fn.indexOf('at_enqueue_retrieve_sms'));
    assert.doesNotMatch(failure.slice(0, failure.indexOf('}') + 1), /return\s+-1/, `${name} must leave the SMS in storage`);
  }
});

test('the unreachable CLCC dead-call pass stays unreachable', t => {
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const fn = body(read('at_response.c'), 'at_response_clcc');
  const beforePass = fn.slice(0, fn.indexOf('if(all == held)'));
  assert.match(beforePass, /return\s+0\s*;\s*\}\s*$/,
    'the CLCC loop must keep exiting with return: the dead-cpvt pass would release INIT dials on the post-ATD CLCC');
});

test('event tolerance patch is mandatory and shipped in the bundle', () => {
  const series = fs.readFileSync(path.join(root, 'asterisk', 'chan_dongle-series'), 'utf8')
    .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  assert.ok(series.indexOf('chan_dongle-event-tolerance.patch') > series.indexOf('chan_dongle-call-lock-order.patch'));
  const binary = fs.readFileSync(path.join(root, 'installer-bundle', 'binaries', 'chan_dongle.so'));
  assert.ok(binary.includes(Buffer.from('reconciling with CLCC')));
  assert.ok(binary.includes(Buffer.from('left in modem storage')));
});

test('reload DSP reuse patch is mandatory, last in the series and shipped in the bundle', t => {
  const series = fs.readFileSync(path.join(root, 'asterisk', 'chan_dongle-series'), 'utf8')
    .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  assert.equal(series[series.length - 1], 'chan_dongle-reload-dsp-reuse.patch');
  const read = patchedSource(t);
  if (!read) return t.skip('set DONGLE_SOURCE_REPO to a local chan_dongle checkout');
  const fn = body(read('chan_dongle.c'), 'pvt_dsp_setup');
  const keep = fn.indexOf('return');
  assert.ok(keep > 0 && keep < fn.indexOf('ast_dsp_new'), 'an unchanged mode must return before allocating');
  assert.ok(fn.indexOf('ast_dsp_free') < fn.indexOf('ast_dsp_new'), 'the old detector is released before a replacement is built');
  assert.doesNotMatch(fn, /CONF_SHARED\s*\(\s*pvt\s*,\s*dtmf\s*\)/, 'compare against the live mode, not the stored config');
});
