import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, jsonl, writeJson } from './helpers.mjs';
import { codexHookHash } from '../scripts/lib/inbox.mjs';

const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));

const claudeRelay = fileURLToPath(new URL('../../claude-delegate/scripts/relay.mjs', import.meta.url));
const inboxHook = fileURLToPath(new URL('../scripts/hooks/orch-inbox.mjs', import.meta.url));

async function running(f, run, id, agent = 'claude', extra = {}) {
  const task = await f.start(run, id, { agent, config: { hold: true }, ...extra });
  await f.ready(task);
  return task;
}

test('claude-delegate relay writes per-run PostToolUse and PostToolUseFailure orch-inbox hooks into profile.json', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-inbox-hook-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const repo = path.join(root, 'repo');
  const out = path.join(root, 'out');
  const state = path.join(root, 'state');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  // Fake claude binary that answers --version and emits a valid stream-json result.
  const fakeClaude = path.join(bin, 'claude');
  fs.writeFileSync(fakeClaude, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.350-fake'); process.exit(0); }
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-sess', permissionMode: 'plan' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'fake-sess', is_error: false, result: 'ok', total_cost_usd: 0.001 }));
`, { mode: 0o700 });

  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: root,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    AGENT_ORCH_HOME: state,
    AGENT_ORCH_RUN: 'run-demo',
    AGENT_ORCH_TASK: 'reader',
    AGENT_ORCH_INBOX_HOOK: inboxHook,
  };
  const r = spawnSync(process.execPath, [claudeRelay, '--cd', repo, '--out-dir', out, '--read-only'], {
    env, input: 'Read the repo and summarize.\n', encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const profile = JSON.parse(fs.readFileSync(path.join(out, 'profile.json'), 'utf8'));
  assert.equal(profile.hooks.PostToolUse.length, 1);
  assert.equal(profile.hooks.PostToolUse[0].matcher, '*');
  assert.equal(profile.hooks.PostToolUseFailure.length, 1);
  assert.equal(profile.hooks.PostToolUseFailure[0].matcher, '*');
  assert.ok(profile.permissions.deny.some((rule) => rule.startsWith('Write(//') && rule.endsWith('/profile.json)')));
  assert.ok(profile.permissions.deny.some((rule) => rule.startsWith('Edit(//') && rule.endsWith('/profile.json)')));
  assert.ok(profile.permissions.deny.some((rule) => rule.includes('profile.json') && /^(Bash|PowerShell)\(/.test(rule)));
  const cmd = profile.hooks.PostToolUse[0].hooks[0].command;
  const failCmd = profile.hooks.PostToolUseFailure[0].hooks[0].command;
  assert.ok(cmd.includes('orch-inbox.sh'));
  assert.ok(failCmd.includes('orch-inbox.sh'));
  assert.ok(failCmd.includes('PostToolUseFailure'));

  // Refuses to follow a pre-existing symlink at outDir or profile.json.
  const outsideFile = path.join(root, 'outside-profile.json');
  fs.writeFileSync(outsideFile, 'untouched\n');
  const symOut = path.join(root, 'out-sym-profile');
  fs.mkdirSync(symOut, { recursive: true });
  fs.symlinkSync(outsideFile, path.join(symOut, 'profile.json'));
  const rSym = spawnSync(process.execPath, [claudeRelay, '--cd', repo, '--out-dir', symOut, '--read-only'], {
    env, input: 'Read the repo.\n', encoding: 'utf8', timeout: 15_000,
  });
  assert.notEqual(rSym.status, 0);
  assert.match(rSym.stderr, /symlink/i);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'untouched\n');

  const outsideDir = path.join(root, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  const symOutDir = path.join(root, 'out-sym-dir');
  fs.symlinkSync(outsideDir, symOutDir);
  const rSymDir = spawnSync(process.execPath, [claudeRelay, '--cd', repo, '--out-dir', symOutDir, '--read-only'], {
    env, input: 'Read the repo.\n', encoding: 'utf8', timeout: 15_000,
  });
  assert.notEqual(rSymDir.status, 0);
  assert.match(rSymDir.stderr, /symlink/i);
  assert.equal(fs.existsSync(path.join(outsideDir, 'profile.json')), false);

  // Executing the generated command delivers an unread message and marks it read.
  const taskDir = path.join(state, 'runs', 'run-demo', 'tasks', 'reader');
  fs.mkdirSync(taskDir, { recursive: true });
  jsonl(path.join(taskDir, 'inbox.jsonl'), [{ id: '11223344', time: new Date().toISOString(), attempt: 1, text: 'Avoid touching api.ts.', logOffset: 0 }]);
  // Works even with a minimal PATH without node because the relay passes AGENT_ORCH_NODE.
  const hookRun = spawnSync('/bin/sh', ['-c', cmd], {
    env: { ...env, PATH: '/usr/bin:/bin' }, input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read' }), encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(hookRun.status, 0, hookRun.stderr);
  const outJson = JSON.parse(hookRun.stdout);
  assert.equal(outJson.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(outJson.hookSpecificOutput.additionalContext, /Avoid touching api\.ts\./);

  jsonl(path.join(taskDir, 'inbox.jsonl'), [{ id: '55667788', time: new Date().toISOString(), attempt: 1, text: 'Retry with --quick.', logOffset: 0 }]);
  const failRun = spawnSync('/bin/sh', ['-c', failCmd], {
    env: { ...env, PATH: '/usr/bin:/bin' }, input: JSON.stringify({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash' }), encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(failRun.status, 0, failRun.stderr);
  const failJson = JSON.parse(failRun.stdout);
  assert.equal(failJson.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  assert.match(failJson.hookSpecificOutput.additionalContext, /Retry with --quick\./);

  // Standalone runs (without AGENT_ORCH_RUN/TASK) do not add inbox hooks.
  const outStandalone = path.join(root, 'out-standalone');
  const { AGENT_ORCH_RUN: _r, AGENT_ORCH_TASK: _t, ...standaloneEnv } = env;
  const r2 = spawnSync(process.execPath, [claudeRelay, '--cd', repo, '--out-dir', outStandalone, '--read-only'], {
    env: standaloneEnv, input: 'Standalone brief.\n', encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(r2.status, 0, r2.stderr);
  const standaloneProfile = JSON.parse(fs.readFileSync(path.join(outStandalone, 'profile.json'), 'utf8'));
  assert.equal(standaloneProfile.hooks, undefined);
});

test('send delivery reports per-host hook truth for Claude, Gemini, and Codex', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // Claude: per-run profile.json activates hook even without user settings.json.
  const c = await running(f, run, 'claude-ro', 'claude', { flags: ['--read-only'] });
  const unhookedRo = await f.json(['send', run.id, 'claude-ro', 'Note 1']);
  assert.match(unhookedRo.delivery, /will not read it/);
  writeJson(path.join(c.outDir, 'profile.json'), { hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node ${inboxHook}` }] }] } });
  const hookedRo = await f.json(['send', run.id, 'claude-ro', 'Note 2']);
  assert.equal(hookedRo.delivery, "the orch-inbox hook adds it to Claude's context after its next tool call");

  // Gemini: checks per-run .agy-hooks, global ~/.gemini/config/hooks.json, and workspace .agents/hooks.json (honoring enabled: false).
  const g = await running(f, run, 'gem-task', 'gemini');
  const gNone = await f.json(['send', run.id, 'gem-task', 'Msg 1']);
  assert.match(gNone.delivery, /^no orch-inbox hook is active for Gemini; Gemini only reads it if it runs `inbox` on its own \(not guaranteed\)/);
  // Disabled workspace hook does not count as active.
  const wsHooks = path.join(f.repo, '.agents', 'hooks.json');
  writeJson(wsHooks, { 'agent-orchestrator-inbox': { enabled: false, PreInvocation: [{ type: 'command', command: 'node orch-inbox.mjs PreInvocation' }] } });
  const gDisabled = await f.json(['send', run.id, 'gem-task', 'Msg 2']);
  assert.match(gDisabled.delivery, /^no orch-inbox hook is active for Gemini/);
  // Enabled workspace hook counts as active.
  writeJson(wsHooks, { 'agent-orchestrator-inbox': { PreInvocation: [{ type: 'command', command: 'node orch-inbox.mjs PreInvocation' }] } });
  const gWs = await f.json(['send', run.id, 'gem-task', 'Msg 3']);
  assert.equal(gWs.delivery, "the orch-inbox PreInvocation hook injects it before Gemini's next model call");
  fs.rmSync(wsHooks);
  // Global ~/.gemini/config/hooks.json counts as active.
  const globalHooks = path.join(f.env.HOME, '.gemini', 'config', 'hooks.json');
  writeJson(globalHooks, { 'agent-orchestrator-inbox': { PreInvocation: [{ type: 'command', command: 'node orch-inbox.mjs PreInvocation' }] } });
  const gGlobal = await f.json(['send', run.id, 'gem-task', 'Msg 4']);
  assert.equal(gGlobal.delivery, "the orch-inbox PreInvocation hook injects it before Gemini's next model call");

  // Codex: distinguishes missing, untrusted, bogus/stale hash, disabled, trusted, --ignore-user-config, and --clean-env.
  const x = await running(f, run, 'codex-a', 'codex', { flags: ['--force'] });
  const xMissing = await f.json(['send', run.id, 'codex-a', 'Msg 1']);
  assert.match(xMissing.delivery, /^no trusted orch-inbox hook is active for Codex; Codex only reads it if it runs `inbox` on its own \(not guaranteed\)/);

  const codexHooks = path.join(f.codex, 'hooks.json');
  const codexConfig = path.join(f.codex, 'config.toml');
  const hookDef = { type: 'command', command: `node ${inboxHook}`, timeout: 10 };
  const hookGroup = { hooks: [hookDef] };
  writeJson(codexHooks, { hooks: { PostToolUse: [hookGroup] } });
  const xUntrusted = await f.json(['send', run.id, 'codex-a', 'Msg 2']);
  assert.match(xUntrusted.delivery, /^the orch-inbox hook in Codex hooks\.json is not trusted in config\.toml; Codex only reads it if it runs `inbox` on its own/);

  // Independent SHA-256 check of Codex's normalized identity JSON matches codexHookHash().
  const independentHash = `sha256:${createHash('sha256').update(JSON.stringify({
    event_name: 'post_tool_use',
    hooks: [{ async: false, command: hookDef.command, timeout: 10, type: 'command' }],
  })).digest('hex')}`;
  const expectedHash = codexHookHash(hookGroup, hookDef);
  assert.equal(expectedHash, independentHash);

  // Bogus / short hash (e.g. sha256:0) does NOT count as trusted.
  fs.writeFileSync(codexConfig, `[hooks.state]\n[hooks.state.${JSON.stringify(`${codexHooks}:post_tool_use:0:0`)}]\ntrusted_hash = "sha256:0"\n`);
  const xBogus = await f.json(['send', run.id, 'codex-a', 'Msg 2b']);
  assert.match(xBogus.delivery, /^the orch-inbox hook in Codex hooks\.json does not match its trusted_hash in config\.toml/);

  // Exact matching trusted_hash activates delivery.
  fs.writeFileSync(codexConfig, `[hooks.state]\n[hooks.state.${JSON.stringify(`${codexHooks}:post_tool_use:0:0`)}]\ntrusted_hash = "${expectedHash}"\n`);
  const xTrusted = await f.json(['send', run.id, 'codex-a', 'Msg 3']);
  assert.equal(xTrusted.delivery, "the orch-inbox hook adds it to Codex's context after its next tool call");
  const xRow = (await f.json(['status', run.id])).tasks.find((task) => task.id === 'codex-a');
  assert.deepEqual(xRow.inbox.delivery, { how: 'tool-call', text: 'It reads them after its next tool call.' });

  // Modifying the hook command while leaving the old hash in place marks delivery unconfirmed again.
  writeJson(codexHooks, { hooks: { PostToolUse: [{ hooks: [{ ...hookDef, command: `node ${inboxHook} # edited` }] }] } });
  const xStale = await f.json(['send', run.id, 'codex-a', 'Msg 3b']);
  assert.match(xStale.delivery, /^the orch-inbox hook in Codex hooks\.json does not match its trusted_hash in config\.toml/);
  // Restore original definition, then disable it with enabled = false.
  writeJson(codexHooks, { hooks: { PostToolUse: [hookGroup] } });
  fs.writeFileSync(codexConfig, `[hooks.state]\n[hooks.state.${JSON.stringify(`${codexHooks}:post_tool_use:0:0`)}]\nenabled = false\ntrusted_hash = "${expectedHash}"\n`);
  const xDisabled = await f.json(['send', run.id, 'codex-a', 'Msg 3c']);
  assert.match(xDisabled.delivery, /^the orch-inbox hook in Codex hooks\.json is disabled in config\.toml/);
  // Re-enable for --ignore-user-config and --clean-env checks below.
  fs.writeFileSync(codexConfig, `[hooks.state]\n[hooks.state.${JSON.stringify(`${codexHooks}:post_tool_use:0:0`)}]\ntrusted_hash = "${expectedHash}"\n`);

  // A Codex task started with --ignore-user-config does not load trusted user hooks.
  const xIgnored = await running(f, run, 'codex-ign', 'codex', { flags: ['--force', '--', '--ignore-user-config'] });
  const xIgnRes = await f.json(['send', run.id, 'codex-ign', 'Msg 1']);
  assert.match(xIgnRes.delivery, /^this Codex task ignores user config, so no orch-inbox hook is active/);

  // A Codex task started with --clean-env strips AGENT_ORCH_RUN/AGENT_ORCH_TASK (and AGENT_ORCH_HOME) unless kept via --keep-env.
  const xClean = await running(f, run, 'codex-clean', 'codex', { flags: ['--force', '--', '--clean-env'] });
  const xCleanRes = await f.json(['send', run.id, 'codex-clean', 'Msg 1']);
  assert.match(xCleanRes.delivery, /^this Codex task runs with --clean-env without keeping .*AGENT_ORCH_RUN.*AGENT_ORCH_TASK/);
  const xCleanRow = (await f.json(['status', run.id])).tasks.find((task) => task.id === 'codex-clean');
  assert.equal(xCleanRow.inbox.delivery.how, 'inbox');

  const xPartial = await running(f, run, 'codex-part', 'codex', { flags: ['--force', '--', '--clean-env', '--keep-env', 'AGENT_ORCH_RUN'] });
  const xPartRes = await f.json(['send', run.id, 'codex-part', 'Msg 1']);
  assert.match(xPartRes.delivery, /^this Codex task runs with --clean-env without keeping .*AGENT_ORCH_TASK/);

  const xKept = await running(f, run, 'codex-kept', 'codex', {
    flags: ['--force', '--', '--clean-env', '--keep-env', 'AGENT_ORCH_RUN', '--keep-env', 'AGENT_ORCH_TASK', '--keep-env', 'AGENT_ORCH_HOME'],
  });
  const xKeptRes = await f.json(['send', run.id, 'codex-kept', 'Msg 1']);
  assert.equal(xKeptRes.delivery, "the orch-inbox hook adds it to Codex's context after its next tool call");

  f.release(c); f.release(g); f.release(x); f.release(xIgnored); f.release(xClean); f.release(xPartial); f.release(xKept);
  await Promise.all(['claude-ro', 'gem-task', 'codex-a', 'codex-ign', 'codex-clean', 'codex-part', 'codex-kept'].map((id) => f.finished(run, id)));
});

test('start refuses --out-dir passthrough overrides that could redirect relay hook files outside the attempt folder', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const brief = f.brief('out-override', 'Inspect files.');
  for (const agent of ['gemini', 'claude', 'codex']) {
    for (const extra of [['--out-dir', '.'], ['--out-dir=.']]) {
      const r = await f.command(['start', run.id, `t-${agent}`, '--agent', agent, '--tier', 'standard', '--why', 'test', '--brief', brief, '--', ...extra], { code: 2 });
      assert.match(r.stderr, /--out-dir cannot be passed after --/);
    }
  }
  assert.equal(fs.existsSync(path.join(f.repo, '.agy-hooks')), false);
  assert.equal(fs.existsSync(path.join(f.repo, 'profile.json')), false);
});

function trustCodexHook(f) {
  const file = path.join(f.codex, 'hooks.json');
  const handler = { type: 'command', command: `node ${inboxHook}` };
  const group = { hooks: [handler] };
  writeJson(file, { hooks: { PostToolUse: [group] } });
  fs.writeFileSync(path.join(f.codex, 'config.toml'),
    `[hooks.state.${JSON.stringify(`${file}:post_tool_use:0:0`)}]\ntrusted_hash = "${codexHookHash(group, handler)}"\n`);
}

test('Codex --clean-env needs the effective state override even when both task identifiers survive', async (t) => {
  for (const variable of ['AGENT_ORCH_HOME', 'XDG_STATE_HOME']) {
    const f = await fixture(t);
    trustCodexHook(f);
    f.env.XDG_STATE_HOME = path.join(f.root, 'xdg');
    if (variable === 'XDG_STATE_HOME') delete f.env.AGENT_ORCH_HOME;
    const run = await f.newRun();
    for (const keep of [false, true]) {
      const id = keep ? 'kept' : 'missing';
      const flags = ['--', '--clean-env', '--keep-env', 'AGENT_ORCH_RUN', '--keep-env', 'AGENT_ORCH_TASK'];
      if (keep) flags.push('--keep-env', variable);
      const task = await running(f, run, id, 'codex', { flags });
      const sent = await f.json(['send', run.id, id, 'Check the state root.']);
      const row = (await f.json(['status', run.id])).tasks.find((r) => r.id === id);
      if (keep) {
        assert.match(sent.delivery, /after its next tool call/);
        assert.equal(row.inbox.delivery.how, 'tool-call');
      } else {
        assert.ok(sent.delivery.includes(`without keeping ${variable},`), sent.delivery);
        assert.equal(row.inbox.delivery.how, 'inbox');
        assert.ok(row.inbox.delivery.text.includes(variable));
      }
      f.release(task);
      await f.finished(run, id);
    }
  }
});

test('a read-only sandbox without a hook reports unconfirmed delivery until a receipt is recorded', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await running(f, run, 'ro-codex', 'codex', { flags: ['--read-only', '--force'] });
  const taskDir = path.join(run.dir, 'tasks', 'ro-codex');
  const inboxPath = path.join(taskDir, 'inbox.jsonl');
  const readPath = path.join(taskDir, 'inbox-read.jsonl');
  const eventsPath = path.join(task.outDir, 'events.jsonl');
  const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();

  // Confirm brief tells read-only Codex to run `inbox` without `--ack`.
  const briefText = fs.readFileSync(path.join(task.outDir, 'orch-brief.md'), 'utf8');
  assert.ok(briefText.includes(`inbox ${run.id} ro-codex\``));
  assert.ok(!briefText.includes(`inbox ${run.id} ro-codex --ack`));

  const initialOffset = fs.statSync(eventsPath).size;
  jsonl(inboxPath, [{ id: '1111aaaa', time: oldTime, attempt: 1, text: 'Skip the docs.', logOffset: initialOffset }]);

  const unconfirmed = 'delivery unconfirmed (this task cannot acknowledge)';
  const sent = await f.command(['send', run.id, 'ro-codex', 'One more thing.']);
  assert.ok(sent.stdout.includes(`delivery: ${unconfirmed}\n`), sent.stdout);
  const status = (await f.command(['status', run.id])).stdout;
  assert.ok(status.includes(unconfirmed), status);
  assert.doesNotMatch(status, /unread msg/);
  const row = (await f.json(['status', run.id])).tasks[0];
  assert.deepEqual(row.inbox.delivery, { how: 'unconfirmed', text: unconfirmed });
  assert.equal(row.unreadWaiting, undefined);
  assert.equal(row.inbox.unread, 2);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  // A trusted hook can record receipts outside the sandbox, so overdue alerts apply again.
  trustCodexHook(f);
  assert.equal((await f.json(['status', run.id])).tasks[0].unreadWaiting.id, '1111aaaa');

  // A failed `inbox` command or an `inbox` command for a different task does NOT count as read.
  fs.appendFileSync(eventsPath, `${JSON.stringify({
    type: 'item.completed',
    item: { id: 'cmd_fail', type: 'command_execution', command: `/bin/zsh -lc 'node ${cli} inbox ${run.id} ro-codex'`, exit_code: 1, status: 'failed' },
  })}\n${JSON.stringify({
    type: 'item.completed',
    item: { id: 'cmd_other', type: 'command_execution', command: `/bin/zsh -lc 'node ${cli} inbox ${run.id} other-task'`, exit_code: 0, status: 'completed' },
  })}\n`);
  assert.equal((await f.json(['status', run.id])).tasks[0].unreadWaiting.id, '1111aaaa');

  // Even an exit-0 command is not a receipt. It could have failed to write inbox-read.jsonl.
  fs.appendFileSync(eventsPath, `${JSON.stringify({
    type: 'item.started',
    item: { id: 'cmd_ok', type: 'command_execution', command: `/bin/zsh -lc 'node ${cli} inbox ${run.id} ro-codex'` },
  })}\n${JSON.stringify({
    type: 'item.completed',
    item: { id: 'cmd_ok', type: 'command_execution', command: `/bin/zsh -lc 'node ${cli} inbox ${run.id} ro-codex'`, exit_code: 0, status: 'completed' },
  })}\n`);
  assert.equal(fs.existsSync(readPath), false);
  const afterFetch = (await f.json(['status', run.id])).tasks[0];
  assert.equal(afterFetch.unreadWaiting.id, '1111aaaa');
  assert.equal(afterFetch.inbox.unread, 2);
  const alert = await f.json(['wait', run.id, '--timeout', '5s'], { code: 5 });
  assert.deepEqual(alert.unreadMessages.map((m) => m.id), ['1111aaaa']);

  const hookRun = spawnSync(process.execPath, [inboxHook], {
    env: { ...f.env, AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'ro-codex' }, input: '{}', encoding: 'utf8',
  });
  assert.equal(hookRun.status, 0, hookRun.stderr);
  assert.match(hookRun.stdout, /Skip the docs/);
  assert.equal((await f.json(['status', run.id])).tasks[0].inbox.unread, 0);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  // A newer message sent after the hook receipt still shows as unread and wakes wait with exit 5.
  const laterOffset = fs.statSync(eventsPath).size;
  fs.appendFileSync(inboxPath, `${JSON.stringify({ id: '2222bbbb', time: oldTime, attempt: 1, text: 'Focus on parser.mjs.', logOffset: laterOffset })}\n`);
  const afterSecond = (await f.json(['status', run.id])).tasks[0];
  assert.equal(afterSecond.unreadWaiting.id, '2222bbbb');
  const woke = await f.json(['wait', run.id, '--timeout', '5s'], { code: 5 });
  assert.deepEqual(woke.unreadMessages.map((m) => m.id), ['2222bbbb']);

  // Running `orch.mjs inbox <run> <task>` directly as the task itself (without --ack) when state is
  // writable also marks the printed messages read without extra stdout noise.
  const selfRead = await f.command(['inbox', run.id, 'ro-codex'], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'ro-codex' },
  });
  assert.match(selfRead.stdout, /Focus on parser\.mjs\./);
  assert.doesNotMatch(selfRead.stdout, /marked/);
  const afterSelf = (await f.json(['status', run.id])).tasks[0];
  assert.equal(afterSelf.unreadWaiting, undefined);
  assert.equal(afterSelf.inbox.unread, 0);

  f.release(task);
  await f.finished(run, 'ro-codex');
});

test('a long stuck command cannot truncate the unread count and age in the 70-character NOW column', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const extraEvents = [1, 2, 3].map((id) => ({
    type: 'item.completed',
    item: { id: `cmd_${id}`, type: 'command_execution', command: 'npm test -- a-very-long-test-file-name.test.mjs', exit_code: 1, status: 'failed' },
  }));
  const task = await running(f, run, 'worker', 'codex', { config: { hold: true, extraEvents } });
  const time = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  jsonl(path.join(run.dir, 'tasks', 'worker', 'inbox.jsonl'), ['one', 'two'].map((id) => ({ id, time, attempt: 1, text: id })));
  const lines = (await f.command(['status', run.id])).stdout.split('\n');
  const now = lines.find((line) => line.startsWith('worker ')).slice(lines.find((line) => line.startsWith('ID ')).indexOf('NOW'));
  assert.match(now, /unread 2 msgs \S+ · /);
  assert.match(now, /stuck:/);
  assert.ok(now.length <= 70, now);
  f.release(task);
  await f.finished(run, 'worker');
});

test('status marks overdue unread messages with age and wait exits 5 once per message with stop/resume guidance', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await running(f, run, 'worker', 'gemini');
  const inboxPath = path.join(run.dir, 'tasks', 'worker', 'inbox.jsonl');

  // Fresh message (under 5m default) is not marked in status and does not wake wait.
  await f.command(['send', run.id, 'worker', 'Fresh constraint.']);
  const freshText = (await f.command(['status', run.id])).stdout;
  assert.doesNotMatch(freshText, /unread (?:msg|\d+ msgs)/);
  const freshJson = (await f.json(['status', run.id])).tasks[0];
  assert.equal(freshJson.unreadWaiting, undefined);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  // Backdate the message well past 5m (2 days ago, so even a recent host sleep leaves > 1 day awake).
  const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  jsonl(inboxPath, [{ id: 'deadbeef', time: oldTime, attempt: 1, text: 'Another task now owns widget.ts; do not edit it.', logOffset: 0 }]);

  // `send` prints how long the earlier unread message has waited.
  const second = await f.command(['send', run.id, 'worker', 'Second follow-up.']);
  assert.match(second.stdout, /\[deadbeef\] waiting \S+: "Another task now owns widget\.ts; do not edit it\."/);

  // `status` marks the running task with the overdue unread message's age.
  const st = (await f.command(['status', run.id])).stdout;
  assert.match(st, /unread msg \S+ · /);
  const stJson = (await f.json(['status', run.id])).tasks[0];
  assert.equal(stJson.unreadWaiting.id, 'deadbeef');
  assert.equal(stJson.unreadWaiting.count, 1);
  assert.ok(stJson.unreadWaiting.ms > 5 * 60_000);

  // AGENT_ORCH_UNREAD_MINUTES=0 turns off both status marking and wait exit 5.
  assert.doesNotMatch((await f.command(['status', run.id], { env: { AGENT_ORCH_UNREAD_MINUTES: '0' } })).stdout, /unread msg/);
  assert.equal((await f.json(['status', run.id], { env: { AGENT_ORCH_UNREAD_MINUTES: '0' } })).tasks[0].unreadWaiting, undefined);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3, env: { AGENT_ORCH_UNREAD_MINUTES: '0' } });

  // `wait` exits 5 once for `deadbeef`, printing stop + resume-with-delta-brief instructions.
  const woke = await f.command(['wait', run.id, '--timeout', '5s'], { code: 5 });
  assert.match(woke.stdout, /worker has not read message deadbeef after \S+: "Another task now owns widget\.ts; do not edit it\."/);
  assert.match(woke.stdout, new RegExp(`Stop it \\(\`node .*orch\\.mjs stop ${run.id} worker\`\\)`));
  assert.match(woke.stdout, new RegExp(`resume it with the message as a delta brief \\(\`node .*orch\\.mjs start ${run.id} worker --agent gemini --tier standard --brief <delta> -- --session fixture-gemini\`\\)`));
  assert.match(woke.stdout, /\(worker has unread messages waiting\)/);

  // A repeated `wait` does not exit 5 again for the same message.
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  // A second overdue message wakes `wait` once for the new message id (and status shows `unread 2 msgs`).
  const older2 = new Date(Date.now() - 47 * 3600 * 1000).toISOString();
  jsonl(inboxPath, [
    { id: 'deadbeef', time: oldTime, attempt: 1, text: 'Another task now owns widget.ts; do not edit it.', logOffset: 0 },
    { id: 'cafebabe', time: older2, attempt: 1, text: 'Also keep the API signature.', logOffset: 0 },
  ]);
  assert.match((await f.command(['status', run.id])).stdout, /unread 2 msgs \S+ · /);
  const woke2 = await f.json(['wait', run.id, '--timeout', '5s'], { code: 5 });
  assert.deepEqual(woke2.unreadMessages.map((m) => m.id), ['cafebabe']);
  assert.equal(woke2.unreadMessages[0].task, 'worker');
  // Does not repeat on the next wait.
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  // Marking the messages read clears the status marker immediately.
  await f.command(['inbox', run.id, 'worker', '--ack']);
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /unread (?:msg|\d+ msgs)/);

  // A finished task is never marked even if an old unread message remains.
  jsonl(inboxPath, [{ id: 'f00dbabe', time: oldTime, attempt: 1, text: 'Late message.', logOffset: 0 }]);
  f.release(task);
  await f.finished(run, 'worker');
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /unread msg/);
  assert.equal((await f.json(['status', run.id])).tasks[0].unreadWaiting, undefined);
});

test('wait wakes dynamically via waitAfterPoll when an unread message crosses AGENT_ORCH_UNREAD_MINUTES', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await running(f, run, 'slow', 'codex');
  const inboxPath = path.join(run.dir, 'tasks', 'slow', 'inbox.jsonl');
  const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();

  const woke = await f.waitAfterPoll(
    [run.id, '--timeout', '10s'],
    () => jsonl(inboxPath, [{ id: 'a1b2c3d4', time: oldTime, attempt: 1, text: 'Stop now.', logOffset: 0 }]),
    { code: 5 },
  );
  assert.match(woke.stdout, /slow has not read message a1b2c3d4 after \S+: "Stop now\."/);

  f.release(task);
  await f.finished(run, 'slow');
});
