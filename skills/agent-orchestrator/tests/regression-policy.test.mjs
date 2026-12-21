import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, readJson, writeJson } from './helpers.mjs';
import { failureHistory, failureHint } from '../scripts/lib/escalation.mjs';

const policy = readJson(new URL('../policy.json', import.meta.url));
const tiersOf = (agent) => Object.entries(policy[agent].tiers);
// "light = claude-sonnet-5-6, standard = ...", as the error messages list an agent's tiers.
const tierList = (agent) => tiersOf(agent).map(([tier, choice]) => `${tier} = ${choice.model}`).join(', ');

test('model policy rejects direct and passthrough overrides and unknown tiers before dispatch', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const agent of ['claude', 'codex', 'gemini']) {
    for (const flags of [['--model', 'wrong'], ['--', '--model=wrong'], ['--', '--effort', 'low']]) {
      const result = await f.command(['start', run.id, 'refused', '--agent', agent,
        ...(agent !== 'claude' ? ['--tier', 'standard'] : []),
        '--why', 'Policy regression', '--brief', f.brief('refused'), ...flags], { code: 2 });
      if (agent === 'claude') assert.ok(result.stderr.includes(`choose the Claude model with --tier (${tierList('claude')}), not --model/--effort`), result.stderr);
      else assert.match(result.stderr, agent === 'codex' ? /choose the Codex model with --tier/ : /choose the Gemini model with --tier/);
    }
  }
  for (const [agent, tier, message] of [
    ['claude', 'imaginary', `unknown --tier "imaginary" for Claude (choose: ${tierList('claude')})`],
    ['claude', 'constructor', 'unknown --tier "constructor" for Claude'],
    ['codex', 'imaginary', 'unknown --tier "imaginary" (choose: light, standard, strong, complex, frontier)'],
    ['gemini', 'imaginary', 'unknown --tier "imaginary" (choose: light, standard, strong, complex)'],
    ['gemini', 'frontier', 'unknown --tier "frontier"'],
  ]) {
    const result = await f.command(['start', run.id, 'refused', '--agent', agent, '--tier', tier,
      '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
    assert.ok(result.stderr.includes(message), result.stderr);
  }
  const codex = await f.command(['start', run.id, 'refused', '--agent', 'codex', '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
  assert.ok(codex.stderr.includes(`--tier is required for Codex: ${tierList('codex')}`), codex.stderr);
  const gemini = await f.command(['start', run.id, 'refused', '--agent', 'gemini', '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
  assert.ok(gemini.stderr.includes(`--tier is required for Gemini: ${tierList('gemini')}`), gemini.stderr);
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')), []);
});

test('Claude frontier runs Opus 5.6 at max (or xhigh) and Codex frontier runs Astra at xhigh (never max, never persistent)', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const claudeFrontier = policy.claude.tiers.frontier;
  assert.equal(claudeFrontier.model, 'claude-opus-5-6');
  assert.deepEqual([claudeFrontier.effort, claudeFrontier.efforts], ['max', ['xhigh', 'max']]);
  const xhigh = await f.start(run, 'long-xhigh', { flags: ['--tier', 'frontier', '--effort', 'xhigh'] });
  assert.deepEqual([xhigh.model, xhigh.effort], ['claude-opus-5-6', 'xhigh']);
  await f.finished(run, 'long-xhigh');
  const { argv } = readJson(path.join(xhigh.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');
  for (const level of ['medium', 'high', 'low']) {
    const refused = await f.command(['start', run.id, `too-${level}`, '--agent', 'claude', '--tier', 'frontier', '--effort', level,
      '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
    assert.match(refused.stderr, new RegExp(`--effort ${level} is not allowed for the claude frontier tier: choose xhigh or max \\(never higher\\)`));
  }
  const codexFrontier = policy.codex.tiers.frontier;
  assert.equal(codexFrontier.model, 'gpt-6.3-astra');
  assert.deepEqual([codexFrontier.effort, codexFrontier.efforts, codexFrontier.persistent], ['xhigh', ['xhigh'], undefined]);
  const codexFr = await f.start(run, 'codex-frontier', { agent: 'codex', flags: ['--tier', 'frontier', '--effort', 'xhigh'] });
  assert.deepEqual([codexFr.model, codexFr.effort], ['gpt-6.3-astra', 'xhigh']);
  await f.finished(run, 'codex-frontier');
  for (const level of ['max', 'high', 'medium', 'low']) {
    const refused = await f.command(['start', run.id, `codex-too-${level}`, '--agent', 'codex', '--tier', 'frontier', '--effort', level,
      '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
    assert.match(refused.stderr, new RegExp(`--effort ${level} is not allowed for the codex frontier tier: choose xhigh \\(never higher\\)`));
  }
  const codexPersist = await f.command(['start', run.id, 'codex-fr-persist', '--agent', 'codex', '--tier', 'frontier', '--persistent',
    '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
  assert.match(codexPersist.stderr, /--persistent needs Codex complex/);
  // Every other tier runs at its own effort only.
  for (const [agent, tier] of [['claude', 'complex'], ['codex', 'complex'], ['gemini', 'complex']]) {
    const refused = await f.command(['start', run.id, `${agent}-effort`, '--agent', agent, '--tier', tier, '--effort', 'high',
      '--why', 'Policy regression', '--brief', f.brief('refused')], { code: 2 });
    assert.match(refused.stderr, new RegExp(`the ${agent} ${tier} tier runs at \\w+ only`));
  }
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')).sort(), ['codex-frontier', 'long-xhigh']);
});

test('every tier reaches the relay with its policy model and effort, and status shows the tier', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const all = ['claude', 'codex', 'gemini'].flatMap((agent) => tiersOf(agent).map(([tier, choice]) => [agent, tier, choice]));
  for (const [agent, tier, choice] of all) {
    const id = `${agent}-${tier}`;
    const started = await f.start(run, id, { agent, flags: ['--tier', tier] });
    assert.deepEqual([started.tier, started.model, started.effort], [tier, choice.model, choice.effort ?? null]);
    await f.finished(run, id);
    const { argv } = readJson(path.join(started.outDir, 'invocation.json'));
    assert.equal(argv[argv.indexOf('--model') + 1], choice.model);
    // A tier without an effort leaves the flag out, so the CLI uses its default for the model.
    if (choice.effort) assert.equal(argv[argv.indexOf('--effort') + 1], choice.effort);
    else assert.equal(argv.includes('--effort'), false);
  }
  const rows = new Map((await f.json(['status', run.id])).tasks.map((row) => [row.id, row]));
  const text = (await f.command(['status', run.id])).stdout;
  for (const [agent, tier, choice] of all) {
    const row = rows.get(`${agent}-${tier}`);
    assert.equal(row.tier, tier);
    assert.equal(row.modelLabel, `${choice.model.replace(/^(claude|gpt|gemini)-/, '')} ${choice.effort || ''}`.trim());
    assert.match(text, new RegExp(`${agent}-${tier}\\s+${agent} ${tier}: `));
  }
});

// What the error that asks for --tier lists for an agent: its tiers, then one line per tier on when to use it
// and how it has done in the last 30 days. `finished` maps a tier to its finished tasks; the rest have none.
const tierUseLines = (agent, finished = {}) => tiersOf(agent).map(([tier, choice]) =>
  `  ${tier.padEnd(Math.max(...Object.keys(policy[agent].tiers).map((t) => t.length)))}  ${choice.use}`
  + ` [last 30d: too few tasks (${finished[tier] ?? 0} finished, 5 needed)]`);

test('a new Claude task needs --tier: the error lists each tier with when to use it, and nothing starts', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  // Write mode, read-only mode, and a new attempt by another agent all count as a new Claude task.
  await f.start(run, 'by-codex', { agent: 'codex' });
  await f.finished(run, 'by-codex');
  for (const [id, flags] of [['fresh', []], ['fresh-read-only', ['--read-only']], ['by-codex', []]]) {
    const result = await f.command(['start', run.id, id, '--agent', 'claude', '--why', 'Policy regression',
      '--brief', f.brief(id), ...flags], { code: 2 });
    const lines = result.stderr.split('\n');
    assert.ok(lines[0].includes(`--tier is required for a new Claude task: ${tierList('claude')}`), result.stderr);
    assert.match(lines[0], /lightest tier/);
    assert.deepEqual(lines.filter((line) => line.startsWith('  ')), tierUseLines('claude'), result.stderr);
    assert.doesNotMatch(result.stderr, /complex tier|defaults? to complex|without --tier: complex/);
  }
  const codex = await f.command(['start', run.id, 'fresh-codex', '--agent', 'codex', '--why', 'Policy regression',
    '--brief', f.brief('fresh-codex')], { code: 2 });
  // The one finished task, by-codex, ran at the standard tier.
  assert.deepEqual(codex.stderr.split('\n').filter((line) => line.startsWith('  ')), tierUseLines('codex', { standard: 1 }), codex.stderr);
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')), ['by-codex']);
  assert.equal(readJson(f.taskFile(run, 'by-codex')).agent, 'codex');
});

test('the start line names the tier, for each Claude tier', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const [tier, choice] of tiersOf('claude')) {
    const out = await f.command(['start', run.id, tier, '--agent', 'claude', '--tier', tier, '--why', `A ${tier} fixture`,
      '--brief', f.brief(tier)]);
    assert.ok(out.stdout.includes(`started ${tier} → claude ${choice.model} (effort ${choice.effort}, ${tier} tier, write`), out.stdout);
    const task = readJson(f.taskFile(run, tier));
    assert.deepEqual([task.tier, task.model, task.effort], [tier, choice.model, choice.effort]);
    await f.finished(run, tier);
  }
});

test('a same-tier follow-up keeps its choice until two failures, then escalates in the same session', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const agent of ['claude', 'codex', 'gemini']) {
    const id = `retry-${agent}`;
    const first = await f.start(run, id, { agent, flags: ['--tier', 'light'], config: { status: 'failed' } });
    await f.finished(run, id);
    const second = await f.json(['start', run.id, id, '--agent', agent, '--brief', f.brief('second', { status: 'timeout' })]);
    assert.equal(second.tier, 'light');
    assert.deepEqual([second.why, second.model], [first.why, first.model]);
    await f.finished(run, id);
    const third = await f.command(['start', run.id, id, '--agent', agent, '--brief', f.brief('third')]);
    assert.match(third.stdout, /automatically escalated .* from light to standard: 2 counted failures at the light tier; continuing the same session/);
    const task = readJson(f.taskFile(run, id));
    assert.equal(task.tier, 'standard');
    const row = await f.finished(run, id);
    const { argv } = readJson(path.join(task.outDir, 'invocation.json'));
    assert.equal(argv[argv.indexOf('--session') + 1], `fixture-${agent}`);
    assert.equal(row.failureCount, 2);
    assert.deepEqual(row.attempts.map((a) => a.tier), ['standard', 'light', 'light']);
    const result = await f.json(['result', run.id, id]);
    assert.equal(result.failureCount, 2);
    assert.deepEqual(result.attempts.map((a) => a.tier), ['standard', 'light', 'light']);
    const resultText = await f.command(['result', run.id, id]);
    assert.match(resultText.stdout, /2 counted failures; attempts: 1 .* light, 2 .* light, 3 .* standard/);
    const status = await f.command(['status', run.id]);
    assert.match(status.stdout, /2 counted failures; attempts: 1 .* light, 2 .* light, 3 .* standard/);
  }
});

test('review changes and reject count once per attempt, while usage limits and owner stops do not', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'review', { flags: ['--tier', 'light'] });
  await f.finished(run, 'review');
  await f.command(['verdict', run.id, 'review', 'changes', '--note', 'missed a caller']);
  await f.command(['verdict', run.id, 'review', 'reject', '--note', 'same attempt']);
  let row = (await f.json(['status', run.id])).tasks[0];
  assert.equal(row.failureCount, 1);
  await f.command(['start', run.id, 'review', '--agent', 'claude', '--brief', f.brief('failed', { status: 'failed' })]);
  await f.finished(run, 'review');
  const up = await f.json(['start', run.id, 'review', '--agent', 'claude', '--brief', f.brief('up')]);
  assert.equal(up.tier, 'standard');
  await f.finished(run, 'review');
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'limit', { flags: ['--tier', 'light'], config: { status: 'failed', error: 'usage limit reached' } });
    row = await f.finished(run, 'limit');
    assert.equal(row.failureCount, 0);
  }
  const kept = await f.json(['start', run.id, 'limit', '--agent', 'claude', '--brief', f.brief('limit-again')]);
  assert.equal(kept.tier, 'light');
  await f.finished(run, 'limit');
  const held = await f.start(run, 'stopped', { flags: ['--tier', 'light'], config: { hold: true } });
  await f.ready(held);
  await f.command(['stop', run.id, 'stopped']);
  // Historical owner stop remains excluded even if its relay recorded an aborted result.
  writeJson(path.join(held.outDir, 'result.json'), { status: 'aborted', model: held.model });
  await f.command(['start', run.id, 'stopped', '--agent', 'claude', '--brief', f.brief('after-stop')]);
  row = await f.finished(run, 'stopped');
  assert.equal(row.failureCount, 0);
});

test('top-tier failures and two failures after escalation refuse with the other agent tier; Codex complex escalates to Codex frontier; Gemini complex escalates to Claude frontier first, then Codex frontier', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  // Codex complex escalates automatically to Codex frontier (gpt-6.3-astra xhigh).
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'codex-up', { agent: 'codex', flags: ['--tier', 'complex'], config: { status: 'failed' } });
    await f.finished(run, 'codex-up');
  }
  const escalated = await f.json(['start', run.id, 'codex-up', '--agent', 'codex', '--brief', f.brief('codex-frontier')]);
  assert.deepEqual([escalated.tier, escalated.model, escalated.effort], ['frontier', 'gpt-6.3-astra', 'xhigh']);
  await f.finished(run, 'codex-up');

  for (const [agent, tier, peer, peerTier] of [['codex', 'frontier', 'claude', 'frontier'], ['claude', 'frontier', 'codex', 'frontier']]) {
    const id = `top-${agent}`;
    for (let n = 0; n < 2; n++) {
      await f.start(run, id, { agent, flags: ['--tier', tier], config: { status: 'failed' } });
      await f.finished(run, id);
    }
    const refused = await f.command(['start', run.id, id, '--agent', agent, '--brief', f.brief('top-again')], { code: 2 });
    assert.match(refused.stderr, new RegExp(`fresh brief: --agent ${peer} --tier ${peerTier}`));
    assert.match(refused.stderr, /equal rank in policy\.json/);
    assert.equal(readJson(f.taskFile(run, id)).attempt, 2);
    const switched = await f.json(['start', run.id, id, '--agent', peer, '--tier', peerTier, '--why', 'Different approach', '--brief', f.brief('switch')]);
    assert.equal(switched.agent, peer);
    assert.equal(switched.tier, peerTier);
    await f.finished(run, id);
  }

  // Failed Gemini complex escalates to Claude frontier first, then Codex frontier (and falls back to Codex frontier when Claude is not ready).
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'gem-top', { agent: 'gemini', flags: ['--tier', 'complex'], config: { status: 'failed' } });
    await f.finished(run, 'gem-top');
  }
  const gemRefused = await f.command(['start', run.id, 'gem-top', '--agent', 'gemini', '--brief', f.brief('gem-again')], { code: 2 });
  assert.match(gemRefused.stderr, /fresh brief: --agent claude --tier frontier \(or --agent codex --tier frontier\)/);
  assert.equal(readJson(f.taskFile(run, 'gem-top')).attempt, 2);
  const noClaudeBin = path.join(f.root, 'no-claude-bin');
  fs.mkdirSync(noClaudeBin, { recursive: true });
  fs.writeFileSync(path.join(noClaudeBin, 'claude'), '#!/bin/sh\ncase "$1" in --version) echo 2.1.354 ;; auth) echo \'{"loggedIn":false}\' ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  const gemFallback = await f.command(['start', run.id, 'gem-top', '--agent', 'gemini', '--brief', f.brief('gem-again-2')], {
    code: 2, env: { PATH: `${noClaudeBin}${path.delimiter}${f.env.PATH}` },
  });
  assert.match(gemFallback.stderr, /fresh brief: --agent codex --tier frontier and a new --why/);
  const gemHint = failureHint({ attempt: 1, agent: 'gemini', tier: 'complex' }, failureHistory({ attempt: 1, agent: 'gemini', tier: 'complex' }, [{ n: 1, agent: 'gemini', state: 'failed' }]).attempts, 'gemini', 'complex');
  assert.equal(gemHint, null);

  // Escalation excludes already-exhausted frontier agents and stops to ask the user once none remain (never cycles).
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'exhaust', { agent: 'gemini', flags: ['--tier', 'complex'], config: { status: 'failed' } });
    await f.finished(run, 'exhaust');
  }
  const ex1 = await f.command(['start', run.id, 'exhaust', '--agent', 'gemini', '--brief', f.brief('ex-1')], { code: 2 });
  assert.match(ex1.stderr, /--agent claude --tier frontier \(or --agent codex --tier frontier\)/);
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'exhaust', { agent: 'claude', flags: ['--tier', 'frontier'], config: { status: 'failed' } });
    await f.finished(run, 'exhaust');
  }
  const ex2 = await f.command(['start', run.id, 'exhaust', '--agent', 'claude', '--brief', f.brief('ex-2')], { code: 2 });
  assert.match(ex2.stderr, /--agent codex --tier frontier/);
  assert.doesNotMatch(ex2.stderr, /--agent claude --tier frontier/);
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'exhaust', { agent: 'codex', flags: ['--tier', 'frontier'], config: { status: 'failed' } });
    await f.finished(run, 'exhaust');
  }
  const ex3 = await f.command(['start', run.id, 'exhaust', '--agent', 'codex', '--brief', f.brief('ex-3')], { code: 2 });
  assert.match(ex3.stderr, /exhausted.*ask the user/i);
  assert.doesNotMatch(ex3.stderr, /--agent claude --tier frontier/);
  assert.doesNotMatch(ex3.stderr, /--agent codex --tier frontier/);

  for (let n = 0; n < 2; n++) {
    await f.start(run, 'ladder', { flags: ['--tier', 'light'], config: { status: 'failed' } });
    await f.finished(run, 'ladder');
  }
  for (let n = 0; n < 2; n++) {
    const task = await f.json(['start', run.id, 'ladder', '--agent', 'claude', '--brief', f.brief(`up-${n}`, { status: 'failed' })]);
    assert.equal(task.tier, 'standard');
    await f.finished(run, 'ladder');
  }
  const refused = await f.command(['start', run.id, 'ladder', '--agent', 'claude', '--brief', f.brief('too-many')], { code: 2 });
  assert.match(refused.stderr, /after automatic escalation.*--agent codex --tier standard/);
});

test('explicit tier and no-escalate override automatic escalation, and the delegated guard still applies', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent');
  await f.start(parent, 'owner', { flags: ['--tier', 'light'] });
  await f.finished(parent, 'owner');
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'owner' };
  const run = await f.newRun('child', env);
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'child', { env, flags: ['--tier', 'light'], config: { status: 'failed' } });
    await f.finished(run, 'child');
  }
  const refused = await f.command(['start', run.id, 'child', '--agent', 'claude', '--brief', f.brief('guard')], { code: 2, env });
  assert.match(refused.stderr, /stronger.*delegated agent never starts a stronger.*ask/s);
  assert.equal(readJson(f.taskFile(run, 'child')).attempt, 2);
  for (const flags of [['--tier', 'light'], ['--no-escalate']]) {
    const kept = await f.json(['start', run.id, 'child', '--agent', 'claude', '--brief', f.brief('override'), ...flags], { env });
    assert.equal(kept.tier, 'light');
    await f.finished(run, 'child');
  }
});

test('a Claude task recorded before tiers resumes at complex with its earlier reason', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const first = await f.start(run, 'legacy');
  await f.finished(run, 'legacy');
  const file = f.taskFile(run, 'legacy');
  writeJson(file, { ...readJson(file), tier: null });
  const resumed = await f.json(['start', run.id, 'legacy', '--agent', 'claude', '--brief', f.brief('again')]);
  assert.deepEqual([resumed.attempt, resumed.tier, resumed.why], [2, 'complex', first.why]);
  await f.finished(run, 'legacy');
});

test('a bad policy.json stops start with a message that names the problem', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  // A copy of the CLI reads the policy.json next to its own scripts/ folder.
  const copy = path.join(f.root, 'skill-copy');
  fs.cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), path.join(copy, 'scripts'), { recursive: true });
  const cli = path.join(copy, 'scripts', 'orch.mjs');
  const { light, standard } = policy.claude.tiers;
  for (const [content, message] of [
    ['{not json', /orch: missing or invalid \S+policy\.json: it is not readable JSON/],
    [JSON.stringify({ claude: { model: 'claude-opus-5-5', effort: 'xhigh' }, codex: policy.codex, gemini: policy.gemini }),
      /orch: invalid \S+policy\.json: claude\.tiers must be an object with at least one tier$/m],
    [JSON.stringify({ claude: { tiers: { light, standard } }, codex: policy.codex, gemini: policy.gemini }), /claude\.tiers needs a "complex" tier/],
    [JSON.stringify({ claude: { tiers: { ...policy.claude.tiers, standard: { effort: 'high' } } }, codex: { tiers: { standard: { model: 'gpt-x', effort: 7 } } }, gemini: policy.gemini }),
      /claude\.tiers\.standard\.model must be a model name; codex\.tiers\.standard\.effort must be a level/],
    [JSON.stringify({ claude: policy.claude, codex: { tiers: {} }, gemini: policy.gemini }), /codex\.tiers must be an object with at least one tier/],
    [JSON.stringify({ claude: policy.claude, codex: policy.codex, gemini: { tiers: {} } }), /gemini\.tiers must be an object with at least one tier/],
    [JSON.stringify({ ...policy, codex: { ...policy.codex, tiers: { ...policy.codex.tiers, complex: { ...policy.codex.tiers.complex, model: 'gpt-6.2-astra' } } } }),
      /codex\.tiers\.complex\.model "gpt-6\.2-astra" is retired \(use "gpt-6\.3-astra"\)/],
    [JSON.stringify({ ...policy, retired: { 'gpt-6.2-astra': 'gpt-6.3-astra', 'gpt-6.3-astra': 'gpt-6.4-astra' } }),
      /retired\.gpt-6\.2-astra maps to "gpt-6\.3-astra", which is itself retired/],
    [JSON.stringify({ ...policy, retired: { 'gpt-6.2-astra': 'gpt-6.2-astra' } }),
      /retired\.gpt-6\.2-astra cannot map a model to itself/],
    [JSON.stringify({ ...policy, retired: ['gpt-6.2-astra'] }),
      /retired must be an object/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'robot', share: 45, tiers: ['complex'] }] }),
      /codingFirst\[0\] must be \{ agent, share, tiers\? \}/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'codex', share: 0, tiers: ['complex'] }] }),
      /codingFirst\[0\] must be \{ agent, share, tiers\? \}/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'codex', share: 45, tiers: ['imaginary'] }] }),
      /codingFirst\[0\]\.tiers must be a non-empty list of known tier names/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'codex', share: 60, tiers: ['complex'] }, { agent: 'gemini', share: 40, tiers: ['complex'] }] }),
      /codingFirst shares at tier "complex" total 100%, which must be below 100/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'codex', share: 30, tiers: ['complex'] }, { agent: 'codex', share: 20, tiers: ['complex'] }] }),
      /codingFirst pins codex more than once at tier "complex"/],
    [JSON.stringify({ ...policy, tierFirst: [{ agent: 'robot', share: 50, tiers: ['standard'] }] }),
      /tierFirst\[0\] must be \{ agent, share, tiers\? \}/],
    [JSON.stringify({ ...policy, tierFirst: [{ agent: 'gemini', share: 100, tiers: ['standard'] }] }),
      /tierFirst\[0\] must be \{ agent, share, tiers\? \}/],
    [JSON.stringify({ ...policy, tierFirst: [{ agent: 'gemini', share: 50, tiers: ['imaginary'] }] }),
      /tierFirst\[0\]\.tiers must be a non-empty list of known tier names/],
    [JSON.stringify({ ...policy, tierFirst: [{ agent: 'gemini', share: 60, tiers: ['standard'] }, { agent: 'claude', share: 40, tiers: ['standard'] }] }),
      /tierFirst shares at tier "standard" total 100%, which must be below 100/],
    [JSON.stringify({ ...policy, tierFirst: [{ agent: 'gemini', share: 30, tiers: ['standard'] }, { agent: 'gemini', share: 20, tiers: ['standard'] }] }),
      /tierFirst pins gemini more than once at tier "standard"/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'gemini', share: 40, tiers: ['complex'] }], tierFirst: [{ agent: 'gemini', share: 40, tiers: ['complex'] }] }),
      /codingFirst and tierFirst both pin gemini at tier "complex"/],
    [JSON.stringify({ ...policy, codingFirst: [{ agent: 'codex', share: 45, tiers: ['complex'] }, { agent: 'gemini', share: 40, tiers: ['complex'] }], tierFirst: [{ agent: 'claude', share: 20, tiers: ['complex'] }] }),
      /codingFirst and tierFirst shares at tier "complex" total 105%, which must be below 100/],
    [JSON.stringify({ ...policy, claude: { ...policy.claude, tiers: { ...policy.claude.tiers, complex: { ...policy.claude.tiers.complex, model: 'claude-opus-5-5' } } } }),
      /claude\.tiers\.complex\.model "claude-opus-5-5" is retired \(use "claude-opus-5-6"\)/],
    [JSON.stringify({ ...policy, claude: { ...policy.claude, tiers: { ...policy.claude.tiers, standard: { ...policy.claude.tiers.standard, model: 'claude-sonnet-5-5' } } } }),
      /claude\.tiers\.standard\.model "claude-sonnet-5-5" is retired \(use "claude-sonnet-5-6"\)/],
    [JSON.stringify({ ...policy, gemini: { ...policy.gemini, tiers: { ...policy.gemini.tiers, light: { ...policy.gemini.tiers.light, model: 'gemini-4-hydrogen' } } } }),
      /gemini\.tiers\.light\.model "gemini-4-hydrogen" is retired \(use "gemini-helium"\)/],
  ]) {
    fs.writeFileSync(path.join(copy, 'policy.json'), content);
    const result = spawnSync(process.execPath, [cli, 'start', run.id, 'bad', '--agent', 'claude', '--why', 'Policy regression',
      '--brief', f.brief('bad')], { cwd: f.repo, env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')), []);
});

for (const [depth, slots] of [[2, 4], [3, 2]]) {
  test(`nested depth ${depth} permits ${slots} concurrent task(s) and propagates ancestry`, async (t) => {
    const f = await fixture(t);
    const env = { AGENT_ORCH_DEPTH: String(depth), AGENT_ORCH_RUN: 'parent-run', AGENT_ORCH_TASK: 'parent-task' };
    const run = await f.newRun('nested', env);
    assert.equal(run.orchestrator.parentRun, 'parent-run');
    assert.equal(run.orchestrator.parentTask, 'parent-task');
    for (let i = 0; i < slots; i++) {
      const task = await f.start(run, `child-${i}`, { config: { hold: true }, flags: ['--read-only'], env });
      await f.ready(task);
      assert.equal(readJson(path.join(task.outDir, 'invocation.json')).depth, String(depth + 1));
    }
    const refused = await f.command(['start', run.id, 'overflow', '--agent', 'claude', '--tier', 'light', '--read-only',
      '--why', 'Nested fixture', '--brief', f.brief('overflow')], { code: 1, env });
    assert.match(refused.stderr, new RegExp(`${slots} tasks already running \\(limit ${slots}\\)`));
  });
}

test('a same-choice follow-up reuses why and session, while changing the agent requires a new why', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const first = await f.start(run, 'followup');
  await f.finished(run, 'followup');
  await f.command(['result', run.id, 'followup']);
  const resumed = await f.json(['start', run.id, 'followup', '--agent', 'claude',
    '--brief', f.brief('resume', { hold: true }), '--json', '--', '--session', 'fixture-claude']);
  await f.ready(resumed);
  assert.equal(resumed.attempt, 2);
  assert.equal(resumed.why, first.why);
  assert.equal(resumed.closedAt, null);
  const { argv } = readJson(path.join(resumed.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--session') + 1], 'fixture-claude');
  f.release(resumed);
  await f.finished(run, 'followup');
  const refused = await f.command(['start', run.id, 'followup', '--agent', 'codex', '--tier', 'standard',
    '--brief', f.brief('changed-choice')], { code: 2 });
  assert.match(refused.stderr, /--why is required/);
  assert.equal(readJson(f.taskFile(run, 'followup')).attempt, 2);
});

test('a delegated task never starts a stronger tier than its own, on either agent; its own tier or lighter starts', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent');
  for (const [id, agent, tier] of [['luna', 'codex', 'light'], ['sol', 'codex', 'strong'], ['opus', 'claude', 'complex']]) {
    await f.start(parent, id, { agent, flags: ['--tier', tier] });
    await f.finished(parent, id);
  }
  const as = (task) => ({ AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: task });
  const cases = [
    ['luna', 'claude', 'standard', 2, 'codex light (gpt-6.3-astra low)'],
    ['luna', 'codex', 'standard', 2, 'codex light (gpt-6.3-astra low)'],
    ['luna', 'claude', 'light', 0],
    ['sol', 'claude', 'complex', 2, 'codex strong (gpt-6.3-astra medium)'],
    ['sol', 'claude', 'standard', 0],
    ['opus', 'claude', 'frontier', 2, 'claude complex (claude-opus-5-6 xhigh)'],
    ['opus', 'codex', 'complex', 0],
  ];
  for (const [caller, agent, tier, code, own] of cases) {
    const run = await f.newRun(`from-${caller}`, as(caller));
    const id = `${agent}-${tier}`;
    const result = await f.command(['start', run.id, id, '--agent', agent, '--tier', tier, '--why', 'tier guard', '--brief', f.brief(id)], { code, env: as(caller) });
    if (code) {
      assert.ok(result.stderr.includes(`this command runs in task ${parent.id}/${caller}, on ${own}`), result.stderr);
      assert.match(result.stderr, /never starts a stronger model than its own/);
      assert.match(result.stderr, /orch\.mjs ask "/);
      assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')), [], 'nothing starts');
    } else {
      await f.finished(run, id);
    }
  }
});

test('failure receipts count aborted attempts and optional refused accepts without double counting', async (t) => {
  const f = await fixture(t);
  const run = { dir: f.root };
  const task = { id: 'receipts', agent: 'codex', tier: 'standard', attempt: 7,
    attemptStops: { 4: 'owner stopped' },
    acceptRefusals: [{ attempt: 5, reason: 'missing-gates' }, { attempt: 6, reason: 'failed-gates' }] };
  const results = new Map([
    [2, { state: 'aborted', limitHit: true }],
    [3, { state: 'timeout' }], [4, { state: 'aborted' }],
    [5, { state: 'completed' }], [6, { state: 'failed' }],
  ]);
  const facts = Array.from({ length: task.attempt }, (_, i) => ({ n: i + 1, agent: 'codex', state: 'aborted', ...results.get(i + 1) }));
  const history = failureHistory(task, facts);
  assert.equal(history.failureCount, 5);
  assert.deepEqual(history.attempts.filter((a) => a.failed).map((a) => a.n), [1, 3, 5, 6, 7]);
  facts.at(-1).state = 'running';
  assert.equal(failureHistory(task, facts).failureCount, 4);
});

const failedReport = '```orch-result\n{"outcome":"done","changed":[],"checks":[{"cmd":"npm test","result":"fail"}],"decisions":[],"unresolved":[]}\n```';

test('failed verify gates and reported checks drive hints without counting or automatic escalation', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const source of ['verify', 'report']) {
    const first = await f.start(run, source, { flags: ['--tier', 'light'], config: source === 'report' ? { finalMessage: failedReport } : {} });
    await f.finished(run, source);
    if (source === 'verify') await f.command(['verify', run.id, source, '--', 'node', '-e', 'process.exit(1)'], { code: 1 });
    await f.command(['accept', run.id, source, '--note', 'Known check failure accepted for this fixture', '--unverified', 'test fixture']);
    assert.equal((await f.json(['result', run.id, source])).failureCount, 0);
    const second = await f.command(['start', run.id, source, '--agent', 'claude', '--brief', f.brief(`${source}-again`, { finalMessage: failedReport })]);
    const reason = source === 'verify' ? 'failed a verify gate' : 'reported a failing check';
    assert.ok(second.stdout.includes(`attempt 1 at the light tier ${reason}; redo it one tier up, with --tier standard`), second.stdout);
    const kept = readJson(f.taskFile(run, source));
    assert.deepEqual([kept.why, kept.model], [first.why, first.model]);
    const row = await f.finished(run, source);
    assert.equal(row.failureCount, 0);
    const third = await f.json(['start', run.id, source, '--agent', 'claude', '--brief', f.brief(`${source}-kept`)]);
    assert.equal(third.tier, 'light');
    await f.finished(run, source);
  }
});

test('runtime failure hints name the result status instead of claiming failed review or gates', () => {
  const task = { attempt: 1, agent: 'claude', tier: 'light' };
  for (const [state, reason] of [['failed', 'failed'], ['timeout', 'timed out'], ['aborted', 'was aborted']]) {
    const history = failureHistory(task, [{ n: 1, agent: 'claude', state }]);
    assert.equal(history.failureCount, 1);
    const hint = failureHint(task, history.attempts, 'claude', 'light');
    assert.equal(hint, `attempt 1 at the light tier ${reason}; redo it one tier up, with --tier standard and a new --why`);
  }
});

test('at an agent\'s top tier one failed review gives no hint and stays with the author; two name another agent\'s frontier', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const [agent, tier, refusal] of [
    ['gemini', 'complex', /2 counted failures at gemini complex, the top tier; escalate to another agent at frontier with a fresh brief: --agent claude --tier frontier \(or --agent codex --tier frontier\)/],
    ['claude', 'frontier', /2 counted failures at claude frontier, the top tier; start another agent with a fresh brief: --agent codex --tier frontier/],
    ['codex', 'frontier', /2 counted failures at codex frontier, the top tier; start another agent with a fresh brief: --agent claude --tier frontier/],
  ]) {
    await f.start(run, agent, { agent, flags: ['--tier', tier] });
    await f.finished(run, agent);
    await f.command(['verdict', run.id, agent, 'changes', '--note', 'missed a caller']);
    const again = await f.command(['start', run.id, agent, '--agent', agent, '--brief', f.brief(`${agent}-2`)]);
    assert.doesNotMatch(`${again.stdout}${again.stderr}`, /redo it|failed its review/, agent);
    const task = readJson(f.taskFile(run, agent));
    assert.deepEqual([task.attempt, task.agent, task.tier], [2, agent, tier]);
    await f.finished(run, agent);
    await f.command(['verdict', run.id, agent, 'changes', '--note', 'still wrong']);
    const refused = await f.command(['start', run.id, agent, '--agent', agent, '--brief', f.brief(`${agent}-3`)], { code: 2 });
    assert.match(refused.stderr, refusal);
    assert.equal(readJson(f.taskFile(run, agent)).attempt, 2);
  }
});

test('event-only usage-limit stops stay excluded after later Codex attempts start', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const first = await f.start(run, 'event-limit', { agent: 'codex', flags: ['--tier', 'light'], config: {
    finalMessage: '', extraEvents: [{ type: 'turn.failed', error: { message: 'usage limit reached' } }],
  } });
  await f.finished(run, 'event-limit');
  // The fixture completes after its extra event; model the real relay's failed receipt without
  // adding a second synthetic turn.failed event that would overwrite the event-only error.
  const file = path.join(first.outDir, 'result.json');
  writeJson(file, { ...readJson(file), status: 'failed', exitCode: 1 });
  const before = await f.json(['result', run.id, 'event-limit']);
  assert.equal(before.limitHit, true);
  assert.equal(before.failureCount, 0);
  assert.equal(before.result.error, null);
  assert.equal(before.result.finalMessage, '');
  await f.command(['start', run.id, 'event-limit', '--agent', 'codex', '--brief', f.brief('after-limit')]);
  const after = await f.finished(run, 'event-limit');
  assert.equal(after.failureCount, 0);
  assert.equal(after.attempts.find((a) => a.n === 1).limitHit, true);
  await f.command(['verdict', run.id, 'event-limit', 'changes', '--note', 'One actual quality failure']);
  const next = await f.json(['start', run.id, 'event-limit', '--agent', 'codex', '--brief', f.brief('quality')]);
  assert.equal(next.tier, 'light');
  assert.equal((await f.finished(run, 'event-limit')).failureCount, 1);
});

test('automatic escalation describes resume-last as continuing the session', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'resume-last', { flags: ['--tier', 'light'], config: { status: 'failed' } });
    await f.finished(run, 'resume-last');
  }
  const next = await f.command(['start', run.id, 'resume-last', '--agent', 'claude', '--brief', f.brief('continue'), '--', '--resume-last']);
  assert.match(next.stdout, /continuing the same session/);
  assert.doesNotMatch(next.stdout, /starts a fresh session/);
  const task = readJson(f.taskFile(run, 'resume-last'));
  await f.finished(run, 'resume-last');
  const { argv } = readJson(path.join(task.outDir, 'invocation.json'));
  assert.equal(argv.includes('--resume-last'), true);
  assert.equal(argv.includes('--session'), false);
});

test('a failed turn continued by automatic retry is excluded before review feedback', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'transient', { flags: ['--tier', 'light', '--read-only'], config: { status: 'failed', error: 'HTTP 503 provider unavailable' } });
  await f.finished(run, 'transient');
  const waited = await f.json(['wait', run.id, '--timeout', '10s']);
  assert.equal(waited.tasks[0].attempt, 2);
  assert.equal(waited.tasks[0].failureCount, 0);
  await f.command(['verdict', run.id, 'transient', 'changes', '--note', 'one quality failure']);
  const row = await f.json(['result', run.id, 'transient']);
  assert.equal(row.failureCount, 1);
  const kept = await f.json(['start', run.id, 'transient', '--agent', 'claude', '--brief', f.brief('quality-rework')]);
  assert.equal(kept.tier, 'light');
  await f.finished(run, 'transient');
});

test('automatic escalation reports a fresh session when the prior attempt never recorded one', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  let task;
  for (let n = 0; n < 2; n++) {
    task = await f.start(run, 'no-session', { flags: ['--tier', 'light'], config: { status: 'failed' } });
    await f.finished(run, 'no-session');
  }
  const resultFile = path.join(task.outDir, 'result.json');
  const result = readJson(resultFile);
  delete result.sessionId;
  writeJson(resultFile, result);
  fs.writeFileSync(path.join(task.outDir, 'events.jsonl'), '');
  const next = await f.command(['start', run.id, 'no-session', '--agent', 'claude', '--brief', f.brief('fresh')]);
  assert.match(next.stdout, /this attempt starts a fresh session/);
  assert.doesNotMatch(next.stdout, /continuing the same session/);
  task = readJson(f.taskFile(run, 'no-session'));
  await f.finished(run, 'no-session');
  assert.equal(readJson(path.join(task.outDir, 'invocation.json')).argv.includes('--session'), false);
});

test('a removed tier is refused instead of escalating to the lightest model', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (let n = 0; n < 2; n++) {
    await f.start(run, 'removed', { flags: ['--tier', 'light'], config: { status: 'failed' } });
    await f.finished(run, 'removed');
  }
  const file = f.taskFile(run, 'removed');
  writeJson(file, { ...readJson(file), tier: 'retired', attemptTiers: { 1: 'retired', 2: 'retired' } });
  const next = await f.command(['start', run.id, 'removed', '--agent', 'claude', '--brief', f.brief('removed-again')], { code: 2 });
  assert.match(next.stderr, /unknown --tier "retired"/);
  assert.equal(readJson(file).attempt, 2);
});

test('every shipped tier has its public v5.1 index (and published minutes where available), and custom tiers may omit minutes', async () => {
  const { policyProblems } = await import('../scripts/lib/policy.mjs');
  for (const [agent, expected] of Object.entries({
    claude: [[46, undefined], [57, undefined], [61, undefined], [62, undefined], [65, undefined]],
    codex: [[39, 1.2], [39, 1.2], [54, 2.9], [58, 5.0], [59, 7.4]],
    gemini: [[25, 1.1], [50, 6.5], [51, 7.4], [59, 20.0]],
  })) assert.deepEqual(tiersOf(agent).map(([, tier]) => [tier.capability.general, tier.timePerTask]), expected);
  assert.equal(policy.claude.tiers.frontier.variants, undefined);
  assert.deepEqual([policy.gemini.tiers.strong.variants[0].capability.general, policy.gemini.tiers.strong.variants[0].timePerTask], [55, 11.4]);
  const custom = structuredClone(policy);
  delete custom.codex.tiers.light.timePerTask;
  assert.deepEqual(policyProblems(custom), []);
  for (const value of [0, -1, '2', null, Infinity]) {
    custom.codex.tiers.light.timePerTask = value;
    assert.match(policyProblems(custom).join(' '), /codex\.tiers\.light\.timePerTask must be a positive number/);
  }
});

test('the Gemini tier note does not rank models by token price', () => {
  assert.doesNotMatch(policy.gemini.note, /price per token/i);
});
