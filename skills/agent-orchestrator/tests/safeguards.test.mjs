// Work that Claude's safeguards flag: `--area` on pick, start and a plan, the suggestions that leave
// Claude out for such a task, and the one line about a safeguard's record in a finished session. The
// CLI runs against temporary folders and the fake relay; no prompt here reaches a real model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { escalationFor, failureHint } from '../scripts/lib/escalation.mjs';
import { handOverText } from '../scripts/lib/util.mjs';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';

const AREAS = ['security-research', 'biology-research', 'cryptography-research', 'llm-pretraining'];
const TIERS = ['light', 'standard', 'strong', 'complex', 'frontier'];
const NAMES_FOUR = /security-research, biology-research, cryptography-research, llm-pretraining/;
const block = (unresolved = []) => `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved })}\n\`\`\`\n`;
const verdict = (word, unresolved) => `Reviewed.\n\nVERDICT: ${word}\n\n${block(unresolved)}`;
// Controls for a reviewer's fake relay, quoted before the author's brief (review.test.mjs).
const controls = (config) => `<!-- fake-relay ${JSON.stringify(config).replaceAll('-->', '--\\u003e')} -->`;

// The records Claude Code writes, and what the CLI says about them.
const FALLBACK = { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', scope: 'session', original_model: 'claude-opus-5-6', fallback_model: 'claude-opus-4-8', api_refusal_category: 'cyber' };
const NO_FALLBACK = { type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'claude-opus-5-6', api_refusal_category: 'cyber' };
const without = (record, ...keys) => Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)));
const REFUSED = { type: 'assistant', message: { id: 'refused', model: 'claude-opus-5-6', stop_reason: 'refusal', content: [] } };
const DECLINED = 'Claude declined the request';
const REDO_ANY = `; work in one of the areas ${AREAS.join(', ')} can be redone on another agent with --area <area>`;

// Log the named fake CLIs out, before the first command that checks them.
function logOut(f, ...bins) {
  for (const bin of bins) {
    fs.writeFileSync(path.join(f.root, 'probe-bin', bin), '#!/bin/sh\ncase "$1" in --version) echo "0.0.0-fixture" ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  }
}
// A finished author task whose checkout holds a change to review.
async function author(f, run, agent, { area = 'security-research', config = {} } = {}) {
  await f.start(run, 'work', { agent, config, flags: ['--tier', 'standard', ...(area ? ['--area', area] : [])] });
  await f.finished(run, 'work');
  fs.writeFileSync(path.join(f.repo, 'note.txt'), 'one line\n');
}

test('pick with an area leaves out every Claude tier and shares the rest at 100%', async (t) => {
  const f = await fixture(t);
  for (const area of AREAS) {
    for (const tier of TIERS) {
      const picked = await f.json(['pick', '--type', 'implement', '--tier', tier, '--area', area]);
      const at = `${area} at ${tier}`;
      assert.equal(picked.area, area, at);
      assert.ok(!picked.candidates.some((c) => c.agent === 'claude'), at);
      assert.deepEqual(picked.excluded.filter((e) => e.agent === 'claude'), [{ agent: 'claude', reason: `its safeguards move ${area} work to an older Claude model` }], at);
      if (tier === 'frontier') assert.deepEqual(picked.candidates.map((c) => c.model), ['gpt-6.3-astra'], at);
      else assert.equal(picked.candidates.reduce((sum, c) => sum + c.sharePct, 0), 100, at);
    }
  }
  const text = (await f.command(['pick', '--type', 'research', '--tier', 'frontier', '--area', 'security-research'])).stdout;
  assert.match(text, /^pick: codex frontier/m);
  assert.match(text, /^--area security-research --why "codex frontier: only candidate \(only other agent with frontier tier\); claude left out: /m);
  // The pinned shares keep their proportions: Codex 40 and Gemini 20 without Claude's 40.
  const light = await f.json(['pick', '--type', 'implement', '--tier', 'light', '--area', 'biology-research']);
  assert.deepEqual(light.candidates.map((c) => [c.agent, c.sharePct]), [['codex', 67], ['gemini', 33]]);
});

test('an unknown area is refused by pick, start and plan with the four choices', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const bad = [
    await f.command(['pick', '--type', 'implement', '--tier', 'complex', '--area', 'security'], { code: 2 }),
    await f.command(['start', run.id, 'work', '--agent', 'codex', '--tier', 'standard', '--why', 'x', '--brief', f.brief('work'), '--area', 'security'], { code: 2 }),
  ];
  for (const { stderr } of bad) {
    assert.match(stderr, /unknown --area "security"/);
    assert.match(stderr, NAMES_FOUR);
  }
  const file = path.join(f.root, 'plan.json');
  writeJson(file, { goal: 'x', tasks: [{ id: 'work', goal: 'x', agent: 'codex', tier: 'standard', why: 'x', brief: f.brief('work'), readOnly: true, area: 'security' }] });
  const plan = await f.command(['plan', run.id, file], { code: 1 });
  assert.match(plan.stderr, /unknown area "security"/);
  assert.match(plan.stderr, NAMES_FOUR);
  assert.equal(fs.existsSync(f.taskFile(run, 'work')), false);
  const coordinator = await f.command(['start', run.id, 'boss', '--coordinator', '--why', 'x', '--brief', f.brief('boss'), '--area', 'security-research'], { code: 2 });
  assert.match(coordinator.stderr, /a coordinator takes no --area/);
  const command = await f.command(['start', run.id, 'cmd', '--agent', 'command', '--why', 'x', '--area', 'security-research', '--', 'true'], { code: 2 });
  assert.match(command.stderr, /drop --area/);
});

test('start on Claude with an area warns once, names the older model and goes ahead', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const cases = [
    ['a', 'complex', 'security-research', 'claude-opus-5-6 to Claude Opus 4.8'],
    ['b', 'standard', 'biology-research', 'claude-sonnet-5-6 to Claude Sonnet 5.5'],
    ['c', 'frontier', 'cryptography-research', 'claude-opus-5-6 to Claude Opus 5.5'],
    ['d', 'light', 'llm-pretraining', 'claude-sonnet-5-6 to Claude Sonnet 5'],
  ];
  for (const [id, tier, area, drop] of cases) {
    const started = await f.start(run, id, { flags: ['--tier', tier, '--area', area] });
    const about = started.warnings.filter((w) => w.includes('safeguards'));
    assert.equal(about.length, 1);
    assert.ok(about[0].includes(`can drop from ${drop} and stay there`), about[0]);
    assert.equal((await f.finished(run, id)).state, 'completed');
    assert.equal(readJson(f.taskFile(run, id)).area, area);
  }
  const codex = await f.start(run, 'e', { agent: 'codex', flags: ['--area', 'security-research'] });
  assert.deepEqual(codex.warnings, []);
});

test('a plan entry\'s area is dispatched, and later attempts keep it', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const file = path.join(f.root, 'plan.json');
  const entry = { goal: 'x', tier: 'standard', why: 'x', readOnly: true };
  writeJson(file, { goal: 'x', tasks: [
    { ...entry, id: 'work', agent: 'codex', brief: f.brief('work'), area: 'cryptography-research' },
    { ...entry, id: 'plain', agent: 'claude', brief: f.brief('plain') },
  ] });
  await f.command(['plan', run.id, file]);
  await f.command(['dispatch', run.id]);
  assert.equal((await f.finished(run, 'work')).area, 'cryptography-research');
  assert.equal((await f.finished(run, 'plain')).area, undefined);
  assert.equal('area' in readJson(f.taskFile(run, 'plain')), false);
  // A later attempt keeps the area, also on another agent, where Claude's warning then applies.
  const moved = await f.start(run, 'work', { agent: 'claude', flags: ['--tier', 'standard'] });
  assert.match(moved.warnings.join('\n'), /cryptography-research work.*Claude Sonnet 5\.5/);
  assert.equal((await f.finished(run, 'work')).attempt, 2);
  assert.equal(readJson(f.taskFile(run, 'work')).area, 'cryptography-research');
});

test('an area added to the plan while start --wait waits is warned about and saved', async (t) => {
  const f = await fixture(t);
  const other = await f.newRun('other');
  const run = await f.newRun();
  f.env.AGENT_ORCH_MAX_TOTAL = '1';
  const held = await f.start(other, 'held', { config: { hold: true } });
  await f.ready(held);
  const file = path.join(f.root, 'plan.json');
  const plan = async (area) => {
    writeJson(file, { goal: 'x', tasks: [{ id: 'work', goal: 'x', agent: 'claude', tier: 'standard', why: 'x', readOnly: true, brief: f.brief('work'), ...area }] });
    await f.command(['plan', run.id, file]);
  };
  await plan({});
  const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
  const waiting = spawn(process.execPath, [cli, 'start', run.id, 'work', '--agent', 'claude', '--tier', 'standard', '--why', 'x', '--read-only', '--brief', f.brief('work'), '--wait', '1m', '--json'], { cwd: f.repo, env: f.env });
  let stdout = '', stderr = '';
  waiting.stdout.on('data', (d) => { stdout += d; });
  waiting.stderr.on('data', (d) => { stderr += d; });
  const ended = new Promise((resolve) => { waiting.on('close', resolve); });
  t.after(async () => { if (waiting.exitCode === null) waiting.kill('SIGKILL'); await ended; });
  await eventually(() => /waiting:/.test(stderr), 'start --wait did not wait');
  await plan({ area: 'llm-pretraining' });
  f.release(held);
  assert.equal(await ended, 0, stderr);
  assert.match(JSON.parse(stdout).warnings.join('\n'), /safeguards flag llm-pretraining work: .*Claude Sonnet 5 /);
  assert.equal((await f.finished(run, 'work')).area, 'llm-pretraining');
  assert.equal(readJson(f.taskFile(run, 'work')).area, 'llm-pretraining');
});

test('review of Codex work in an area starts Gemini, and rework keeps the area', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await author(f, run, 'codex');
  const review = await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: verdict('changes', ['Fix the note']) })]);
  assert.equal(review.agent, 'gemini');
  assert.match(review.started.why, /Claude left out: its safeguards move security-research work/);
  await f.finished(run, 'review-work');
  assert.equal(readJson(f.taskFile(run, 'review-work')).area, 'security-research');
  const rework = await f.json(['rework', run.id, 'work']);
  assert.equal(rework.started.agent, 'codex');
  assert.equal((await f.finished(run, 'work')).attempt, 2);
  assert.equal(readJson(f.taskFile(run, 'work')).area, 'security-research');
});

test('review says so when only the author\'s own agent and Claude are ready, and the caller can choose', async (t) => {
  const f = await fixture(t);
  logOut(f, 'agy');
  const run = await f.newRun();
  await author(f, run, 'codex');
  const refused = await f.command(['review', run.id, 'work'], { code: 2 });
  assert.match(refused.stderr, /no agent is left to review work: Claude is left out because its safeguards move security-research work/);
  assert.match(refused.stderr, /gemini is not ready \(logged out\); choose the reviewer yourself with --agent/);
  assert.equal(fs.existsSync(f.taskFile(run, 'review-work')), false);
  const chosen = await f.json(['review', run.id, 'work', '--agent', 'claude']);
  assert.equal(chosen.agent, 'claude');
  assert.match(chosen.warnings.join('\n'), /safeguards flag security-research work/);
  await f.finished(run, 'review-work');
});

test('validation of a review in an area never runs on Claude', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await author(f, run, 'codex');
  await f.command(['review', run.id, 'work', '--validate', '--focus', controls({ finalMessage: verdict('changes', ['Fix the note']) })]);
  await f.finished(run, 'review-work');
  const validator = await f.finished(run, 'validate-work');
  assert.notEqual(validator.agent, 'claude');
  assert.equal(validator.area, 'security-research');
});

test('two counted failures of an area task suggest another agent, never Claude', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const failed = { status: 'failed', error: 'Build failed' };
  const fail = async (id, agent, area) => {
    for (let n = 1; n <= 2; n++) {
      await f.start(run, id, { agent, config: failed, flags: ['--tier', 'complex', '--no-escalate', ...(area ? ['--area', area] : [])] });
      await f.finished(run, id);
    }
    return f.command(['start', run.id, id, '--agent', agent, '--why', 'again', '--brief', f.brief(id)], { code: 2 });
  };
  const gemini = await fail('gem', 'gemini', 'biology-research');
  assert.match(gemini.stderr, /escalate to another agent at frontier.*--agent codex --tier frontier and a new --why/);
  assert.doesNotMatch(gemini.stderr, /--agent claude/);
  // A Claude task in an area does not move up to a stronger Claude tier by itself either.
  const claude = await fail('cla', 'claude', 'biology-research');
  assert.match(claude.stderr, /Claude is left out because its safeguards move biology-research work.*--agent codex --tier frontier/);
  // Without an area Claude is still named first.
  const plain = await fail('plain', 'gemini', null);
  assert.match(plain.stderr, /--agent claude --tier frontier \(or --agent codex --tier frontier\)/);
});

test('escalation says so when leaving Claude out leaves no agent', () => {
  const attempts = (agent, tier, n = 1) => [n, n + 1].map((i) => ({ n: i, agent, tier, failed: true, hintReason: 'failed' }));
  const ready = (...names) => (agents) => Object.fromEntries(agents.map((a) => [a, { ok: names.includes(a) }]));
  const codex = { agent: 'codex', tier: 'frontier', attempt: 2 };
  const area = 'llm-pretraining';
  const none = /Claude is left out because its safeguards move llm-pretraining work.*no other agent at frontier is ready.*ask the user/;
  const alone = escalationFor({ ...codex, area }, attempts('codex', 'frontier'), { readiness: ready('claude', 'codex', 'gemini') });
  assert.match(alone.refusal, none);
  assert.doesNotMatch(alone.refusal, /--agent/);
  assert.match(escalationFor(codex, attempts('codex', 'frontier'), { readiness: ready('claude') }).refusal, /--agent claude --tier frontier/);
  const gemini = { agent: 'gemini', tier: 'complex', attempt: 2, area };
  assert.match(escalationFor(gemini, attempts('gemini', 'complex'), { readiness: ready('claude') }).refusal, none);
  // One failure: the note names another agent for an area task on Claude, and one tier up otherwise.
  const claude = { agent: 'claude', tier: 'strong', attempt: 1 };
  const once = attempts('claude', 'strong').slice(0, 1);
  assert.match(failureHint({ ...claude, area }, once, 'claude', 'strong'), /Claude is left out.*--agent codex --tier complex \(or --agent gemini --tier complex\)/);
  assert.match(failureHint(claude, once, 'claude', 'strong'), /redo it one tier up, with --tier complex/);
});

test('after Claude declines a request, no hint or escalation names another agent', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const ends = { record: [NO_FALLBACK], stop: [REFUSED] };
  for (const [id, extraEvents] of Object.entries(ends)) {
    const config = { status: 'failed', error: 'Declined', extraEvents };
    await f.start(run, id, { config, flags: ['--tier', 'standard', '--area', 'llm-pretraining'] });
    await f.finished(run, id);
    // One failure: the start's note says so.
    const second = await f.command(['start', run.id, id, '--agent', 'claude', '--tier', 'standard', '--why', 'again', '--brief', f.brief(id, config)]);
    const note = second.stdout.split('\n').find((l) => l.startsWith('note: attempt 1'));
    assert.match(note, /^note: attempt 1 at the standard tier failed; Claude declined the request: tell the user/, id);
    assert.doesNotMatch(note, /--agent|--tier/, id);
    // Two: still counted, and refused without naming an agent to move to.
    assert.equal((await f.finished(run, id)).failureCount, 2, id);
    const refused = await f.command(['start', run.id, id, '--agent', 'claude', '--why', 'again', '--brief', f.brief(id)], { code: 2 });
    assert.match(refused.stderr, /2 counted failures at claude standard; Claude declined the request: tell the user/, id);
    assert.doesNotMatch(refused.stderr, /--agent (codex|gemini)|another agent/, id);
  }
  // A usage limit that ended the session after the refusal hands nothing over either.
  await f.start(run, 'limited', { config: { status: 'failed', error: "You've hit your usage limit. Try again at 20:00.", extraEvents: [NO_FALLBACK] } });
  await f.finished(run, 'limited');
  const texts = [(await f.command(['wait', run.id, '--timeout', '1s'])).stdout, (await f.command(['result', run.id, 'limited'])).stdout];
  for (const text of texts) {
    const line = text.split('\n').find((l) => /limited \(claude\) stopped on a usage limit|^USAGE LIMIT/.test(l));
    assert.match(line, /tell them Claude declined the request/);
    assert.doesNotMatch(line, /another agent|codex|gemini/);
  }
});

test('a declined request changes only the advice, and only until a later Claude attempt', () => {
  const row = (n, agent, tier, more = {}) => ({ n, agent, tier, failed: true, hintReason: 'failed', ...more });
  // Without an area, a Claude task still moves up its own ladder as on main; the note says it.
  const claude = { agent: 'claude', tier: 'strong', attempt: 2 };
  const plain = [row(1, 'claude', 'strong'), row(2, 'claude', 'strong')];
  const declined = [plain[0], { ...plain[1], declined: true }];
  const up = escalationFor(claude, declined);
  assert.equal(up.tier, escalationFor(claude, plain).tier);
  assert.match(up.note, /; Claude declined the request: tell the user/);
  assert.doesNotMatch(escalationFor(claude, plain).note, /declined/);
  // Work moved to Codex after the refusal is not sent on from there.
  const codex = { agent: 'codex', tier: 'frontier', attempt: 3 };
  const moved = escalationFor(codex, [{ ...row(1, 'claude', 'frontier'), declined: true }, row(2, 'codex', 'frontier'), row(3, 'codex', 'frontier')]);
  assert.match(moved.refusal, /^2 counted failures at codex frontier.*; Claude declined the request: tell the user/);
  assert.doesNotMatch(moved.refusal, /--agent/);
  // A later Claude attempt that was not declined brings the usual advice back.
  const top = { agent: 'claude', tier: 'frontier', attempt: 3 };
  const later = [{ ...row(1, 'claude', 'frontier'), declined: true }, row(2, 'claude', 'frontier'), row(3, 'claude', 'frontier')];
  assert.match(escalationFor(top, later).refusal, /--agent codex --tier frontier/);
});

test('a usage limit on an area task does not suggest Claude', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const limit = { status: 'failed', finalMessage: 'Could not finish.', error: "You've hit your usage limit. Try again at 20:00." };
  await f.start(run, 'plain', { agent: 'codex', config: limit });
  await f.start(run, 'flagged', { agent: 'codex', config: limit, flags: ['--area', 'security-research'] });
  await f.finished(run, 'plain');
  await f.finished(run, 'flagged');
  const waited = (await f.command(['wait', run.id, '--timeout', '1s'])).stdout;
  assert.match(waited, /^plain \(codex\) stopped on a usage limit: .*ready: claude or gemini \(SKILL\.md/m);
  assert.match(waited, /^flagged \(codex\) stopped on a usage limit: .*ready: gemini; Claude is left out because its safeguards flag this work \(SKILL\.md/m);
  const result = (await f.command(['result', run.id, 'flagged'])).stdout;
  assert.match(result, /^area: security-research$/m);
  assert.match(result, /USAGE LIMIT: .*ready: gemini; Claude is left out/);
  assert.match(handOverText(['codex', 'gemini'], { area: true }), /^resume it once its usage window resets; Claude is left out/);
});

test('result and status show one line about a safeguard record of the main session', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const cases = {
    switched: { events: [REFUSED, FALLBACK], text: 'a safeguard flagged this task (security-research) and claude-opus-4-8 continued it; the work can be redone on another agent with --area security-research' },
    oldcli: { events: [without(FALLBACK, 'scope', 'api_refusal_category')], text: `a safeguard flagged this task (area not recorded) and claude-opus-4-8 continued it${REDO_ANY}` },
    bare: { events: [{ type: 'system', subtype: 'model_refusal_fallback', fallback_model: { odd: true }, api_refusal_category: 7 }], text: `a safeguard flagged this task (area not recorded) and an older Claude model continued it${REDO_ANY}` },
    known: { flags: ['--area', 'biology-research'], events: [without(FALLBACK, 'api_refusal_category')], text: 'a safeguard flagged this task (biology-research) and claude-opus-4-8 continued it; the work can be redone on another agent with --area biology-research' },
    // A category outside the four areas is named, with nothing about another agent.
    harms: { events: [{ ...FALLBACK, api_refusal_category: 'general_harms' }], text: 'a safeguard flagged this task (general_harms) and claude-opus-4-8 continued it' },
    nomodel: { events: [NO_FALLBACK], text: DECLINED },
    nofields: { events: [{ type: 'system', subtype: 'model_refusal_no_fallback' }], text: DECLINED },
    stopped: { events: [REFUSED], text: DECLINED },
    twice: { events: [FALLBACK, { type: 'result', subtype: 'success', stop_reason: 'refusal' }], text: DECLINED },
    // A subagent's records, and prose about a switch, say nothing about the session.
    local: { events: [{ ...FALLBACK, scope: 'local' }], text: null },
    localno: { events: [{ ...NO_FALLBACK, scope: 'local' }], text: null },
    // Nor does a subagent's refusal replace what the session's own record said.
    kept: { events: [FALLBACK, { ...NO_FALLBACK, scope: 'local' }], text: 'a safeguard flagged this task (security-research) and claude-opus-4-8 continued it; the work can be redone on another agent with --area security-research' },
    child: { events: [{ ...FALLBACK, parent_tool_use_id: 'tool-1' }, { ...REFUSED, parent_tool_use_id: 'tool-1' }], text: null },
    prose: { events: [{ type: 'system', subtype: 'informational', content: 'model_refusal_fallback: switched to claude-opus-4-8' }], text: null },
  };
  const models = {};
  for (const [id, { events, flags = [] }] of Object.entries(cases)) models[id] = (await f.start(run, id, { config: { extraEvents: events }, flags })).model;
  // Gemini's relay writes the same event shape; only a Claude session is read.
  models.gemini = (await f.start(run, 'gemini', { agent: 'gemini', config: { extraEvents: [FALLBACK] } })).model;
  for (const id of [...Object.keys(cases), 'gemini']) await f.finished(run, id);
  const status = (await f.command(['status', run.id])).stdout.split('\n');
  for (const [id, { text }] of [...Object.entries(cases), ['gemini', { text: null }]]) {
    const row = await f.json(['result', run.id, id]);
    // Shown only: the attempt still completed, on its own model, with no counted failure.
    assert.deepEqual([row.state, row.model, row.failureCount, row.safeguard?.text ?? null], ['completed', models[id], 0, text], id);
    assert.ok(row.model, id);
    const lines = (await f.command(['result', run.id, id])).stdout.split('\n').filter((l) => l.startsWith('safeguard:'));
    assert.deepEqual(lines, text ? [`safeguard: ${text}`] : [], id);
    assert.deepEqual(status.filter((l) => l.startsWith(`  ${id}: `) && /safeguard|declined/.test(l)), text ? [`  ${id}: ${text}`] : [], id);
  }
});

test('a later attempt on the same Claude session keeps the switch line', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const switched = 'a safeguard flagged this task (security-research) and claude-opus-4-8 continued it; the work can be redone on another agent with --area security-research';
  const attempt = async (id, session, extraEvents = []) => {
    await f.start(run, id, { config: { extraEvents }, flags: ['--', '--session', session] });
    await f.finished(run, id);
    const status = (await f.command(['status', run.id])).stdout.split('\n').filter((l) => l.startsWith(`  ${id}: `) && /safeguard|declined/.test(l));
    const result = (await f.command(['result', run.id, id])).stdout.split('\n').filter((l) => l.startsWith('safeguard:'));
    return [status, result];
  };
  const shown = (id, text) => (text ? [[`  ${id}: ${text}`], [`safeguard: ${text}`]] : [[], []]);
  assert.deepEqual(await attempt('work', 'one', [FALLBACK]), shown('work', switched));
  assert.deepEqual(await attempt('work', 'one'), shown('work', switched));
  // Its own record comes first, a refusal is not carried on, and another session starts clean.
  assert.deepEqual(await attempt('work', 'one', [NO_FALLBACK]), shown('work', DECLINED));
  assert.deepEqual(await attempt('work', 'one'), shown('work', null));
  assert.deepEqual(await attempt('fresh', 'one', [FALLBACK]), shown('fresh', switched));
  assert.deepEqual(await attempt('fresh', 'two'), shown('fresh', null));
});

test('a safeguard record shows only once the session has finished', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await f.start(run, 'live', { config: { extraEvents: [FALLBACK], hold: true } });
  await f.ready(task);
  const row = (await f.json(['status', run.id])).tasks[0];
  assert.deepEqual([row.state, row.safeguard], ['running', undefined]);
  f.release(task);
  assert.equal((await f.finished(run, 'live')).safeguard.model, 'claude-opus-4-8');
});

test('tasks without an area are picked, reviewed and started as before', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const picked = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  assert.equal('area' in picked, false);
  assert.deepEqual(picked.candidates.map((c) => [c.agent, c.sharePct]), [['claude', 35], ['gemini', 35], ['codex', 30]]);
  assert.doesNotMatch(picked.why, /left out|area/);
  await author(f, run, 'codex', { area: null });
  const review = await f.json(['review', run.id, 'work']);
  assert.deepEqual([review.agent, review.started.why.includes('the other model')], ['claude', true]);
  assert.equal('warnings' in review, false);
  const row = await f.finished(run, 'review-work');
  assert.deepEqual([row.area, row.safeguard], [undefined, undefined]);
  assert.equal('area' in readJson(f.taskFile(run, 'review-work')), false);
});
