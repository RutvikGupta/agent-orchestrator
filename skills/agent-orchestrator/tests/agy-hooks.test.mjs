import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, readJson, writeJson } from './helpers.mjs';

const skillDir = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(skillDir, '../..');
const stopHook = path.join(skillDir, 'scripts/hooks/orch-stop.mjs');
const askHook = path.join(skillDir, 'scripts/hooks/orch-ask.mjs');
const inboxHook = path.join(skillDir, 'scripts/hooks/orch-inbox.mjs');
const inboxHookSh = path.join(repoRoot, 'integrations/claude/hooks/orch-inbox.sh');
const sessionHook = path.join(skillDir, 'scripts/hooks/orch-skill-session.mjs');
const exampleFile = path.join(repoRoot, 'integrations/agy/hooks.example.json');

// Recorded Antigravity CLI (agy) camelCase hook payloads with neutral fixture ids and paths.
const agyCommon = (conversationId, hookEventName) => ({
  artifactDirectoryPath: '/path/to/workspace/.gemini/antigravity-cli/artifacts',
  conversationId,
  cwd: '/path/to/workspace',
  hookEventName,
  lastUserInput: 'Run the task and report back.',
  modelName: 'gemini-4-hydrogen-low',
  rootConversationId: conversationId,
  transcriptPath: '/path/to/workspace/.gemini/antigravity-cli/transcript.jsonl',
  workspacePaths: ['/path/to/workspace'],
});

const agyStopPayload = (conversationId, extra = {}) => ({
  ...agyCommon(conversationId, 'Stop'),
  continuationActive: false,
  error: '',
  executionNum: 1,
  fullyIdle: true,
  terminationReason: 'NO_TOOL_CALL',
  ...extra,
});

const agyAskPayload = (conversationId, toolName = 'ask_question') => ({
  ...agyCommon(conversationId, 'PreToolUse'),
  stepIdx: 4,
  toolCall: {
    id: 'toolu_01',
    name: toolName,
    args: { questions: [{ question: 'Which option?', options: ['A', 'B'] }] },
  },
});

const agyPreInvocationPayload = (conversationId, invocationNum = 2) => ({
  ...agyCommon(conversationId, 'PreInvocation'),
  initialNumSteps: 7,
  invocationNum,
});

const agySessionStartPayload = (conversationId) => agyCommon(conversationId, 'SessionStart');

function runHook(script, { args = [], payload = null, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdin.on('error', () => {});
    child.stdin.end(payload === null ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload));
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

test('orch-stop handles Antigravity Stop payloads with strict continue shape, hash guard, terminationReason check, and leaves Claude byte for byte', async (t) => {
  const f = await fixture(t);
  const convId = 'conv-stop-11111111';
  const run = await f.newRun('agy-stop');
  f.launchingSession(run, convId, 'agy');

  // 1. Unread finished task -> continues once, then allows the same set.
  await f.start(run, 'done', { config: { result: 'Finished cleanly.' }, flags: ['--read-only'] });
  await f.finished(run, 'done');

  // Even when outer host variables are inherited, Antigravity payload's conversationId and shape win.
  const pollutedEnv = {
    ...f.env,
    CODEX_THREAD_ID: 'outer-codex',
    CLAUDE_CODE_SESSION_ID: 'outer-claude',
  };
  const first = await runHook(stopHook, { payload: agyStopPayload(convId), env: pollutedEnv });
  assert.equal(first.code, 0);
  assert.equal(first.stderr, '');
  const out = JSON.parse(first.stdout);
  assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /nobody has read its result/);

  // A Claude Stop with no work must not clear the agy suppression record.
  const unrelated = await runHook(stopHook, { payload: { session_id: `agy-${convId}` }, env: f.env });
  assert.equal(unrelated.code, 0);
  assert.equal(unrelated.stdout, '');

  // Same item set on continuation -> allowed (empty stdout).
  const repeat = await runHook(stopHook, { payload: agyStopPayload(convId, { continuationActive: true }), env: pollutedEnv });
  assert.equal(repeat.code, 0);
  assert.equal(repeat.stdout, '');

  // Read the result -> empty item set clears record and allows stop.
  await f.command(['result', run.id, 'done'], { env: { ANTIGRAVITY_CONVERSATION_ID: convId } });
  const cleared = await runHook(stopHook, { payload: agyStopPayload(convId), env: f.env });
  assert.equal(cleared.code, 0);
  assert.equal(cleared.stdout, '');

  // 2. Running task with no wait -> continues with agy run_command instructions (not Claude Bash).
  const live = await f.start(run, 'busy', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(live);

  // Non-normal terminationReason (error, cancel, invocation cap) never forces continuation.
  for (const terminationReason of ['ERROR', 'USER_CANCELED', 'MAX_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']) {
    const skipped = await runHook(stopHook, { payload: agyStopPayload(convId, { terminationReason }), env: f.env });
    assert.equal(skipped.code, 0);
    assert.equal(skipped.stdout, '', `terminationReason ${terminationReason} must allow stop`);
  }

  // Normal NO_TOOL_CALL with running task and no wait -> continues with agy wording.
  const idle = await runHook(stopHook, { payload: agyStopPayload(convId), env: f.env });
  assert.equal(idle.code, 0);
  const idleOut = JSON.parse(idle.stdout);
  assert.deepEqual(Object.keys(idleOut).sort(), ['decision', 'reason']);
  assert.equal(idleOut.decision, 'continue');
  assert.match(idleOut.reason, /run_command/);
  assert.match(idleOut.reason, /WaitMsBeforeAsync/);
  assert.doesNotMatch(idleOut.reason, /run_in_background/);

  // Delegated non-coordinator task and AGENT_ORCH_STOP_HOOK=off print nothing.
  const delegated = await runHook(stopHook, { payload: agyStopPayload(convId), env: { ...f.env, AGENT_ORCH_TASK: 'busy' } });
  assert.equal(delegated.stdout, '');
  const disabled = await runHook(stopHook, { payload: agyStopPayload(convId), env: { ...f.env, AGENT_ORCH_STOP_HOOK: 'off' } });
  assert.equal(disabled.stdout, '');

  // 3. Claude Code payload shape stays byte for byte identical (`decision: "block"`, Bash wording).
  const claudeRun = await f.newRun('claude-stop');
  f.launchingSession(claudeRun, 'claude-sess-1', 'claude');
  const claudeLive = await f.start(claudeRun, 'work', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(claudeLive);
  const claudeStop = await runHook(stopHook, {
    payload: { session_id: 'claude-sess-1', stop_hook_active: false, cwd: '/path/to/workspace' },
    env: f.env,
  });
  assert.equal(claudeStop.code, 0);
  const claudeOut = JSON.parse(claudeStop.stdout);
  assert.deepEqual(Object.keys(claudeOut).sort(), ['decision', 'reason']);
  assert.equal(claudeOut.decision, 'block');
  assert.match(claudeOut.reason, /Bash tool's `run_in_background: true`/);

  f.release(live);
  f.release(claudeLive);
});

test('orch-stop holds a Gemini lead back once per item set, so a duplicate global Stop hook stays silent', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('agy-lead-stop');
  const lead = await f.json([
    'start', run.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Gemini lead Stop hook test',
    '--brief', f.brief('lead', { hold: true }),
  ]);
  await f.ready(lead);

  const leadEnv = {
    ...f.env,
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_RUN: run.id,
    AGENT_ORCH_TASK: 'lead',
    AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_COORDINATOR_ATTEMPT: String(lead.attempt),
  };
  await f.start(run, 'worker-1', { agent: 'codex', flags: ['--read-only'], env: leadEnv });
  await f.finished(run, 'worker-1');

  const convId = 'conv-gem-lead-1';
  // First invocation (e.g. relay .agy-hooks) blocks once with continue.
  const first = await runHook(stopHook, { payload: agyStopPayload(convId), env: leadEnv });
  assert.equal(first.code, 0);
  const out = JSON.parse(first.stdout);
  assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /worker-1.*nobody has read its result/);

  // Second immediate invocation (simulating global ~/.gemini/config/hooks.json running too) is silent.
  const duplicate = await runHook(stopHook, { payload: agyStopPayload(convId), env: leadEnv });
  assert.equal(duplicate.code, 0);
  assert.equal(duplicate.stdout, '');

  // A new worker result changes the item set: blocks once again, and its duplicate is silent.
  await f.start(run, 'worker-2', { agent: 'codex', flags: ['--read-only'], env: leadEnv });
  await f.finished(run, 'worker-2');
  const next = await runHook(stopHook, { payload: agyStopPayload(convId, { continuationActive: true }), env: leadEnv });
  assert.equal(next.code, 0);
  const nextOut = JSON.parse(next.stdout);
  assert.equal(nextOut.decision, 'continue');
  assert.match(nextOut.reason, /worker-2/);
  const nextDup = await runHook(stopHook, { payload: agyStopPayload(convId, { continuationActive: true }), env: leadEnv });
  assert.equal(nextDup.code, 0);
  assert.equal(nextDup.stdout, '');

  f.release(lead);
  await f.finished(run, 'lead');
});

test('orch-ask handles Antigravity PreToolUse payloads for ask_question with strict deny shape and ignores env', async (t) => {
  const f = await fixture(t);
  const convId = 'conv-ask-22222222';
  const run = await f.newRun('agy-ask');
  f.launchingSession(run, convId, 'agy');

  // With nothing in flight, ask_question is allowed (empty stdout).
  const allowed = await runHook(askHook, { payload: agyAskPayload(convId), env: f.env });
  assert.equal(allowed.code, 0);
  assert.equal(allowed.stdout, '');

  // Start a running task -> ask_question is denied with Antigravity's strict {"decision":"deny","reason":...}.
  const task = await f.start(run, 'work', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(task);

  const denied = await runHook(askHook, { payload: agyAskPayload(convId), env: f.env });
  assert.equal(denied.code, 0);
  assert.equal(denied.stderr, '');
  const out = JSON.parse(denied.stdout);
  assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /1 of your tasks is running/);
  assert.match(out.reason, /work/);

  // Other tools are ignored.
  const otherTool = await runHook(askHook, { payload: agyAskPayload(convId, 'run_command'), env: f.env });
  assert.equal(otherTool.code, 0);
  assert.equal(otherTool.stdout, '');

  // Missing or malformed conversationId never falls back to ANTIGRAVITY_CONVERSATION_ID in env.
  const noId = await runHook(askHook, {
    payload: { ...agyAskPayload(convId), conversationId: '' },
    env: { ...f.env, ANTIGRAVITY_CONVERSATION_ID: convId },
  });
  assert.equal(noId.code, 0);
  assert.equal(noId.stdout, '');
  const badId = await runHook(askHook, {
    payload: { ...agyAskPayload(convId), conversationId: '../escape' },
    env: { ...f.env, ANTIGRAVITY_CONVERSATION_ID: convId },
  });
  assert.equal(badId.code, 0);
  assert.equal(badId.stdout, '');

  // Inside a delegated gemini task, ask_question is always denied in Antigravity shape.
  const inTask = await runHook(askHook, {
    payload: { ...agyAskPayload('conv-child-3333'), conversationId: '' },
    env: { ...f.env, AGENT_ORCH_TASK: 'work' },
  });
  assert.equal(inTask.code, 0);
  const inTaskOut = JSON.parse(inTask.stdout);
  assert.deepEqual(Object.keys(inTaskOut).sort(), ['decision', 'reason']);
  assert.equal(inTaskOut.decision, 'deny');
  assert.match(inTaskOut.reason, /Nobody answers a question dialog in a delegated task/);

  // AGENT_ORCH_ASK_HOOK=off disables it.
  const off = await runHook(askHook, { payload: agyAskPayload(convId), env: { ...f.env, AGENT_ORCH_ASK_HOOK: 'off' } });
  assert.equal(off.stdout, '');

  // Claude Code AskUserQuestion with the same sessionId must NOT deny for an agy run,
  // and still denies in Claude's hookSpecificOutput shape for a Claude run.
  const claudeCrossHost = await runHook(askHook, {
    payload: { session_id: convId, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, cwd: '/path/to/workspace' },
    env: f.env,
  });
  assert.equal(claudeCrossHost.code, 0);
  assert.equal(claudeCrossHost.stdout, '', 'Claude AskUserQuestion must ignore agy run sharing the same id');

  const claudeRun = await f.newRun('claude-ask');
  f.launchingSession(claudeRun, 'claude-ask-own', 'claude');
  const claudeTask = await f.start(claudeRun, 'cwork', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(claudeTask);
  const claudeDenied = await runHook(askHook, {
    payload: { session_id: 'claude-ask-own', tool_name: 'AskUserQuestion', tool_input: { questions: [] }, cwd: '/path/to/workspace' },
    env: f.env,
  });
  assert.equal(claudeDenied.code, 0);
  const claudeOut = JSON.parse(claudeDenied.stdout);
  assert.deepEqual(Object.keys(claudeOut), ['hookSpecificOutput']);
  assert.equal(claudeOut.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(claudeOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(claudeOut.hookSpecificOutput.permissionDecisionReason, /1 of your tasks is running/);

  // Reverse: agy ask_question with claude-ask-own must NOT deny because of Claude's running task.
  const agyCrossHost = await runHook(askHook, { payload: agyAskPayload('claude-ask-own'), env: f.env });
  assert.equal(agyCrossHost.code, 0);
  assert.equal(agyCrossHost.stdout, '', 'agy ask_question must ignore Claude run sharing the same id');

  // Stop hook also isolates equal session IDs across agy and Claude.
  const agyStopCross = await runHook(stopHook, { payload: agyStopPayload('claude-ask-own'), env: f.env });
  assert.equal(agyStopCross.code, 0);
  assert.equal(agyStopCross.stdout, '', 'agy Stop hook must ignore Claude run sharing the same id');
  const claudeStopCross = await runHook(stopHook, {
    payload: { session_id: convId, stop_hook_active: false, cwd: '/path/to/workspace' },
    env: f.env,
  });
  assert.equal(claudeStopCross.code, 0);
  assert.equal(claudeStopCross.stdout, '', 'Claude Stop hook must ignore agy run sharing the same id');

  f.release(claudeTask);
  f.release(task);
});

test('orch-inbox delivers unread messages in Antigravity PreInvocation injectSteps shape and debounces via markRead', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('agy-inbox');
  const task = await f.start(run, 'gem', { agent: 'gemini', config: { hold: true }, flags: ['--read-only'] });
  await f.ready(task);
  const taskEnv = { ...f.env, AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'gem' };

  // Main session (no AGENT_ORCH_TASK): prints nothing.
  const mainRun = await runHook(inboxHook, { args: ['PreInvocation'], payload: agyPreInvocationPayload('conv-main'), env: f.env });
  assert.equal(mainRun.code, 0);
  assert.equal(mainRun.stdout, '');

  // Delegated task with no unread messages: prints nothing.
  const empty = await runHook(inboxHook, { args: ['PreInvocation'], payload: agyPreInvocationPayload('conv-gem'), env: taskEnv });
  assert.equal(empty.code, 0);
  assert.equal(empty.stdout, '');

  // Send a message, then run with explicit PreInvocation arg -> strict injectSteps shape.
  await f.command(['send', run.id, 'gem', 'Switch to endpoint v2.']);
  const delivered = await runHook(inboxHook, { args: ['PreInvocation'], payload: agyPreInvocationPayload('conv-gem'), env: taskEnv });
  assert.equal(delivered.code, 0);
  assert.equal(delivered.stderr, '');
  const out = JSON.parse(delivered.stdout);
  assert.deepEqual(Object.keys(out), ['injectSteps']);
  assert.equal(out.injectSteps.length, 1);
  assert.deepEqual(Object.keys(out.injectSteps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(out.injectSteps[0].systemMessage), ['systemMessage']);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /Switch to endpoint v2\./);

  // Next PreInvocation call in the same turn prints nothing because the message was marked read.
  const second = await runHook(inboxHook, { args: ['PreInvocation'], payload: agyPreInvocationPayload('conv-gem', 3), env: taskEnv });
  assert.equal(second.code, 0);
  assert.equal(second.stdout, '');

  // Also works when invoked without argv[2], auto-detecting hookEventName: "PreInvocation" from stdin.
  await f.command(['send', run.id, 'gem', 'Include a regression test.']);
  const auto = await runHook(inboxHook, { payload: agyPreInvocationPayload('conv-gem', 4), env: taskEnv });
  assert.equal(auto.code, 0);
  const autoOut = JSON.parse(auto.stdout);
  assert.deepEqual(Object.keys(autoOut), ['injectSteps']);
  assert.match(autoOut.injectSteps[0].systemMessage.systemMessage, /Include a regression test\./);

  // Claude Code PostToolUse and PostToolUseFailure outputs stay byte for byte unchanged.
  await f.command(['send', run.id, 'gem', 'Claude format check.']);
  const claude = await runHook(inboxHook, {
    payload: { session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Bash' },
    env: taskEnv,
  });
  assert.equal(claude.code, 0);
  const claudeOut = JSON.parse(claude.stdout);
  assert.deepEqual(Object.keys(claudeOut), ['hookSpecificOutput']);
  assert.equal(claudeOut.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(claudeOut.hookSpecificOutput.additionalContext, /Claude format check\./);

  // Also verify through integrations/claude/hooks/orch-inbox.sh (fast-path when all read, delivers when new message arrives).
  const shEnv = { ...taskEnv };
  delete shEnv.AGENT_ORCH_INBOX_HOOK;
  const runSh = (args, payload) => new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [inboxHookSh, ...args], { cwd: f.repo, env: shEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const shEmpty = await runSh(['PreInvocation'], agyPreInvocationPayload('conv-gem', 5));
  assert.deepEqual([shEmpty.code, shEmpty.stdout, shEmpty.stderr], [0, '', '']);
  await f.command(['send', run.id, 'gem', 'Via shell wrapper.']);
  const shDelivered = await runSh(['PreInvocation'], agyPreInvocationPayload('conv-gem', 6));
  assert.equal(shDelivered.code, 0, shDelivered.stderr);
  assert.match(JSON.parse(shDelivered.stdout).injectSteps[0].systemMessage.systemMessage, /Via shell wrapper\./);
  const shAgain = await runSh(['PreInvocation'], agyPreInvocationPayload('conv-gem', 7));
  assert.deepEqual([shAgain.code, shAgain.stdout, shAgain.stderr], [0, '', '']);

  f.release(task);
});

test('orch-skill-session prints the load-skill reminder in injectSteps shape for main sessions only', async (t) => {
  const f = await fixture(t);

  // Main session: injects the load-skill system message pointing to SKILL.md.
  const main = await runHook(sessionHook, { payload: agySessionStartPayload('conv-start-1'), env: f.env });
  assert.equal(main.code, 0);
  assert.equal(main.stderr, '');
  const out = JSON.parse(main.stdout);
  assert.deepEqual(Object.keys(out), ['injectSteps']);
  assert.equal(out.injectSteps.length, 1);
  assert.deepEqual(Object.keys(out.injectSteps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(out.injectSteps[0].systemMessage), ['systemMessage']);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /agent-orchestrator/);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /SKILL\.md/);
  assert.match(out.injectSteps[0].systemMessage.systemMessage, /up to 10 agents/);

  // Delegated session (AGENT_ORCH_DEPTH or AGENT_ORCH_TASK): prints nothing.
  const byDepth = await runHook(sessionHook, { payload: agySessionStartPayload('conv-start-2'), env: { ...f.env, AGENT_ORCH_DEPTH: '1' } });
  assert.equal(byDepth.code, 0);
  assert.equal(byDepth.stdout, '');
  const byTask = await runHook(sessionHook, { payload: agySessionStartPayload('conv-start-3'), env: { ...f.env, AGENT_ORCH_TASK: 'work' } });
  assert.equal(byTask.code, 0);
  assert.equal(byTask.stdout, '');

  // A sub-agent that the session started with invoke_subagent: the hook runs for it too, and prints nothing.
  const sub = await runHook(sessionHook, { payload: { ...agySessionStartPayload('conv-start-5'), rootConversationId: 'conv-start-1' }, env: f.env });
  assert.equal(sub.code, 0);
  assert.equal(sub.stdout, '');
  // A host that leaves the pipe open does not hold the hook.
  const open = spawn(process.execPath, [sessionHook], { env: f.env, stdio: ['pipe', 'pipe', 'ignore'] });
  open.stdin.write(`${JSON.stringify(agySessionStartPayload('conv-start-6'))}\n`);
  let said = '';
  open.stdout.setEncoding('utf8').on('data', (text) => { said += text; });
  const [code] = await once(open, 'exit');
  assert.equal(code, 0);
  assert.match(said, /SKILL\.md/);
  // An event that cannot be read counts as a main session's.
  for (const payload of [null, '{"conversationId":']) assert.match((await runHook(sessionHook, { payload, env: f.env })).stdout, /SKILL\.md/);

  // Missing SKILL.md: prints nothing and still exits 0.
  const isolated = path.join(f.root, 'orphan-skill/scripts/hooks/orch-skill-session.mjs');
  fs.mkdirSync(path.dirname(isolated), { recursive: true });
  fs.copyFileSync(sessionHook, isolated);
  const missing = await runHook(isolated, { payload: agySessionStartPayload('conv-start-4'), env: f.env });
  assert.equal(missing.code, 0);
  assert.equal(missing.stdout, '');
});

// Invented transcript steps in agy's shape, one JSON line each.
const agySteps = (first, ...types) => types.map((type, i) => `${JSON.stringify({
  step_index: first + i, source: type === 'CHECKPOINT' ? 'SYSTEM' : 'MODEL', type, status: 'DONE', created_at: '2026-01-01T00:00:00Z', content: 'Invented "type":"CHECKPOINT" text.',
})}\n`).join('');

// The session hook as agy calls it for one conversation: `invoke` before a model call, `spawn` for one
// `invoke_subagent` call. Each gives the hook's answer, or null when it prints nothing.
function agySession(f, id, { env = f.env, extra = {} } = {}) {
  const transcriptPath = path.join(f.root, `${id}.jsonl`);
  const call = async (payload, args = []) => {
    const r = await runHook(sessionHook, { args, payload: typeof payload === 'string' ? payload : { ...payload, transcriptPath, ...extra }, env });
    assert.equal(r.code, 0);
    assert.equal(r.stderr, '');
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  return {
    transcriptPath,
    call,
    invoke: () => call(agyPreInvocationPayload(id), ['PreInvocation']),
    spawn: (stepIdx, name = 'invoke_subagent') => call({
      ...agyCommon(id, 'PreToolUse'), stepIdx, toolCall: { id: `call-${stepIdx}`, name, args: { Prompt: 'Look around.', Role: 'Scout', TypeName: 'research' } },
    }),
  };
}

test('orch-skill-session reminds a main session once after each context cut, and is silent on any doubt', async (t) => {
  const f = await fixture(t);
  const s = agySession(f, 'conv-cut-1');
  const start = await s.call(agySessionStartPayload('conv-cut-1'));

  assert.equal(await s.invoke(), null, 'no transcript yet');
  fs.writeFileSync(s.transcriptPath, agySteps(0, 'USER_INPUT', 'PLANNER_RESPONSE'));
  assert.equal(await s.invoke(), null, 'no checkpoint; the word in a text is none');

  // A checkpoint whose line is still being written counts once, not again when it is complete.
  const cut = agySteps(2, 'CHECKPOINT');
  fs.appendFileSync(s.transcriptPath, cut.slice(0, -10));
  assert.deepEqual(await s.invoke(), start, 'the same text as at the start');
  fs.appendFileSync(s.transcriptPath, cut.slice(-10) + agySteps(3, 'PLANNER_RESPONSE'));
  assert.equal(await s.invoke(), null);
  fs.appendFileSync(s.transcriptPath, agySteps(4, 'CHECKPOINT', 'PLANNER_RESPONSE'));
  assert.deepEqual(await s.invoke(), start);
  assert.equal(await s.invoke(), null);

  // A cut is found however much was written after it since the last call.
  fs.appendFileSync(s.transcriptPath, agySteps(6, 'CHECKPOINT') + `${JSON.stringify({ step_index: 7, type: 'GENERIC', content: 'x'.repeat(9 << 20) })}\n`);
  assert.deepEqual(await s.invoke(), start);

  // A sub-agent and a delegated task get none.
  for (const [id, options] of [
    ['conv-cut-sub', { extra: { rootConversationId: 'conv-cut-1' } }],
    ['conv-cut-depth', { env: { ...f.env, AGENT_ORCH_DEPTH: '1' } }],
    ['conv-cut-task', { env: { ...f.env, AGENT_ORCH_TASK: 'work' } }],
  ]) {
    const other = agySession(f, id, options);
    fs.writeFileSync(other.transcriptPath, agySteps(0, 'CHECKPOINT'));
    assert.equal(await other.invoke(), null, id);
  }

  // Neither do a transcript that is no text, a folder in its place, a bad id, and a broken event.
  const broken = agySession(f, 'conv-cut-broken');
  fs.writeFileSync(broken.transcriptPath, Buffer.from([0, 255, 10, 123, 34, 200]));
  assert.equal(await broken.invoke(), null);
  const folder = agySession(f, 'conv-cut-folder');
  fs.mkdirSync(folder.transcriptPath);
  assert.equal(await folder.invoke(), null);
  fs.writeFileSync(path.join(f.root, 'cut.jsonl'), cut);
  assert.equal(await agySession(f, 'conv-cut-bad', { extra: { conversationId: '../escape', rootConversationId: '../escape', transcriptPath: path.join(f.root, 'cut.jsonl') } }).invoke(), null);
  assert.equal(await s.call('{"conversationId":', ['PreInvocation']), null);

  // A new conversation's first record removes the records that nobody used for 30 days.
  const records = path.join(f.state, 'session-hook');
  const old = path.join(records, 'conv-cut-1.json');
  const past = new Date(Date.now() - 31 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  await agySession(f, 'conv-cut-new').invoke();
  assert.deepEqual(fs.readdirSync(records).sort(), ['conv-cut-broken.json', 'conv-cut-folder.json', 'conv-cut-new.json']);
});

test('orch-skill-session denies the first response with invoke_subagent, again after a cut, and lets the repeat through', async (t) => {
  const f = await fixture(t);
  const s = agySession(f, 'conv-spawn-1');
  fs.writeFileSync(s.transcriptPath, agySteps(0, 'USER_INPUT'));
  assert.equal(await s.spawn(2), null, 'without the PreInvocation hook no call is denied');

  const deniedBatch = async (first) => {
    for (const out of await Promise.all([s.spawn(first), s.spawn(first + 1), s.spawn(first + 2)])) {
      assert.deepEqual(Object.keys(out), ['decision', 'reason']);
      assert.equal(out.decision, 'deny');
      assert.match(out.reason, /orch\.mjs start <run> <task>/);
      assert.match(out.reason, /repeat the call: it goes through/);
    }
  };
  await s.invoke();
  assert.equal(await s.spawn(2, 'run_command'), null, 'other tools pass');
  await deniedBatch(2);
  await s.invoke();
  assert.equal(await s.spawn(6), null);
  assert.equal(await s.spawn(7), null);

  // The cut can come between the hook before the model call and the call itself.
  await s.invoke();
  fs.appendFileSync(s.transcriptPath, agySteps(8, 'CHECKPOINT', 'PLANNER_RESPONSE'));
  await deniedBatch(10);
  assert.ok((await s.invoke()).injectSteps, 'the reminder still comes');
  assert.equal(await s.spawn(14), null);

  // With no hook to report the next model call (it was taken out), a denial ends by itself.
  const alone = agySession(f, 'conv-spawn-alone');
  await alone.invoke();
  assert.equal((await alone.spawn(2)).decision, 'deny');
  const record = path.join(f.state, 'session-hook', 'conv-spawn-alone.json');
  writeJson(record, { ...readJson(record), deniedAt: Date.now() - 60_000 });
  assert.equal(await alone.spawn(6), null);

  // Never in a sub-agent; always in a delegated task, whose brief rules the tool out.
  const sub = agySession(f, 'conv-spawn-sub', { extra: { rootConversationId: 'conv-spawn-1' } });
  await sub.invoke();
  assert.equal(await sub.spawn(2), null);
  const task = agySession(f, 'conv-spawn-task', { env: { ...f.env, AGENT_ORCH_DEPTH: '1', AGENT_ORCH_TASK: 'work' } });
  for (const stepIdx of [2, 6]) {
    await task.invoke();
    const out = await task.spawn(stepIdx);
    assert.equal(out.decision, 'deny');
    assert.match(out.reason, /A delegated task never uses/);
  }
});

test('integrations/agy/hooks.example.json registers the six named hooks in Antigravity format', () => {
  const config = JSON.parse(fs.readFileSync(exampleFile, 'utf8'));
  assert.deepEqual(Object.keys(config), [
    'agent-orchestrator-session',
    'agent-orchestrator-reminder',
    'agent-orchestrator-subagent',
    'agent-orchestrator-inbox',
    'agent-orchestrator-ask',
    'agent-orchestrator-stop',
  ]);
  // SessionStart, PreInvocation, Stop use flat handler arrays.
  for (const [name, event, script, dir] of [
    ['agent-orchestrator-session', 'SessionStart', 'orch-skill-session.mjs', path.join(skillDir, 'scripts/hooks')],
    ['agent-orchestrator-reminder', 'PreInvocation', 'orch-skill-session.mjs', path.join(skillDir, 'scripts/hooks')],
    ['agent-orchestrator-inbox', 'PreInvocation', 'orch-inbox.sh', path.join(repoRoot, 'integrations/claude/hooks')],
    ['agent-orchestrator-stop', 'Stop', 'orch-stop.mjs', path.join(skillDir, 'scripts/hooks')],
  ]) {
    const handlers = config[name][event];
    assert.ok(Array.isArray(handlers) && handlers.length === 1, `${name}.${event} must be a flat array`);
    assert.equal(handlers[0].type, 'command');
    assert.ok(handlers[0].command.includes(script));
    assert.ok(fs.existsSync(path.join(dir, script)));
  }
  // PreToolUse uses a grouped matcher array.
  for (const [name, matcher, script] of [
    ['agent-orchestrator-subagent', 'invoke_subagent', 'orch-skill-session.mjs'],
    ['agent-orchestrator-ask', 'ask_question', 'orch-ask.mjs'],
  ]) {
    const groups = config[name].PreToolUse;
    assert.ok(Array.isArray(groups) && groups.length === 1);
    assert.equal(groups[0].matcher, matcher);
    assert.equal(groups[0].hooks[0].type, 'command');
    assert.ok(groups[0].hooks[0].command.includes(script));
    assert.ok(fs.existsSync(path.join(skillDir, 'scripts/hooks', script)));
  }
});
