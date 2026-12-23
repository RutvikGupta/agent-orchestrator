import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson, writeJson } from './helpers.mjs';
import { boundedModel, ceilingEnv, ceilingFor, lowerEffort, modelExceedsCeiling } from '../scripts/lib/policy.mjs';
import { foldCommandAgents } from '../scripts/lib/dashboard-state.mjs';

const policy = readJson(new URL('../policy.json', import.meta.url));
const keys = ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'AGENT_ORCH_MAX_TIER', 'AGENT_ORCH_MAX_MODEL_CLAUDE', 'AGENT_ORCH_MAX_MODEL_CODEX',
  'AGENT_ORCH_MAX_EFFORT', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE', 'CLAUDE_CODE_SUBAGENT_EFFORT', 'CLAUDE_CODE_EFFORT_LEVEL'];
const snapshot = ['node', '-e', `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(k => [k, process.env[k] || null]))))`];
async function command(f, run, id, flags = [], env = {}) {
  const task = JSON.parse((await f.command(['start', run.id, id, '--agent', 'command', '--why', 'Check inherited model ceiling',
    '--json', ...flags, '--', ...snapshot], { env })).stdout);
  const row = await f.finished(run, id);
  return { task, vars: JSON.parse(row.result.finalMessage) };
}

test('command ceilings are absent by default and set CLI defaults when selected', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const plain = await command(f, run, 'plain');
  assert.equal(plain.task.maxTier, null);
  assert.deepEqual(plain.vars, Object.fromEntries(keys.map(k => [k, null])));
  const { task, vars } = await command(f, run, 'capped', ['--max-tier', 'light']);
  assert.equal(task.maxTier, 'light');
  assert.deepEqual(vars, {
    ANTHROPIC_DEFAULT_HAIKU_MODEL: policy.claude.tiers.light.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: policy.claude.tiers.light.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: policy.claude.tiers.light.model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: policy.claude.tiers.light.model,
    AGENT_ORCH_MAX_TIER: 'light',
    AGENT_ORCH_MAX_MODEL_CLAUDE: policy.claude.tiers.light.model,
    AGENT_ORCH_MAX_MODEL_CODEX: policy.codex.tiers.light.model,
    AGENT_ORCH_MAX_EFFORT: policy.claude.tiers.light.effort,
    ANTHROPIC_MODEL: null,
    ANTHROPIC_DEFAULT_MODEL: null,
    CLAUDE_CODE_SUBAGENT_MODEL: null,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: null,
    CLAUDE_CODE_SUBAGENT_EFFORT: null,
    CLAUDE_CODE_EFFORT_LEVEL: null,
  });
  // A repeated command keeps its ceiling.
  assert.equal((await command(f, run, 'capped')).task.maxTier, 'light');
});

test('a delegated caller supplies the default ceiling and cannot raise it', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun();
  await f.start(parent, 'lead', { flags: ['--tier', 'standard'] });
  await f.finished(parent, 'lead');
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('child', env);
  assert.equal((await command(f, child, 'default', [], env)).vars.AGENT_ORCH_MAX_TIER, 'standard');
  assert.equal((await command(f, child, 'raised', ['--max-tier', 'complex'], env)).task.maxTier, 'standard');
  assert.equal((await command(f, child, 'lower', ['--max-tier', 'light'], env)).task.maxTier, 'light');
  const inherited = await command(f, child, 'inherited', [], {
    ...env, AGENT_ORCH_MAX_TIER: 'light', AGENT_ORCH_MAX_EFFORT: 'low', CLAUDE_CODE_EFFORT_LEVEL: 'high',
  });
  assert.equal(inherited.task.maxTier, 'light');
  assert.equal(inherited.vars.AGENT_ORCH_MAX_EFFORT, 'low');
  assert.equal(inherited.vars.CLAUDE_CODE_EFFORT_LEVEL, 'low');
});

test('a Codex caller bounds the command effort as well as the model rank', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun();
  await f.start(parent, 'lead', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(parent, 'lead');
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('child', env);
  const inherited = await command(f, child, 'default', [], env);
  assert.equal(inherited.task.maxTier, 'light');
  assert.equal(inherited.vars.AGENT_ORCH_MAX_EFFORT, policy.codex.tiers.light.effort);
});

test('invalid ceiling names and a ceiling on a modeled task are refused', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const name of ['imaginary', 'constructor', '']) {
    const r = await f.command(['start', run.id, 'bad', '--agent', 'command', '--why', 'Check invalid ceiling',
      '--max-tier', name, '--', 'true'], { code: 2 });
    assert.match(r.stderr, /unknown --max-tier/);
  }
  const r = await f.command(['start', run.id, 'bad', '--agent', 'claude', '--max-tier', 'light'], { code: 2 });
  assert.match(r.stderr, /--max-tier applies to --agent command only/);
  assert.equal(fs.existsSync(path.join(run.dir, 'tasks', 'bad', 'task.json')), false);
});

test('model arguments select a tier and lower both model and effort to the ceiling', async (t) => {
  const f = await fixture(t);
  for (const agent of ['claude', 'codex', 'gemini']) {
    const plain = await f.command(['model', '--agent', agent]);
    const choice = policy[agent].tiers.standard;
    const effortArg = level => agent === 'codex' ? `-c model_reasoning_effort="${level}"` : `--effort ${level}`;
    assert.equal(plain.stdout.trim(), `--model ${choice.model} ${effortArg(choice.effort)}`);
    const capped = await f.command(['model', '--agent', agent, '--tier', 'complex'], {
      env: { AGENT_ORCH_MAX_TIER: 'light', AGENT_ORCH_MAX_EFFORT: 'low' },
    });
    assert.equal(capped.stdout.trim(), `--model ${policy[agent].tiers.light.model} ${effortArg("low")}`);
    const omitted = await f.command(['model', '--agent', agent], { env: { AGENT_ORCH_MAX_TIER: 'light' } });
    assert.match(omitted.stdout, new RegExp(policy[agent].tiers.light.model));
  }
  const invalid = await f.command(['model', '--agent', 'command'], { code: 2 });
  assert.match(invalid.stderr, /--agent must be claude, codex or gemini/);
  const badTier = await f.command(['model', '--agent', 'claude', '--tier', 'invalid'], { code: 2 });
  assert.match(badTier.stderr, /unknown --tier/);
});

test('rank comparisons and effort limits are independent', () => {
  assert.equal(ceilingEnv('standard', {}).ANTHROPIC_DEFAULT_HAIKU_MODEL, policy.claude.tiers.light.model);
  assert.throws(() => boundedModel('claude', 'standard', { AGENT_ORCH_MAX_EFFORT: 'invalid' }), /unknown effort ceiling/);
  assert.equal(ceilingFor('complex').codex.model, policy.codex.tiers.complex.model);
  assert.equal(modelExceedsCeiling('codex', policy.codex.tiers.strong.model, 'light', policy, policy.codex.tiers.strong.effort), true);
  assert.equal(modelExceedsCeiling('codex', policy.codex.tiers.strong.model, 'standard', policy, policy.codex.tiers.strong.effort), true);
  assert.equal(modelExceedsCeiling('codex', policy.codex.tiers.standard.model, 'standard', policy, policy.codex.tiers.standard.effort), false);
  assert.equal(modelExceedsCeiling('claude', policy.claude.tiers.standard.model, 'standard'), false);
  assert.equal(modelExceedsCeiling('claude', 'unrecognized-model', 'standard'), false);
  assert.equal(modelExceedsCeiling('claude', policy.claude.tiers.complex.model, null), false);
  assert.equal(boundedModel('claude', 'standard', { AGENT_ORCH_MAX_TIER: 'strong' }).effort, 'high');
  assert.equal(boundedModel('claude', 'light', { AGENT_ORCH_MAX_TIER: 'frontier' }).effort, 'low');
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6', 'strong', policy, 'high'), false);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6', 'strong', policy, 'xhigh'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6', 'complex', policy, 'xhigh'), false);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6', 'complex', policy, 'max'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6', 'frontier', policy, 'max'), false);
  // Fable 5.2 is retired, so it ranks as its replacement, Opus 5.6, at the same effort.
  for (const model of ['claude-fable-5-2', 'claude-fable-5-2[1m]']) {
    for (const effort of [null, 'medium', 'high', 'xhigh', 'max']) {
      for (const tier of ['light', 'standard', 'strong', 'complex', 'frontier']) {
        assert.equal(modelExceedsCeiling('claude', model, tier, policy, effort), modelExceedsCeiling('claude', 'claude-opus-5-6', tier, policy, effort), `${model} ${effort} ${tier}`);
      }
      assert.equal(modelExceedsCeiling('claude', model, 'standard', policy, effort), true);
    }
    assert.equal(modelExceedsCeiling('claude', model, 'complex', policy, 'max'), true);
    assert.equal(modelExceedsCeiling('claude', model, 'frontier', policy, 'max'), false);
  }
  assert.equal(modelExceedsCeiling('codex', 'gpt-6.3-astra', 'complex', policy, 'high'), false);
  assert.equal(modelExceedsCeiling('codex', 'gpt-6.3-astra', 'complex', policy, 'xhigh'), true);
  assert.equal(modelExceedsCeiling('codex', 'gpt-6.3-astra', 'complex', policy, 'max'), true);
  assert.equal(modelExceedsCeiling('codex', 'gpt-6.3-astra', 'frontier', policy, 'xhigh'), false);
});

test('higher ceilings preserve lighter model, subagent and effort choices without forcing child models', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const { vars } = await command(f, run, 'cheaper', ['--max-tier', 'complex'], {
    ANTHROPIC_MODEL: policy.claude.tiers.light.model,
    ANTHROPIC_DEFAULT_MODEL: policy.claude.tiers.light.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: policy.claude.tiers.light.model,
    CLAUDE_CODE_SUBAGENT_MODEL: policy.claude.tiers.light.model,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
    CLAUDE_CODE_EFFORT_LEVEL: 'low',
    CLAUDE_CODE_SUBAGENT_EFFORT: 'low',
  });
  assert.equal(vars.ANTHROPIC_MODEL, policy.claude.tiers.light.model);
  assert.equal(vars.ANTHROPIC_DEFAULT_MODEL, policy.claude.tiers.light.model);
  assert.equal(vars.ANTHROPIC_DEFAULT_OPUS_MODEL, policy.claude.tiers.light.model);
  assert.equal(vars.CLAUDE_CODE_SUBAGENT_MODEL, policy.claude.tiers.light.model);
  assert.equal(vars.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1', 'the user\'s own force setting passes through');
  assert.equal(vars.CLAUDE_CODE_EFFORT_LEVEL, 'low');
  assert.equal(vars.CLAUDE_CODE_SUBAGENT_EFFORT, 'low');
});

test('effort and model overrides are emitted only to lower an existing choice', () => {
  const env = ceilingEnv('frontier', {});
  assert.equal(Object.hasOwn(env, 'ANTHROPIC_MODEL'), false);
  assert.equal(Object.hasOwn(env, 'ANTHROPIC_DEFAULT_MODEL'), false);
  assert.equal(Object.hasOwn(env, 'CLAUDE_CODE_EFFORT_LEVEL'), false);
  assert.equal(Object.hasOwn(env, 'CLAUDE_CODE_SUBAGENT_EFFORT'), false);
  assert.equal(env.AGENT_ORCH_MAX_EFFORT, 'max');
  const frontierNotLowered = ceilingEnv('frontier', { CLAUDE_CODE_EFFORT_LEVEL: 'xhigh', CLAUDE_CODE_SUBAGENT_EFFORT: 'max' });
  assert.equal(Object.hasOwn(frontierNotLowered, 'CLAUDE_CODE_EFFORT_LEVEL'), false);
  assert.equal(Object.hasOwn(frontierNotLowered, 'CLAUDE_CODE_SUBAGENT_EFFORT'), false);
  const strongLowered = ceilingEnv('strong', { CLAUDE_CODE_EFFORT_LEVEL: 'xhigh', CLAUDE_CODE_SUBAGENT_EFFORT: 'max' });
  assert.equal(strongLowered.CLAUDE_CODE_EFFORT_LEVEL, 'high');
  assert.equal(strongLowered.CLAUDE_CODE_SUBAGENT_EFFORT, 'high');
  const complexLowered = ceilingEnv('complex', { CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_CODE_SUBAGENT_EFFORT: 'max', ANTHROPIC_MODEL: 'claude-fable-5-2' });
  assert.equal(complexLowered.CLAUDE_CODE_EFFORT_LEVEL, 'xhigh');
  assert.equal(complexLowered.CLAUDE_CODE_SUBAGENT_EFFORT, 'xhigh');
  assert.equal(complexLowered.ANTHROPIC_MODEL, policy.claude.tiers.complex.model);
  assert.equal(ceilingEnv('light', { ANTHROPIC_MODEL: policy.claude.tiers.complex.model }).ANTHROPIC_MODEL,
    policy.claude.tiers.light.model);
});

test('an inherited Fable 5.2 model never passes a ceiling, and a main session on Fable passes Opus 5.6 to its commands', async (t) => {
  const { light, complex } = policy.claude.tiers;
  const [sonnet, opus] = [light.model, complex.model];
  assert.deepEqual([sonnet, opus], ['claude-sonnet-5-6', 'claude-opus-5-6']);
  const VARS = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL'];
  for (const [tier, want] of [['light', sonnet], ['standard', sonnet], ['strong', opus], ['complex', opus], ['frontier', opus]]) {
    for (const suffix of ['', '[1m]']) {
      const env = ceilingEnv(tier, Object.fromEntries(VARS.map((key) => [key, `claude-fable-5-2${suffix}`])));
      // A lowered model is the ceiling's own id; the replacement of an allowed one keeps the suffix.
      for (const key of VARS) assert.equal(env[key], want === opus ? `${opus}${suffix}` : sonnet, `${key} ${tier} ${suffix}`);
    }
    // Unset, the `fable` alias still resolves to a model the ceiling allows.
    assert.equal(ceilingEnv(tier, {}).ANTHROPIC_DEFAULT_FABLE_MODEL, want, tier);
  }
  const f = await fixture(t);
  const run = await f.newRun();
  const env = Object.fromEntries(VARS.map((key) => [key, 'claude-fable-5-2']));
  for (const [id, flags, want] of [['capped', ['--max-tier', 'standard'], sonnet], ['uncapped', [], opus]]) {
    const { vars } = await command(f, run, id, flags, env);
    for (const key of VARS) assert.equal(vars[key], want, `${id} ${key}`);
  }
});

test('modeled tasks from a command environment cannot exceed its inherited ceiling', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await command(f, run, 'command', ['--max-tier', 'standard']);
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'command',
    AGENT_ORCH_MAX_TIER: 'standard' };
  const child = await f.newRun('child', env);
  for (const agent of ['claude', 'codex', 'gemini']) {
    const result = await f.command(['start', child.id, 'too-strong', '--agent', agent, '--tier', 'complex',
      '--why', 'Check inherited ceiling', '--brief', f.brief('refused')], { env, code: 2 });
    assert.match(result.stderr, /refusing: this command runs in task .*claude standard.*is stronger/);
    const allowed = await f.start(child, `allowed-${agent}`, { agent, flags: ['--tier', 'light'], env });
    await f.finished(child, allowed.id);
  }
  assert.equal(fs.existsSync(f.taskFile(child, 'too-strong')), false);
});

test('an empty equals ceiling and stale caller tiers fail closed', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const blank = await f.command(['start', run.id, 'blank', '--agent', 'command', '--max-tier=', '--why', 'Check blank',
    '--', 'true'], { code: 2 });
  assert.match(blank.stderr, /unknown --max-tier ""/);
  await f.start(run, 'lead', { flags: ['--tier', 'standard'] });
  await f.finished(run, 'lead');
  writeJson(f.taskFile(run, 'lead'), { ...readJson(f.taskFile(run, 'lead')), tier: 'removed-tier' });
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('child', env);
  const result = await f.command(['start', child.id, 'child', '--agent', 'command', '--why', 'Check stale caller',
    '--', 'true'], { env, code: 2 });
  assert.match(result.stderr, /caller tier claude removed-tier is missing from policy/);
  assert.equal(fs.existsSync(f.taskFile(child, 'child')), false);
});

test('an inherited child model is preserved at the ceiling and lowered only above it', () => {
  const cheaper = ceilingEnv('standard', { CLAUDE_CODE_SUBAGENT_MODEL: policy.claude.tiers.light.model });
  const equal = ceilingEnv('standard', { CLAUDE_CODE_SUBAGENT_MODEL: policy.claude.tiers.standard.model });
  assert.equal(Object.hasOwn(cheaper, 'CLAUDE_CODE_SUBAGENT_MODEL'), false);
  assert.equal(Object.hasOwn(equal, 'CLAUDE_CODE_SUBAGENT_MODEL'), false);
  assert.equal(ceilingEnv('standard', { CLAUDE_CODE_SUBAGENT_MODEL: policy.claude.tiers.complex.model })
    .CLAUDE_CODE_SUBAGENT_MODEL, policy.claude.tiers.standard.model);
});

test('command ceilings include agent-env values without raising its cheaper choices', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const config = path.join(f.root, 'config');
  const file = path.join(config, 'agent-orchestrator', 'agent-env.json');
  const expensive = {
    ANTHROPIC_MODEL: policy.claude.tiers.complex.model,
    CLAUDE_CODE_SUBAGENT_MODEL: policy.claude.tiers.complex.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: policy.claude.tiers.complex.model,
    CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_CODE_SUBAGENT_EFFORT: 'high',
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
  };
  writeJson(file, expensive);
  const env = { XDG_CONFIG_HOME: config, AGENT_ORCH_MAX_EFFORT: 'medium' };
  const capped = (await command(f, run, 'capped-env', ['--max-tier', 'standard'], env)).vars;
  assert.equal(capped.ANTHROPIC_MODEL, policy.claude.tiers.standard.model);
  assert.equal(capped.CLAUDE_CODE_SUBAGENT_MODEL, policy.claude.tiers.standard.model);
  assert.equal(capped.ANTHROPIC_DEFAULT_OPUS_MODEL, policy.claude.tiers.standard.model);
  assert.equal(capped.CLAUDE_CODE_EFFORT_LEVEL, 'medium');
  assert.equal(capped.CLAUDE_CODE_SUBAGENT_EFFORT, 'medium');
  assert.equal(capped.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1', 'the user\'s own force setting passes through');
  writeJson(file, {
    ANTHROPIC_MODEL: policy.claude.tiers.light.model,
    CLAUDE_CODE_SUBAGENT_MODEL: policy.claude.tiers.light.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: policy.claude.tiers.light.model,
    CLAUDE_CODE_EFFORT_LEVEL: 'low', CLAUDE_CODE_SUBAGENT_EFFORT: 'low',
  });
  const cheaper = (await command(f, run, 'cheaper-env', ['--max-tier', 'standard'], env)).vars;
  assert.equal(cheaper.ANTHROPIC_MODEL, policy.claude.tiers.light.model);
  assert.equal(cheaper.CLAUDE_CODE_SUBAGENT_MODEL, policy.claude.tiers.light.model);
  assert.equal(cheaper.ANTHROPIC_DEFAULT_OPUS_MODEL, policy.claude.tiers.light.model);
  assert.equal(cheaper.CLAUDE_CODE_EFFORT_LEVEL, 'low');
  assert.equal(cheaper.CLAUDE_CODE_SUBAGENT_EFFORT, 'low');
  await f.start(run, 'lead', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'lead');
  writeJson(file, expensive);
  const caller = { ...env, AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('child', caller);
  const delegated = (await command(f, child, 'inherited-env', [], caller)).vars;
  assert.equal(delegated.ANTHROPIC_MODEL, policy.claude.tiers.light.model);
  assert.equal(delegated.CLAUDE_CODE_EFFORT_LEVEL, policy.codex.tiers.light.effort);
});

test('modeled starts lower tier and explicit effort to the inherited effort ceiling', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const [agent, flags] of [['claude', ['--tier', 'complex']], ['codex', ['--tier', 'complex']],
    ['claude', ['--tier', 'frontier', '--effort', 'xhigh']], ['codex', ['--tier', 'frontier']]]) {
    const id = `effort-${agent}-${flags[1]}`;
    const task = await f.start(run, id, { agent, flags, env: { AGENT_ORCH_MAX_EFFORT: 'medium' } });
    await f.finished(run, id);
    assert.equal(task.effort, 'medium');
    const { argv } = readJson(path.join(task.outDir, 'invocation.json'));
    assert.equal(argv[argv.indexOf('--effort') + 1], 'medium');
  }
  const lower = await f.start(run, 'already-low', { agent: 'codex', flags: ['--tier', 'light'],
    env: { AGENT_ORCH_MAX_EFFORT: 'high' } });
  await f.finished(run, 'already-low');
  assert.equal(lower.effort, policy.codex.tiers.light.effort);
});

test('modeled effort ceilings also lower native overrides from the merged environment', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const config = path.join(f.root, 'config');
  writeJson(path.join(config, 'agent-orchestrator', 'agent-env.json'), { CLAUDE_CODE_SUBAGENT_EFFORT: 'max' });
  const seen = path.join(f.root, 'native-effort.json');
  const preload = path.join(f.root, 'native-effort.cjs');
  fs.writeFileSync(preload, `if(process.argv[1]?.endsWith('relay.mjs'))require('fs').writeFileSync(${JSON.stringify(seen)},JSON.stringify({lead:process.env.CLAUDE_CODE_EFFORT_LEVEL,child:process.env.CLAUDE_CODE_SUBAGENT_EFFORT}));`);
  await f.start(run, 'native-overrides', { flags: ['--tier', 'standard'], env: {
    AGENT_ORCH_MAX_EFFORT: 'medium', CLAUDE_CODE_EFFORT_LEVEL: 'xhigh',
    XDG_CONFIG_HOME: config, NODE_OPTIONS: `--require=${preload}`,
  } });
  await f.finished(run, 'native-overrides');
  assert.deepEqual(readJson(seen), { lead: 'medium', child: 'medium' });
});

test('an effort level the cap does not know is lowered to the cap, and a known one at or below it is kept', () => {
  assert.equal(lowerEffort('ultracode', 'medium'), 'medium');
  assert.equal(lowerEffort('auto', 'high'), 'high');
  assert.equal(lowerEffort('low', 'medium'), 'low');
  assert.equal(lowerEffort('xhigh', 'medium'), 'medium');
  assert.equal(lowerEffort('ultracode', null), 'ultracode', 'no cap, no change');
  assert.equal(ceilingEnv('standard', { CLAUDE_CODE_EFFORT_LEVEL: 'ultracode', AGENT_ORCH_MAX_EFFORT: 'medium' }).CLAUDE_CODE_EFFORT_LEVEL, 'medium');
});

test('main sessions (Fable 5.2, Opus 5.6, Opus 5.5, Codex Astra) start every tier including frontier; delegated strong/complex Opus 5.6, Codex complex, and Gemini complex cannot exceed their own tier', async (t) => {
  const f = await fixture(t);

  // 1. Main sessions (depth 0, no delegated task ceiling) on Fable 5.2 (any effort), Opus 5.6 (any effort),
  //    or Opus 5.5 can start every tier including frontier, directly and via a coordinator.
  const mainRun = await f.newRun('main-claude');
  for (const [id, agent, flags, expectedModel, expectedEffort] of [
    ['cl-light', 'claude', ['--tier', 'light'], 'claude-sonnet-5-6', 'low'],
    ['cl-std', 'claude', ['--tier', 'standard'], 'claude-sonnet-5-6', 'xhigh'],
    ['cl-strong', 'claude', ['--tier', 'strong'], 'claude-opus-5-6', 'high'],
    ['cl-complex', 'claude', ['--tier', 'complex'], 'claude-opus-5-6', 'xhigh'],
    ['cl-frontier', 'claude', ['--tier', 'frontier'], 'claude-opus-5-6', 'max'],
    ['cl-frontier-xhigh', 'claude', ['--tier', 'frontier', '--effort', 'xhigh'], 'claude-opus-5-6', 'xhigh'],
    ['cx-frontier', 'codex', ['--tier', 'frontier'], 'gpt-6.3-astra', 'xhigh'],
  ]) {
    const started = await f.start(mainRun, id, { agent, flags });
    assert.deepEqual([started.model, started.effort], [expectedModel, expectedEffort], id);
    await f.finished(mainRun, id);
  }

  // Main Claude sessions on retired Fable 5.2 (medium/high), Opus 5.6 (high/xhigh/max), or retired Opus 5.5
  // launching a coordinator: each coordinator holds main-session standing and starts frontier cleanly.
  const projDir = path.join(f.claude, 'projects', 'fixture-proj');
  fs.mkdirSync(projDir, { recursive: true });
  for (const [tag, model, effort, expectedCoordModel] of [
    ['fable-med', 'claude-fable-5-2', 'medium', 'claude-opus-5-6'],
    ['fable-high', 'claude-fable-5-2', 'high', 'claude-opus-5-6'],
    ['opus56-high', 'claude-opus-5-6', 'high', 'claude-opus-5-6'],
    ['opus56-max', 'claude-opus-5-6', 'max', 'claude-opus-5-6'],
    ['opus55-xhigh', 'claude-opus-5-5', 'xhigh', 'claude-opus-5-6'],
  ]) {
    const sessionId = `main-${tag}`;
    const r = await f.newRun(`run-${tag}`);
    const launchEnv = f.launchingSession(r, sessionId, 'claude');
    fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${JSON.stringify({
      type: 'assistant', sessionId, cwd: f.repo, perTurnEffort: effort,
      message: { id: `m-${tag}`, role: 'assistant', model, content: [{ type: 'text', text: 'ready' }] },
    })}\n`);
    const coord = await f.json(['start', r.id, 'coord', '--coordinator', '--agent', 'claude', '--why', `coord from ${tag}`, '--brief', f.brief(`c-${tag}`, { hold: true })], { env: launchEnv });
    assert.deepEqual([coord.model, coord.effort], [expectedCoordModel, effort], tag);
    await f.ready(coord);
    const coordEnv = {
      AGENT_ORCH_RUN: r.id, AGENT_ORCH_TASK: 'coord', AGENT_ORCH_DEPTH: '1',
      AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt),
    };
    const fr = await f.start(r, 'fr', { agent: 'claude', flags: ['--tier', 'frontier', '--read-only'], env: coordEnv });
    assert.deepEqual([fr.model, fr.effort], ['claude-opus-5-6', 'max']);
    await f.finished(r, 'fr');
    await f.command(['stop', r.id, 'coord'], { env: launchEnv });
  }

  // 2. Delegated Claude `strong` (Opus 5.6 high) and `complex` (Opus 5.6 xhigh) tasks share claude-opus-5-6
  //    with `frontier`, yet must never start a tier above their own (directly or through a command task).
  const delParent = await f.newRun('delegated-parent');
  for (const [id, agent, tier, refusedTiers, allowedTier, expectedEffort] of [
    ['cl-strong', 'claude', 'strong', [['claude', ['--tier', 'complex']], ['claude', ['--tier', 'frontier']], ['codex', ['--tier', 'complex']], ['codex', ['--tier', 'frontier']]], ['claude', ['--tier', 'strong']], 'high'],
    ['cl-complex', 'claude', 'complex', [['claude', ['--tier', 'frontier']], ['codex', ['--tier', 'frontier']]], ['claude', ['--tier', 'complex']], 'xhigh'],
    ['cx-complex', 'codex', 'complex', [['codex', ['--tier', 'frontier']], ['claude', ['--tier', 'frontier']]], ['codex', ['--tier', 'complex']], 'high'],
    ['gm-complex', 'gemini', 'complex', [['claude', ['--tier', 'frontier']], ['codex', ['--tier', 'frontier']]], ['gemini', ['--tier', 'complex']], 'xhigh'],
  ]) {
    await f.start(delParent, id, { agent, flags: ['--tier', tier] });
    await f.finished(delParent, id);
    const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: delParent.id, AGENT_ORCH_TASK: id };
    const child = await f.newRun(`child-${id}`, env);
    for (const [rAgent, rFlags] of refusedTiers) {
      const res = await f.command(['start', child.id, 'too-strong', '--agent', rAgent, ...rFlags, '--why', 'Test ceiling', '--brief', f.brief('too-strong')], { env, code: 2 });
      assert.match(res.stderr, /is stronger\. A delegated agent never starts a stronger model than its own/, `${id} must refuse ${rAgent} ${rFlags.join(' ')}`);
    }
    const ok = await f.start(child, 'same-tier', { agent: allowedTier[0], flags: allowedTier[1], env });
    assert.equal(ok.tier, tier, `${id} may start its own tier`);
    await f.finished(child, 'same-tier');
    const cmd = await command(f, child, 'cmd-cap', [], env);
    assert.equal(cmd.vars.AGENT_ORCH_MAX_TIER, tier, `${id} command ceiling tier`);
    assert.equal(cmd.vars.AGENT_ORCH_MAX_EFFORT, expectedEffort, `${id} command ceiling effort`);
  }

  // 3. Codex frontier effort cap: under AGENT_ORCH_MAX_EFFORT=high, Codex frontier lowers to high;
  //    under AGENT_ORCH_MAX_TIER=complex, Codex frontier is refused; a delegated Codex frontier task may start frontier.
  const cxRun = await f.newRun('codex-frontier-caps');
  const lowered = await f.start(cxRun, 'cx-capped-effort', { agent: 'codex', flags: ['--tier', 'frontier'], env: { AGENT_ORCH_MAX_EFFORT: 'high' } });
  assert.deepEqual([lowered.model, lowered.effort], ['gpt-6.3-astra', 'high']);
  await f.finished(cxRun, 'cx-capped-effort');
  const cappedTier = await f.command(['start', cxRun.id, 'cx-refused', '--agent', 'codex', '--tier', 'frontier', '--why', 'Above cap', '--brief', f.brief('cx-ref')], { env: { AGENT_ORCH_MAX_TIER: 'complex' }, code: 2 });
  assert.match(cappedTier.stderr, /is stronger/);
  await f.start(delParent, 'cx-frontier', { agent: 'codex', flags: ['--tier', 'frontier'] });
  await f.finished(delParent, 'cx-frontier');
  const cxFrEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: delParent.id, AGENT_ORCH_TASK: 'cx-frontier' };
  const cxFrChild = await f.newRun('child-cx-frontier', cxFrEnv);
  const cxFrOk = await f.start(cxFrChild, 'fr-ok', { agent: 'codex', flags: ['--tier', 'frontier'], env: cxFrEnv });
  assert.deepEqual([cxFrOk.tier, cxFrOk.effort], ['frontier', 'xhigh']);
  await f.finished(cxFrChild, 'fr-ok');
});

test('context-suffixed Claude IDs (e.g. [1m]) obey model ceilings, env limits, and dashboard recognition while keeping suffix on allowed launches', () => {
  // Rank checks strip [1m] suffix.
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-5[1m]', 'standard', policy, 'high'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6[1m]', 'complex', policy, 'max'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-6[1m]', 'complex', policy, 'xhigh'), false);

  // Inherited env ceilings lower suffixed models above the cap and preserve the suffix only when allowed.
  assert.equal(ceilingEnv('standard', { ANTHROPIC_MODEL: 'claude-opus-5-5[1m]' }).ANTHROPIC_MODEL, 'claude-sonnet-5-6');
  assert.equal(ceilingEnv('complex', { ANTHROPIC_MODEL: 'claude-opus-5-5[1m]' }).ANTHROPIC_MODEL, 'claude-opus-5-6[1m]');

  // Dashboard command-agent folding recognizes suffixed models and warns exceeds rather than unrecognized.
  const fold = (maxTier, model, effort = 'high') => foldCommandAgents([
    { run: 'r', id: 'cmd', agent: 'command', maxTier, attempt: 1, state: 'running', now: 'run', steps: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0 },
    { run: 'r', id: 'child', agent: 'claude', taskAgent: true, parent: 'cmd', taskAttempt: 1, state: 'running', model, effort, modelLabel: model, now: 'work', steps: 1, tokensIn: 10, tokensCached: 0, tokensOut: 5 },
  ], () => policy)[0].now;
  assert.match(fold('complex', 'claude-fable-5-2[1m]', 'max'), /exceeds the complex ceiling/);
  assert.match(fold('standard', 'claude-fable-5-2[1m]'), /exceeds the standard ceiling/);
  assert.doesNotMatch(fold('complex', 'claude-fable-5-2[1m]'), /unrecognized model/);
  assert.doesNotMatch(fold('frontier', 'claude-fable-5-2[1m]'), /unrecognized model|exceeds/);
  assert.match(fold('standard', 'claude-opus-5-5[1m]'), /exceeds the standard ceiling/);
  assert.doesNotMatch(fold('standard', 'claude-opus-5-5[1m]'), /unrecognized model/);
});
