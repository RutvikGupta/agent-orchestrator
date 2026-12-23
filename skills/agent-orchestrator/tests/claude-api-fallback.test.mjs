// Claude's API-billing fallback: a delegated Claude task that a claude.ai plan's usage limit stops
// continues on API billing when a mode-0600 key file is set up (api-billing.mjs, retry.mjs, and
// claude-delegate's --api-key-home / api-key-helper.mjs). While Claude is signed in on API billing
// (no plan), nothing changes. All tests use local fake relays or a fake `claude` binary; no test
// calls the real API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';
import { claudeSignIn } from '../scripts/lib/api-billing.mjs';
import { claudeLimits } from '../scripts/lib/limits.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLAUDE_RELAY = path.join(REPO_ROOT, 'skills', 'claude-delegate', 'scripts', 'relay.mjs');
const CLAUDE_HELPER = path.join(REPO_ROOT, 'skills', 'claude-delegate', 'scripts', 'api-key-helper.mjs');
const FAKE_KEY = 'sk-ant-fake-fallback-9Kp3-not-a-real-key';
const LIMIT = { status: 'failed', finalMessage: 'Could not finish.', error: "You've hit your session limit · resets 3:45pm" };

const PLAN_AUTH = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'team' };
const CONSOLE_API_AUTH = { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' };
const KEY_API_AUTH = { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' };
const BEDROCK_AUTH = { loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' };

function setClaudeAuth(f, status) {
  const payload = JSON.stringify(status);
  fs.writeFileSync(
    path.join(f.root, 'probe-bin', 'claude'),
    `#!/bin/sh\ncase "$1" in --version) echo "2.1.353 (Claude Code)" ;; auth) printf '%s\\n' ${JSON.stringify(payload)} ;; agents) echo '[]' ;; *) exit 1 ;; esac\n`,
    { mode: 0o755 },
  );
}

// Writes the fallback key file as the documented setup command writes it (mode 0600 inside 0700).
function apiKeySetup(f, { mode = 0o600, dir = path.join(f.root, 'home', '.claude-api'), key = FAKE_KEY } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'api-key');
  fs.writeFileSync(file, `${key}\n`, { mode });
  fs.chmodSync(file, mode);
  return { home: dir, file };
}

const argvOf = (dir) => readJson(path.join(dir, 'invocation.json')).argv;
const flagValues = (argv, flag) => argv.flatMap((arg, i) => (argv[i - 1] === flag ? [arg] : []));
const attemptDir = (run, id, n) => path.join(run.dir, 'tasks', id, `attempt-${n}`);

// Every file under `dir` that holds the fake key, other than the user's key file.
function filesWithKey(dir, except) {
  return fs.readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, name))
    .filter((file) => file !== except && fs.lstatSync(file).isFile() && fs.readFileSync(file).includes(FAKE_KEY));
}

test('without the key file, a Claude plan usage limit stops as before', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  const row = await f.finished(run, 'limited');
  assert.equal(row.limitHit, true);
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  assert.doesNotMatch(waited.stdout, /API billing/);
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: claude reached a usage limit\. Ping the user once/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  assert.equal(fs.existsSync(path.join(f.state, 'claude-plan-limit.json')), false);
  const agents = await f.command(['agents']);
  assert.match(agents.stdout, /Claude API-billing fallback: absent \(no API key in ~\/\.claude-api\/api-key; set up: printenv ANTHROPIC_API_KEY \| \(umask 077 && mkdir -p ~\/\.claude-api && chmod 700 ~\/\.claude-api && cat > ~\/\.claude-api\/api-key && chmod 600 ~\/\.claude-api\/api-key\)\)/);
});

test('while Claude is on API billing (even with a key file present), nothing changes and agents says not needed', async (t) => {
  const f = await fixture(t);
  const { home, file } = apiKeySetup(f);
  for (const [label, auth] of [
    ['console-oauth', CONSOLE_API_AUTH],
    ['console-oauth-with-sub', { ...CONSOLE_API_AUTH, subscriptionType: 'team' }],
    ['api-key', KEY_API_AUTH],
    ['api-key-with-sub', { ...KEY_API_AUTH, subscriptionType: 'team' }],
    ['api-key-helper-with-sub', { loggedIn: true, authMethod: 'api_key_helper', apiProvider: 'firstParty', subscriptionType: 'team' }],
    ['bedrock', BEDROCK_AUTH],
    ['bedrock-with-sub', { ...BEDROCK_AUTH, subscriptionType: 'team' }],
  ]) {
    setClaudeAuth(f, auth);
    const agentsJson = await f.json(['agents']);
    assert.equal(agentsJson.claudeApiFallback.signIn, 'api', label);
    assert.equal(agentsJson.claudeApiFallback.ready, false, label);
    assert.equal(agentsJson.claudeApiFallback.configured, true, label);
    assert.doesNotMatch(JSON.stringify(agentsJson), new RegExp(FAKE_KEY));
    const agents = await f.command(['agents']);
    assert.match(agents.stdout, /Claude API-billing fallback: not needed: Claude is on API billing/, label);
    assert.doesNotMatch(agents.stdout, new RegExp(FAKE_KEY));
  }

  // Tasks behave identically to before: no --api-key-home, no attemptBilling, no continuation, no cooldown file.
  setClaudeAuth(f, CONSOLE_API_AUTH);
  const run = await f.newRun();
  await f.start(run, 'normal', { agent: 'claude' });
  await f.finished(run, 'normal');
  assert.equal(argvOf(attemptDir(run, 'normal', 1)).includes('--api-key-home'), false);
  assert.equal(readJson(f.taskFile(run, 'normal')).attemptBilling, undefined);

  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  assert.doesNotMatch(waited.stdout, /continued limited on API billing/);
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: claude reached a usage limit\. Ping the user once/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  assert.equal(fs.existsSync(path.join(f.state, 'claude-plan-limit.json')), false);
  assert.equal(fs.existsSync(path.join(run.dir, 'tasks', 'limited', 'api-billing-1.json')), false);
  assert.deepEqual(filesWithKey(f.root, file), []);

  // Even if a stale cooldown marker exists, API-billing sign-in ignores it.
  writeJson(path.join(f.state, 'claude-plan-limit.json'), { at: new Date().toISOString(), resetsAt: null, run: run.id, task: 'other', attempt: 1 });
  await f.start(run, 'after-stale', { agent: 'claude' });
  await f.finished(run, 'after-stale');
  assert.equal(argvOf(attemptDir(run, 'after-stale', 1)).includes('--api-key-home'), false);
  assert.equal(home, path.join(f.root, 'home', '.claude-api'));
});

test('with a Claude plan sign-in and key file, wait continues the same session on API billing and shows it', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  const { home, file } = apiKeySetup(f);
  const agents = await f.json(['agents']);
  assert.deepEqual(agents.claudeApiFallback, { home, configured: true, off: false, signIn: 'plan', ready: true });
  assert.doesNotMatch(JSON.stringify(agents), new RegExp(FAKE_KEY));
  assert.match((await f.command(['agents'])).stdout, /Claude API-billing fallback: configured \(API key in ~\/\.claude-api\/api-key\)/);

  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued limited on API billing: Claude's plan allowance ran out \(attempt 2, same session\)/);
  assert.doesNotMatch(waited.stdout, /ping the user/);

  // The relay gets the key folder and the same session; the orchestrator puts no key in env or argv.
  const second = attemptDir(run, 'limited', 2);
  const argv = argvOf(second);
  assert.equal(argv[argv.indexOf('--api-key-home') + 1], home);
  assert.equal(argv[argv.indexOf('--session') + 1], 'fixture-claude');
  const envKeys = readJson(path.join(second, 'invocation.json')).envKeys;
  assert.ok(!envKeys.includes('ANTHROPIC_API_KEY') && !envKeys.includes('ANTHROPIC_AUTH_TOKEN'), envKeys.join(' '));
  assert.match(fs.readFileSync(path.join(second, 'orch-brief.md'), 'utf8'), /This turn runs on API billing/);
  assert.equal(argvOf(attemptDir(run, 'limited', 1)).includes('--api-key-home'), false);

  const task = readJson(f.taskFile(run, 'limited'));
  assert.deepEqual(task.attemptBilling, { 2: 'api' });
  assert.equal(task.attemptReasons[2], 'retry');
  assert.equal(task.apiBilling.agent, 'claude');
  assert.equal(task.apiBilling.attempt, 2);
  const marker = readJson(path.join(f.state, 'claude-plan-limit.json'));
  assert.equal(marker.run, run.id);
  assert.equal(marker.task, 'limited');
  assert.equal(marker.attempt, 1);

  const row = await f.finished(run, 'limited');
  assert.equal(row.state, 'completed');
  assert.equal(row.billing, 'api');
  assert.deepEqual(row.attempts.map((a) => [a.n, a.billing ?? null, a.limitHit]), [[2, 'api', false], [1, null, true]]);
  // The stopped attempt continued: it is not a counted failure.
  assert.equal(row.failureCount, 0);
  const line = 'Claude plan allowance ran out, continued on API billing (attempt 2)';
  const status = await f.command(['status', run.id]);
  assert.ok(status.stdout.includes(`limited: ${line}`), status.stdout);
  assert.match(status.stdout, /attempts: 1 claude complex, 2 claude complex \(API billing\)/);

  // Dollars: the API attempt's are billed, the plan attempt's stay an estimate.
  const cost = await f.json(['cost', run.id, 'limited']);
  assert.ok(cost.billedUsd > 0 && cost.billedUsd < cost.usd, JSON.stringify(cost));
  assert.match((await f.command(['cost', run.id, 'limited'])).stdout, /billed: \$\d+\.\d\d of it ran on API billing after Claude's plan allowance ran out/);
  const stats = await f.json(['stats', run.id]);
  assert.ok(stats.byAgent[0].billedUsd > 0, JSON.stringify(stats.byAgent));
  assert.match((await f.command(['stats', run.id])).stdout, /COST +BILLED/);

  const result = await f.command(['result', run.id, 'limited']);
  assert.ok(result.stdout.includes(`billing: ${line}`), result.stdout);
  assert.doesNotMatch(result.stdout, /USAGE LIMIT/);

  // The task's later attempts stay on API billing while the plan's window has not reset.
  const again = await f.command(['start', run.id, 'limited', '--agent', 'claude', '--tier', 'complex', '--brief', f.brief('again', {})]);
  assert.match(again.stdout, /note: billing: this task stays on API billing until Claude's plan window resets/);
  await f.finished(run, 'limited');
  assert.equal(argvOf(attemptDir(run, 'limited', 3)).includes('--api-key-home'), true);

  // A new Claude task right after the limit starts on API billing; a Codex task is unchanged.
  const fresh = await f.command(['start', run.id, 'fresh', '--agent', 'claude', '--tier', 'complex', '--why', 'Fan-out after a limit', '--brief', f.brief('fresh', {})]);
  assert.match(fresh.stdout, /note: billing: Claude's plan allowance ran out recently, so this attempt starts on API billing/);
  await f.finished(run, 'fresh');
  assert.equal(argvOf(attemptDir(run, 'fresh', 1)).includes('--api-key-home'), true);
  await f.start(run, 'codex-task', { agent: 'codex' });
  await f.finished(run, 'codex-task');
  assert.equal(argvOf(attemptDir(run, 'codex-task', 1)).includes('--api-key-home'), false);

  // Once the plan window has reset, resuming the same Claude session back on the plan passes --allow-account-switch.
  const expired = new Date(Date.now() - 60_000).toISOString();
  const saved = readJson(f.taskFile(run, 'limited'));
  writeJson(f.taskFile(run, 'limited'), { ...saved, apiBilling: { ...saved.apiBilling, at: new Date(Date.now() - 35 * 60_000).toISOString(), resetsAt: expired } });
  writeJson(path.join(f.state, 'claude-plan-limit.json'), { at: new Date(Date.now() - 35 * 60_000).toISOString(), resetsAt: expired, run: run.id, task: 'limited', attempt: 1 });
  await f.command(['start', run.id, 'limited', '--agent', 'claude', '--tier', 'complex', '--brief', f.brief('back-to-plan', {}), '--', '--session', 'fixture-claude']);
  await f.finished(run, 'limited');
  const backArgv = argvOf(attemptDir(run, 'limited', 4));
  assert.equal(backArgv.includes('--api-key-home'), false);
  assert.equal(backArgv.includes('--allow-account-switch'), true);

  // The key is in no file the run wrote: not in briefs, arguments, events, results or state.
  assert.deepEqual(filesWithKey(f.root, file), []);
});

test('result continues a Claude limit stop at once instead of closing it', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: Claude's plan allowance ran out, so the task continues on API billing in attempt 2; wait for it/);
  const task = readJson(f.taskFile(run, 'limited'));
  assert.equal(task.attempt, 2);
  assert.equal(task.closedAt, null);
  assert.equal((await f.finished(run, 'limited')).state, 'completed');
});

test('a Claude API attempt that stops for credit balance or billing stops for good and tells the user', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const quota = JSON.stringify({ status: 'failed', finalMessage: 'Stopped.', error: 'Credit balance too low · Add funds: https://platform.claude.com/settings/billing' });
  const waited = await f.command(['wait', run.id, '--timeout', '20s'], { code: 5, env: { FAKE_RELAY_CONFIG: quota } });
  assert.match(waited.stdout, /continued limited on API billing/);
  const row = await f.finished(run, 'limited');
  assert.equal(row.limitHit, true);
  assert.equal(row.billing, 'api');
  const again = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(again.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 2);
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: Claude stopped on API billing too \(the API key's quota or billing\)\. Tell the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 2);
});

test('the Claude off switch keeps the stop as before', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const off = { AGENT_ORCH_CLAUDE_API_FALLBACK: '0' };
  assert.match((await f.command(['agents'], { env: off })).stdout, /Claude API-billing fallback: off \(AGENT_ORCH_CLAUDE_API_FALLBACK=0\)/);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT, env: off });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '1s'], { env: off });
  assert.match(waited.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  const result = await f.command(['result', run.id, 'limited'], { env: off });
  assert.match(result.stdout, /USAGE LIMIT: claude reached a usage limit\. Ping the user once/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
});

test('a group- or world-readable key file is refused', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  const { file } = apiKeySetup(f, { mode: 0o644 });
  for (const [mode, label] of [[0o644, '0644'], [0o640, '0640'], [0o604, '0604']]) {
    fs.chmodSync(file, mode);
    const agents = await f.command(['agents']);
    assert.match(agents.stdout, new RegExp(`Claude API-billing fallback: absent \\(~\\/\\.claude-api\\/api-key has mode ${label}, readable by others — refused; run: chmod 600`), label);
    assert.doesNotMatch(agents.stdout, new RegExp(FAKE_KEY));
    const agentsJson = await f.json(['agents']);
    assert.equal(agentsJson.claudeApiFallback.configured, false, label);
    assert.equal(agentsJson.claudeApiFallback.insecure, true, label);
    assert.equal(agentsJson.claudeApiFallback.ready, false, label);
  }

  fs.chmodSync(file, 0o644);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  assert.deepEqual(filesWithKey(f.root, file), []);
});

test('an untrusted Claude task never continues on API billing', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  const { file } = apiKeySetup(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT, flags: ['--untrusted'] });
  await f.finished(run, 'limited');
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  // Nor does a new untrusted task during the cooldown after another task's limit.
  writeJson(path.join(f.state, 'claude-plan-limit.json'), { at: new Date().toISOString(), resetsAt: null, run: run.id, task: 'other', attempt: 1 });
  await f.start(run, 'later', { agent: 'claude', flags: ['--untrusted'] });
  await f.finished(run, 'later');
  assert.equal(argvOf(attemptDir(run, 'later', 1)).includes('--api-key-home'), false);
  assert.deepEqual(filesWithKey(f.root, file), []);
});

test('sandboxed tasks of every agent are denied the Claude fallback key file, at its default and configured place', async (t) => {
  const f = await fixture(t);
  const moved = path.join(f.root, 'elsewhere', 'claude-api');
  const env = { AGENT_ORCH_CLAUDE_API_HOME: moved };
  const keys = [path.join(f.root, 'home', '.claude-api', 'api-key'), path.join(moved, 'api-key')];
  const run = await f.newRun();
  // Codex: --untrusted and --read-only both deny reading both via --deny-read.
  const codex = await f.start(run, 'codex-untrusted', { agent: 'codex', flags: ['--untrusted'], env });
  await f.finished(run, 'codex-untrusted');
  const denied = flagValues(argvOf(codex.outDir), '--deny-read');
  for (const keyFile of keys) assert.ok(denied.includes(keyFile), `${keyFile} not in ${denied.join(' ')}`);
  const codexRo = await f.start(run, 'codex-readonly', { agent: 'codex', flags: ['--read-only'], env });
  await f.finished(run, 'codex-readonly');
  const deniedRo = flagValues(argvOf(codexRo.outDir), '--deny-read');
  for (const keyFile of keys) assert.ok(deniedRo.includes(keyFile), `codex --read-only missing ${keyFile} in ${deniedRo.join(' ')}`);
  // Claude: sandboxed/offline task gets Read, Edit and Write deny rules for both.
  const claude = await f.start(run, 'claude-sandbox', { agent: 'claude', flags: ['--read-only', '--offline'], env });
  await f.finished(run, 'claude-sandbox');
  const claudeArgv = argvOf(claude.outDir);
  for (const keyFile of keys) for (const tool of ['Read', 'Edit', 'Write']) assert.ok(claudeArgv.includes(`${tool}(/${keyFile})`), `${tool}(/${keyFile})`);
  // Gemini: sandboxed task gets Read and Write deny rules for both.
  const gemini = await f.start(run, 'gemini-sandbox', { agent: 'gemini', flags: ['--sandbox'], env });
  await f.finished(run, 'gemini-sandbox');
  const geminiArgv = argvOf(gemini.outDir);
  for (const keyFile of keys) for (const tool of ['Read', 'Write']) assert.ok(geminiArgv.includes(`${tool}(${keyFile})`), `${tool}(${keyFile})`);
});

test('the Claude plan-limit marker lapses after its cooldown or the reported reset', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  const marker = path.join(f.state, 'claude-plan-limit.json');
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const cases = [
    ['recent', { at: ago(1), resetsAt: null }, true],
    ['cooled', { at: ago(31), resetsAt: null }, false],
    ['reset', { at: ago(5), resetsAt: ago(1) }, false],
  ];
  for (const [id, record, api] of cases) {
    writeJson(marker, { ...record, run: run.id, task: 'other', attempt: 1 });
    await f.start(run, id, { agent: 'claude' });
    await f.finished(run, id);
    assert.equal(argvOf(attemptDir(run, id, 1)).includes('--api-key-home'), api, id);
  }
  // A rejected Claude rate-limit cache entry supplies resetsAt even when populated windows are < 100%.
  const resetSec = Math.floor((Date.now() + 15 * 60_000) / 1000);
  const parsedRejected = claudeLimits({
    status: 'rejected',
    resetsAt: resetSec,
    unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: resetSec + 3600 } },
  });
  assert.equal(parsedRejected.resetsAt, new Date(resetSec * 1000).toISOString());
  fs.rmSync(marker, { force: true });
  await f.start(run, 'with-reset', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'with-reset');
  writeJson(path.join(f.state, 'usage.json'), {
    claude: { ...parsedRejected, observedAt: new Date(Date.now() + 1000).toISOString() },
  });
  await f.command(['wait', run.id, 'with-reset', '--timeout', '20s']);
  await f.finished(run, 'with-reset');
  assert.equal(readJson(marker).resetsAt, parsedRejected.resetsAt);
});

test('a Claude coordinator never starts or continues on API billing', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  const { home } = apiKeySetup(f);
  const run = await f.newRun();
  const env = f.launchingSession(run, 'claude-coord-test', 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', 'claude-coord-test.jsonl'), [{
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: 'msg-coord', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] },
  }]);
  // Explicit --api-key-home passthrough is refused for coordinators.
  const explicit = await f.command(['start', run.id, 'coord', '--coordinator', '--agent', 'claude', '--why', 'Coordinates work', '--brief', f.brief('coord-explicit'), '--', '--api-key-home', home], { code: 2, env });
  assert.match(explicit.stderr, /a coordinator task cannot use --api-key-home/);
  // Even with an active plan-limit cooldown marker, a coordinator stays off API billing.
  writeJson(path.join(f.state, 'claude-plan-limit.json'), {
    at: new Date().toISOString(), resetsAt: null, run: run.id, task: 'other', attempt: 1,
  });
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--agent', 'claude', '--why', 'Coordinates work', '--brief', f.brief('coord', LIMIT)], { env });
  await f.finished(run, 'coord');
  assert.equal(argvOf(coord.outDir).includes('--api-key-home'), false);
  const waited = await f.command(['wait', run.id, 'coord', '--timeout', '1s'], { env });
  assert.doesNotMatch(waited.stdout, /continued coord/);
  assert.match(waited.stdout, /coord \(claude\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'coord')).attempt, 1);
});

test('the Claude tier budget still applies, counting child spend as cost does', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  // Own spend over claude complex budget ($50).
  await f.start(run, 'costly', { agent: 'claude', config: { ...LIMIT, costUsd: 55 } });
  await f.finished(run, 'costly');
  const waited = await f.command(['wait', run.id, 'costly', '--timeout', '1s']);
  assert.match(waited.stdout, /did not continue costly on API billing: it has spent \$\d+\.\d\d of its \$\d+\.\d\d budget/);
  assert.equal(readJson(f.taskFile(run, 'costly')).attempt, 1);
  const result = await f.command(['result', run.id, 'costly']);
  assert.match(result.stdout, /USAGE LIMIT: Claude's plan allowance ran out and the task was not continued on API billing: it has spent/);

  // Child spend puts lead over budget even though lead's own spend is small.
  await f.start(run, 'lead', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'lead');
  const as = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('helpers', as);
  await f.start(child, 'helper', { agent: 'claude', config: { costUsd: 55 }, env: as });
  await f.finished(child, 'helper');
  const cost = await f.json(['cost', run.id, 'lead']);
  assert.equal(cost.over, true);
  assert.ok(cost.ownUsd < cost.budget, `lead alone spent ${cost.ownUsd} of ${cost.budget}`);
  const waitedLead = await f.command(['wait', run.id, 'lead', '--timeout', '1s']);
  assert.match(waitedLead.stdout, /did not continue lead on API billing: it has spent \$\d+\.\d\d of its \$\d+\.\d\d budget/);
  assert.equal(readJson(f.taskFile(run, 'lead')).attempt, 1);
});

test('Claude continuation keeps relay options and tier, and a relay run untrusted never continues', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  await f.start(run, 'kept', { agent: 'claude', config: LIMIT, flags: ['--tier', 'standard', '--read-only', '--timeout', '2m', '--', '--max-turns', '5'] });
  await f.start(run, 'guarded', { agent: 'claude', config: LIMIT, flags: ['--tier', 'standard', '--read-only', '--timeout', '2m', '--', '--untrusted'] });
  await f.finished(run, 'kept');
  await f.finished(run, 'guarded');
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued kept on API billing: Claude's plan allowance ran out \(attempt 2, same session\)/);
  assert.doesNotMatch(waited.stdout, /continued guarded/);
  assert.match(waited.stdout, /guarded \(claude\) stopped on a usage limit: ping the user/);
  await f.finished(run, 'kept');
  const argv = argvOf(attemptDir(run, 'kept', 2));
  assert.ok(argv.includes('--read-only'), argv.join(' '));
  assert.deepEqual(flagValues(argv, '--timeout'), ['2m']);
  assert.deepEqual(flagValues(argv, '--max-turns'), ['5']);
  assert.deepEqual(flagValues(argv, '--session'), ['fixture-claude']);
  assert.equal(flagValues(argv, '--api-key-home').length, 1);
  assert.equal(readJson(f.taskFile(run, 'kept')).tier, 'standard');

  assert.equal(readJson(f.taskFile(run, 'guarded')).attempt, 1);
  assert.match((await f.command(['result', run.id, 'guarded'])).stdout, /USAGE LIMIT: claude reached a usage limit\. Ping the user once/);
  assert.ok(fs.existsSync(path.join(f.state, 'claude-plan-limit.json')));
  const later = await f.start(run, 'later', { agent: 'claude', flags: ['--', '--untrusted'] });
  await f.finished(run, 'later');
  assert.equal(argvOf(later.outDir).includes('--api-key-home'), false);
});

test('a result read while wait continues a Claude stop never undoes the new attempt', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const marker = path.join(f.root, 'result-paused');
  const preload = fileURLToPath(new URL('./fixtures/pause-at-write.cjs', import.meta.url));
  const env = { NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, TEST_PAUSE_SCRIPT: 'orch\\.mjs$', TEST_PAUSE_SUB: 'result', TEST_PAUSE_FILE: '[\\\\/]tasks[\\\\/]limited[\\\\/]api-billing-1\\.json$', TEST_PAUSE_MARKER: marker };
  const reading = f.command(['result', run.id, 'limited'], { env });
  await eventually(() => fs.existsSync(marker), 'result did not reach the claim');
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued limited on API billing/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 2);
  fs.writeFileSync(`${marker}.release`, '');
  const result = await reading;
  assert.match(result.stdout, /USAGE LIMIT: Claude's plan allowance ran out, so the task continues on API billing in attempt 2/);
  const task = readJson(f.taskFile(run, 'limited'));
  assert.equal(task.attempt, 2);
  assert.equal(task.closedAt ?? null, null);
});

test('a Claude continuation without a session reruns the brief its attempt ran, or refuses when that is gone', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  const stop = JSON.stringify({ ...LIMIT, noSession: true });
  const begin = async (id) => {
    const brief = path.join(f.root, `${id}-brief.md`);
    fs.writeFileSync(brief, `Brief A for ${id}: wire the Claude helper.\n`);
    await f.json(['start', run.id, id, '--agent', 'claude', '--tier', 'complex', '--why', 'Exercises the fallback', '--brief', brief], { env: { FAKE_RELAY_CONFIG: stop } });
    assert.equal((await f.finished(run, id)).session ?? null, null);
    return brief;
  };
  const changed = await begin('changed');
  const gone = await begin('gone');
  fs.writeFileSync(changed, 'Brief B: something completely different.\n');
  fs.rmSync(gone);
  fs.rmSync(path.join(attemptDir(run, 'gone', 1), 'orch-brief.md'));
  const waited = await f.command(['wait', run.id, '--timeout', '20s']);
  assert.match(waited.stdout, /continued changed on API billing: Claude's plan allowance ran out \(attempt 2, a fresh session\)/);
  const ran = fs.readFileSync(path.join(attemptDir(run, 'changed', 2), 'orch-brief.md'), 'utf8');
  assert.doesNotMatch(ran, /Brief B/);
  assert.match(ran, /^Brief A for changed: wire the Claude helper\.\n\nAn earlier attempt of this task stopped on Claude's plan usage limit/);
  assert.equal(ran.split('\n## Messages').length, 2, 'the orchestrator notes appear once');
  assert.equal(argvOf(attemptDir(run, 'changed', 2)).includes('--session'), false);
  assert.match(waited.stdout, /did not continue gone on API billing: the brief its stopped attempt ran cannot be read/);
  assert.equal(readJson(f.taskFile(run, 'gone')).attempt, 1);
  assert.match((await f.command(['result', run.id, 'gone'])).stdout, /USAGE LIMIT: Claude's plan allowance ran out and the task was not continued on API billing: the brief its stopped attempt ran cannot be read/);
});

test('when start refuses a Claude continuation, the refusal is recorded and wait falls back to the ordinary stop', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  const { file } = apiKeySetup(f);
  const run = await f.newRun();
  await f.start(run, 'limited', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'limited');
  const blocker = await f.start(run, 'blocker', { agent: 'codex', config: { hold: true } });
  await f.ready(blocker);
  const waited = await f.command(['wait', run.id, 'limited', '--timeout', '1s']);
  assert.match(waited.stdout, /did not continue limited on API billing: task blocker is already writing/);
  assert.match(waited.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  assert.equal(readJson(f.taskFile(run, 'limited')).attempt, 1);
  const again = await f.command(['wait', run.id, 'limited', '--timeout', '1s']);
  assert.doesNotMatch(again.stdout, /did not continue limited/);
  assert.match(again.stdout, /limited \(claude\) stopped on a usage limit: ping the user/);
  const result = await f.command(['result', run.id, 'limited']);
  assert.match(result.stdout, /USAGE LIMIT: Claude's plan allowance ran out and the task was not continued on API billing: task blocker is already writing/);
  assert.ok(readJson(f.taskFile(run, 'limited')).closedAt);
  f.release(blocker);
  await f.finished(run, 'blocker');

  // If eligibility disappears between retry.mjs and startTask (e.g. key file loses mode 0600),
  // start refuses instead of launching a plan-billed attempt with an API-billing brief.
  fs.rmSync(path.join(f.state, 'claude-plan-limit.json'), { force: true });
  await f.start(run, 'flipped', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'flipped');
  fs.writeFileSync(
    path.join(f.root, 'probe-bin', 'claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.353 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  fs.chmodSync(${JSON.stringify(file)}, 0o644);
  console.log(${JSON.stringify(JSON.stringify(PLAN_AUTH))});
  process.exit(0);
}
console.log('{}');
`,
    { mode: 0o755 },
  );
  const flipWait = await f.command(['wait', run.id, 'flipped', '--timeout', '1s']);
  assert.match(flipWait.stdout, /did not continue flipped on API billing: Claude's API-billing fallback is no longer ready/);
  assert.equal(readJson(f.taskFile(run, 'flipped')).attempt, 1);
  assert.equal(fs.existsSync(attemptDir(run, 'flipped', 2)), false);
});

test('transient retry and rework keep relay-only --untrusted without altering task-level untrusted fields', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  writeJson(path.join(f.state, 'claude-plan-limit.json'), {
    at: new Date().toISOString(), resetsAt: null, run: run.id, task: 'other', attempt: 1,
  });
  await f.start(run, 'guarded-retry', {
    agent: 'claude',
    config: { status: 'failed', error: 'API Error: 529 overloaded_error' },
    flags: ['--read-only', '--', '--untrusted'],
  });
  await f.finished(run, 'guarded-retry');
  const a1Task = readJson(f.taskFile(run, 'guarded-retry'));
  assert.equal(a1Task.relayUntrusted, true);
  assert.equal(a1Task.untrusted, undefined);
  assert.equal(a1Task.sandboxRequested, false);
  assert.equal(a1Task.strictAllowlist, undefined);
  const a1Argv = argvOf(attemptDir(run, 'guarded-retry', 1));
  assert.ok(a1Argv.includes('--untrusted'), a1Argv.join(' '));
  assert.equal(a1Argv.includes('--api-key-home'), false);
  const waited = await f.command(['wait', run.id, 'guarded-retry', '--timeout', '20s']);
  assert.match(waited.stdout, /retried guarded-retry after a transient error/);
  await f.finished(run, 'guarded-retry');
  const a2Task = readJson(f.taskFile(run, 'guarded-retry'));
  assert.equal(a2Task.attempt, 2);
  assert.equal(a2Task.relayUntrusted, true);
  assert.equal(a2Task.untrusted, undefined);
  assert.equal(a2Task.sandboxRequested, false);
  assert.equal(a2Task.strictAllowlist, undefined);
  const a2Argv = argvOf(attemptDir(run, 'guarded-retry', 2));
  assert.ok(a2Argv.includes('--untrusted'), `attempt 2 lost --untrusted: ${a2Argv.join(' ')}`);
  assert.equal(a2Argv.includes('--api-key-home'), false, `attempt 2 got --api-key-home: ${a2Argv.join(' ')}`);

  // A follow-up rework start without repeating `-- --untrusted` also keeps relay-only --untrusted.
  await f.start(run, 'guarded-retry', { agent: 'claude', flags: ['--read-only'] });
  await f.finished(run, 'guarded-retry');
  const a3Task = readJson(f.taskFile(run, 'guarded-retry'));
  assert.equal(a3Task.attempt, 3);
  assert.equal(a3Task.relayUntrusted, true);
  assert.equal(a3Task.untrusted, undefined);
  assert.equal(a3Task.sandboxRequested, false);
  assert.equal(a3Task.strictAllowlist, undefined);
  const a3Argv = argvOf(attemptDir(run, 'guarded-retry', 3));
  assert.ok(a3Argv.includes('--untrusted'), `attempt 3 lost --untrusted: ${a3Argv.join(' ')}`);
  assert.equal(a3Argv.includes('--api-key-home'), false, `attempt 3 got --api-key-home: ${a3Argv.join(' ')}`);
});

test('task-level --untrusted with --read-only or --offline is refused identically to bfb3aaf', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const brief = f.brief('untrusted-refused');
  const claudeRo = await f.command(
    ['start', run.id, 'cl-ro', '--agent', 'claude', '--tier', 'standard', '--why', 'Check refusal', '--untrusted', '--read-only', '--brief', brief],
    { code: 2 },
  );
  assert.match(claudeRo.stderr, /--strict-allowlist cannot be combined with --read-only on claude/);
  const codexRo = await f.command(
    ['start', run.id, 'cx-ro', '--agent', 'codex', '--tier', 'standard', '--why', 'Check refusal', '--untrusted', '--read-only', '--brief', brief],
    { code: 2 },
  );
  assert.match(codexRo.stderr, /--strict-allowlist cannot be combined with --read-only on codex/);
  const claudeOff = await f.command(
    ['start', run.id, 'cl-off', '--agent', 'claude', '--tier', 'standard', '--why', 'Check refusal', '--untrusted', '--offline', '--brief', brief],
    { code: 2 },
  );
  assert.match(claudeOff.stderr, /cannot combine --strict-allowlist and --offline/);
  const codexOff = await f.command(
    ['start', run.id, 'cx-off', '--agent', 'codex', '--tier', 'standard', '--why', 'Check refusal', '--untrusted', '--offline', '--brief', brief],
    { code: 2 },
  );
  assert.match(codexOff.stderr, /cannot combine --strict-allowlist and --offline/);
});

test('Claude Code plan-limit strings match limitHit, while ordinary 429/overload throttles do not and Codex preserves bfb3aaf', async (t) => {
  const f = await fixture(t);
  setClaudeAuth(f, PLAN_AUTH);
  apiKeySetup(f);
  const run = await f.newRun();
  const cases = [
    ['session-lim', "You've hit your session limit · resets 3:45pm", true],
    ['opus-lim', "You've hit your Opus limit · resets 3:45pm", true],
    ['spend-lim', "You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage", true],
    ['throttle', 'API Error: Server is temporarily limiting requests (not your usage limit)', false],
    ['rate-429', 'API Error: Request rejected (429) · Rate limit reached. Retry in 5 seconds.', false],
    ['rate-429-err', 'API Error: 429 rate_limit_error: tokens per minute exceeded', false],
    ['overload', 'API Error: 529 overloaded_error', false],
    ['budget-cap', 'Budget limit reached', false],
  ];
  for (const [id, error, expected] of cases) {
    await f.start(run, id, { agent: 'claude', config: { status: 'failed', error } });
    const row = await f.finished(run, id);
    assert.equal(row.limitHit, expected, `${id}: ${error}`);
  }
  // An ordinary 429 rate limit must never launch a billed continuation or write the cooldown marker.
  const waited429 = await f.command(['wait', run.id, 'rate-429', '--timeout', '1s']);
  assert.doesNotMatch(waited429.stdout, /continued rate-429 on API billing/);
  assert.equal(readJson(f.taskFile(run, 'rate-429')).attempt, 1);
  assert.equal(fs.existsSync(path.join(f.state, 'claude-plan-limit.json')), false);
  // Codex preserves its bfb3aaf classifier and counted failures exactly: "You've hit your session limit"
  // is not a Codex usage limit and counts as 1 failure.
  await f.start(run, 'codex-session', { agent: 'codex', config: { status: 'failed', error: "You've hit your session limit · resets 3:45pm" } });
  const codexRow = await f.finished(run, 'codex-session');
  assert.equal(codexRow.limitHit, false);
  assert.equal(codexRow.failureCount, 1);
});

test('failed or timed-out claude auth status probes never authorize API billing', async (t) => {
  const f = await fixture(t);
  apiKeySetup(f);
  const run = await f.newRun();
  // Exit code 1 after printing plan JSON must be rejected as unknown, never plan.
  fs.writeFileSync(
    path.join(f.root, 'probe-bin', 'claude'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.353 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(${JSON.stringify(JSON.stringify(PLAN_AUTH))});
  process.exit(1);
}
console.log('{}');
`,
    { mode: 0o755 },
  );
  const agents = await f.json(['agents']);
  assert.equal(agents.claudeApiFallback.signIn, 'unknown');
  assert.equal(agents.claudeApiFallback.ready, false);
  await f.start(run, 'failed-probe', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'failed-probe');
  const waited = await f.command(['wait', run.id, 'failed-probe', '--timeout', '1s']);
  assert.doesNotMatch(waited.stdout, /continued failed-probe on API billing/);
  assert.equal(readJson(f.taskFile(run, 'failed-probe')).attempt, 1);
  assert.equal(fs.existsSync(path.join(f.state, 'claude-plan-limit.json')), false);

  // Timed-out probe after flushing plan JSON must also return unknown, never plan.
  const slowBin = path.join(f.root, 'slow-bin');
  fs.mkdirSync(slowBin, { recursive: true });
  fs.writeFileSync(
    path.join(slowBin, 'claude'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(${JSON.stringify(JSON.stringify(PLAN_AUTH) + '\n')});
  setTimeout(() => process.exit(0), 5000);
}
`,
    { mode: 0o755 },
  );
  const timedOut = claudeSignIn({ ...f.env, PATH: `${slowBin}${path.delimiter}${process.env.PATH}` }, { timeoutMs: 150 });
  assert.equal(timedOut, 'unknown');
});

test('at most one claude auth status probe runs per command, and zero when key is absent, off, or API env is set', async (t) => {
  const f = await fixture(t);
  const { file } = apiKeySetup(f);
  const counter = path.join(f.root, 'auth-probes.log');
  const countProbes = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length : 0);
  const resetProbes = () => fs.rmSync(counter, { force: true });
  fs.writeFileSync(
    path.join(f.root, 'probe-bin', 'claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.353 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  fs.appendFileSync(${JSON.stringify(counter)}, '1\\n');
  const until = Date.now() + 200;
  while (Date.now() < until) {}
  console.log(${JSON.stringify(JSON.stringify(CONSOLE_API_AUTH))});
  process.exit(0);
}
console.log('{}');
`,
    { mode: 0o755 },
  );
  const run = await f.newRun();
  await f.start(run, 'console-lim', { agent: 'claude', config: LIMIT });
  await f.finished(run, 'console-lim');
  resetProbes();

  // Case A: Console-billed usage stop with key present triggers at most 1 auth probe across wait.
  await f.command(['wait', run.id, 'console-lim', '--timeout', '1s']);
  assert.equal(countProbes(), 1, 'wait must probe claude auth status at most once');

  // Case B: Known API env vars avoid probing claude auth status altogether.
  for (const envExtra of [{ ANTHROPIC_API_KEY: 'sk-ant-env-1' }, { ANTHROPIC_AUTH_TOKEN: 'tok-1' }, { CLAUDE_CODE_USE_BEDROCK: '1' }]) {
    resetProbes();
    await f.command(['wait', run.id, 'console-lim', '--timeout', '1s'], { env: envExtra });
    assert.equal(countProbes(), 0, `expected 0 probes with ${Object.keys(envExtra)[0]}`);
  }

  // Case C: Off switch skips probing altogether.
  resetProbes();
  await f.command(['wait', run.id, 'console-lim', '--timeout', '1s'], { env: { AGENT_ORCH_CLAUDE_API_FALLBACK: '0' } });
  assert.equal(countProbes(), 0, 'expected 0 probes when fallback is off');

  // Case D: Absent key file skips probing altogether.
  fs.rmSync(file);
  resetProbes();
  await f.command(['wait', run.id, 'console-lim', '--timeout', '1s']);
  assert.equal(countProbes(), 0, 'expected 0 probes when key file is absent');
});

test('real claude-delegate relay uses apiKeyHelper in profile.json without putting the key in env or argv', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-api-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const work = path.join(root, 'work');
  const apiHome = path.join(root, 'claude-api');
  for (const dir of [bin, work, apiHome]) fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(apiHome, 'api-key');
  fs.writeFileSync(keyFile, `${FAKE_KEY}\n`, { mode: 0o600 });
  const expectedHash = crypto.createHash('sha256').update(FAKE_KEY).digest('hex');

  // Fake `claude`: inspects argv, env, and profile.json, runs profile.json's apiKeyHelper via sh,
  // and records only a SHA-256 comparison (never the key itself).
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(process.env.MOCK_CLAUDE_VERSION || '2.1.353 (Claude Code)'); process.exit(0); }
const settingsPath = args[args.indexOf('--settings') + 1];
const profile = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
let helperMatched = false;
if (profile.apiKeyHelper) {
  const out = execSync(profile.apiKeyHelper, { encoding: 'utf8' });
  helperMatched = crypto.createHash('sha256').update(out).digest('hex') === ${JSON.stringify(expectedHash)};
}
fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({
  args,
  hasApiKeyEnv: Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_API_KEY'),
  hasAuthTokenEnv: Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_AUTH_TOKEN'),
  hasHelper: Boolean(profile.apiKeyHelper),
  helperMatched,
  deny: profile.permissions?.deny || [],
  sandboxDenyRead: profile.sandbox?.filesystem?.denyRead || [],
}));
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-sess-1', model: 'claude-opus-4-7' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'cl-sess-1', total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }));
`, { mode: 0o755 });

  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Say done.\n');
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: root,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    AGENT_ORCH_HOME: path.join(root, 'state'),
    // Stray parent env vars must be stripped when --api-key-home is active.
    ANTHROPIC_API_KEY: 'sk-ant-stale-env-should-be-dropped',
    ANTHROPIC_AUTH_TOKEN: 'stale-bearer-should-be-dropped',
  };
  delete env.CLAUDECODE;

  const relay = (name, extra, { code = 0, env: envExtra = {} } = {}) => {
    const out = path.join(root, name);
    const mock = path.join(root, `${name}.mock.json`);
    const r = spawnSync(process.execPath, [CLAUDE_RELAY, '--cd', work, '--out-dir', out, '--brief', brief, ...extra], { env: { ...env, ...envExtra, MOCK_OUT: mock }, encoding: 'utf8' });
    assert.equal(r.status, code, `${r.stdout}\n${r.stderr}`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(FAKE_KEY), 'the key reached the relay output');
    return { r, out, mock: fs.existsSync(mock) ? readJson(mock) : null };
  };

  // Resumed run with --api-key-home: apiKeyHelper works, env has no API key, --allow-account-switch passed.
  const billed = relay('billed', ['--no-sandbox', '--api-key-home', apiHome, '--session', 'cl-sess-1']);
  assert.equal(billed.mock.hasHelper, true);
  assert.equal(billed.mock.helperMatched, true);
  assert.equal(billed.mock.hasApiKeyEnv, false);
  assert.equal(billed.mock.hasAuthTokenEnv, false);
  assert.ok(!billed.mock.args.some((arg) => arg.includes(FAKE_KEY)));
  assert.ok(billed.mock.args.includes('--resume'), billed.mock.args.join(' '));
  assert.ok(billed.mock.args.includes('--allow-account-switch'), billed.mock.args.join(' '));
  assert.ok(billed.mock.deny.includes(`Read(/${keyFile})`), billed.mock.deny.join(' '));
  const result = readJson(path.join(billed.out, 'result.json'));
  assert.equal(result.billing, 'api');
  assert.equal(result.apiKeyHome, apiHome);
  assert.match(billed.r.stdout, new RegExp(`billing: API key from ${apiHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // Sandboxed run with --api-key-home: sandbox.filesystem.denyRead also denies the key file.
  const sandboxed = relay('sandboxed', ['--api-key-home', apiHome]);
  assert.equal(sandboxed.mock.helperMatched, true);
  assert.ok(sandboxed.mock.sandboxDenyRead.includes(keyFile), sandboxed.mock.sandboxDenyRead.join(' '));
  assert.equal(sandboxed.mock.args.includes('--allow-account-switch'), false);

  // Older Claude (< 2.1.341) does not receive --allow-account-switch.
  const older = relay('older', ['--no-sandbox', '--api-key-home', apiHome, '--session', 'cl-sess-1'], { env: { MOCK_CLAUDE_VERSION: '2.1.340 (Claude Code)' } });
  assert.equal(older.mock.args.includes('--allow-account-switch'), false);

  // Normal plan run with explicit --allow-account-switch (resuming an API session back on the plan).
  const backToPlan = relay('back-to-plan', ['--no-sandbox', '--session', 'cl-sess-1', '--allow-account-switch']);
  assert.equal(backToPlan.mock.hasHelper, false);
  assert.equal(backToPlan.mock.args.includes('--allow-account-switch'), true);
  assert.equal(readJson(path.join(backToPlan.out, 'result.json')).billing, undefined);

  // Refused cleanly before Claude starts: untrusted, missing key, group/world-readable key, symlink.
  const untrusted = relay('untrusted', ['--api-key-home', apiHome, '--untrusted'], { code: 2 });
  assert.match(untrusted.r.stderr, /--api-key-home cannot be combined with --untrusted/);
  assert.equal(untrusted.mock, null);

  const empty = path.join(root, 'empty-home');
  fs.mkdirSync(empty);
  const missing = relay('missing', ['--api-key-home', empty], { code: 2 });
  assert.match(missing.r.stderr, /holds no API key/);
  assert.equal(missing.mock, null);

  fs.chmodSync(keyFile, 0o644);
  const wide = relay('wide', ['--api-key-home', apiHome], { code: 2 });
  assert.match(wide.r.stderr, /mode 0644.*others can read it/);
  assert.equal(wide.mock, null);
  // api-key-helper.mjs itself also refuses group/world-readable files.
  const helperFail = spawnSync(process.execPath, [CLAUDE_HELPER, apiHome], { encoding: 'utf8' });
  assert.equal(helperFail.status, 1);
  assert.match(helperFail.stderr, /others can read it/);
  assert.ok(!`${helperFail.stdout}${helperFail.stderr}`.includes(FAKE_KEY));
  fs.chmodSync(keyFile, 0o600);

  const symHome = path.join(root, 'sym-home');
  fs.mkdirSync(symHome);
  fs.symlinkSync(keyFile, path.join(symHome, 'api-key'));
  const sym = relay('sym', ['--api-key-home', symHome], { code: 2 });
  assert.match(sym.r.stderr, /must be a regular file/);
  assert.equal(sym.mock, null);

  // Confirm helper succeeds via shell when mode is 0600, and key never leaked to any other file.
  assert.equal(execSync(`${JSON.stringify(process.execPath)} ${JSON.stringify(CLAUDE_HELPER)} ${JSON.stringify(apiHome)}`, { encoding: 'utf8' }), FAKE_KEY);
  assert.deepEqual(filesWithKey(root, keyFile), []);
});
