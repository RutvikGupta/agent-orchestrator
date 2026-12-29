// Codex's API-billing fallback: a Codex task that its plan's usage limit stops continues on API
// billing when an API-key login is set up (api-billing.mjs, retry.mjs, the codex-delegate relay's
// --api-key-home). The CLI runs against temporary folders and the fake relay; the last test runs the
// real codex-delegate relay against a fake `codex` binary. No test calls the real API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CODEX_RELAY = path.join(REPO_ROOT, 'skills', 'codex-delegate', 'scripts', 'relay.mjs');
const FAKE_KEY = 'sk-fake-fallback-7Qx9-not-a-real-key';
const LIMIT = { status: 'failed', finalMessage: 'Could not finish.', error: "You've hit your usage limit. Try again at 20:00." };

// The fallback login, as `CODEX_HOME=~/.codex-api codex login --with-api-key` writes it.
function apiLogin(f) {
  const home = path.join(f.root, 'home', '.codex-api');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: FAKE_KEY }), { mode: 0o600 });
  return home;
}

const argvOf = (dir) => readJson(path.join(dir, 'invocation.json')).argv;
const flagValues = (argv, flag) => argv.flatMap((arg, i) => (argv[i - 1] === flag ? [arg] : []));
// A Codex turn whose tokens cost more than the standard tier's budget.
const COSTLY_TURN = { type: 'turn.completed', usage: { input_tokens: 50_000_000, cached_input_tokens: 0, output_tokens: 100_000 } };
const attemptDir = (run, id, n) => path.join(run.dir, 'tasks', id, `attempt-${n}`);

// Every file under `dir` that holds the fake key, but the login that the user wrote.
function filesWithKey(dir, except) {
  return fs.readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, name))
    .filter((file) => file !== except && fs.statSync(file).isFile() && fs.readFileSync(file).includes(FAKE_KEY));
}

test('without the fallback login a Codex usage limit stops as before', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT });
  const row = await f.finished(run, 'limited');
  assert.equal(row.limitHit, true);
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /limited \(codex\) stopped on a usage limit: ping the user/);
  assert.doesNotMatch(waited.stdout, /API billing/);
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: codex reached a usage limit\. Ping the user once/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  assert.equal(fs.existsSync(path.join(f.state, 'codex-plan-limit.json')), false);
  const agents = await f.command(['agents']);
  assert.match(agents.stdout, /Codex API-billing fallback: absent \(no API-key login in ~\/\.codex-api; set up: mkdir -p ~\/\.codex-api && printenv OPENAI_API_KEY \| CODEX_HOME=~\/\.codex-api codex login --with-api-key\)/);
});

test('with the fallback login, wait continues the same session on API billing and shows it', async (t) => {
  const f = await fixture(t);
  const home = apiLogin(f);
  const agents = await f.json(['agents']);
  assert.deepEqual(agents.codexApiFallback, { home, configured: true, off: false });
  assert.doesNotMatch(JSON.stringify(agents), new RegExp(FAKE_KEY));
  assert.match((await f.command(['agents'])).stdout, /Codex API-billing fallback: configured \(API-key login in ~\/\.codex-api\)/);

  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued limited on API billing: Codex's plan allowance ran out \(attempt 2, same session\)/);
  assert.doesNotMatch(waited.stdout, /ping the user/);

  // The relay gets the login's folder and the same session; the orchestrator passes no key.
  const second = attemptDir(run, 'limited', 2);
  const argv = argvOf(second);
  assert.equal(argv[argv.indexOf('--api-key-home') + 1], home);
  assert.equal(argv[argv.indexOf('--session') + 1], 'fixture-codex');
  const envKeys = readJson(path.join(second, 'invocation.json')).envKeys;
  assert.ok(!envKeys.includes('CODEX_API_KEY') && !envKeys.includes('OPENAI_API_KEY'), envKeys.join(' '));
  assert.match(fs.readFileSync(path.join(second, 'orch-brief.md'), 'utf8'), /This turn runs on API billing/);
  assert.equal(argvOf(attemptDir(run, 'limited', 1)).includes('--api-key-home'), false);

  const task = readJson(f.taskFile(run, 'limited'));
  assert.deepEqual(task.attemptBilling, { 2: 'api' });
  assert.equal(task.attemptReasons[2], 'retry');
  assert.equal(task.apiBilling.attempt, 2);
  const marker = readJson(path.join(f.state, 'codex-plan-limit.json'));
  assert.equal(marker.run, run.id);
  assert.equal(marker.task, 'limited');
  assert.equal(marker.attempt, 1);

  const row = await f.finished(run, 'limited');
  assert.equal(row.state, 'completed');
  assert.equal(row.billing, 'api');
  assert.deepEqual(row.attempts.map((a) => [a.n, a.billing ?? null, a.limitHit]), [[2, 'api', false], [1, null, true]]);
  // The stopped attempt continued: it is not a counted failure.
  assert.equal(row.failureCount, 0);
  const line = 'Codex plan allowance ran out, continued on API billing (attempt 2)';
  const status = await f.command(['status', run.id]);
  assert.ok(status.stdout.includes(`limited: ${line}`), status.stdout);
  assert.match(status.stdout, /attempts: 1 codex standard, 2 codex standard \(API billing\)/);

  // Dollars: the API attempt's are billed, the plan attempt's stay an estimate.
  const cost = await f.json(['cost', run.id, 'limited']);
  assert.ok(cost.billedUsd > 0 && cost.billedUsd < cost.usd, JSON.stringify(cost));
  assert.match((await f.command(['cost', run.id, 'limited'])).stdout, /billed: \$\d+\.\d\d of it ran on API billing/);
  const stats = await f.json(['stats', run.id]);
  assert.ok(stats.byAgent[0].billedUsd > 0, JSON.stringify(stats.byAgent));
  assert.match((await f.command(['stats', run.id])).stdout, /COST +BILLED/);

  const result = await f.command(['result', run.id, 'limited']);
  assert.ok(result.stdout.includes(`billing: ${line}`), result.stdout);
  assert.doesNotMatch(result.stdout, /USAGE LIMIT/);

  // The task's later attempts stay on API billing while the plan's window has not reset.
  const again = await f.command(['start', run.id, 'limited', '--agent', 'codex', '--tier', 'standard', '--brief', f.brief('again', {})]);
  assert.match(again.stdout, /note: billing: this task stays on API billing until Codex's plan window resets/);
  await f.finished(run, 'limited');
  assert.equal(argvOf(attemptDir(run, 'limited', 3)).includes('--api-key-home'), true);

  // A new Codex task right after the limit starts on API billing; a Claude task is unchanged.
  const fresh = await f.command(['start', run.id, 'fresh', '--agent', 'codex', '--tier', 'standard', '--why', 'Fan-out after a limit', '--brief', f.brief('fresh', {})]);
  assert.match(fresh.stdout, /note: billing: Codex's plan allowance ran out recently, so this attempt starts on API billing/);
  await f.finished(run, 'fresh');
  assert.equal(argvOf(attemptDir(run, 'fresh', 1)).includes('--api-key-home'), true);
  await f.start(run, 'claude-task');
  await f.finished(run, 'claude-task');
  assert.equal(argvOf(attemptDir(run, 'claude-task', 1)).includes('--api-key-home'), false);

  // The key is in no file the run wrote: not in briefs, arguments, events, results or state.
  assert.deepEqual(filesWithKey(f.root, path.join(home, 'auth.json')), []);
});

test('result continues a limit stop at once instead of closing it', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT });
  await f.finished(run, 'limited');
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: Codex's plan allowance ran out, so the task continues on API billing in attempt 2; wait for it/);
  const task = readJson(f.taskFile(run, 'limited'));
  assert.equal(task.attempt, 2);
  assert.equal(task.closedAt, null);
  assert.equal((await f.finished(run, 'limited')).state, 'completed');
});

test('an API attempt that also stops for quota stops for good and tells the user', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT });
  await f.finished(run, 'limited');
  // The continuation's brief has no fake-relay comment: its relay reads FAKE_RELAY_CONFIG.
  const quota = JSON.stringify({ status: 'failed', finalMessage: 'Stopped.', error: 'Quota exceeded. Check your plan and billing details.' });
  // wait exits 5 when the second stop needs attention.
  const waited = await f.command(['wait', run.id, '--timeout', '20s'], { code: 5, env: { FAKE_RELAY_CONFIG: quota } });
  assert.match(waited.stdout, /continued limited on API billing/);
  const row = await f.finished(run, 'limited');
  assert.equal(row.limitHit, true);
  assert.equal(row.billing, 'api');
  const again = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(again.stdout, /limited \(codex\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 2);
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: Codex stopped on API billing too \(the API key's quota or billing\)\. Tell the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 2);
});

test('the off switch keeps the stop as before', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const off = { AGENT_ORCH_CODEX_API_FALLBACK: '0' };
  assert.match((await f.command(['agents'], { env: off })).stdout, /Codex API-billing fallback: off \(AGENT_ORCH_CODEX_API_FALLBACK=0\)/);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT, env: off });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '1s'], { env: off });
  assert.match(waited.stdout, /limited \(codex\) stopped on a usage limit: ping the user/);
  const result = await f.command(['result', run.id, 'limited'], { env: off });
  assert.match(result.stdout, /USAGE LIMIT: codex reached a usage limit\. Ping the user once/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
});

test('an untrusted task never continues on API billing', async (t) => {
  const f = await fixture(t);
  const home = apiLogin(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT, flags: ['--untrusted'] });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /limited \(codex\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  // Nor does a new untrusted task during the cooldown after another task's limit.
  writeJson(path.join(f.state, 'codex-plan-limit.json'), { at: new Date().toISOString(), resetsAt: null, run: run.id, task: 'other', attempt: 1 });
  await f.start(run, 'later', { agent: 'codex', flags: ['--untrusted'] });
  await f.finished(run, 'later');
  assert.equal(argvOf(attemptDir(run, 'later', 1)).includes('--api-key-home'), false);
  assert.deepEqual(filesWithKey(f.root, path.join(home, 'auth.json')), []);
});

test('sandboxed tasks are denied the fallback login, at its default and its configured place', async (t) => {
  const f = await fixture(t);
  const moved = path.join(f.root, 'elsewhere', 'codex-api');
  const env = { AGENT_ORCH_CODEX_API_HOME: moved };
  const logins = [path.join(f.root, 'home', '.codex-api', 'auth.json'), path.join(moved, 'auth.json')];
  const run = await f.newRun();
  // Codex: an --untrusted task's sandbox profile denies reading both.
  const codex = await f.start(run, 'untrusted', { agent: 'codex', flags: ['--untrusted'], env });
  await f.finished(run, 'untrusted');
  const denied = [];
  const codexArgv = readJson(path.join(codex.outDir, 'invocation.json')).argv;
  codexArgv.forEach((arg, i) => { if (codexArgv[i - 1] === '--deny-read') denied.push(arg); });
  for (const login of logins) assert.ok(denied.includes(login), `${login} not in ${denied.join(' ')}`);
  // Claude: a sandboxed task gets Read, Edit and Write deny rules for both.
  const claude = await f.start(run, 'claude', { flags: ['--read-only', '--offline'], env });
  await f.finished(run, 'claude');
  const claudeArgv = readJson(path.join(claude.outDir, 'invocation.json')).argv;
  for (const login of logins) for (const tool of ['Read', 'Edit', 'Write']) assert.ok(claudeArgv.includes(`${tool}(/${login})`), `${tool}(/${login})`);
});

test('the plan-limit marker lapses after its cooldown or the reported reset', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  const marker = path.join(f.state, 'codex-plan-limit.json');
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const cases = [
    ['recent', { at: ago(1), resetsAt: null }, true],
    ['cooled', { at: ago(31), resetsAt: null }, false],
    ['reset', { at: ago(5), resetsAt: ago(1) }, false],
  ];
  for (const [id, record, api] of cases) {
    writeJson(marker, { ...record, run: run.id, task: 'other', attempt: 1 });
    await f.start(run, id, { agent: 'codex' });
    await f.finished(run, id);
    assert.equal(argvOf(attemptDir(run, id, 1)).includes('--api-key-home'), api, id);
  }
});

test('the tier budget still applies: past it the stop stays for the user', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  const costly = { ...LIMIT, extraEvents: [COSTLY_TURN] };
  await f.start(run, 'costly', { agent: 'codex', config: costly });
  await f.finished(run, 'costly');
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /did not continue costly on API billing: it has spent \$\d+ of its \$\d+\.\d\d budget/);
  assert.equal(readJson(f.taskFile(run, 'costly')).attempt, 1);
  const result = await f.command(['result', run.id, 'costly']);
  assert.match(result.stdout, /USAGE LIMIT: Codex's plan allowance ran out and the task was not continued on API billing: it has spent/);
});

test('the continuation keeps the relay options, and a relay run untrusted never continues', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  // Options for the relay itself go after `--`: one task is untrusted only there.
  await f.start(run, 'kept', { agent: 'codex', config: LIMIT, flags: ['--read-only', '--timeout', '2m', '--', '--web-search', 'disabled'] });
  await f.start(run, 'guarded', { agent: 'codex', config: LIMIT, flags: ['--read-only', '--timeout', '2m', '--', '--web-search', 'disabled', '--untrusted'] });
  await f.finished(run, 'kept');
  await f.finished(run, 'guarded');
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued kept on API billing: Codex's plan allowance ran out \(attempt 2, same session\)/);
  assert.doesNotMatch(waited.stdout, /continued guarded/);
  assert.match(waited.stdout, /guarded \(codex\) stopped on a usage limit: ping the user/);
  await f.finished(run, 'kept');
  const argv = argvOf(attemptDir(run, 'kept', 2));
  assert.ok(argv.includes('--read-only'), argv.join(' '));
  assert.deepEqual(flagValues(argv, '--timeout'), ['2m']);
  assert.deepEqual(flagValues(argv, '--web-search'), ['disabled']);
  assert.deepEqual(flagValues(argv, '--session'), ['fixture-codex']);
  assert.equal(flagValues(argv, '--api-key-home').length, 1);

  assert.equal(readJson(f.taskFile(run, 'guarded')).attempt, 1);
  assert.match((await f.command(['result', run.id, 'guarded'])).stdout, /USAGE LIMIT: codex reached a usage limit\. Ping the user once/);
  // Nor does a new task whose relay is untrusted start on API billing after the limit.
  assert.ok(fs.existsSync(path.join(f.state, 'codex-plan-limit.json')));
  const later = await f.start(run, 'later', { agent: 'codex', flags: ['--', '--untrusted'] });
  await f.finished(run, 'later');
  assert.equal(argvOf(later.outDir).includes('--api-key-home'), false);
});

test('a result read while wait continues the stop never undoes the new attempt', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT });
  await f.finished(run, 'limited');
  // Hold `result` after it read attempt 1, as it is about to claim the continuation itself
  // (fixtures/pause-at-write.cjs).
  const marker = path.join(f.root, 'result-paused');
  const preload = fileURLToPath(new URL('./fixtures/pause-at-write.cjs', import.meta.url));
  const env = { NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, TEST_PAUSE_SCRIPT: 'orch\\.mjs$', TEST_PAUSE_SUB: 'result', TEST_PAUSE_FILE: '[\\\\/]tasks[\\\\/]limited[\\\\/]api-billing-1\\.json$', TEST_PAUSE_MARKER: marker };
  const reading = f.command(['result', run.id, 'limited'], { env });
  await eventually(() => fs.existsSync(marker), 'result did not reach the claim');
  // Meanwhile `wait` continues the task and saves attempt 2.
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued limited on API billing/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 2);
  fs.writeFileSync(`${marker}.release`, '');
  const result = await reading;
  assert.match(result.stdout, /USAGE LIMIT: Codex's plan allowance ran out, so the task continues on API billing in attempt 2/);
  const task = readJson(f.taskFile(run, 'limited'));
  assert.equal(task.attempt, 2);
  assert.equal(task.closedAt ?? null, null);
});

test('a continuation without a session reruns the brief its attempt ran, or refuses when that is gone', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  // The stop comes before Codex reported a session.
  const stop = JSON.stringify({ ...LIMIT, noSession: true });
  const begin = async (id) => {
    const brief = path.join(f.root, `${id}-brief.md`);
    fs.writeFileSync(brief, `Brief A for ${id}: add the left wing.\n`);
    await f.json(['start', run.id, id, '--agent', 'codex', '--tier', 'standard', '--why', 'Exercises the fallback', '--brief', brief], { env: { FAKE_RELAY_CONFIG: stop } });
    assert.equal((await f.finished(run, id)).session ?? null, null);
    return brief;
  };
  const changed = await begin('changed');
  const gone = await begin('gone');
  // After the attempts started, one brief's source changes; the other's source and saved copy go.
  fs.writeFileSync(changed, 'Brief B: delete the right wing.\n');
  fs.rmSync(gone);
  fs.rmSync(path.join(attemptDir(run, 'gone', 1), 'orch-brief.md'));
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued changed on API billing: Codex's plan allowance ran out \(attempt 2, a fresh session\)/);
  const ran = fs.readFileSync(path.join(attemptDir(run, 'changed', 2), 'orch-brief.md'), 'utf8');
  assert.doesNotMatch(ran, /Brief B/);
  assert.match(ran, /^Brief A for changed: add the left wing\.\n\nAn earlier attempt of this task stopped on Codex's plan usage limit/);
  assert.equal(ran.split('\n## Messages').length, 2, 'the orchestrator notes appear once');
  assert.equal(argvOf(attemptDir(run, 'changed', 2)).includes('--session'), false);
  assert.match(waited.stdout, /did not continue gone on API billing: the brief its stopped attempt ran cannot be read/);
  assert.equal(readJson(f.taskFile(run, 'gone')).attempt, 1);
  assert.match((await f.command(['result', run.id, 'gone'])).stdout, /USAGE LIMIT: Codex's plan allowance ran out and the task was not continued on API billing: the brief its stopped attempt ran cannot be read/);
});

test('the budget counts what the tasks it started spent, as cost does', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  await f.start(run, 'lead', { agent: 'codex', config: LIMIT });
  await f.finished(run, 'lead');
  // A task `lead` started, in a run of its own, that spent more than lead's budget.
  const as = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('helpers', as);
  await f.start(child, 'helper', { agent: 'codex', config: { extraEvents: [COSTLY_TURN] }, env: as });
  await f.finished(child, 'helper');
  const cost = await f.json(['cost', run.id, 'lead']);
  assert.equal(cost.over, true);
  assert.ok(cost.ownUsd < cost.budget, `lead alone spent ${cost.ownUsd} of ${cost.budget}`);
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /did not continue lead on API billing: it has spent \$\d+ of its \$\d+\.\d\d budget/);
  assert.equal(readJson(f.taskFile(run, 'lead')).attempt, 1);
});

test('when start refuses the continuation, the refusal is recorded and wait falls back to the ordinary stop', async (t) => {
  const f = await fixture(t);
  apiLogin(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'codex', config: LIMIT });
  await f.finished(run, 'limited');
  // Another task writes in the same checkout, so startTask refuses the continuation with StartRefused.
  const blocker = await f.start(run, 'blocker', { agent: 'claude', config: { hold: true } });
  await f.ready(blocker);
  const waited = await f.command(['wait', run.id, 'limited', '--timeout', '1s']);
  assert.match(waited.stdout, /did not continue limited on API billing: task blocker is already writing/);
  assert.match(waited.stdout, /limited \(codex\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  // A second wait does not retry or repeat the refusal.
  const again = await f.command(['wait', run.id, 'limited', '--timeout', '1s']);
  assert.doesNotMatch(again.stdout, /did not continue limited/);
  assert.match(again.stdout, /limited \(codex\) stopped on a usage limit: ping the user/);
  // Reading result closes the refused stop instead of leaving it open.
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: Codex's plan allowance ran out and the task was not continued on API billing: task blocker is already writing/);
  assert.ok(readJson(f.taskFile(run, 'limited')).closedAt);
  f.release(blocker);
  await f.finished(run, 'blocker');
});

test('real codex-delegate relay hands the saved key to Codex through its environment only', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-api-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const work = path.join(root, 'work');
  const apiHome = path.join(root, 'codex-api');
  for (const dir of [bin, work, apiHome]) fs.mkdirSync(dir, { recursive: true });
  const login = path.join(apiHome, 'auth.json');
  fs.writeFileSync(login, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: FAKE_KEY }), { mode: 0o600 });
  // The fake codex records its arguments and whether it got the key, never the key itself.
  fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.179.0'); process.exit(0); }
const hash = require('node:crypto').createHash('sha256').update(process.env.CODEX_API_KEY || '').digest('hex');
fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({ args, gotKey: hash === ${JSON.stringify(crypto.createHash('sha256').update(FAKE_KEY).digest('hex'))}, codexHome: process.env.CODEX_HOME }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-thread-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
`, { mode: 0o755 });
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Say done.\n');
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: root, CODEX_HOME: path.join(root, 'codex'), AGENT_ORCH_HOME: path.join(root, 'state') };
  delete env.CODEX_API_KEY;
  delete env.OPENAI_API_KEY;
  const relay = (name, extra, code = 0) => {
    const out = path.join(root, name);
    const mock = path.join(root, `${name}.mock.json`);
    const r = spawnSync(process.execPath, [CODEX_RELAY, '--cd', work, '--out-dir', out, '--brief', brief, ...extra], { env: { ...env, MOCK_OUT: mock }, encoding: 'utf8' });
    assert.equal(r.status, code, `${r.stdout}\n${r.stderr}`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(FAKE_KEY), 'the key reached the relay output');
    return { r, out, mock: fs.existsSync(mock) ? readJson(mock) : null };
  };

  const billed = relay('billed', ['--api-key-home', apiHome, '--session', 'cx-thread-1']);
  assert.equal(billed.mock.gotKey, true);
  // CODEX_HOME stays the user's own, so the session resumes and config, hooks and MCP are kept.
  assert.equal(billed.mock.codexHome, path.join(root, 'codex'));
  assert.ok(!billed.mock.args.some((arg) => arg.includes(FAKE_KEY)));
  assert.ok(billed.mock.args.includes('shell_environment_policy.filters.CODEX_API_KEY="exclude"'), billed.mock.args.join(' '));
  assert.ok(billed.mock.args.includes('resume'), billed.mock.args.join(' '));
  const result = readJson(path.join(billed.out, 'result.json'));
  assert.equal(result.billing, 'api');
  assert.equal(result.apiKeyHome, apiHome);
  assert.match(billed.r.stdout, new RegExp(`billing: API key from ${apiHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // With --scrub-env the shell filter still applies after the scrub table.
  const scrubbed = relay('scrubbed', ['--api-key-home', apiHome, '--scrub-env']);
  assert.equal(scrubbed.mock.gotKey, true);
  assert.ok(scrubbed.mock.args.includes('shell_environment_policy.filters.CODEX_API_KEY="exclude"'));

  const plan = relay('plan', []);
  assert.equal(plan.mock.gotKey, false);
  // The task's name reaches Codex's shells under `inherit = "core"` too; the key goes in no argument.
  Object.assign(env, { AGENT_ORCH_RUN: 'demo-run', AGENT_ORCH_TASK: 'demo "task"', AGENT_ORCH_DEPTH: '1', AGENT_ORCH_DEMO_TOKEN: 'never-in-argv' });
  for (const [name, extra] of [['named', []], ['named-clean', ['--clean-env', '--keep-env', 'MOCK_OUT']], ['named-resumed', ['--session', 'cx-thread-1']]]) {
    const { args } = relay(name, extra).mock;
    for (const setting of ['RUN="demo-run"', 'TASK="demo \\"task\\""', 'DEPTH="1"']) {
      const at = args.indexOf(`shell_environment_policy.set.AGENT_ORCH_${setting}`);
      assert.ok(at > args.indexOf('resume') && args[at - 1] === '-c', `${name}: ${args.join(' ')}`);
    }
    assert.ok(!args.some((arg) => arg.includes('never-in-argv')), name);
  }
  assert.equal(readJson(path.join(plan.out, 'result.json')).billing, undefined);

  // Refused cleanly, before Codex starts: an untrusted run, and a folder with no API-key login.
  const untrusted = relay('untrusted', ['--api-key-home', apiHome, '--untrusted'], 2);
  assert.match(untrusted.r.stderr, /--api-key-home cannot be combined with --untrusted/);
  assert.equal(untrusted.mock, null);
  const empty = path.join(root, 'empty-home');
  fs.mkdirSync(empty);
  const missing = relay('missing', ['--api-key-home', empty], 2);
  assert.match(missing.r.stderr, /holds no API-key login; sign it in with: printenv OPENAI_API_KEY \| CODEX_HOME=.* codex login --with-api-key/);
  assert.equal(missing.mock, null);

  assert.deepEqual(filesWithKey(root, login), []);
});
