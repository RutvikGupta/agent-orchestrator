import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseAgent } from '../scripts/lib/commands/pick.mjs';
import { loadPolicy } from '../scripts/lib/policy.mjs';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

// A candidate's name as pick prints it: the agent, or agent/variant for a tier variant.
const nameOf = (c) => (c.variant ? `${c.agent}/${c.variant}` : c.agent);
// The model ids a fake agy lists: every Gemini tier's and every tier variant's.
const geminiModelIds = () => Object.values(loadPolicy().gemini.tiers).flatMap((t) => [t, ...(t.variants || [])])
  .map((t) => `${t.effort ? `${t.model}-${t.effort}` : t.model}\t${t.model}`).join('\n');

async function finishedTask(f, run, id, { agent, tier, variant, type, accepted = true, attempts = 1, tokensIn = 1000 } = {}) {
  const flags = ['--tier', tier, ...(variant ? ['--variant', variant] : [])];
  const started = await f.start(run, id, { agent, flags });
  await f.finished(run, id);
  for (let n = 2; n <= attempts; n++) {
    await f.start(run, id, { agent, flags });
    await f.finished(run, id);
  }
  const file = f.taskFile(run, id);
  const record = readJson(file);
  // Fix each duration so machine load cannot change the cost × time ranking.
  for (let n = 1; n <= attempts; n++) {
    const result = path.join(path.dirname(file), `attempt-${n}`, 'result.json');
    writeJson(result, { ...readJson(result), startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z' });
  }
  // Adjust events.jsonl token counts so costPerAccepted differs predictably across agents.
  const eventsFile = path.join(started.outDir, 'events.jsonl');
  const event = agent === 'codex'
    ? { type: 'turn.completed', usage: { input_tokens: tokensIn, cached_input_tokens: 0, output_tokens: 100 } }
    : { type: 'result', subtype: 'success', usage: { input_tokens: tokensIn, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 } };
  jsonl(eventsFile, [event]);
  writeJson(file, {
    ...record,
    plan: { type },
    ...(accepted ? { acceptedAt: '2026-01-01T00:05:00Z', acceptedAttempt: attempts } : {}),
  });
}

test('pick lists the right candidates per tier and applies empty-record tie-breaks', async (t) => {
  const f = await fixture(t);

  // light: all three; codex and gemini tie on lowest default budget ($1 each vs claude $3), so codex wins alphabetically.
  const light = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'light']);
  assert.deepEqual(light.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
  assert.deepEqual(light.excluded, []);
  assert.equal(light.agent, 'codex');
  assert.equal(light.rule, 'alternate');

  // standard: all three; lowest default budget is codex ($2 vs gemini $3, claude $10).
  const standard = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'standard']);
  assert.deepEqual(standard.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
  assert.equal(standard.agent, 'codex');

  // strong: all three (Claude strong runs Opus at high effort) and Gemini's Helium xhigh variant, a
  // candidate of its own; coding type prefers gemini over the others despite its higher budget ($6
  // vs codex $5), and Neon before the variant (same budget, then name).
  for (const type of ['implement', 'debug', 'review']) {
    const strong = await f.json(['pick', '--prefer', 'cost', '--type', type, '--tier', 'strong']);
    assert.deepEqual(strong.candidates.map(nameOf), ['claude', 'codex', 'gemini', 'gemini/helium-xhigh']);
    assert.equal(strong.variant, undefined);
    assert.deepEqual(strong.excluded.map((e) => e.agent), []);
    assert.equal(strong.agent, 'gemini');
    assert.match(strong.why, new RegExp(`Gemini's first coding tasks of this kind \\(0 of 5 finished ${type} tasks\\)`));
  }

  // strong + non-coding type: budget tie-break picks codex ($5 < $6).
  const researchStrong = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'strong']);
  assert.equal(researchStrong.agent, 'codex');

  // complex: all three; coding type prefers gemini.
  const complex = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'complex']);
  assert.deepEqual(complex.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
  assert.equal(complex.agent, 'gemini');

  // frontier: claude and codex; under cost preference, codex wins on default budget ($50 < $100).
  const frontier = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'frontier']);
  assert.deepEqual(frontier.candidates.map(nameOf), ['claude', 'codex']);
  assert.deepEqual(frontier.excluded.map((e) => e.agent), ['gemini']);
  assert.equal(frontier.agent, 'codex');
  assert.equal(frontier.model, 'gpt-6.3-astra');
  assert.equal(frontier.effort, 'xhigh');
});

test('pick --needs filters abilities, supports repetition, and exits 2 when none remain', async (t) => {
  const f = await fixture(t);

  const web = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'strong', '--needs', 'web']);
  assert.deepEqual(web.candidates.map(nameOf), ['claude', 'codex', 'gemini', 'gemini/helium-xhigh']);
  assert.deepEqual(web.excluded, []);
  assert.equal(web.agent, 'codex');

  const offline = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'complex', '--needs', 'offline']);
  assert.deepEqual(offline.candidates.map((c) => c.agent), ['claude', 'codex']);
  assert.ok(offline.excluded.some((e) => e.agent === 'gemini' && /offline/.test(e.reason)));
  // Without gemini, lowest default budget at complex is codex ($15 vs claude $50).
  assert.equal(offline.agent, 'codex');

  // Repeated --needs that still leave candidates (offline drops gemini, web keeps claude and codex).
  const webOffline = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'complex', '--needs', 'web', '--needs', 'offline']);
  assert.equal(webOffline.agent, 'codex');
  assert.deepEqual(webOffline.candidates.map((c) => c.agent), ['claude', 'codex']);
  assert.ok(webOffline.excluded.some((e) => e.agent === 'gemini' && /offline/.test(e.reason)));

  // Frontier + --needs web keeps claude and codex; under cost preference, codex wins on budget ($50 < $100).
  const frontierWeb = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'frontier', '--needs', 'web']);
  assert.equal(frontierWeb.agent, 'codex');
  assert.deepEqual(frontierWeb.candidates.map(nameOf), ['claude', 'codex']);

  // No candidate left when the only tier candidate lacks the needed ability -> CLI exits 2.
  const geminiOnlyPolicy = structuredClone(loadPolicy());
  delete geminiOnlyPolicy.claude.tiers.strong;
  delete geminiOnlyPolicy.codex.tiers.strong;
  const skillCopy = path.join(f.root, 'skill-copy');
  fs.cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), path.join(skillCopy, 'scripts'), { recursive: true });
  writeJson(path.join(skillCopy, 'policy.json'), geminiOnlyPolicy);
  const noneLeftCli = spawnSync(process.execPath, [
    path.join(skillCopy, 'scripts', 'orch.mjs'),
    'pick', '--prefer', 'cost', '--type', 'research', '--tier', 'strong', '--needs', 'offline',
  ], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.equal(noneLeftCli.status, 2, noneLeftCli.stderr);
  assert.match(noneLeftCli.stderr, /no candidate left/);

  // Unknown --needs -> exit 2.
  const unknownNeed = await f.command(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'standard', '--needs', 'magic'], { code: 2 });
  assert.match(unknownNeed.stderr, /unknown --needs "magic"/);
});

test('pick --type research at strong follows the pins (Claude 35%, Neon 35%, Codex 25%, Helium xhigh 5%) and names each across turns', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('research-rotation');
  const policy = loadPolicy();
  const baseMs = Date.now() - 3600_000;
  const picked = [];
  for (let i = 1; i <= 5; i++) {
    const res = await f.json(['pick', '--type', 'research', '--tier', 'strong', ...(i === 1 ? ['--needs', 'web'] : [])]);
    assert.equal(res.rule, 'capability');
    assert.deepEqual(res.excluded, []);
    assert.deepEqual(res.candidates.map((c) => [nameOf(c), c.sharePct]), [
      ['claude', 35],
      ['gemini', 35],
      ['codex', 25],
      ['gemini/helium-xhigh', 5],
    ]);
    picked.push(nameOf(res));
    seedTask(run, `res-${i}`, { agent: res.agent, variant: res.variant, tier: 'strong', type: 'research', startedAt: new Date(baseMs + i * 60_000).toISOString(), policy });
  }
  assert.deepEqual(picked, ['claude', 'gemini', 'codex', 'gemini/helium-xhigh', 'claude']);
});

test('pick validates unknown tier, missing flags, and bad duration with exit 2', async (t) => {
  const f = await fixture(t);

  const badTier = await f.command(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'mythic'], { code: 2 });
  assert.match(badTier.stderr, /unknown --tier "mythic"/);
  for (const tier of ['light', 'standard', 'strong', 'complex', 'frontier']) {
    assert.match(badTier.stderr, new RegExp(`\\b${tier}\\b`));
  }

  const noType = await f.command(['pick', '--prefer', 'cost', '--tier', 'standard'], { code: 2 });
  assert.match(noType.stderr, /--type is required/);

  const noTier = await f.command(['pick', '--prefer', 'cost', '--type', 'implement'], { code: 2 });
  assert.match(noTier.stderr, /--tier is required/);

  const badSince = await f.command(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'standard', '--since', 'forever'], { code: 2 });
  assert.match(badSince.stderr, /bad duration/);
});

test('pick alternates from real run history and switches to records once each candidate has 5 tasks', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('history');

  // After 1 gemini strong implement task, the others have 0 -> alternation picks one of them, and
  // for coding at strong Gemini's Helium xhigh variant first: its own record, apart from Neon's.
  await finishedTask(f, run, 'g1', { agent: 'gemini', tier: 'strong', type: 'implement', accepted: true, attempts: 1, tokensIn: 100_000 });
  const alt = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong']);
  assert.equal(alt.rule, 'alternate');
  assert.equal(nameOf(alt), 'gemini/helium-xhigh');
  assert.equal(alt.model, 'gemini-helium');
  assert.equal(alt.effort, 'xhigh');
  assert.match(alt.why, /^gemini\/helium-xhigh strong: Gemini's first coding tasks of this kind \(0 of 5 finished implement tasks\)/);
  assert.equal(alt.candidates.find((c) => nameOf(c) === 'gemini').finished, 1);
  assert.equal(alt.candidates.find((c) => nameOf(c) === 'gemini/helium-xhigh').finished, 0);
  assert.equal(alt.candidates.find((c) => c.agent === 'codex').finished, 0);
  // The variant's own tasks, started with --variant: 3/5 first-try (60%).
  for (let i = 1; i <= 5; i++) {
    await finishedTask(f, run, `h${i}`, { agent: 'gemini', tier: 'strong', variant: 'helium-xhigh', type: 'implement', accepted: true, attempts: i <= 2 ? 2 : 1, tokensIn: 100_000 });
  }

  // Fill both gemini and codex to 5 finished tasks:
  // gemini: 4/5 first-try (80%), higher tokens; codex: 5/5 first-try (100%), lower tokens.
  for (let i = 2; i <= 5; i++) {
    await finishedTask(f, run, `g${i}`, { agent: 'gemini', tier: 'strong', type: 'implement', accepted: true, attempts: i === 2 ? 2 : 1, tokensIn: 100_000 });
  }
  for (let i = 1; i <= 5; i++) {
    await finishedTask(f, run, `c${i}`, { agent: 'codex', tier: 'strong', type: 'implement', accepted: true, attempts: 1, tokensIn: 20_000 });
  }
  // claude strong (Opus at high effort) is a candidate too: 3/5 first-try (60%).
  for (let i = 1; i <= 5; i++) {
    await finishedTask(f, run, `o${i}`, { agent: 'claude', tier: 'strong', type: 'implement', accepted: true, attempts: i <= 2 ? 2 : 1, tokensIn: 80_000 });
  }

  const rec = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong']);
  assert.equal(rec.rule, 'records');
  assert.equal(rec.agent, 'codex');
  assert.equal(rec.tier, 'strong');
  assert.equal(rec.model, 'gpt-6.3-astra');
  assert.equal(rec.effort, 'medium');
  assert.equal(typeof rec.why, 'string');
  assert.match(rec.why, /100% first try/);
  assert.deepEqual(rec.candidates.map(nameOf).sort(), ['claude', 'codex', 'gemini', 'gemini/helium-xhigh']);
  for (const c of rec.candidates) {
    assert.deepEqual(Object.keys(c).sort(), ['agent', 'capability', 'costPerAccepted', 'finished', 'firstTryPct', 'model', 'tier', 'timePerAcceptedMs', ...(c.variant ? ['effort', 'variant'] : [])].sort());
    assert.equal(c.timePerAcceptedMs, { claude: 84000, codex: 60000, gemini: 72000, 'gemini/helium-xhigh': 84000 }[nameOf(c)]);
    assert.equal(c.finished, 5);
    assert.equal(typeof c.costPerAccepted, 'number');
  }

  // Human output shows chosen tierText, one line per candidate, and ready --why line.
  const human = (await f.command(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong'])).stdout;
  assert.match(human, /pick: codex strong \(gpt-6\.3-astra medium\)/);
  assert.match(human, /codex strong \(gpt-6\.3-astra medium\)\s+5 finished, 100% first try/);
  assert.match(human, /gemini strong \(gemini-4-neon medium\)\s+5 finished, 80% first try/);
  assert.match(human, /gemini strong --variant helium-xhigh \(gemini-helium xhigh\)\s+5 finished, 60% first try/);
  assert.match(human, /^--why "codex strong: .+"$/m);
});

test('chooseAgent applies records rule: lowest cost per accepted task, then first-try acceptance', () => {
  const policy = { ...loadPolicy(), prefer: 'cost' };

  // The lowest cost per accepted task wins, even against a better first-try rate.
  const costWin = chooseAgent({
    type: 'implement',
    tier: 'complex',
    policy,
    byAgentTierType: [
      { agent: 'codex', tier: 'complex', type: 'implement', tasks: 6, firstAttemptAcceptance: 0.82, costPerAccepted: 4.10 },
      { agent: 'claude', tier: 'complex', type: 'implement', tasks: 6, firstAttemptAcceptance: 0.70, costPerAccepted: 2.50 },
      { agent: 'gemini', tier: 'complex', type: 'implement', tasks: 5, firstAttemptAcceptance: 0.65, costPerAccepted: 1.80 },
    ],
  });
  assert.equal(costWin.ok, true);
  assert.equal(costWin.result.rule, 'records');
  assert.equal(costWin.result.agent, 'gemini');
  assert.match(costWin.result.why, /gemini complex: \$1\.80 per accepted, 65% first try vs claude \$2\.50 \(70%\), codex \$4\.10 \(82%\)/);

  // Equal cost: the better first-try acceptance wins.
  const rateWin = chooseAgent({
    type: 'implement',
    tier: 'complex',
    policy,
    byAgentTierType: [
      { agent: 'claude', tier: 'complex', type: 'implement', tasks: 8, firstAttemptAcceptance: 0.85, costPerAccepted: 3.20 },
      { agent: 'codex', tier: 'complex', type: 'implement', tasks: 7, firstAttemptAcceptance: 0.80, costPerAccepted: 5.50 },
      { agent: 'gemini', tier: 'complex', type: 'implement', tasks: 5, firstAttemptAcceptance: 0.75, costPerAccepted: 3.20 },
    ],
  });
  assert.equal(rateWin.result.agent, 'claude');

  // Tie-break on equal finished count and equal budget: alphabetical name (codex vs gemini at light, both $1).
  const nameTie = chooseAgent({
    type: 'implement',
    tier: 'light',
    policy,
    byAgentTierType: [
      { agent: 'claude', tier: 'light', type: 'implement', tasks: 2, firstAttemptAcceptance: 1, costPerAccepted: 0.5 },
    ],
  });
  assert.equal(nameTie.ok, true);
  assert.equal(nameTie.result.rule, 'alternate');
  assert.equal(nameTie.result.agent, 'codex');
});

test('under a capability preference, work is shared by capability rank: 50%, 30% and 20%', () => {
  const base = loadPolicy();
  const policy = structuredClone(base);
  policy.prefer = 'capability';
  delete policy.codingFirst;
  delete policy.tierFirst;
  // Three agents ranked by score alone: the strong tier's Helium variant is left out here.
  delete policy.gemini.tiers.strong.variants;
  const scores = { claude: 58.2, codex: 45.4, gemini: 58.6 };
  for (const agent of Object.keys(scores)) policy[agent].tiers.strong.capability = { general: 50, coding: scores[agent] };
  const counts = { claude: 0, codex: 0, gemini: 0 };
  const rows = () => Object.entries(counts).map(([agent, tasks]) => ({ agent, tier: 'strong', type: 'implement', tasks, firstAttemptAcceptance: 0.7, costPerAccepted: 2 }));
  const pick = () => chooseAgent({ type: 'implement', tier: 'strong', policy, byAgentTierType: rows() }).result;
  // The first task goes to the most capable model, and says how the work is shared.
  const first = pick();
  assert.equal(first.rule, 'capability');
  assert.equal(first.agent, 'gemini');
  assert.match(first.why, /gemini strong: its turn among the agents ranked for implement work by benchmark and record: gemini 50% \(score 75: coding benchmark 58\.6, 70% first try over 0; 0 finished\), claude 30%/);
  // Over 100 tasks every agent gets its share.
  for (let i = 0; i < 100; i++) counts[pick().agent] += 1;
  assert.deepEqual(counts, { claude: 30, codex: 20, gemini: 50 });
  // An agent that is behind its share catches up first.
  Object.assign(counts, { claude: 9, codex: 15, gemini: 5 });
  assert.equal(pick().agent, 'gemini');
  // Under a cost preference, or when a candidate has no score, the earlier rules decide.
  assert.notEqual(chooseAgent({ type: 'implement', tier: 'strong', policy: { ...policy, prefer: 'cost' }, byAgentTierType: rows() }).result.rule, 'capability');
  delete policy.codex.tiers.strong.capability;
  assert.notEqual(pick().rule, 'capability');
  // Research is shared on the general score; two candidates share 62% and 38%.
  const research = chooseAgent({ type: 'research', tier: 'frontier', policy: base, byAgentTierType: [] });
  assert.equal(research.result.agent, 'claude');
});

test('pick follows the policy by default, and --prefer cost goes back to the cost rule', async (t) => {
  const f = await fixture(t);
  const byDefault = await f.json(['pick', '--type', 'implement', '--tier', 'strong']);
  assert.equal(byDefault.rule, 'capability');
  assert.equal(byDefault.agent, 'claude');
  // Opus 5.6 and Helium have no Coding Agent Index score, so strong ranks on Intelligence Index v5.1 general scores.
  assert.match(byDefault.why, /over the last 20 tasks among the agents ranked for implement work by benchmark and record \(claude, then gemini, then codex first, by the user's choice\): claude 35% \(0 of last 20; score 75: general benchmark 61, no record yet; 0 finished\), gemini 35% \(0 of last 20; score 62\.7: general benchmark 51, no record yet; 0 finished\), codex 25% .*, gemini\/helium-xhigh 5% /);
  assert.equal((await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong'])).rule, 'alternate');
  const bad = await f.command(['pick', '--prefer', 'speed', '--type', 'implement', '--tier', 'strong'], { code: 2 });
  assert.match(bad.stderr, /--prefer must be "capability" or "cost"/);
});

test('history takes over from the benchmark as an agent finishes judged tasks of a kind', () => {
  const policy = structuredClone(loadPolicy());
  policy.prefer = 'capability';
  delete policy.codingFirst;
  delete policy.tierFirst;
  // Three agents ranked by score alone: the strong tier's Helium variant is left out here.
  delete policy.gemini.tiers.strong.variants;
  const scores = { claude: 58.2, codex: 45.4, gemini: 58.6 };
  for (const agent of Object.keys(scores)) policy[agent].tiers.strong.capability = { general: 50, coding: scores[agent] };
  const row = (agent, tasks, rate) => ({ agent, tier: 'strong', type: 'debug', tasks, accepted: tasks, firstAttemptAcceptance: rate, costPerAccepted: 2 });
  const rank = (rows) => chooseAgent({ type: 'debug', tier: 'strong', policy, byAgentTierType: rows }).result.candidates
    .sort((a, b) => b.sharePct - a.sharePct).map((c) => [c.agent, c.sharePct, c.score]);
  // No history: the benchmark ranks them. The best starts at the typical first-try rate (75%).
  assert.deepEqual(rank([]), [['gemini', 50, 75], ['claude', 30, 74.5], ['codex', 20, 58.1]]);
  // One failed task moves an agent down a place, not to the bottom (history weighs 1 in 6).
  assert.deepEqual(rank([row('gemini', 1, 0)]), [['claude', 50, 62.1], ['gemini', 30, 52.1], ['codex', 20, 48.4]]);
  // A long good record lifts the model with the lowest benchmark to the top, and a long poor one
  // drops the model with the highest: at 5 judged tasks history counts for half, at 20 for 80%.
  const proven = rank([row('codex', 20, 0.95), row('gemini', 20, 0.4), row('claude', 5, 0.8)]);
  assert.deepEqual(proven.map((r) => r[0]), ['codex', 'claude', 'gemini']);
  assert.deepEqual(proven.map((r) => r[2]), [86.8, 74.5, 45.9]);
});

test('codingFirst ranks its agent first for coding at strong and complex, with its share', () => {
  const policy = structuredClone(loadPolicy());
  policy.prefer = 'capability';
  policy.codingFirst = { agent: 'gemini', share: 60 };
  delete policy.tierFirst;
  // Three agents: the strong tier's Helium variant is left out here.
  delete policy.gemini.tiers.strong.variants;
  const scores = { claude: 58.2, codex: 45.4, gemini: 40 };
  for (const agent of Object.keys(scores)) policy[agent].tiers.strong.capability = { general: scores[agent], coding: scores[agent] };
  const counts = { claude: 0, codex: 0, gemini: 0 };
  const rows = (type) => Object.entries(counts).map(([agent, tasks]) => ({ agent, tier: 'strong', type, tasks, firstAttemptAcceptance: 0.7, costPerAccepted: 2 }));
  const pick = (type = 'implement', tier = 'strong') => chooseAgent({ type, tier, policy, byAgentTierType: rows(type) }).result;
  const first = pick();
  assert.equal(first.agent, 'gemini');
  assert.match(first.why, /\(gemini first for coding, by the user's choice\): gemini 60% .*claude 25% .*codex 15% /);
  for (let i = 0; i < 100; i++) counts[pick().agent] += 1;
  assert.deepEqual(counts, { claude: 25, codex: 15, gemini: 60 });
  // Other work, and the lighter tiers, rank by score alone.
  Object.assign(counts, { claude: 0, codex: 0, gemini: 0 });
  assert.equal(pick('research').agent, 'claude');
  assert.doesNotMatch(pick('research').why, /first for coding/);
  assert.doesNotMatch(pick('implement', 'standard').why, /first for coding/);
  // Without the pinned agent among the candidates, the usual shares hold.
  assert.match(chooseAgent({ type: 'implement', tier: 'strong', needs: ['offline'], policy, byAgentTierType: [] }).result.why, /claude 63%|claude 62%/);
});

test('tierFirst shares complex 35 / 35 / 30 (for coding and non-coding) and handles missing candidates; codingFirst list still works when configured', async (t) => {
  const f = await fixture(t);
  const policy = loadPolicy();
  assert.equal(policy.codingFirst, undefined);

  // Default policy at complex: claude 35%, gemini 35%, codex 30%, for coding and non-coding alike.
  const complexOut = (await f.command(['pick', '--type', 'implement', '--tier', 'complex'])).stdout;
  const complex = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal(complex.agent, 'claude');
  assert.equal(complex.model, 'claude-opus-5-6');
  assert.deepEqual(complex.candidates.map((c) => [c.agent, c.sharePct]), [
    ['claude', 35],
    ['gemini', 35],
    ['codex', 30],
  ]);
  assert.match(complex.why, /\(claude, then gemini first, by the user's choice\): claude 35% .*gemini 35% .*codex 30% /);
  const candLines = complexOut.split('\n').filter((line) => line.startsWith('  '));
  assert.match(candLines[0], /claude complex \(claude-opus-5-6 xhigh\).*per accepted, -, benchmark 62.*share 35%/);
  assert.match(candLines[1], /gemini complex \(gemini-4-neon xhigh\).*share 35%/);
  assert.match(candLines[2], /codex complex \(gpt-6\.3-astra high\).*share 30%/);

  // Over 100 complex implement tasks, shares match 35 / 35 / 30.
  const counts = { claude: 0, gemini: 0, codex: 0 };
  const rows = () => Object.entries(counts).map(([agent, tasks]) => ({ agent, tier: 'complex', type: 'implement', tasks, firstAttemptAcceptance: 0.7, costPerAccepted: 2 }));
  for (let i = 0; i < 100; i++) {
    counts[chooseAgent({ type: 'implement', tier: 'complex', policy, byAgentTierType: rows() }).result.agent] += 1;
  }
  assert.deepEqual(counts, { claude: 35, gemini: 35, codex: 30 });

  // Non-coding work at complex holds the same 35 / 35 / 30 shares via tierFirst.
  const research = chooseAgent({ type: 'research', tier: 'complex', policy, byAgentTierType: [] }).result;
  assert.doesNotMatch(research.why, /first for coding/);
  assert.deepEqual(research.candidates.map((c) => [c.agent, c.sharePct]), [
    ['claude', 35],
    ['gemini', 35],
    ['codex', 30],
  ]);

  // Missing one candidate at complex: weights scale to 100%.
  // Without codex: claude and gemini have equal shares.
  const noCodexPolicy = structuredClone(policy);
  delete noCodexPolicy.codex.tiers.complex;
  const noCodex = chooseAgent({ type: 'implement', tier: 'complex', policy: noCodexPolicy, byAgentTierType: [] }).result;
  assert.deepEqual(noCodex.candidates.map((c) => [c.agent, c.sharePct]), [
    ['claude', 50],
    ['gemini', 50],
  ]);

  // Without gemini (--needs offline): claude 35 / (35 + 30) = 54%, codex 30 / 65 = 46%.
  const noGemini = chooseAgent({ type: 'implement', tier: 'complex', needs: ['offline'], policy, byAgentTierType: [] }).result;
  assert.deepEqual(noGemini.candidates.map((c) => [c.agent, c.sharePct]), [
    ['claude', 54],
    ['codex', 46],
  ]);

  // Without claude: gemini 35 / (35 + 30) = 54%, codex 30 / 65 = 46%.
  const noClaudePolicy = structuredClone(policy);
  delete noClaudePolicy.claude.tiers.complex;
  const noClaude = chooseAgent({ type: 'implement', tier: 'complex', policy: noClaudePolicy, byAgentTierType: [] }).result;
  assert.deepEqual(noClaude.candidates.map((c) => [c.agent, c.sharePct]), [
    ['gemini', 54],
    ['codex', 46],
  ]);

  // Multi-entry codingFirst mechanism still works when configured in a custom policy.
  const customCoding = structuredClone(policy);
  delete customCoding.tierFirst;
  customCoding.codingFirst = [
    { agent: 'codex', share: 45, tiers: ['complex'] },
    { agent: 'gemini', share: 40, tiers: ['complex'] },
  ];
  const customRes = chooseAgent({ type: 'implement', tier: 'complex', policy: customCoding, byAgentTierType: [] }).result;
  assert.deepEqual(customRes.candidates.map((c) => [c.agent, c.sharePct]), [['codex', 45], ['gemini', 40], ['claude', 15]]);
  assert.match(customRes.why, /\(codex, then gemini first for coding, by the user's choice\)/);
});

test('tierFirst sets the shares of every tier for every task type (light 40/40/20, standard 40/30/30, strong 35/35/25/5, complex 35/35/30, frontier 50/50)', async (t) => {
  const f = await fixture(t);
  const policy = loadPolicy();

  // At standard, Claude 40%, Codex 30%, Gemini 30% for both coding and non-coding types.
  for (const type of ['implement', 'debug', 'review', 'research', 'write']) {
    const res = await f.json(['pick', '--type', type, '--tier', 'standard']);
    assert.equal(res.rule, 'capability');
    assert.equal(res.agent, 'claude');
    assert.equal(res.model, 'claude-sonnet-5-6');
    assert.equal(res.effort, 'xhigh');
    assert.deepEqual(res.candidates.map((c) => [c.agent, c.sharePct]), [
      ['claude', 40],
      ['codex', 30],
      ['gemini', 30],
    ]);
    assert.match(res.why, /\(claude, then codex first, by the user's choice\): claude 40% \(0 of last 20; score 75: general benchmark 57/);
    assert.doesNotMatch(res.why, /first for coding/);
  }

  // Over 100 standard tasks (coding and research) with the sliding rotation window, shares stay near 40 / 30 / 30.
  for (const type of ['implement', 'research']) {
    const counts = { claude: 0, gemini: 0, codex: 0 };
    const tasks = [];
    const rows = () => Object.entries(counts).map(([agent, n]) => ({ agent, tier: 'standard', type, tasks: n, firstAttemptAcceptance: 0.7, costPerAccepted: 2 }));
    for (let i = 0; i < 100; i++) {
      const agent = chooseAgent({ type, tier: 'standard', policy, byAgentTierType: rows(), tasks }).result.agent;
      counts[agent] += 1;
      tasks.push({ agent, tier: 'standard', type, startedMs: (i + 1) * 1000 });
    }
    assert.ok(counts.claude >= 38 && counts.claude <= 42, `${type}: expected claude near 40, got ${JSON.stringify(counts)}`);
    assert.ok(counts.gemini >= 28 && counts.gemini <= 32, `${type}: expected gemini near 30, got ${JSON.stringify(counts)}`);
    assert.ok(counts.codex >= 28 && counts.codex <= 32, `${type}: expected codex near 30, got ${JSON.stringify(counts)}`);
  }

  // At light: Claude 40%, Codex 40%, Gemini 20%.
  for (const type of ['implement', 'research']) {
    const light = chooseAgent({ type, tier: 'light', policy, byAgentTierType: [] }).result;
    assert.deepEqual(light.candidates.map((c) => [c.agent, c.sharePct]), [['claude', 40], ['codex', 40], ['gemini', 20]]);
    assert.match(light.why, /\(claude, then codex first, by the user's choice\)/);
  }

  // At strong: Claude 35%, Gemini Neon 35%, Codex 25%, Gemini Helium xhigh 5%.
  for (const type of ['implement', 'debug', 'review', 'research', 'write']) {
    const strong = chooseAgent({ type, tier: 'strong', policy, byAgentTierType: [] }).result;
    assert.equal(strong.agent, 'claude');
    assert.equal(strong.model, 'claude-opus-5-6');
    assert.deepEqual(strong.candidates.map((c) => [nameOf(c), c.sharePct]), [['claude', 35], ['gemini', 35], ['codex', 25], ['gemini/helium-xhigh', 5]]);
  }

  // At frontier: Claude Opus 5.6 (max) 50%, Codex Astra (xhigh) 50%.
  for (const type of ['implement', 'research']) {
    const frontier = chooseAgent({ type, tier: 'frontier', policy, byAgentTierType: [] }).result;
    assert.deepEqual(frontier.candidates.map((c) => [nameOf(c), c.sharePct]), [['claude', 50], ['codex', 50]]);
    assert.deepEqual(frontier.excluded, [{ agent: 'gemini', reason: 'no frontier tier in policy' }]);
  }

  // When Gemini is excluded (--needs offline), remaining weights scale to 100% at every tier.
  const lightOffline = chooseAgent({ type: 'implement', tier: 'light', needs: ['offline'], policy, byAgentTierType: [] }).result;
  assert.deepEqual(lightOffline.candidates.map((c) => [c.agent, c.sharePct]), [['claude', 50], ['codex', 50]]);
  const stdOffline = chooseAgent({ type: 'implement', tier: 'standard', needs: ['offline'], policy, byAgentTierType: [] }).result;
  assert.deepEqual(stdOffline.candidates.map((c) => [c.agent, c.sharePct]), [['claude', 57], ['codex', 43]]);
  const strongOffline = chooseAgent({ type: 'research', tier: 'strong', needs: ['offline'], policy, byAgentTierType: [] }).result;
  assert.deepEqual(strongOffline.candidates.map((c) => [c.agent, c.sharePct]), [['claude', 58], ['codex', 42]]);
});

test('pick compares dollars × minutes per accepted task, then uses the existing tie-breaks', () => {
  const policy = structuredClone(loadPolicy());
  delete policy.tierFirst;
  const tier = 'standard', type = 'research';
  for (const agent of ['claude', 'codex']) policy[agent].tiers[tier].capability = { general: 50 };
  const pick = (prefer, minutes, rate = 0.8, tasks = 5) => chooseAgent({
    type, tier, needs: ['offline'], policy: { ...policy, prefer },
    byAgentTierType: [
      { agent: 'claude', tier, type, tasks, firstAttemptAcceptance: 0.8, costPerAccepted: 1, timePerAcceptedMs: minutes * 60000 },
      { agent: 'codex', tier, type, tasks, firstAttemptAcceptance: rate, costPerAccepted: 2, timePerAcceptedMs: 60000 },
    ],
  }).result;
  // Half the cost and three times the time loses. Equal products go to the better first-try rate.
  assert.equal(pick('cost', 3, 0.7).agent, 'codex');
  assert.equal(pick('cost', 2, 0.9).agent, 'codex');
  assert.equal(pick('cost', 2, 0.7).agent, 'claude');
  assert.equal(pick('cost', 3, 0.7, 4).rule, 'alternate');
  // Equal scores and benchmarks use the product, then agent name.
  assert.equal(pick('capability', 3).candidates[0].agent, 'codex');
  assert.equal(pick('capability', 2).candidates[0].agent, 'claude');
  // Below five tasks both times are public (Claude 5.6 omits timePerTask -> null; Codex has 1.2 min).
  // The lower dollar cost still breaks the tie.
  const missing = pick('capability', 3, 0.8, 4);
  const early = missing.candidates[0];
  assert.equal(early.agent, 'claude');
  assert.equal(early.publicTimePerTaskMinutes, null);
  assert.equal(early.timePerAcceptedMs, undefined);
  assert.equal(missing.candidates[1].publicTimePerTaskMinutes, 1.2);
});

test('pick rotates the complex share while a Codex task is still running', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await f.start(run, 'running', { agent: 'codex', flags: ['--tier', 'complex'], config: { hold: true } });
  await f.ready(task);
  try {
    const pick = await f.json(['pick', '--type', 'write', '--tier', 'complex']);
    const codex = pick.candidates.find((c) => c.agent === 'codex');
    assert.equal(codex.finished, 1);
    assert.equal(pick.agent, 'claude');
    assert.equal(codex.publicTimePerTaskMinutes, 5);
  } finally {
    f.release(task);
    await f.finished(run, 'running');
  }
});

function seedTask(run, id, { agent, tier, variant, type, startedAt, accepted = true, policy = loadPolicy() }) {
  const spec = variant ? policy[agent].tiers[tier].variants.find((v) => v.id === variant) : policy[agent].tiers[tier];
  const dir = path.join(run.dir, 'tasks', id);
  const outDir = path.join(dir, 'attempt-1');
  writeJson(path.join(outDir, 'result.json'), {
    status: 'completed',
    model: spec.model,
    effort: spec.effort || null,
    startedAt,
    finishedAt: startedAt,
    finalMessage: '',
  });
  writeJson(path.join(dir, 'task.json'), {
    id,
    agent,
    tier,
    model: spec.model,
    effort: spec.effort || null,
    attempt: 1,
    attemptAgents: { 1: agent },
    attemptTiers: { 1: tier },
    attemptModels: { 1: spec.model },
    attemptEfforts: { 1: spec.effort || null },
    ...(variant ? { variant, attemptVariants: { 1: variant } } : {}),
    startedAt,
    outDir,
    plan: { type },
    ...(accepted ? { acceptedAt: startedAt, acceptedAttempt: 1 } : {}),
  });
}

test('pick rotation counts only the latest window so an uneven 30-day history settles into the current shares', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('catch-up');
  const policy = loadPolicy();
  const baseMs = Date.now() - 10 * 86400000;
  let step = 0;
  const nextTime = () => new Date(baseMs + (++step) * 3600000).toISOString();

  // 30-day history: 14 claude, 3 codex, 36 gemini at complex implement (53 tasks total).
  for (let i = 1; i <= 14; i++) seedTask(run, `hist-claude-${i}`, { agent: 'claude', tier: 'complex', type: 'implement', startedAt: nextTime(), policy });
  for (let i = 1; i <= 3; i++) seedTask(run, `hist-codex-${i}`, { agent: 'codex', tier: 'complex', type: 'implement', startedAt: nextTime(), policy });
  for (let i = 1; i <= 36; i++) seedTask(run, `hist-gemini-${i}`, { agent: 'gemini', tier: 'complex', type: 'implement', startedAt: nextTime(), policy });

  // Over the next 20 picks (each recorded as a new task), shares settle near 35/35/30
  // instead of naming claude 20 times in a row.
  const firstOut = (await f.command(['pick', '--type', 'implement', '--tier', 'complex'])).stdout;
  assert.match(firstOut, /claude complex .*share 35% \(0 of last 20\)/);
  assert.match(firstOut, /gemini complex .*share 35% \(20 of last 20\)/);
  assert.match(firstOut, /codex complex .*share 30% \(0 of last 20\)/);
  assert.match(firstOut, /--why "claude complex: its turn over the last 20 tasks/);

  const counts = { claude: 0, gemini: 0, codex: 0 };
  for (let i = 1; i <= 20; i++) {
    const picked = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
    counts[picked.agent] += 1;
    seedTask(run, `new-${i}`, { agent: picked.agent, tier: 'complex', type: 'implement', startedAt: nextTime(), policy });
  }
  assert.ok(counts.claude >= 6 && counts.claude <= 8, `expected claude near 7 (35% of 20), got ${JSON.stringify(counts)}`);
  assert.ok(counts.gemini >= 6 && counts.gemini <= 8, `expected gemini near 7 (35% of 20), got ${JSON.stringify(counts)}`);
  assert.ok(counts.codex >= 5 && counts.codex <= 7, `expected codex near 6 (30% of 20), got ${JSON.stringify(counts)}`);

  // The ranking score still uses the full 30-day record (not just the 20-task rotation window).
  const after = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal(after.rotationWindow, 20);
  assert.equal(after.candidates.find((c) => c.agent === 'gemini').finished, 36 + counts.gemini);
  assert.equal(after.candidates.find((c) => c.agent === 'gemini').recent, counts.gemini);
});

test('with fewer tasks than rotationWindow, pick matches full-history rotation', () => {
  const policy = loadPolicy();
  const tasks = [
    { agent: 'codex', tier: 'complex', type: 'implement', startedMs: 1000 },
    { agent: 'codex', tier: 'complex', type: 'implement', startedMs: 2000 },
    // Claude and Gemini tie on equal shares; Claude's task is the older one.
    { agent: 'claude', tier: 'complex', type: 'implement', startedMs: 3000 },
    { agent: 'gemini', tier: 'complex', type: 'implement', startedMs: 4000 },
    // Other tier and other type do not affect the window.
    { agent: 'codex', tier: 'strong', type: 'implement', startedMs: 5000 },
    { agent: 'codex', tier: 'complex', type: 'review', startedMs: 6000 },
  ];
  const byAgentTierType = [
    { agent: 'codex', tier: 'complex', type: 'implement', tasks: 2, accepted: 2, firstAttemptAcceptance: 1, costPerAccepted: 2 },
    { agent: 'gemini', tier: 'complex', type: 'implement', tasks: 1, accepted: 1, firstAttemptAcceptance: 1, costPerAccepted: 2 },
    { agent: 'claude', tier: 'complex', type: 'implement', tasks: 1, accepted: 1, firstAttemptAcceptance: 1, costPerAccepted: 2 },
  ];
  const windowed = chooseAgent({ type: 'implement', tier: 'complex', policy, byAgentTierType, tasks }).result;
  const full = chooseAgent({ type: 'implement', tier: 'complex', policy, byAgentTierType }).result;
  assert.equal(windowed.agent, full.agent);
  assert.deepEqual(windowed.candidates.map((c) => [c.agent, c.recent]), [['claude', 1], ['gemini', 1], ['codex', 2]]);
});

test('a share change in policy takes effect within one rotationWindow', () => {
  const policy = structuredClone(loadPolicy());
  delete policy.tierFirst;
  policy.rotationWindow = 20;
  let ts = 1000;
  const tasks = [];
  const totals = { codex: 0, gemini: 0, claude: 0 };
  const record = (agent) => {
    tasks.push({ agent, tier: 'complex', type: 'implement', startedMs: (ts += 1000) });
    totals[agent] += 1;
  };
  const rows = () => Object.entries(totals).map(([agent, count]) => ({
    agent, tier: 'complex', type: 'implement', tasks: count, accepted: count, firstAttemptAcceptance: 0.8, costPerAccepted: 2,
  }));

  // Build 30 tasks under an old policy that gave claude 70%, gemini 20%, codex 10%.
  policy.codingFirst = [
    { agent: 'claude', share: 70, tiers: ['complex'] },
    { agent: 'gemini', share: 20, tiers: ['complex'] },
  ];
  for (let i = 0; i < 30; i++) {
    const picked = chooseAgent({ type: 'implement', tier: 'complex', policy, byAgentTierType: rows(), tasks }).result;
    record(picked.agent);
  }
  assert.ok(totals.claude >= 20, `expected claude to dominate under old share, got ${JSON.stringify(totals)}`);

  // Change policy shares to codex 60%, gemini 25%, claude 15%.
  policy.codingFirst = [
    { agent: 'codex', share: 60, tiers: ['complex'] },
    { agent: 'gemini', share: 25, tiers: ['complex'] },
  ];
  const nextWindow = { codex: 0, gemini: 0, claude: 0 };
  for (let i = 0; i < policy.rotationWindow; i++) {
    const picked = chooseAgent({ type: 'implement', tier: 'complex', policy, byAgentTierType: rows(), tasks }).result;
    nextWindow[picked.agent] += 1;
    record(picked.agent);
  }
  // Within one window of 20 picks, the new 60/25/15 shares (12/5/3) hold.
  assert.ok(nextWindow.codex >= 11 && nextWindow.codex <= 13, `expected codex near 12 (60%), got ${JSON.stringify(nextWindow)}`);
  assert.ok(nextWindow.gemini >= 4 && nextWindow.gemini <= 6, `expected gemini near 5 (25%), got ${JSON.stringify(nextWindow)}`);
  assert.ok(nextWindow.claude >= 2 && nextWindow.claude <= 4, `expected claude near 3 (15%), got ${JSON.stringify(nextWindow)}`);
});

test('retrying an older task does not move it back into the rotation window', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('retry-window');
  const policy = loadPolicy();
  const baseMs = Date.now() - 2 * 86400000;
  const iso = (offsetHours) => new Date(baseMs + offsetHours * 3600000).toISOString();

  // Start one Codex complex implement task, then place its attempt 1 before 20 Gemini tasks.
  const first = await f.start(run, 'codex-old', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run, 'codex-old');
  const firstResultFile = path.join(first.outDir, 'result.json');
  writeJson(firstResultFile, { ...readJson(firstResultFile), startedAt: iso(0), finishedAt: iso(0) });
  const taskFile = f.taskFile(run, 'codex-old');
  writeJson(taskFile, { ...readJson(taskFile), startedAt: iso(0), plan: { type: 'implement' } });

  for (let i = 1; i <= 20; i++) {
    seedTask(run, `gemini-${i}`, { agent: 'gemini', tier: 'complex', type: 'implement', startedAt: iso(i), policy });
  }

  // Before retry: window is 20 gemini, 0 claude, 0 codex -> claude wins (order 0) and codex has 0 recent.
  const before = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal(before.agent, 'claude');
  assert.equal(before.candidates.find((c) => c.agent === 'codex').recent, 0);

  // Resume/retry the old Codex task: start.mjs overwrites task.startedAt with now (after all 20 Gemini tasks).
  await f.start(run, 'codex-old', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run, 'codex-old');

  // After retry: attempt 1's start time still places codex-old outside the latest 20 tasks.
  const after = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal(after.agent, 'claude');
  assert.equal(after.candidates.find((c) => c.agent === 'codex').recent, 0);
  assert.equal(after.candidates.find((c) => c.agent === 'gemini').recent, 20);
});

test('chooseAgent omits window fields and wording when called with aggregate counts alone', () => {
  const policy = loadPolicy();
  const res = chooseAgent({
    type: 'implement',
    tier: 'complex',
    policy,
    byAgentTierType: [
      { agent: 'gemini', tier: 'complex', type: 'implement', tasks: 36, accepted: 36, firstAttemptAcceptance: 0.8, costPerAccepted: 2 },
      { agent: 'codex', tier: 'complex', type: 'implement', tasks: 3, accepted: 3, firstAttemptAcceptance: 0.8, costPerAccepted: 2 },
      { agent: 'claude', tier: 'complex', type: 'implement', tasks: 14, accepted: 14, firstAttemptAcceptance: 0.8, costPerAccepted: 2 },
    ],
  }).result;
  assert.equal(res.agent, 'codex');
  assert.equal(res.rotationWindow, undefined);
  for (const c of res.candidates) assert.equal(c.recent, undefined);
  assert.doesNotMatch(res.why, /over the last \d+ tasks/);
  assert.doesNotMatch(res.why, /\d+ of last \d+/);
  assert.match(res.why, /gemini 35% \(score .*; 36 finished\)/);
});

test('retrying a prepared task whose attempt 1 left no result keeps its attempt-1 start time', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('crash-retry-window');
  const policy = loadPolicy();
  const baseMs = Date.now() - 2 * 86400000;
  const iso = (offsetHours) => new Date(baseMs + offsetHours * 3600000).toISOString();

  // Prepare a Codex worktree before the 20 Gemini tasks (so task.createdAt is older than all 20).
  await f.command(['worktree', run.id, 'codex-prepared']);
  const taskFile = f.taskFile(run, 'codex-prepared');
  writeJson(taskFile, { ...readJson(taskFile), createdAt: iso(0) });

  for (let i = 1; i <= 20; i++) {
    seedTask(run, `gemini-${i}`, { agent: 'gemini', tier: 'complex', type: 'implement', startedAt: iso(i), policy });
  }

  // Start the prepared Codex task after all 20 Gemini tasks, then simulate attempt 1 crashing without result.json.
  const first = await f.start(run, 'codex-prepared', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run, 'codex-prepared');
  fs.unlinkSync(path.join(first.outDir, 'result.json'));
  writeJson(taskFile, { ...readJson(taskFile), plan: { type: 'implement' } });

  // Before retry: codex-prepared is the newest task (1 codex, 19 gemini in window) -> claude wins.
  const before = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal(before.agent, 'claude');
  assert.equal(before.candidates.find((c) => c.agent === 'codex').recent, 1);
  assert.equal(before.candidates.find((c) => c.agent === 'gemini').recent, 19);

  // Retry the crashed Codex task: attempt 1 still has no result.json, but attempt-1/orch-brief.md marks its start.
  await f.start(run, 'codex-prepared', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run, 'codex-prepared');

  // After retry: codex-prepared stays in the window instead of falling back to worktree createdAt.
  const after = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal(after.agent, 'claude');
  assert.equal(after.candidates.find((c) => c.agent === 'codex').recent, 1);
  assert.equal(after.candidates.find((c) => c.agent === 'gemini').recent, 19);
});

function fakeCliEnv(f, name, { claudeExit = 0, codexExit = 0, agyMode = 'env', logFile = null } = {}) {
  const dir = path.join(f.root, `bin-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const sh = ['/bin/sh', '/usr/bin/sh'].find((p) => fs.existsSync(p));
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));
  fs.symlinkSync(sh, path.join(dir, 'sh'));
  if (ps) fs.symlinkSync(ps, path.join(dir, 'ps'));
  const logLine = (agent) => (logFile
    ? `require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ agent: ${JSON.stringify(agent)}, args: process.argv.slice(2) }) + '\\n');`
    : '');
  const writeCli = (cmd, body) => fs.writeFileSync(path.join(dir, cmd), `#!${process.execPath}\n${logLine(cmd)}\n${body}\n`, { mode: 0o755 });
  if (claudeExit !== null) {
    writeCli('claude', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.347-fixture'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: ${claudeExit === 0} })); process.exit(${claudeExit}); }
process.exit(1);`);
  }
  if (codexExit !== null) {
    writeCli('codex', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.177.1'); process.exit(0); }
if (args[0] === 'login') process.exit(${codexExit});
process.exit(1);`);
  }
  if (agyMode !== null) {
    const check = agyMode === 'env' ? 'process.env.AGY_ADC_AUTH ? 0 : 1' : String(agyMode);
    const modelsText = geminiModelIds();
    writeCli('agy', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.5.30-fixture'); process.exit(0); }
if (args.join(' ') === 'login --status') process.exit(${check});
if (args.join(' ') === 'models') {
  if (process.env.AGY_MODELS_FAIL) process.exit(1);
  if (process.env.AGY_MODELS_TEXT !== undefined) { console.log(process.env.AGY_MODELS_TEXT); process.exit(0); }
  console.log(${JSON.stringify(modelsText)});
  process.exit(0);
}
process.exit(1);`);
  }
  return { PATH: dir };
}

test('pick leaves out not-ready agents, re-splits shares, explains why, and exits 2 with agents hint when none is ready', async (t) => {
  const f = await fixture(t);
  const env = fakeCliEnv(f, 'agy-env', { agyMode: 'env' });

  // Without AGY_ADC_AUTH, gemini is logged out: at strong, claude's 35% and codex's 25% scale to 58% / 42%.
  const out = (await f.command(['pick', '--type', 'implement', '--tier', 'strong'], { env })).stdout;
  const res = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env });
  assert.equal(res.agent, 'claude');
  assert.deepEqual(res.candidates.map((c) => [c.agent, c.sharePct]), [['claude', 58], ['codex', 42]]);
  assert.ok(res.excluded.some((e) => e.agent === 'gemini' && /logged out/.test(e.reason)));
  assert.match(out, /^\s+excluded: gemini \(not ready: logged out\)$/m);
  assert.match(res.why, /gemini left out: logged out$/);
  assert.match(out, /--why ".*; gemini left out: logged out"$/m);

  // When no agent is ready, pick exits 2 with the same hint `agents` gives.
  const noneReady = fakeCliEnv(f, 'none-ready', { claudeExit: 1, codexExit: null, agyMode: 1 });
  const fail = await f.command(['pick', '--type', 'implement', '--tier', 'standard'], { code: 2, env: noneReady });
  assert.match(fail.stderr, /no agent is ready/);
  assert.match(fail.stderr, /claude: no \(log in\)/);
  assert.match(fail.stderr, /codex: no \(install codex\)/);
  assert.match(fail.stderr, /gemini: no \(log in\)/);
});

test('a turn skipped because an agent is not ready does not count against its share later', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('skipped-turn');
  const policy = loadPolicy();
  const baseMs = Date.now() - 3600_000;
  seedTask(run, 'c1', { agent: 'claude', tier: 'strong', type: 'implement', startedAt: new Date(baseMs).toISOString(), policy });
  seedTask(run, 'x1', { agent: 'codex', tier: 'strong', type: 'implement', startedAt: new Date(baseMs + 60_000).toISOString(), policy });

  const env = fakeCliEnv(f, 'skip-share', { agyMode: 'env' });
  // Sanity: when gemini is ready, it is gemini's turn (0 of last 20 vs a 35% target).
  assert.equal((await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: { ...env, AGY_ADC_AUTH: '1' } })).agent, 'gemini');

  // When gemini is logged out, pick gives the turn to claude (1 recent task vs a 58% share; codex has 1 vs 42%).
  const skipped = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env });
  assert.equal(skipped.agent, 'claude');
  // Nothing was recorded for gemini.
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')).sort(), ['c1', 'x1']);

  // Record the task claude ran, then gemini logs back in: gemini still gets its turn at 0 recent tasks.
  seedTask(run, 'c2', { agent: 'claude', tier: 'strong', type: 'implement', startedAt: new Date(baseMs + 120_000).toISOString(), policy });
  const after = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: { ...env, AGY_ADC_AUTH: '1' } });
  assert.equal(after.agent, 'gemini');
  assert.equal(after.candidates.find((c) => c.agent === 'gemini').recent, 0);
  assert.equal(after.candidates.find((c) => c.agent === 'gemini').finished, 0);
});

test('pick reuses the fresh readiness cache without running agent CLIs and refreshes on agents or env change', async (t) => {
  const f = await fixture(t);
  const calls = path.join(f.root, 'cli-calls.jsonl');
  const readCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const env = fakeCliEnv(f, 'cached', { agyMode: 'env', logFile: calls });

  // Cold pick probes each candidate CLI once for login status.
  await f.json(['pick', '--type', 'implement', '--tier', 'standard'], { env });
  assert.deepEqual(readCalls().map((c) => c.agent).sort(), ['agy', 'claude', 'codex']);

  // Second pick with fresh cache runs zero agent CLIs.
  fs.writeFileSync(calls, '');
  await f.json(['pick', '--type', 'implement', '--tier', 'standard'], { env });
  assert.deepEqual(readCalls(), []);

  // `agents` probes again and refreshes the cache; subsequent `pick` runs zero agent CLIs.
  await f.json(['agents'], { env });
  assert.ok(readCalls().length > 0);
  fs.writeFileSync(calls, '');
  await f.json(['pick', '--type', 'implement', '--tier', 'standard'], { env });
  assert.deepEqual(readCalls(), []);

  // Changing AGY_ADC_AUTH misses only gemini's cache and includes gemini again without re-probing claude or codex.
  const loggedIn = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: { ...env, AGY_ADC_AUTH: '1' } });
  assert.equal(loggedIn.agent, 'claude');
  assert.deepEqual(loggedIn.excluded, []);
  assert.ok(loggedIn.candidates.some((c) => c.agent === 'gemini'));
  assert.deepEqual(readCalls().map((c) => [c.agent, c.args]), [['agy', ['login', '--status']], ['agy', ['models']]]);

  // A subsequent pick reuses the cached gemini readiness without running agy again.
  fs.writeFileSync(calls, '');
  await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: { ...env, AGY_ADC_AUTH: '1' } });
  assert.deepEqual(readCalls(), []);
});

test('pick excludes gemini with models-unavailable reason when agy models fails or lacks a policy model, and caches it', async (t) => {
  const f = await fixture(t);
  const calls = path.join(f.root, 'models-fail-calls.jsonl');
  const readCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const env = fakeCliEnv(f, 'models-fail', { agyMode: 0, logFile: calls });

  // When `agy models` fails while signed in, pick leaves gemini out with the models-unavailable reason.
  const failEnv = { ...env, AGY_MODELS_FAIL: '1' };
  const res = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: failEnv });
  assert.notEqual(res.agent, 'gemini');
  assert.ok(res.excluded.some((e) => e.agent === 'gemini' && e.reason === 'not ready: models unavailable'));
  assert.match(res.why, /gemini left out: models unavailable$/);

  // The failed models state is reused from the existing readiness cache on the next pick.
  fs.writeFileSync(calls, '');
  await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: failEnv });
  assert.deepEqual(readCalls(), []);

  // When no other agent is ready and agy models fails, pick exits 2 with the ADC/agy login hint.
  const onlyAgyFail = { ...fakeCliEnv(f, 'only-agy-fail', { claudeExit: 1, codexExit: null, agyMode: 0 }), AGY_MODELS_FAIL: '1' };
  const fail = await f.command(['pick', '--type', 'implement', '--tier', 'standard'], { code: 2, env: onlyAgyFail });
  assert.match(fail.stderr, /gemini: no \(.*gcloud auth application-default set-quota-project <project>.*agy login.*\)/);
});

test('pick counts an agent authenticated only through agent-env.json as ready', async (t) => {
  const f = await fixture(t);
  const env = fakeCliEnv(f, 'agent-env-pick', { agyMode: 'env' });
  const xdgConfig = path.join(f.root, 'agent-env-cfg');
  fs.mkdirSync(path.join(xdgConfig, 'agent-orchestrator'), { recursive: true });
  fs.writeFileSync(path.join(xdgConfig, 'agent-orchestrator', 'agent-env.json'), JSON.stringify({ AGY_ADC_AUTH: '1' }));

  // Without agent-env.json, gemini is logged out in this shell.
  const withoutEnv = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env });
  assert.equal(withoutEnv.agent, 'claude');
  assert.ok(withoutEnv.excluded.some((e) => e.agent === 'gemini' && /logged out/.test(e.reason)));

  // With AGY_ADC_AUTH in agent-env.json, pick probes with the relay's effective environment and includes gemini.
  const withEnv = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env: { ...env, XDG_CONFIG_HOME: xdgConfig } });
  assert.deepEqual(withEnv.excluded, []);
  assert.deepEqual(withEnv.candidates.map((c) => [nameOf(c), c.sharePct]), [['claude', 35], ['gemini', 35], ['codex', 25], ['gemini/helium-xhigh', 5]]);
});

test('CLAUDE_CODE_OAUTH_TOKEN is part of the readiness cache fingerprint', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'bin-oauth');
  fs.mkdirSync(dir, { recursive: true });
  for (const tool of ['sh', 'ps']) {
    const found = ['/bin', '/usr/bin'].map((d) => path.join(d, tool)).find((p) => fs.existsSync(p));
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  const writeCli = (cmd, body) => fs.writeFileSync(path.join(dir, cmd), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  writeCli('claude', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.347-fixture'); process.exit(0); }
const ok = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: ok })); process.exit(ok ? 0 : 1); }
process.exit(1);`);
  writeCli('codex', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.177.1'); process.exit(0); }
if (args[0] === 'login') process.exit(1);
process.exit(1);`);
  writeCli('agy', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.5.30-fixture'); process.exit(0); }
if (args.join(' ') === 'login --status') process.exit(0);
if (args.join(' ') === 'models') {
  console.log(${JSON.stringify(geminiModelIds())});
  process.exit(0);
}
process.exit(1);`);

  const baseEnv = { PATH: dir };
  const authed = await f.json(['pick', '--type', 'implement', '--tier', 'frontier'], { env: { ...baseEnv, CLAUDE_CODE_OAUTH_TOKEN: 'tok-1' } });
  assert.equal(authed.agent, 'claude');

  // Removing CLAUDE_CODE_OAUTH_TOKEN must miss the cached positive entry for claude.
  const noTokenPick = await f.command(['pick', '--type', 'implement', '--tier', 'frontier'], { code: 2, env: baseEnv });
  assert.match(noTokenPick.stderr, /no agent is ready.*claude: no \(log in\)/);
});

test('slower older readiness probe never replaces a newer entry in the per-agent cache', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'bin-race');
  fs.mkdirSync(dir, { recursive: true });
  for (const tool of ['sh', 'ps']) {
    const found = ['/bin', '/usr/bin'].map((d) => path.join(d, tool)).find((p) => fs.existsSync(p));
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  const agyState = path.join(f.root, 'agy-auth.txt');
  const agyStarted = path.join(f.root, 'agy-started');
  const agyRelease = path.join(f.root, 'agy-release');
  fs.writeFileSync(agyState, 'ok');
  const writeCli = (cmd, body) => fs.writeFileSync(path.join(dir, cmd), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  writeCli('claude', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.347-fixture'); process.exit(0); }
if (args[0] === 'auth') { console.log('{"loggedIn":true}'); process.exit(0); }
process.exit(1);`);
  writeCli('codex', `const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.177.1'); process.exit(0); }
if (args[0] === 'login') process.exit(0);
process.exit(1);`);
  writeCli('agy', `const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.5.30-fixture'); process.exit(0); }
if (args.join(' ') === 'login --status') {
  const code = fs.readFileSync(${JSON.stringify(agyState)}, 'utf8').trim() === 'ok' ? 0 : 1;
  if (!process.env.SKIP_AGY_HOLD) {
    fs.writeFileSync(${JSON.stringify(agyStarted)}, '');
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(${JSON.stringify(agyRelease)})) Atomics.wait(pause, 0, 0, 10);
  }
  process.exit(code);
}
if (args.join(' ') === 'models') {
  console.log(${JSON.stringify(geminiModelIds())});
  process.exit(0);
}
process.exit(1);`);

  const env = { PATH: dir };
  // 1) Start a cold pick that sees agy logged in (exit 0) and pauses before returning/writing.
  const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
  const slowPick = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'pick', '--type', 'implement', '--tier', 'standard', '--json'], {
      cwd: f.repo, env: { ...f.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (s) => { out += s; });
    child.stderr.on('data', (s) => { err += s; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
  await eventually(() => fs.existsSync(agyStarted), 'slow pick did not reach agy probe');

  // 2) While slowPick is still running, refresh agents with gemini logged out (writes newer logged-out entry).
  fs.writeFileSync(agyState, 'logged-out');
  const agents = await f.json(['agents'], { env: { ...env, SKIP_AGY_HOLD: '1' } });
  assert.equal(agents.agents.find((a) => a.key === 'gemini').auth, 'logged-out');

  // 3) Release slowPick (whose older probe returns ok); it must not overwrite the newer logged-out entry.
  fs.writeFileSync(agyRelease, '');
  assert.equal((await slowPick).code, 0);

  const afterPick = await f.json(['pick', '--type', 'implement', '--tier', 'strong'], { env });
  assert.equal(afterPick.agent, 'claude');
  assert.ok(afterPick.excluded.some((e) => e.agent === 'gemini' && /logged out/.test(e.reason)));
});

test('changing Gemini policy models misses the cached readiness entry instead of reusing stale Hydrogen readiness', async (t) => {
  const f = await fixture(t);
  const copy = path.join(f.root, 'skill-migration');
  fs.cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), path.join(copy, 'scripts'), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL('../prices.json', import.meta.url)), path.join(copy, 'prices.json'));
  const currentPolicy = loadPolicy();
  const hydrogenPolicy = structuredClone(currentPolicy);
  hydrogenPolicy.gemini.tiers.light = { ...hydrogenPolicy.gemini.tiers.light, model: 'gemini-4-hydrogen', effort: 'low' };
  hydrogenPolicy.gemini.tiers.standard = { ...hydrogenPolicy.gemini.tiers.standard, model: 'gemini-4-hydrogen', effort: 'high' };
  delete hydrogenPolicy.retired['gemini-4-hydrogen'];
  const policyFile = path.join(copy, 'policy.json');
  writeJson(policyFile, hydrogenPolicy);

  // Fake agy CLI lists only Hydrogen and Neon (not Helium).
  const env = {
    ...fakeCliEnv(f, 'hydrogen-only', { agyMode: 0 }),
    AGY_MODELS_TEXT: [
      'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    ].join('\n'),
  };
  const runPick = (tier = 'standard') => {
    const out = spawnSync(process.execPath, [path.join(copy, 'scripts', 'orch.mjs'), 'pick', '--type', 'implement', '--tier', tier, '--json'], {
      cwd: f.repo, env: { ...f.env, ...env }, encoding: 'utf8',
    });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };

  // 1. Under the Hydrogen policy, Gemini is ready and cached as ok.
  const before = runPick();
  assert.deepEqual(before.excluded, []);
  assert.equal(before.candidates.find((c) => c.agent === 'gemini')?.model, 'gemini-4-hydrogen');

  // 2. Immediately switch policy.json to Helium (within the 5-minute readiness TTL):
  // cache fingerprint changes with Gemini's required model/effort ids, so stale readiness is not reused.
  // The CLI lists Neon but no Helium id, so only the tiers and variants that run Helium are left out.
  writeJson(policyFile, currentPolicy);
  const after = runPick();
  assert.notEqual(after.agent, 'gemini');
  assert.ok(after.excluded.some((e) => e.agent === 'gemini' && e.reason === 'not ready: agy does not list gemini-helium-high'));
  assert.match(after.why, /gemini left out: agy does not list gemini-helium-high$/);
  const strong = runPick('strong');
  assert.equal(strong.agent, 'claude');
  assert.equal(strong.candidates.find((c) => c.agent === 'gemini')?.model, 'gemini-4-neon');
  assert.deepEqual(strong.candidates.map((c) => [nameOf(c), c.sharePct]), [['claude', 37], ['gemini', 37], ['codex', 26]]);
  assert.ok(strong.excluded.some((e) => e.agent === 'gemini/helium-xhigh' && e.reason === 'not ready: agy does not list gemini-helium-xhigh'));
});

test('capped-effort launches rotate pick shares while staying out of the tier benchmark record', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('capped-rotation');
  const env = { AGENT_ORCH_MAX_EFFORT: 'medium' };
  const picked = [];
  for (let i = 1; i <= 10; i++) {
    const res = await f.json(['pick', '--type', 'implement', '--tier', 'frontier'], { env });
    assert.deepEqual(res.candidates.map((c) => [nameOf(c), c.sharePct]), [['claude', 50], ['codex', 50]]);
    // Lowered-effort attempts must never enter the tier's benchmark record.
    for (const c of res.candidates) {
      assert.equal(c.finished, 0, `${c.agent} benchmark finished must stay 0 under lowered effort`);
      assert.equal(c.firstTryPct, null);
    }
    picked.push(res.agent);
    const task = await f.start(run, `t-${i}`, { agent: res.agent, flags: ['--tier', 'frontier'], env });
    assert.equal(task.effort, 'medium');
    await f.finished(run, `t-${i}`);
    const file = f.taskFile(run, `t-${i}`);
    writeJson(file, { ...readJson(file), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
  }
  // Equal shares: the two take turns.
  assert.deepEqual(picked, Array.from({ length: 10 }, (_, i) => (i % 2 ? 'codex' : 'claude')));
});

test('candidates with equal shares alternate past the rotation window and across task types', () => {
  const policy = loadPolicy();
  const turns = (tier, types, n) => {
    const tasks = [];
    for (let i = 0; i < n; i++) {
      const type = types[i % types.length];
      const { agent, variant } = chooseAgent({ type, tier, policy, tasks }).result;
      tasks.push({ agent, ...(variant ? { variant } : {}), tier, type, startedMs: (i + 1) * 1000 });
    }
    return tasks.map(nameOf);
  };
  const count = (names, name) => names.filter((n) => n === name).length;
  // Strict turns at frontier, well past the 20-task window.
  assert.deepEqual(turns('frontier', ['implement'], 100), Array.from({ length: 100 }, (_, i) => (i % 2 ? 'codex' : 'claude')));
  // The first task of each new type does not always go to the first candidate.
  assert.deepEqual(turns('frontier', ['implement', 'debug', 'review', 'research'], 4), ['claude', 'codex', 'claude', 'codex']);
  // Every pair with an equal share gets the same number of turns.
  for (const [tier, a, b] of [['light', 'claude', 'codex'], ['standard', 'codex', 'gemini'], ['strong', 'claude', 'gemini'], ['complex', 'claude', 'gemini']]) {
    const names = turns(tier, ['implement'], 200);
    assert.ok(Math.abs(count(names, a) - count(names, b)) <= 1, `${tier}: ${a} ${count(names, a)}, ${b} ${count(names, b)}`);
  }
});

test('displayed pick shares always sum to 100 across missing-candidate subsets at every tier', () => {
  const policy = loadPolicy();
  const subsets = [
    {},
    { readiness: { claude: { ok: false, reason: 'logged out' } } },
    { readiness: { codex: { ok: false, reason: 'logged out' } } },
    { readiness: { gemini: { ok: false, reason: 'logged out' } } },
    { readiness: { gemini: { ok: true, missingModels: ['gemini-4-neon-medium'] } } },
    { readiness: { gemini: { ok: true, missingModels: ['gemini-helium-xhigh'] } } },
    { maxEffort: 'medium' },
    { needs: ['offline'] },
  ];
  for (const tier of ['light', 'standard', 'strong', 'complex', 'frontier']) {
    for (const extra of subsets) {
      const out = chooseAgent({ type: 'implement', tier, policy, byAgentTierType: [], ...extra });
      if (!out.ok || out.result.candidates.length < 2) continue;
      const sum = out.result.candidates.reduce((n, c) => n + c.sharePct, 0);
      assert.equal(sum, 100, `${tier} ${JSON.stringify(extra)} summed to ${sum}: ${JSON.stringify(out.result.candidates.map((c) => [nameOf(c), c.sharePct]))}`);
    }
  }
});
