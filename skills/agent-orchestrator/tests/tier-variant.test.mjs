// Tier variants: policy.json lets a tier offer a second model at the same rank and budget
// (gemini strong's `helium-xhigh`: Gemini Helium at xhigh effort). pick ranks a variant as a
// candidate of its own, with its own record and share; start --variant runs it, and every later
// attempt that keeps the agent and tier keeps it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';
import { chooseAgent } from '../scripts/lib/commands/pick.mjs';
import { modelExceedsCeiling, policyProblems } from '../scripts/lib/policy.mjs';

import { foldCommandAgents } from '../scripts/lib/dashboard-state.mjs';

const policy = readJson(new URL('../policy.json', import.meta.url));
const VARIANT = policy.gemini.tiers.strong.variants[0];
// No Claude tier ships a variant; this policy gives Claude frontier one, so the mechanism stays tested.
const SECOND = { id: 'second-high', model: 'claude-second-5', effort: 'high', use: 'a second frontier model, for these tests', timePerTask: 18.4, capability: { general: 58, coding: 58.2 } };
const claudeVariantPolicy = structuredClone(policy);
claudeVariantPolicy.claude.tiers.frontier.variants = [SECOND];
claudeVariantPolicy.tierFirst = [
  ...policy.tierFirst.filter((e) => !e.tiers.includes('frontier')),
  { agent: 'claude', share: 65, tiers: ['frontier'] },
  { agent: 'codex', share: 25, tiers: ['frontier'] },
];
const nameOf = (c) => (c.variant ? `${c.agent}/${c.variant}` : c.agent);
const shares = (res) => res.candidates.map((c) => [nameOf(c), c.sharePct]);
const pick = (args) => chooseAgent({ policy, byAgentTierType: [], ...args });
const argvOf = (task) => readJson(path.join(task.outDir, 'invocation.json')).argv;
const valueOf = (argv, flag) => argv[argv.indexOf(flag) + 1];
const VARIANT_FLAGS = ['--tier', 'strong', '--variant', VARIANT.id];

// Picks `n` times, recording each pick as a task in the rotation window, and counts them by name.
// The window (the last 20 tasks) holds each share to within two tasks in 100.
const near = (counts, want, what) => {
  assert.deepEqual(Object.keys(counts).sort(), Object.keys(want).sort(), what);
  for (const [name, n] of Object.entries(want)) assert.ok(Math.abs(counts[name] - n) <= 2, `${what}: ${name} near ${n}, got ${JSON.stringify(counts)}`);
};
function rotate(type, n, { tier = 'strong', policy: p = policy, readiness, maxEffort } = {}) {
  const tasks = [];
  const counts = {};
  for (let i = 0; i < n; i++) {
    const res = chooseAgent({ type, tier, policy: p, readiness, maxEffort, byAgentTierType: [], tasks }).result;
    counts[nameOf(res)] = (counts[nameOf(res)] || 0) + 1;
    tasks.push({ agent: res.agent, ...(res.variant ? { variant: res.variant } : {}), tier, type, startedMs: (i + 1) * 1000 });
  }
  return counts;
}

test('the shipped policy offers Gemini Helium xhigh at strong as its only variant, and no tier runs Fable', () => {
  assert.deepEqual(policyProblems(policy), []);
  assert.deepEqual(VARIANT, {
    id: 'helium-xhigh', model: 'gemini-helium', effort: 'xhigh', use: VARIANT.use,
    timePerTask: 11.4, capability: { general: 55 },
  });
  const specs = ['claude', 'codex', 'gemini'].flatMap((agent) => Object.values(policy[agent].tiers));
  assert.deepEqual(specs.flatMap((tier) => tier.variants || []), [VARIANT]);
  assert.equal([...specs, VARIANT].some((spec) => /fable/.test(spec.model)), false);
  assert.equal(policy.retired['claude-fable-5-2'], 'claude-opus-5-6');
  // A variant takes its tier's rank and budget: it has neither of its own.
  assert.equal('rank' in VARIANT || 'budget' in VARIANT, false);
  assert.deepEqual(policy.tierFirst.filter((e) => e.tiers.includes('strong')), [
    { agent: 'claude', share: 35, tiers: ['strong'] },
    { agent: 'gemini', share: 35, tiers: ['strong'] },
    { agent: 'codex', share: 25, tiers: ['strong'] },
  ]);
  assert.deepEqual(policy.tierFirst.filter((e) => e.tiers.includes('frontier')), [
    { agent: 'claude', share: 50, tiers: ['frontier'] },
  ]);
});

test('at strong Claude and Neon share first place, ahead of Codex and Helium xhigh, for coding and non-coding work, and holds shares', () => {
  for (const type of ['implement', 'debug', 'review', 'research', 'write', 'plan']) {
    const res = pick({ type, tier: 'strong' }).result;
    assert.equal(res.rule, 'capability', type);
    assert.deepEqual(shares(res), [['claude', 35], ['gemini', 35], ['codex', 25], ['gemini/helium-xhigh', 5]], type);
    assert.deepEqual([res.agent, res.variant, res.model, res.effort], ['claude', undefined, 'claude-opus-5-6', 'high']);
    const row = res.candidates.find((c) => c.variant === VARIANT.id);
    assert.deepEqual([row.agent, row.tier, row.model, row.effort, row.capability, row.publicTimePerTaskMinutes], ['gemini', 'strong', 'gemini-helium', 'xhigh', 55, 11.4]);
    assert.match(res.why, /\(claude, then gemini, then codex first, by the user's choice\): claude 35% \(score [\d.]+: general benchmark 61/);
  }
  // Over 100 tasks each holds its share: Claude and Neon level, then Codex, then Helium xhigh.
  for (const type of ['implement', 'research']) {
    const counts = rotate(type, 100);
    near(counts, { claude: 35, gemini: 35, codex: 25, 'gemini/helium-xhigh': 5 }, type);
    assert.ok(Math.abs(counts.claude - counts.gemini) <= 1 && counts.gemini > counts.codex && counts.codex > counts['gemini/helium-xhigh'], JSON.stringify(counts));
  }
});

test('the variant keeps its own record: its first-try rate, cost and time are not Neon\'s', () => {
  const rows = [
    { agent: 'gemini', tier: 'strong', type: 'implement', tasks: 8, accepted: 8, firstAttemptAcceptance: 0.5, costPerAccepted: 3, timePerAcceptedMs: 600_000 },
    { agent: 'gemini', variant: 'helium-xhigh', tier: 'strong', type: 'implement', tasks: 6, accepted: 6, firstAttemptAcceptance: 1, costPerAccepted: 1.25, timePerAcceptedMs: 300_000 },
  ];
  const res = chooseAgent({ type: 'implement', tier: 'strong', policy, byAgentTierType: rows }).result;
  const neon = res.candidates.find((c) => nameOf(c) === 'gemini');
  const helium = res.candidates.find((c) => nameOf(c) === 'gemini/helium-xhigh');
  assert.deepEqual([neon.finished, neon.firstTryPct, neon.costPerAccepted, neon.timePerAcceptedMs], [8, 50, 3, 600_000]);
  assert.deepEqual([helium.finished, helium.firstTryPct, helium.costPerAccepted, helium.timePerAcceptedMs], [6, 100, 1.25, 300_000]);
  // Pinned shares do not move with the record.
  assert.deepEqual(shares(res), [['claude', 35], ['gemini', 35], ['codex', 25], ['gemini/helium-xhigh', 5]]);
});

test('a variant whose model agy does not list is left out alone; without Gemini the rest scale to 100%', () => {
  const missing = { gemini: { ok: true, missingModels: ['gemini-helium-xhigh'] } };
  for (const type of ['implement', 'research']) {
    const res = chooseAgent({ type, tier: 'strong', policy, readiness: missing, byAgentTierType: [] }).result;
    // Claude 35, Neon 35 and Codex 25 scale to 37 / 37 / 26; Opus 5.6 has no Coding Agent Index score,
    // so both coding and research use Intelligence Index v5.1 general scores.
    assert.deepEqual(shares(res), [['claude', 37], ['gemini', 37], ['codex', 26]], type);
    assert.equal(res.agent, 'claude');
    assert.match(res.why, /claude 37% \(score [\d.]+: general benchmark 61/);
    assert.match(res.why, /; gemini\/helium-xhigh left out: agy does not list gemini-helium-xhigh$/);
    assert.deepEqual(res.excluded, [{ agent: 'gemini/helium-xhigh', reason: 'not ready: agy does not list gemini-helium-xhigh' }]);
  }
  near(rotate('implement', 100, { readiness: missing }), { claude: 37, gemini: 37, codex: 26 }, 'variant unlisted');

  // Neon unlisted leaves the variant in: Claude 35, Codex 25, Helium 5 scale to 54 / 38 / 8 (sum 100).
  const noNeon = chooseAgent({ type: 'research', tier: 'strong', policy, readiness: { gemini: { ok: true, missingModels: ['gemini-4-neon-medium'] } }, byAgentTierType: [] }).result;
  assert.deepEqual(shares(noNeon), [['claude', 54], ['codex', 38], ['gemini/helium-xhigh', 8]]);

  // Gemini absent (not ready, or --needs offline): Claude's 35% and Codex's 25% scale to 58 / 42.
  for (const args of [{ readiness: { gemini: { ok: false, reason: 'logged out' } } }, { needs: ['offline'] }]) {
    for (const type of ['implement', 'research']) {
      const res = chooseAgent({ type, tier: 'strong', policy, byAgentTierType: [], ...args }).result;
      assert.deepEqual(shares(res), [['claude', 58], ['codex', 42]], `${type} ${JSON.stringify(args)}`);
    }
  }
  // A missing light or standard model leaves out only that tier.
  const lightOnly = { gemini: { ok: true, missingModels: ['gemini-helium-low'] } };
  assert.deepEqual(chooseAgent({ type: 'implement', tier: 'light', policy, readiness: lightOnly, byAgentTierType: [] }).result.candidates.map(nameOf), ['claude', 'codex']);
  assert.equal(chooseAgent({ type: 'implement', tier: 'standard', policy, readiness: lightOnly, byAgentTierType: [] }).result.candidates.some((c) => c.agent === 'gemini'), true);
  // Every Gemini run at a tier unlisted: no Gemini candidate, and the others go on.
  const none = chooseAgent({ type: 'implement', tier: 'strong', policy, readiness: { gemini: { ok: true, missingModels: ['gemini-4-neon-medium', 'gemini-helium-xhigh'] } }, byAgentTierType: [] });
  assert.deepEqual(shares(none.result), [['claude', 58], ['codex', 42]]);
});

test('tiers without variants pick identically with or without variants on other tiers', () => {
  const withoutVariants = structuredClone(policy);
  delete withoutVariants.gemini.tiers.strong.variants;
  withoutVariants.tierFirst = withoutVariants.tierFirst.filter((e) => !e.variant);
  assert.deepEqual(policyProblems(withoutVariants), []);
  const types = ['implement', 'debug', 'review', 'research', 'write'];
  for (const tier of ['light', 'standard', 'complex']) {
    for (const type of types) {
      for (const extra of [{}, { needs: ['offline'] }, { readiness: { gemini: { ok: false, reason: 'logged out' } } }]) {
        const now = chooseAgent({ type, tier, policy, byAgentTierType: [], ...extra });
        const then = chooseAgent({ type, tier, policy: withoutVariants, byAgentTierType: [], ...extra });
        assert.deepEqual(now, then, `${tier} ${type} ${JSON.stringify(extra)}`);
        for (const c of now.result.candidates) assert.equal('variant' in c || 'effort' in c, false);
        assert.equal('variant' in now.result, false);
      }
    }
  }
});

test('policy validation rejects bad variants, unknown or duplicate variant pins, and shares of 100 or more', () => {
  const withStrong = (strong, tierFirst = policy.tierFirst) => ({
    ...policy, tierFirst,
    gemini: { ...policy.gemini, tiers: { ...policy.gemini.tiers, strong: { ...policy.gemini.tiers.strong, ...strong } } },
  });
  const problems = (p) => policyProblems(p).join('\n');
  const v = VARIANT;
  assert.match(problems(withStrong({ variants: [] })), /gemini\.tiers\.strong\.variants must be a non-empty list/);
  assert.match(problems(withStrong({ variants: [{ ...v, budget: 3 }] })), /gemini\.tiers\.strong\.variants\[0\] has unknown field budget \(a variant has id, model, effort, use, capability, timePerTask, and takes its tier's rank and budget\)/);
  assert.match(problems(withStrong({ variants: [{ ...v, rank: 4 }] })), /gemini\.tiers\.strong\.variants\[0\] has unknown field rank /);
  assert.match(problems(withStrong({ variants: [{ ...v, id: 'Helium XHigh' }] })), /variants\[0\]\.id must be one lowercase word/);
  assert.match(problems(withStrong({ variants: [v, { ...v }] })), /gemini\.tiers\.strong\.variants names "helium-xhigh" more than once/);
  assert.match(problems(withStrong({ variants: [{ ...v, model: '' }] })), /variants\[0\]\.model must be a model name/);
  assert.match(problems(withStrong({ variants: [{ ...v, model: 'gemini-4-hydrogen' }] })), /variants\[0\]\.model "gemini-4-hydrogen" is retired/);
  assert.match(problems(withStrong({ variants: [{ ...v, capability: { general: 'high' } }] })), /variants\[0\]\.capability/);

  // Pins name a variant the agent's tier has, once, and their shares stay below 100.
  const pins = (...entries) => withStrong({}, entries);
  assert.match(problems(pins({ agent: 'gemini', variant: 'helium-max', share: 25, tiers: ['strong'] })),
    /tierFirst\[0\]\.variant "helium-max" is not a variant of gemini at tier "strong"/);
  assert.match(problems(pins({ agent: 'gemini', variant: 'helium-xhigh', share: 25, tiers: ['strong', 'complex'] })),
    /tierFirst\[0\]\.variant "helium-xhigh" is not a variant of gemini at tier "complex"/);
  assert.match(problems(pins({ agent: 'gemini', variant: 'helium-xhigh', share: 25 })), /is not a variant of gemini at tiers "light", "standard", "complex"/);
  assert.match(problems(pins({ agent: 'gemini', variant: 7, share: 25, tiers: ['strong'] })), /tierFirst\[0\]\.variant must be the id/);
  assert.match(problems(pins(
    { agent: 'gemini', variant: 'helium-xhigh', share: 25, tiers: ['strong'] },
    { agent: 'gemini', variant: 'helium-xhigh', share: 10, tiers: ['strong'] },
  )), /tierFirst pins gemini\/helium-xhigh more than once at tier "strong"/);
  assert.match(problems(pins(
    { agent: 'gemini', share: 40, tiers: ['strong'] },
    { agent: 'gemini', variant: 'helium-xhigh', share: 25, tiers: ['strong'] },
    { agent: 'claude', share: 35, tiers: ['strong'] },
  )), /tierFirst shares at tier "strong" total 100%, which must be below 100/);
  const pin = { agent: 'gemini', variant: 'helium-xhigh', share: 10, tiers: ['strong'] };
  assert.match(problems({ ...pins(pin), codingFirst: [pin] }),
    /codingFirst and tierFirst both pin gemini\/helium-xhigh at tier "strong"/);
  // Neon and its variant are different candidates: pinning both is not a duplicate.
  assert.deepEqual(policyProblems(pins({ agent: 'gemini', share: 40, tiers: ['strong'] }, { agent: 'gemini', variant: 'helium-xhigh', share: 25, tiers: ['strong'] })), []);
});

test('ceilings: a variant has its tier\'s rank', () => {
  assert.equal(modelExceedsCeiling('gemini', 'gemini-helium', 'standard', policy, 'xhigh'), true);
  assert.equal(modelExceedsCeiling('gemini', 'gemini-helium', 'strong', policy, 'xhigh'), false);
  // The same model at standard's effort is the standard tier.
  assert.equal(modelExceedsCeiling('gemini', 'gemini-helium', 'standard', policy, 'high'), false);
  assert.equal(modelExceedsCeiling('gemini', 'gemini-helium', 'light', policy, 'high'), true);
});

test('start --variant runs the variant\'s model and effort and records it; without it start is unchanged', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const plain = await f.start(run, 'neon', { agent: 'gemini', flags: ['--tier', 'strong'] });
  assert.deepEqual([plain.agent, plain.tier, plain.model, plain.effort], ['gemini', 'strong', 'gemini-4-neon', 'medium']);
  for (const key of ['variant', 'attemptVariants']) assert.equal(key in plain, false, key);
  await f.finished(run, 'neon');
  assert.deepEqual([valueOf(argvOf(plain), '--model'), valueOf(argvOf(plain), '--effort')], ['gemini-4-neon', 'medium']);

  const text = (await f.command(['start', run.id, 'helium', '--agent', 'gemini', ...VARIANT_FLAGS,
    '--why', 'Second strong model', '--brief', f.brief('helium')])).stdout;
  assert.match(text, /^started helium → gemini gemini-helium \(effort xhigh, strong tier, variant helium-xhigh, /m);
  const helium = readJson(f.taskFile(run, 'helium'));
  assert.deepEqual([helium.agent, helium.tier, helium.variant, helium.model, helium.effort], ['gemini', 'strong', 'helium-xhigh', 'gemini-helium', 'xhigh']);
  assert.deepEqual(helium.attemptVariants, { 1: 'helium-xhigh' });
  await f.finished(run, 'helium');
  assert.deepEqual([valueOf(argvOf(helium), '--model'), valueOf(argvOf(helium), '--effort')], ['gemini-helium', 'xhigh']);

  // A finished variant task counts toward the variant's own record, not the tier's.
  for (const id of ['neon', 'helium']) {
    const file = f.taskFile(run, id);
    writeJson(file, { ...readJson(file), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
  }
  const picked = await f.json(['pick', '--type', 'implement', '--tier', 'strong']);
  assert.deepEqual(picked.candidates.map((c) => [nameOf(c), c.finished]), [['claude', 0], ['gemini', 1], ['codex', 0], ['gemini/helium-xhigh', 1]]);
  const stats = await f.json(['stats']);
  const groups = stats.byAgentTierType.filter((g) => g.agent === 'gemini' && g.tier === 'strong');
  assert.deepEqual(groups.map((g) => [g.variant ?? null, g.tasks]).sort(), [[null, 1], ['helium-xhigh', 1]]);
  // The model table keeps the variant too: under five finished tasks it shows the variant's public
  // time, as the tier table does, not one task's measured time.
  const model = stats.byAgent.find((g) => g.modelLabel === 'helium xhigh');
  assert.deepEqual([model.tier, model.variant, model.publicTimePerTaskMinutes], ['strong', 'helium-xhigh', 11.4]);
  const statsText = (await f.command(['stats'])).stdout;
  assert.match(statsText, /^\s*gemini helium xhigh \(strong\).*11\.4 min per index task \(public\)/m);
  const evidence = (await f.json(['agents'])).tierEvidence.find((e) => e.agent === 'gemini' && e.tier === 'strong');
  assert.equal(evidence.tasks, 1, 'the tier\'s evidence counts only the tier\'s own model');

  // pick names the variant with the flag that starts it once Claude, Neon and Codex have each had turns.
  const baseMs = Date.now() - 3600_000;
  for (const [id, agent] of [['cl-turn', 'claude'], ['cx-turn', 'codex']]) {
    await f.start(run, id, { agent, flags: ['--tier', 'strong'] });
    await f.finished(run, id);
    const file = f.taskFile(run, id);
    writeJson(file, { ...readJson(file), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
  }
  for (const [i, id] of ['cl-turn', 'neon', 'cx-turn', 'helium'].entries()) {
    const file = f.taskFile(run, id);
    writeJson(file, { ...readJson(file), startedAt: new Date(baseMs + (i + 1) * 1000).toISOString() });
  }
  // With the variant's task moved to other work, Claude, Neon and Codex have each had a turn and the variant has not.
  writeJson(f.taskFile(run, 'helium'), { ...readJson(f.taskFile(run, 'helium')), plan: { type: 'review' } });
  const variantTurn = await f.command(['pick', '--type', 'implement', '--tier', 'strong']);
  assert.match(variantTurn.stdout, /^pick: gemini strong --variant helium-xhigh \(gemini-helium xhigh\)/m);
  assert.match(variantTurn.stdout, /^--variant helium-xhigh --why "gemini\/helium-xhigh strong: its turn /m);

  // Refusals: an unknown id, a tier without variants, --effort with a variant, Persistent mode.
  const refused = async (flags, pattern) => {
    const r = await f.command(['start', run.id, `bad-${flags.join('-').replace(/[^a-z0-9-]/g, '')}`, '--agent', 'gemini', ...flags,
      '--why', 'Refused', '--brief', f.brief('bad')], { code: 2 });
    assert.match(r.stderr, pattern);
  };
  await refused(['--tier', 'strong', '--variant', 'helium-max'], /unknown --variant "helium-max" for the gemini strong tier \(choose: helium-xhigh\)/);
  await refused(['--tier', 'complex', '--variant', 'helium-xhigh'], /unknown --variant "helium-xhigh" for the gemini complex tier \(it has no variants\)/);
  await refused([...VARIANT_FLAGS, '--effort', 'high'], /--variant/);
  const claudeVariant = await f.command(['start', run.id, 'bad-claude', '--agent', 'claude', '--tier', 'strong', '--variant', 'helium-xhigh',
    '--why', 'Refused', '--brief', f.brief('bad')], { code: 2 });
  assert.match(claudeVariant.stderr, /unknown --variant "helium-xhigh" for the claude strong tier \(it has no variants\)/);
});

test('every later attempt keeps the variant: resume, rework, automatic retry and park wake; a new tier or agent drops it', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const keeps = (task, attempts) => {
    const saved = readJson(f.taskFile(run, task.id));
    assert.deepEqual([saved.variant, saved.model, saved.effort], ['helium-xhigh', 'gemini-helium', 'xhigh'], task.id);
    assert.deepEqual(saved.attemptVariants, attempts, task.id);
    const argv = argvOf(saved);
    assert.deepEqual([valueOf(argv, '--model'), valueOf(argv, '--effort')], ['gemini-helium', 'xhigh'], task.id);
  };

  // 1) A resume without the flag.
  await f.start(run, 'resumed', { agent: 'gemini', flags: VARIANT_FLAGS });
  await f.finished(run, 'resumed');
  const second = await f.json(['start', run.id, 'resumed', '--agent', 'gemini', '--brief', f.brief('resumed-2')]);
  assert.equal(second.attempt, 2);
  await f.finished(run, 'resumed');
  keeps(second, { 1: 'helium-xhigh', 2: 'helium-xhigh' });
  // The same tier named again keeps it too.
  const third = await f.json(['start', run.id, 'resumed', '--agent', 'gemini', '--tier', 'strong', '--brief', f.brief('resumed-3')]);
  await f.finished(run, 'resumed');
  keeps(third, { 1: 'helium-xhigh', 2: 'helium-xhigh', 3: 'helium-xhigh' });

  // 2) A rework after a review that asks for changes.
  fs.writeFileSync(path.join(second.cd, 'change.txt'), 'work\n');
  const rev = await f.json(['review', run.id, 'resumed', '--agent', 'claude', '--tier', 'light']);
  await f.finished(run, rev.started.id);
  const revResult = path.join(rev.started.outDir, 'result.json');
  writeJson(revResult, { ...readJson(revResult), finalMessage: 'VERDICT: changes\n- handle edge case\n' });
  const reworked = (await f.json(['rework', run.id, 'resumed', '--note', 'fix edge case'])).started;
  assert.equal(reworked.attempt, 4);
  await f.finished(run, 'resumed');
  keeps(reworked, { 1: 'helium-xhigh', 2: 'helium-xhigh', 3: 'helium-xhigh', 4: 'helium-xhigh' });

  // 3) The automatic retry of a transient failure.
  await f.start(run, 'retried', { agent: 'gemini', flags: [...VARIANT_FLAGS, '--read-only'], config: { status: 'failed', error: 'HTTP 503 provider unavailable' } });
  await f.finished(run, 'retried');
  assert.equal((await f.json(['wait', run.id, 'retried', '--timeout', '10s'])).finished, true);
  keeps({ id: 'retried' }, { 1: 'helium-xhigh', 2: 'helium-xhigh' });

  // 4) A park wake.
  const parkedMsg = 'PARKED: waits for build\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const parked = await f.start(run, 'parked', { agent: 'gemini', flags: [...VARIANT_FLAGS, '--read-only'], config: { hold: true, finalMessage: parkedMsg } });
  await f.ready(parked);
  await f.command(['park-until', '--every', '30s', '--why', 'build ready', '--', process.execPath, '-e', 'process.exit(0)'], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'parked' },
  });
  const parkFile = path.join(parked.outDir, 'park-until.json');
  writeJson(parkFile, { ...readJson(parkFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'parked');
    return row?.attempt === 2 && row.state === 'completed' ? row : null;
  }, 'parked variant task did not wake and finish', 15_000);
  keeps({ id: 'parked' }, { 1: 'helium-xhigh', 2: 'helium-xhigh' });

  // 5) Another tier, or another agent, drops the variant; the first attempt's variant stays on record.
  const complex = await f.json(['start', run.id, 'resumed', '--agent', 'gemini', '--tier', 'complex', '--why', 'Escalate', '--brief', f.brief('resumed-5')]);
  await f.finished(run, 'resumed');
  assert.deepEqual([complex.tier, complex.variant, complex.model, complex.effort], ['complex', null, 'gemini-4-neon', 'xhigh']);
  assert.equal(complex.attemptVariants[5], null);
  assert.equal(complex.attemptVariants[1], 'helium-xhigh');
  await f.start(run, 'switched', { agent: 'gemini', flags: VARIANT_FLAGS });
  await f.finished(run, 'switched');
  const claude = await f.json(['start', run.id, 'switched', '--agent', 'claude', '--tier', 'strong', '--why', 'Switch agent', '--brief', f.brief('switched-2')]);
  await f.finished(run, 'switched');
  assert.deepEqual([claude.agent, claude.variant, claude.model], ['claude', null, policy.claude.tiers.strong.model]);
  assert.deepEqual(claude.attemptVariants, { 1: 'helium-xhigh', 2: null });
});

test('a variant task bounds its children at its tier\'s rank, and a ceiling below strong refuses the variant', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun();
  await f.start(parent, 'lead', { agent: 'gemini', flags: VARIANT_FLAGS });
  await f.finished(parent, 'lead');
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('child', env);
  // Its own rank: strong, the variant included.
  const same = await f.json(['start', child.id, 'same', '--agent', 'gemini', ...VARIANT_FLAGS, '--why', 'At its rank', '--brief', f.brief('same')], { env });
  assert.equal(same.variant, 'helium-xhigh');
  await f.finished(child, 'same');
  const stronger = await f.command(['start', child.id, 'stronger', '--agent', 'claude', '--tier', 'complex', '--why', 'Above its rank', '--brief', f.brief('stronger')], { code: 2, env });
  assert.match(stronger.stderr, /on gemini strong \(gemini-4-neon medium\), and claude complex .* is stronger/);
  // A command task under it inherits the strong ceiling.
  const cmd = await f.json(['start', child.id, 'cmd', '--agent', 'command', '--why', 'Run a check', '--', process.execPath, '-e', 'console.log(process.env.AGENT_ORCH_MAX_TIER)'], { env });
  assert.equal(cmd.maxTier, 'strong');
  assert.equal((await f.finished(child, 'cmd')).result.finalMessage.trim(), 'strong');

  // Under a standard ceiling the variant (strong's rank) is refused.
  const capped = { AGENT_ORCH_MAX_TIER: 'standard' };
  const refused = await f.command(['start', child.id, 'capped', '--agent', 'gemini', ...VARIANT_FLAGS, '--why', 'Above the ceiling', '--brief', f.brief('capped')], { code: 2, env: capped });
  assert.match(refused.stderr, /gemini strong --variant helium-xhigh \(gemini-helium xhigh\) is stronger/);
});

test('plans and dispatch take a variant per task', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const entry = (id, extra = {}) => ({
    id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}/`], files: 2, dependsOn: [],
    agent: 'gemini', tier: 'strong', why: 'Fixture variant plan', readOnly: false, checkpoint: `${id} slice committed`, brief: f.brief(id), ...extra,
  });
  const bad = path.join(f.root, 'bad-plan.json');
  writeJson(bad, { goal: 'Refuse bad variants', tasks: [
    entry('unknown', { variant: 'helium-max' }),
    entry('wrong-tier', { tier: 'complex', variant: 'helium-xhigh' }),
    entry('wrong-agent', { agent: 'codex', variant: 'helium-xhigh' }),
    entry('persistent', { agent: 'gemini', variant: 'helium-xhigh', persistent: true }),
  ] });
  const r = await f.command(['plan', run.id, bad, '--check'], { code: 1 });
  assert.match(r.stderr, /task unknown: variant "helium-max" is not a variant of \S+ strong \(helium-xhigh\)/);
  assert.match(r.stderr, /task wrong-tier: variant "helium-xhigh" is not a variant of \S+ complex \(it has none\)/);
  assert.match(r.stderr, /task wrong-agent: variant "helium-xhigh" is not a variant of \S+ strong \(it has none\)/);
  assert.match(r.stderr, /task persistent: /);

  const good = path.join(f.root, 'good-plan.json');
  writeJson(good, { goal: 'Dispatch a variant', tasks: [entry('helium', { variant: 'helium-xhigh' }), entry('neon')] });
  await f.command(['plan', run.id, good]);
  const dry = await f.command(['dispatch', run.id, '--dry-run']);
  assert.match(dry.stdout, /would start helium → gemini \(strong tier, variant helium-xhigh\)/);
  assert.match(dry.stdout, /would start neon → gemini \(strong tier\)/);
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'helium');
  await f.finished(run, 'neon');
  const helium = readJson(f.taskFile(run, 'helium'));
  assert.deepEqual([helium.variant, helium.model, helium.effort], ['helium-xhigh', 'gemini-helium', 'xhigh']);
  const neon = readJson(f.taskFile(run, 'neon'));
  assert.deepEqual([neon.variant, neon.model, neon.effort], [undefined, 'gemini-4-neon', 'medium']);
});

test('a CLI that does not list the variant\'s model leaves only the variant out of pick', async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.root, 'no-helium-xhigh');
  fs.mkdirSync(bin, { recursive: true });
  const ids = Object.values(policy.gemini.tiers).map((tier) => `${tier.model}-${tier.effort}`);
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\ncase "$1" in --version) echo 1.5.30-fixture ;; login) exit 0 ;; models) printf "${ids.join('\\n')}\\n" ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  const env = { PATH: `${bin}${path.delimiter}${f.env.PATH}` };
  const res = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env });
  assert.deepEqual(shares(res), [['claude', 37], ['gemini', 37], ['codex', 26]]);
  assert.deepEqual(res.excluded, [{ agent: 'gemini/helium-xhigh', reason: 'not ready: agy does not list gemini-helium-xhigh' }]);
  const text = (await f.command(['pick', '--type', 'implement', '--tier', 'strong'], { env })).stdout;
  assert.match(text, /^\s+excluded: gemini\/helium-xhigh \(not ready: agy does not list gemini-helium-xhigh\)$/m);
  const agents = await f.json(['agents'], { env });
  const gemini = agents.agents.find((a) => a.key === 'gemini');
  assert.deepEqual([gemini.auth, gemini.ready, gemini.missingModels], ['ok', 'yes, except gemini-helium-xhigh (not listed by agy)', ['gemini-helium-xhigh']]);
  // Other tiers pick as when every model is listed.
  for (const tier of ['light', 'standard', 'complex']) {
    assert.deepEqual(await f.json(['pick', '--type', 'implement', '--tier', tier], { env }), await f.json(['pick', '--type', 'implement', '--tier', tier]), tier);
  }
});

// A copy of the CLI with its own policy.json, to try a policy the shipped one does not have.
function policyCopy(f, name, p) {
  const copy = path.join(f.root, name);
  fs.cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), path.join(copy, 'scripts'), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL('../prices.json', import.meta.url)), path.join(copy, 'prices.json'));
  writeJson(path.join(copy, 'policy.json'), p);
  return path.join(copy, 'scripts', 'orch.mjs');
}
export function cliWithPolicy(f, name, p) {
  const cli = policyCopy(f, name, p);
  return (args) => spawnSync(process.execPath, [cli, ...args], { cwd: f.repo, env: f.env, encoding: 'utf8' });
}

test('an invalid variant in policy.json stops pick with the validation message', async (t) => {
  const f = await fixture(t);
  const broken = structuredClone(policy);
  broken.tierFirst.push({ agent: 'gemini', variant: 'helium-max', share: 1, tiers: ['strong'] });
  const cli = cliWithPolicy(f, 'broken', broken);
  const out = cli(['pick', '--type', 'implement', '--tier', 'strong']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /tierFirst\[\d+\]\.variant "helium-max" is not a variant of gemini at tier "strong"/);
});

// A Gemini CLI that lists only Neon's models: no Helium, so neither Gemini light and standard nor
// the strong variant can run. `agents` refreshes the readiness cache that start and pick read.
const NEON_ONLY = '#!/bin/sh\ncase "$1" in --version) echo 1.5.30-fixture ;; login) exit 0 ;; models) printf "gemini-4-neon-medium\\ngemini-4-neon-xhigh\\n" ;; *) exit 1 ;; esac\n';
async function neonOnly(f) {
  fs.writeFileSync(path.join(f.root, 'probe-bin', 'agy'), NEON_ONLY, { mode: 0o755 });
  await f.command(['agents']);
}
const UNLISTED = /agy does not list gemini-helium-(xhigh|high)/;

test('a model the CLI does not list never starts: start with and without --variant, dispatch, resume, rework, automatic retry and park wake', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  // Started while agy lists every model: a variant task to resume and rework, one to retry, one to park.
  await f.start(run, 'resumed', { agent: 'gemini', flags: VARIANT_FLAGS });
  await f.finished(run, 'resumed');
  fs.writeFileSync(path.join(readJson(f.taskFile(run, 'resumed')).cd, 'change.txt'), 'work\n');
  const rev = await f.json(['review', run.id, 'resumed', '--agent', 'claude', '--tier', 'light']);
  await f.finished(run, rev.started.id);
  const revResult = path.join(rev.started.outDir, 'result.json');
  writeJson(revResult, { ...readJson(revResult), finalMessage: 'VERDICT: changes\n- handle edge case\n' });
  await f.start(run, 'retried', { agent: 'gemini', flags: [...VARIANT_FLAGS, '--read-only'], config: { status: 'failed', error: 'HTTP 503 provider unavailable' } });
  await f.finished(run, 'retried');
  const parkedMsg = 'PARKED: waits for build\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const parked = await f.start(run, 'parked', { agent: 'gemini', flags: [...VARIANT_FLAGS, '--read-only'], config: { hold: true, finalMessage: parkedMsg } });
  await f.ready(parked);
  await f.command(['park-until', '--every', '30s', '--why', 'build ready', '--', process.execPath, '-e', 'process.exit(0)'], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'parked' },
  });
  const parkFile = path.join(parked.outDir, 'park-until.json');
  writeJson(parkFile, { ...readJson(parkFile), every: 500 });
  const plan = path.join(f.root, 'plan.json');
  const entry = (id, extra = {}) => ({
    id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}/`], files: 2, dependsOn: [],
    agent: 'gemini', tier: 'strong', why: 'Fixture variant plan', readOnly: false, checkpoint: `${id} slice committed`, brief: f.brief(id), ...extra,
  });
  const planned = await f.newRun('planned');
  writeJson(plan, { goal: 'Dispatch with Helium unlisted', tasks: [entry('helium', { variant: 'helium-xhigh' }), entry('neon')] });
  await f.command(['plan', planned.id, plan]);

  await neonOnly(f);
  const refused = async (args, what) => {
    const r = await f.command(args, { code: 2 });
    assert.match(r.stderr, UNLISTED, what);
  };
  // start with --variant, and without it on a tier whose own model is Helium; nothing is recorded.
  await refused(['start', run.id, 'fresh', '--agent', 'gemini', ...VARIANT_FLAGS, '--why', 'Unlisted', '--brief', f.brief('fresh')], 'start --variant');
  await refused(['start', run.id, 'plain', '--agent', 'gemini', '--tier', 'standard', '--why', 'Unlisted', '--brief', f.brief('plain')], 'start without --variant');
  for (const id of ['fresh', 'plain']) assert.equal(fs.existsSync(f.taskFile(run, id)), false, id);
  // A tier whose model agy lists still starts.
  const neon = await f.start(run, 'neon', { agent: 'gemini', flags: ['--tier', 'strong'] });
  assert.deepEqual([neon.model, neon.effort], ['gemini-4-neon', 'medium']);
  await f.finished(run, 'neon');
  // resume and rework keep the variant, so they are refused and the task stays at its attempt.
  await refused(['start', run.id, 'resumed', '--agent', 'gemini', '--brief', f.brief('resumed-2')], 'resume');
  await refused(['rework', run.id, 'resumed', '--note', 'fix edge case'], 'rework');
  assert.equal(readJson(f.taskFile(run, 'resumed')).attempt, 1);
  // The automatic retry of a transient failure starts nothing.
  await f.json(['wait', run.id, 'retried', '--timeout', '10s']);
  assert.equal(readJson(f.taskFile(run, 'retried')).attempt, 1);
  // A park wake is refused, and the watcher records why.
  f.release(parked);
  const checkFile = path.join(parked.outDir, 'park-check.json');
  const waiting = await eventually(() => fs.existsSync(checkFile) && readJson(checkFile).waiting, 'the park watcher did not record the refusal', 15_000);
  assert.match(waiting, UNLISTED);
  assert.equal(readJson(f.taskFile(run, 'parked')).attempt, 1);
  // dispatch refuses the variant entry and starts the other.
  const dispatched = await f.command(['dispatch', planned.id], { code: 1 });
  assert.match(dispatched.stdout, /could not start helium: agy does not list gemini-helium-xhigh/);
  // The plan keeps its record of the task; no attempt started.
  const helium = readJson(f.taskFile(planned, 'helium'));
  assert.deepEqual([helium.attempt ?? 0, helium.pid ?? null], [0, null]);
  await f.finished(planned, 'neon');
});

test('under AGENT_ORCH_MAX_EFFORT below its effort, pick leaves the variant out and start refuses it', async (t) => {
  const f = await fixture(t);
  const env = { AGENT_ORCH_MAX_EFFORT: 'high' };
  const res = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env });
  assert.deepEqual(shares(res), [['claude', 37], ['gemini', 37], ['codex', 26]]);
  assert.deepEqual(res.excluded, [{ agent: 'gemini/helium-xhigh', reason: 'effort xhigh is above AGENT_ORCH_MAX_EFFORT=high' }]);
  // Picks in a row never reach the variant: none runs it at a lowered effort and drops out of the record.
  assert.equal(rotate('implement', 40, { maxEffort: 'high' })['gemini/helium-xhigh'], undefined);
  // At or above its effort the ceiling changes nothing.
  assert.deepEqual(shares(await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: { AGENT_ORCH_MAX_EFFORT: 'xhigh' } })),
    shares(await f.json(['pick', '--type', 'implement', '--tier', 'strong'])));
  const run = await f.newRun();
  const r = await f.command(['start', run.id, 'capped', '--agent', 'gemini', ...VARIANT_FLAGS, '--why', 'Above the effort ceiling', '--brief', f.brief('capped')], { code: 2, env });
  assert.match(r.stderr, /--variant helium-xhigh runs at effort xhigh, above AGENT_ORCH_MAX_EFFORT=high; omit --variant/);
  assert.equal(fs.existsSync(f.taskFile(run, 'capped')), false);
  // The tier's own model starts as before.
  const own = await f.json(['start', run.id, 'own', '--agent', 'gemini', '--tier', 'strong', '--why', 'Under the effort ceiling', '--brief', f.brief('own')], { env });
  assert.deepEqual([own.model, own.effort, 'variant' in own], ['gemini-4-neon', 'medium', false]);
  await f.finished(run, 'own');
});

const reviewBlock = (unresolved) => `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved })}\n\`\`\`\n`;
const reviewControls = (finalMessage) => `<!-- fake-relay ${JSON.stringify({ finalMessage }).replaceAll('-->', '--\\u003e')} -->`;
const changesVerdict = reviewControls(`change.txt:1 — remove the duplicate.\n\nVERDICT: changes\n\n${reviewBlock(['duplicate'])}`);

test('review validation falls back to the participants when the third agent cannot run its standard model', async (t) => {
  const f = await fixture(t);
  await neonOnly(f);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  fs.writeFileSync(path.join(f.repo, 'change.txt'), 'change\n');
  const review = await f.json(['review', run.id, 'work', '--full', '--focus', changesVerdict]);
  await f.finished(run, review.review);
  const validator = await f.finished(run, 'validate-work');
  assert.ok(['claude', 'codex'].includes(validator.agent), validator.agent);
  assert.equal(validator.tier, 'standard');
});

test('review validation starts the standard-tier variant it picks', async (t) => {
  const f = await fixture(t);
  const custom = structuredClone(policy);
  custom.gemini.tiers.standard.variants = [{ id: 'extra', model: 'gemini-extra', effort: 'medium', use: 'a second standard model, for this test', timePerTask: 5, capability: { general: 40 } }];
  custom.tierFirst.push({ agent: 'gemini', variant: 'extra', share: 20, tiers: ['standard'] });
  assert.deepEqual(policyProblems(custom), []);
  const ids = [...Object.values(custom.gemini.tiers).map((tier) => `${tier.model}-${tier.effort}`), VARIANT.model + '-' + VARIANT.effort, 'gemini-extra-medium'];
  fs.writeFileSync(path.join(f.root, 'probe-bin', 'agy'), `#!/bin/sh\ncase "$1" in --version) echo 1.5.30-fixture ;; login) exit 0 ;; models) printf "${ids.join('\\n')}\\n" ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  const cli = cliWithPolicy(f, 'extra', custom);
  const json = (args) => {
    const out = cli([...args, '--json']);
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const finished = (run, id) => eventually(() => {
    const row = json(['status', run.id]).tasks.find((task) => task.id === id);
    return row?.result && !['running', 'prepared'].includes(row.state) ? row : null;
  }, `${id} did not finish`);
  const run = await f.newRun();
  json(['start', run.id, 'work', '--agent', 'claude', '--tier', 'complex', '--why', 'Author', '--brief', f.brief('work')]);
  await finished(run, 'work');
  fs.writeFileSync(path.join(f.repo, 'change.txt'), 'change\n');
  const review = json(['review', run.id, 'work', '--full', '--focus', changesVerdict]);
  await finished(run, review.review);
  await finished(run, 'validate-work');
  const validator = readJson(f.taskFile(run, 'validate-work'));
  assert.deepEqual([validator.agent, validator.tier, validator.variant, validator.model, validator.effort], ['gemini', 'standard', 'extra', 'gemini-extra', 'medium']);
  assert.deepEqual([valueOf(argvOf(validator), '--model'), valueOf(argvOf(validator), '--effort')], ['gemini-extra', 'medium']);
});

test('Claude frontier second-high variant works end-to-end: pick shares, start, plan/dispatch, resume, rework, retry, ceilings and dashboard', async (t) => {
  const policy = claudeVariantPolicy;
  assert.deepEqual(policyProblems(policy), []);
  // 1. Shares and rotation at frontier for coding and non-coding work.
  for (const type of ['implement', 'research']) {
    const res = chooseAgent({ type, tier: 'frontier', policy, byAgentTierType: [] }).result;
    assert.deepEqual(shares(res), [['claude', 65], ['codex', 25], ['claude/second-high', 10]], type);
    assert.deepEqual(res.excluded, [{ agent: 'gemini', reason: 'no frontier tier in policy' }]);
    const secondRow = res.candidates.find((c) => c.variant === 'second-high');
    assert.deepEqual([secondRow.model, secondRow.effort, secondRow.capability, secondRow.publicTimePerTaskMinutes], ['claude-second-5', 'high', 58, 18.4]);
    near(rotate(type, 100, { tier: 'frontier', policy }), { claude: 65, codex: 25, 'claude/second-high': 10 }, `frontier ${type}`);
    // Without Codex, remaining frontier candidates scale to 100% (87 / 13).
    const noCodex = chooseAgent({ type, tier: 'frontier', policy, readiness: { codex: { ok: false, reason: 'logged out' } }, byAgentTierType: [] }).result;
    assert.deepEqual(shares(noCodex), [['claude', 87], ['claude/second-high', 13]], `frontier no codex ${type}`);
  }

  // 2. Under AGENT_ORCH_MAX_EFFORT below high, pick leaves second-high out and start refuses it.
  const f = await fixture(t);
  f.cli = policyCopy(f, 'claude-variant', policy);
  const run = await f.newRun();
  const cappedPick = await f.json(['pick', '--type', 'implement', '--tier', 'frontier'], { env: { AGENT_ORCH_MAX_EFFORT: 'medium' } });
  assert.deepEqual(shares(cappedPick), [['claude', 72], ['codex', 28]]);
  assert.ok(cappedPick.excluded.some((e) => e.agent === 'claude/second-high' && /effort high is above AGENT_ORCH_MAX_EFFORT=medium/.test(e.reason)));
  const cappedStart = await f.command(['start', run.id, 'capped-second', '--agent', 'claude', '--tier', 'frontier', '--variant', 'second-high',
    '--why', 'Capped effort', '--brief', f.brief('capped-second')], { code: 2, env: { AGENT_ORCH_MAX_EFFORT: 'medium' } });
  assert.match(cappedStart.stderr, /--variant second-high runs at effort high, above AGENT_ORCH_MAX_EFFORT=medium/);
  const badEffort = await f.command(['start', run.id, 'bad-second', '--agent', 'claude', '--tier', 'frontier', '--variant', 'second-high', '--effort', 'max',
    '--why', 'Bad effort', '--brief', f.brief('bad-second')], { code: 2 });
  assert.match(badEffort.stderr, /--effort does not apply to a variant/);

  // 3. Plan + dispatch, resume, rework, and automatic retry all keep Claude second-high.
  const planFile = path.join(f.root, 'second-plan.json');
  writeJson(planFile, {
    goal: 'Dispatch Claude frontier variant',
    tasks: [{
      id: 'second', goal: 'Design module', type: 'implement', owns: ['src/second/'], files: 2, dependsOn: [],
      agent: 'claude', tier: 'frontier', variant: 'second-high', why: 'Second frontier model',
      readOnly: false, checkpoint: 'first slice committed', whole: 'single coupled design task', brief: f.brief('second'),
    }],
  });
  await f.command(['plan', run.id, planFile]);
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'second');
  const first = readJson(f.taskFile(run, 'second'));
  assert.deepEqual([first.agent, first.tier, first.variant, first.model, first.effort], ['claude', 'frontier', 'second-high', 'claude-second-5', 'high']);
  assert.deepEqual([valueOf(argvOf(first), '--model'), valueOf(argvOf(first), '--effort')], ['claude-second-5', 'high']);

  // Resume keeps second-high.
  const resumed = await f.json(['start', run.id, 'second', '--agent', 'claude', '--brief', f.brief('second-2')]);
  await f.finished(run, 'second');
  assert.deepEqual([resumed.variant, resumed.model, resumed.effort], ['second-high', 'claude-second-5', 'high']);

  // Rework keeps second-high.
  fs.writeFileSync(path.join(first.cd, 'second.txt'), 'design\n');
  const rev = await f.json(['review', run.id, 'second', '--agent', 'codex', '--tier', 'frontier']);
  assert.deepEqual([rev.agent, rev.tier], ['codex', 'frontier']);
  await f.finished(run, rev.started.id);
  const revRes = path.join(rev.started.outDir, 'result.json');
  writeJson(revRes, { ...readJson(revRes), finalMessage: 'VERDICT: changes\n- clarify boundary\n' });
  const reworked = await f.json(['rework', run.id, 'second', '--note', 'clarify boundary']);
  await f.finished(run, 'second');
  assert.deepEqual([reworked.started.variant, reworked.started.model, reworked.started.effort], ['second-high', 'claude-second-5', 'high']);

  // Automatic retry of a transient failure keeps second-high.
  const retryRun = await f.newRun('second-retry');
  await f.start(retryRun, 'retried', { agent: 'claude', flags: ['--tier', 'frontier', '--variant', 'second-high', '--read-only'], config: { status: 'failed', error: 'HTTP 503 provider unavailable' } });
  await f.finished(retryRun, 'retried');
  const waited = await f.json(['wait', retryRun.id, 'retried', '--timeout', '10s']);
  assert.equal(waited.tasks[0].attempt, 2);
  const retriedTask = readJson(f.taskFile(retryRun, 'retried'));
  assert.deepEqual([retriedTask.variant, retriedTask.model, retriedTask.effort], ['second-high', 'claude-second-5', 'high']);

  // A delegated complex task may not start the variant, and its model does not pass a complex ceiling.
  const leadRun = await f.newRun('second-lead');
  await f.start(leadRun, 'lead', { agent: 'claude', flags: ['--tier', 'complex'] });
  await f.finished(leadRun, 'lead');
  const leadEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: leadRun.id, AGENT_ORCH_TASK: 'lead' };
  const childRun = await f.newRun('second-child', leadEnv);
  const stronger = await f.command(['start', childRun.id, 'too-strong', '--agent', 'claude', '--tier', 'frontier', '--variant', 'second-high',
    '--why', 'Above its own tier', '--brief', f.brief('too-strong')], { code: 2, env: leadEnv });
  assert.match(stronger.stderr, /is stronger\. A delegated agent never starts a stronger model than its own/);
  for (const model of ['claude-second-5', 'claude-second-5[1m]']) {
    for (const effort of ['medium', 'high']) assert.equal(modelExceedsCeiling('claude', model, 'complex', policy, effort), true);
    assert.equal(modelExceedsCeiling('claude', model, 'frontier', policy, 'high'), false);
    for (const [maxTier, want] of [['complex', 'claude-opus-5-6 claude-opus-5-6'], ['frontier', `${model} ${model}`]]) {
      const id = `env-${maxTier}-${model.length}`;
      await f.command(['start', leadRun.id, id, '--agent', 'command', '--max-tier', maxTier, '--why', 'Check the ceiling of a variant model',
        '--', process.execPath, '-e', 'console.log(process.env.ANTHROPIC_MODEL, process.env.ANTHROPIC_DEFAULT_FABLE_MODEL)'],
      { env: { ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_FABLE_MODEL: model } });
      assert.equal((await f.finished(leadRun, id)).result.finalMessage.trim(), want, id);
    }
  }

  // Dashboard foldCommandAgents recognizes claude-second-5 (no false unrecognized-model warning under frontier; exceeds warning under complex).
  const makeRows = (maxTier) => [
    { run: 'r1', id: 'cmd', agent: 'command', maxTier, attempt: 1, state: 'running', now: 'running', steps: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0 },
    { run: 'r1', id: 'child', agent: 'claude', taskAgent: true, parent: 'cmd', taskAttempt: 1, state: 'running', model: 'claude-second-5', effort: 'high', modelLabel: 'second-5 high', now: 'working', steps: 1, tokensIn: 10, tokensCached: 0, tokensOut: 5 },
  ];
  const underFrontier = foldCommandAgents(makeRows('frontier'), () => policy)[0];
  assert.doesNotMatch(underFrontier.now, /unrecognized model|exceeds/);
  const underComplex = foldCommandAgents(makeRows('complex'), () => policy)[0];
  assert.match(underComplex.now, /exceeds the complex ceiling/);
  assert.doesNotMatch(underComplex.now, /unrecognized model/);
});
