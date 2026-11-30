import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chooseAgent } from '../scripts/lib/commands/pick.mjs';
import { loadPolicy } from '../scripts/lib/policy.mjs';
import { fixture, jsonl, readJson, writeJson } from './helpers.mjs';

async function finishedTask(f, run, id, { agent, tier, type, accepted = true, attempts = 1, tokensIn = 1000 } = {}) {
  const started = await f.start(run, id, { agent, flags: ['--tier', tier] });
  await f.finished(run, id);
  for (let n = 2; n <= attempts; n++) {
    await f.start(run, id, { agent, flags: ['--tier', tier] });
    await f.finished(run, id);
  }
  const file = f.taskFile(run, id);
  const record = readJson(file);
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

  // light: all three; lowest default budget is codex ($0.25 vs claude $1, gemini $1).
  const light = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'light']);
  assert.deepEqual(light.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
  assert.deepEqual(light.excluded, []);
  assert.equal(light.agent, 'codex');
  assert.equal(light.rule, 'alternate');

  // standard: all three; lowest default budget is codex ($1 vs gemini $3, claude $10).
  const standard = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'standard']);
  assert.deepEqual(standard.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
  assert.equal(standard.agent, 'codex');

  // strong: all three (Claude strong runs Opus at high effort); coding type prefers gemini over the
  // others despite its higher budget ($6 vs codex $3).
  for (const type of ['implement', 'debug', 'review']) {
    const strong = await f.json(['pick', '--prefer', 'cost', '--type', type, '--tier', 'strong']);
    assert.deepEqual(strong.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
    assert.deepEqual(strong.excluded.map((e) => e.agent), []);
    assert.equal(strong.agent, 'gemini');
    assert.match(strong.why, new RegExp(`Gemini's first coding tasks of this kind \\(0 of 5 finished ${type} tasks\\)`));
  }

  // strong + non-coding type: budget tie-break picks codex ($3 < $6).
  const researchStrong = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'strong']);
  assert.equal(researchStrong.agent, 'codex');

  // complex: all three; coding type prefers gemini.
  const complex = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'complex']);
  assert.deepEqual(complex.candidates.map((c) => c.agent), ['claude', 'codex', 'gemini']);
  assert.equal(complex.agent, 'gemini');

  // frontier: claude only.
  const frontier = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'frontier']);
  assert.deepEqual(frontier.candidates.map((c) => c.agent), ['claude']);
  assert.deepEqual(frontier.excluded.map((e) => e.agent), ['codex', 'gemini']);
  assert.equal(frontier.agent, 'claude');
  assert.equal(frontier.model, 'claude-fable-5-2');
  assert.equal(frontier.effort, 'high');
});

test('pick --needs filters abilities, supports repetition, and exits 2 when none remain', async (t) => {
  const f = await fixture(t);

  const web = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'strong', '--needs', 'web']);
  assert.equal(web.agent, 'codex');
  assert.deepEqual(web.candidates.map((c) => c.agent), ['codex']);
  assert.ok(web.excluded.some((e) => e.agent === 'gemini' && /web/.test(e.reason)));

  const offline = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'complex', '--needs', 'offline']);
  assert.deepEqual(offline.candidates.map((c) => c.agent), ['claude', 'codex']);
  assert.ok(offline.excluded.some((e) => e.agent === 'gemini' && /offline/.test(e.reason)));
  // Without gemini, lowest default budget at complex is codex ($15 vs claude $50).
  assert.equal(offline.agent, 'codex');

  // Repeated --needs that still leave a candidate.
  const webOffline = await f.json(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'complex', '--needs', 'web', '--needs', 'offline']);
  assert.equal(webOffline.agent, 'codex');
  assert.deepEqual(webOffline.candidates.map((c) => c.agent), ['codex']);

  // Frontier + --needs web leaves no candidate -> exit 2.
  const frontierWeb = await f.command(['pick', '--prefer', 'cost', '--type', 'research', '--tier', 'frontier', '--needs', 'web'], { code: 2 });
  assert.match(frontierWeb.stderr, /no candidate left/);

  // Unknown --needs -> exit 2.
  const unknownNeed = await f.command(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'standard', '--needs', 'magic'], { code: 2 });
  assert.match(unknownNeed.stderr, /unknown --needs "magic"/);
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

  // After 1 gemini strong implement task, codex has 0 -> alternation picks codex.
  await finishedTask(f, run, 'g1', { agent: 'gemini', tier: 'strong', type: 'implement', accepted: true, attempts: 1, tokensIn: 100_000 });
  const alt = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong']);
  assert.equal(alt.rule, 'alternate');
  assert.equal(alt.agent, 'codex');
  assert.equal(alt.candidates.find((c) => c.agent === 'gemini').finished, 1);
  assert.equal(alt.candidates.find((c) => c.agent === 'codex').finished, 0);

  // Fill both gemini and codex to 5 finished tasks:
  // gemini: 4/5 first-try (80%), higher tokens; codex: 5/5 first-try (100%), lower tokens.
  for (let i = 2; i <= 5; i++) {
    await finishedTask(f, run, `g${i}`, { agent: 'gemini', tier: 'strong', type: 'implement', accepted: true, attempts: i === 2 ? 2 : 1, tokensIn: 100_000 });
  }
  for (let i = 1; i <= 5; i++) {
    await finishedTask(f, run, `c${i}`, { agent: 'codex', tier: 'strong', type: 'implement', accepted: true, attempts: 1, tokensIn: 50_000 });
  }
  // claude strong (Opus at high effort) is a candidate too: 3/5 first-try (60%).
  for (let i = 1; i <= 5; i++) {
    await finishedTask(f, run, `o${i}`, { agent: 'claude', tier: 'strong', type: 'implement', accepted: true, attempts: i <= 2 ? 2 : 1, tokensIn: 80_000 });
  }

  const rec = await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong']);
  assert.equal(rec.rule, 'records');
  assert.equal(rec.agent, 'codex');
  assert.equal(rec.tier, 'strong');
  assert.equal(rec.model, 'gpt-6.2-sol');
  assert.equal(rec.effort, 'medium');
  assert.equal(typeof rec.why, 'string');
  assert.match(rec.why, /100% first try/);
  for (const c of rec.candidates) {
    assert.deepEqual(Object.keys(c).sort(), ['agent', 'capability', 'costPerAccepted', 'finished', 'firstTryPct', 'model', 'tier']);
    assert.equal(c.finished, 5);
    assert.equal(typeof c.costPerAccepted, 'number');
  }

  // Human output shows chosen tierText, one line per candidate, and ready --why line.
  const human = (await f.command(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong'])).stdout;
  assert.match(human, /pick: codex strong \(gpt-6\.2-sol\)/);
  assert.match(human, /codex strong \(gpt-6\.2-sol\)\s+5 finished, 100% first try/);
  assert.match(human, /gemini strong \(gemini-4-neon\)\s+5 finished, 80% first try/);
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

  // Tie-break on equal finished count and equal budget: alphabetical name (claude vs gemini at light, both $1).
  const nameTie = chooseAgent({
    type: 'implement',
    tier: 'light',
    policy,
    byAgentTierType: [
      { agent: 'codex', tier: 'light', type: 'implement', tasks: 2, firstAttemptAcceptance: 1, costPerAccepted: 0.2 },
    ],
  });
  assert.equal(nameTie.ok, true);
  assert.equal(nameTie.result.rule, 'alternate');
  assert.equal(nameTie.result.agent, 'claude');
});

test('chooseAgent prefers the most capable model when the policy says so, and falls back when scores are missing or tied', () => {
  const base = loadPolicy();
  const withScores = (scores, prefer = 'capability') => {
    const policy = structuredClone(base);
    policy.prefer = prefer;
    for (const agent of ['claude', 'codex', 'gemini']) {
      delete policy[agent].tiers.strong.capability;
      if (scores[agent] !== undefined) policy[agent].tiers.strong.capability = scores[agent];
    }
    return policy;
  };
  // Codex is cheapest and has the best record, yet the most capable model wins.
  const rows = [
    { agent: 'claude', tier: 'strong', type: 'implement', tasks: 9, firstAttemptAcceptance: 0.78, costPerAccepted: 4.52 },
    { agent: 'codex', tier: 'strong', type: 'implement', tasks: 15, firstAttemptAcceptance: 0.9, costPerAccepted: 1.74 },
    { agent: 'gemini', tier: 'strong', type: 'implement', tasks: 5, firstAttemptAcceptance: 0.4, costPerAccepted: 2.22 },
  ];
  const pick = (policy) => chooseAgent({ type: 'implement', tier: 'strong', policy, byAgentTierType: rows }).result;
  const best = pick(withScores({ claude: 59, codex: 57, gemini: 60 }));
  assert.equal(best.rule, 'capability');
  assert.equal(best.agent, 'gemini');
  assert.match(best.why, /gemini strong: most capable model for coding work \(coding score 60 vs claude 59, codex 57\); the policy prefers capability over cost/);
  assert.equal(best.candidates.find((c) => c.agent === 'gemini').capability, 60);
  // The same scores under a cost preference: the records rule decides.
  assert.equal(pick(withScores({ claude: 59, codex: 57, gemini: 60 }, 'cost')).agent, 'codex');
  // A candidate without a score: the records rule decides.
  const missing = pick(withScores({ claude: 59, gemini: 60 }));
  assert.equal(missing.rule, 'records');
  assert.equal(missing.agent, 'codex');
  // A tie at the top: competence on this kind of task decides among the tied models only
  // (Claude 78% first try against Gemini 40%), although Gemini costs less.
  const tied = pick(withScores({ claude: 60, codex: 57, gemini: 60 }));
  assert.equal(tied.rule, 'records');
  assert.equal(tied.agent, 'claude');
  // A coding score ranks coding work; the general score ranks the rest.
  const split = withScores({ claude: { general: 62, coding: 50 }, codex: { general: 57, coding: 51 }, gemini: { general: 60, coding: 58 } });
  assert.equal(pick(split).agent, 'gemini');
  assert.equal(chooseAgent({ type: 'research', tier: 'strong', policy: split, byAgentTierType: [] }).result.agent, 'claude');
});

test('pick follows the policy: capability before cost by default, and --prefer cost goes back to the cost rule', async (t) => {
  const f = await fixture(t);
  // No records at all: the most capable model for coding at strong wins outright.
  const byDefault = await f.json(['pick', '--type', 'implement', '--tier', 'strong']);
  assert.equal(byDefault.rule, 'capability');
  assert.equal(byDefault.agent, 'gemini');
  assert.match(byDefault.why, /most capable model for coding work \(coding score 58\.6 vs claude 58\.2, codex 45\.4\)/);
  // Research is ranked on the general score.
  assert.equal((await f.json(['pick', '--type', 'research', '--tier', 'strong'])).agent, 'gemini');
  assert.equal((await f.json(['pick', '--type', 'research', '--tier', 'standard'])).agent, 'claude');
  // The cost preference restores turn-taking while records are thin.
  assert.equal((await f.json(['pick', '--prefer', 'cost', '--type', 'implement', '--tier', 'strong'])).rule, 'alternate');
  const bad = await f.command(['pick', '--prefer', 'speed', '--type', 'implement', '--tier', 'strong'], { code: 2 });
  assert.match(bad.stderr, /--prefer must be "capability" or "cost"/);
});
