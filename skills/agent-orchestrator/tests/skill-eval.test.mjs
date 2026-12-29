// tools/skill-eval/run.mjs against a fake `claude`, in a small repository of its own with its own
// skill text, jobs and rules, so that an edit to the real SKILL.md never breaks these tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../tools/skill-eval');
const { removePassages } = await import(path.join(TOOL, 'lib/versions.mjs'));
const { callCeiling } = await import(path.join(TOOL, 'lib/calls.mjs'));
const { fisher, verdict } = await import(path.join(TOOL, 'lib/report.mjs'));

const SKILL = `# Skill

- Alpha rule: ask for a review.
- Beta rule: write tests.
- Gamma rule: be brief.

Delta rule. Epsilon rule. Zeta rule.
`;

// A grader passes when the skill text holds the words after "needs:". FAKE_MODES names what goes wrong
// in which call, as in {"2":"api"}, or in one job of it, as in {"2":"timeout:second"}.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const root = args[2], value = (name) => args[args.indexOf(name) + 1];
const files = {};
const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) walk(p); else files[path.relative(root, p)] = e.name === 'git' ? fs.statSync(p).size : fs.readFileSync(p, 'utf8');
} };
walk(root);
const log = process.env.FAKE_LOG;
const number = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').length + 1 : 1;
fs.appendFileSync(log, JSON.stringify({ args, files, env: process.env, cwd: process.cwd(), beside: fs.readdirSync(path.dirname(root)), tmp: fs.readdirSync(process.env.TMPDIR) }) + '\\n');
const [callMode, badJob] = (JSON.parse(process.env.FAKE_MODES || '{}')[number] || '').split(':');
let mode = callMode;
const cost = mode === 'auth' ? 0 : Number(process.env.FAKE_COST || 0.1);
const skill = files['skills/agent-orchestrator/SKILL.md'];
const jobs = Object.keys(files).filter((f) => f.endsWith('/prompt.md')).map((f) => path.dirname(f));
const cases = mode === 'auth' ? [] : jobs.map((dir) => {
  mode = !badJob || dir === 'evals/' + badJob ? callMode : '';
  const graders = Object.keys(files).filter((f) => f.startsWith(dir + '/graders/')).map((f) => ({
    name: path.basename(f, '.md'), type: /type: (\\w+)/.exec(files[f])[1], passed: mode !== 'timeout' && skill.includes(/needs: (.*)/.exec(files[f])[1]) }));
  const run = { score: 0, passed: false, turns: mode === 'timeout' ? 0 : 6, costUsd: cost, judgeCostUsd: 0,
    error: mode === 'timeout' ? 'timed out after 300s' : mode === 'api' ? 'API error 529' : null, skippedPaidGraders: mode === 'skip',
    graders: mode === 'api' ? [] : graders.map((g) => ({ name: g.name, passed: g.passed && !(mode === 'skip' && g.type === 'llm'), weight: 1, scored: true })) };
  return { name: path.basename(dir), dir, graders: graders.map(({ name, type }) => ({ name, type })), arms: { with: [run] } };
});
const write = (extra) => fs.writeFileSync(value('--json'), JSON.stringify({ schemaVersion: 1, costUsd: cost * cases.length, partial: false, cases, ...extra }));
if (mode === 'hang') {
  process.on('SIGINT', () => { write({ partial: true, partialReason: 'interrupted' }); process.exit(130); });
  setInterval(() => {}, 1000);
  fs.writeFileSync(log + '.hanging', '');
} else if (mode === 'crash') { console.error('git 2.30 is too old'); process.exit(1); }
else { write(mode === 'auth' ? { partial: true, partialReason: 'auth_failed' } : {}); process.exit(1); }
`;

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-eval-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(base, 'home', 'repo');
  const tool = path.join(repo, 'tools', 'skill-eval');
  const put = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  const skill = path.join(repo, 'skills/agent-orchestrator/SKILL.md');
  fs.mkdirSync(path.join(base, 'tmp'));
  put(path.join(base, 'bin', 'claude'), FAKE_CLAUDE, 0o755);
  fs.cpSync(path.join(TOOL, 'run.mjs'), path.join(tool, 'run.mjs'));
  fs.cpSync(path.join(TOOL, 'lib'), path.join(tool, 'lib'), { recursive: true });
  put(path.join(tool, 'stand-in/orch.mjs'), '// stand-in\n');
  put(skill, SKILL);
  put(path.join(path.dirname(skill), 'policy.json'), '{}');
  put(path.join(path.dirname(skill), 'references/more.md'), 'more\n');
  put(path.join(path.dirname(skill), 'scripts/orch.mjs'), '// the real CLI\n');
  const grader = (check, needs, type = 'regex') => put(path.join(tool, 'evals', check.replace('/', '/graders/') + '.md'), `---\ntype: ${type}\n---\nneeds: ${needs}\n`);
  for (const job of ['first', 'second']) put(path.join(tool, 'evals', job, 'prompt.md'), 'Do the job.\n');
  put(path.join(tool, 'evals/first/scaffold.sh'), '#!/bin/bash\n', 0o755);
  grader('first/asks-review', 'Alpha rule');
  grader('first/works', '# Skill', 'llm');
  grader('second/writes-tests', '# Skill');
  const rule = (id, remove, checks, enforced = '') => ({ id, summary: `does ${id}`, remove, checks, enforced });
  const setRules = (rules) => put(path.join(tool, 'rules.json'), JSON.stringify({ skill: 'skills/agent-orchestrator/SKILL.md', rules }));
  setRules([rule('alpha', ['- Alpha rule: ask for a review.'], ['first/asks-review'], 'a hook'), rule('beta', ['- Beta rule: write tests.'], ['second/writes-tests'])]);
  const log = path.join(base, 'home', 'log');
  const env = { ...process.env, HOME: path.join(base, 'home'), TMPDIR: path.join(base, 'tmp'), PATH: `${path.join(base, 'bin')}:${process.env.PATH}`,
    FAKE_LOG: log, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'mine', EVAL_NOTE: 'zebra' };
  delete env.ANTHROPIC_CONFIG_DIR;
  const out = path.join(base, 'home', 'out');
  return {
    base, repo, skill, out, env, log, tool, rule, setRules, grader, put,
    git: (...args) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]).status, 0),
    run: (args, extra = {}) => spawnSync(process.execPath, [path.join(tool, 'run.mjs'), ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []),
    report: () => JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')),
  };
}

// One side of a rule: [passes, runs] for each of its checks, one job per check.
const side = (...checks) => ({ runs: checks.reduce((sum, [, runs]) => sum + runs, 0), checks: checks.map(([passes, runs]) => ({ passes, runs })) });
const textOf = (call) => call.files['skills/agent-orchestrator/SKILL.md'];

test('compare rotates the arms, hides them from the child and reports what got worse', (t) => {
  const f = fixture(t);
  f.git('init', '-q');
  f.git('add', '.');
  f.git('commit', '-qm', 'one');
  f.git('tag', 'zebra');
  f.put(f.skill, SKILL.replace('- Alpha rule: ask for a review.\n', ''));
  const done = f.run(['compare', '--old', 'zebra', '--max-cost', '20', '--out', f.out]);
  assert.equal(done.status, 0, done.stderr);

  const calls = f.calls();
  assert.deepEqual(calls.map((call) => (textOf(call).includes('Alpha') ? 'old' : 'new')),
    ['old', 'new', 'new', 'old', 'old', 'new', 'new', 'old', 'old', 'new']);
  for (const call of calls) {
    const { 'skills/agent-orchestrator/SKILL.md': _, ...others } = call.files;
    const { 'skills/agent-orchestrator/SKILL.md': __, ...firstOthers } = calls[0].files;
    assert.deepEqual(others, firstOthers, 'only the text differs between the arms');
    const visible = JSON.stringify([call.args, call.files, call.cwd, call.beside, call.tmp]);
    assert.doesNotMatch(visible, /\b(old|new|zebra|working tree)\b/);
    assert.deepEqual([call.beside.length, call.tmp.length], [1, 1], 'nothing of another arm lies around');
    if (process.platform === 'darwin') {
      assert.equal(call.env.PATH.split(':')[0], path.join(call.args[2], 'bin'));
      assert.ok(call.files['bin/git'] > 0);
    } else assert.equal(call.env.PATH, f.env.PATH);
    assert.ok(!Object.values(call.env).some((v) => v.includes('zebra') || v.includes(f.out)));
    assert.ok(!('CLAUDECODE' in call.env) && !('CLAUDE_CODE_SESSION_ID' in call.env));
    assert.equal(call.env.ANTHROPIC_CONFIG_DIR, path.join(f.base, 'home/.config/anthropic'));
    assert.equal(call.files['skills/agent-orchestrator/scripts/orch.mjs'], '// stand-in\n');
  }
  assert.equal(new Set(calls.map((call) => call.args[2])).size, calls.length);

  const report = f.report();
  const check = (name) => report.checks.find((row) => row.name === name);
  assert.deepEqual(check('first/asks-review'), { name: 'first/asks-review', old: { passes: 5, runs: 5 }, new: { passes: 0, runs: 5 }, change: 'worse' });
  assert.equal(check('first/works').change, 'no difference seen');
  assert.match(done.stdout, /Result: worse: first\/asks-review/);
  assert.equal(report.partial, false);
  assert.equal(report.arms[0].meanTurns, 6);

  const before = fs.readFileSync(path.join(f.out, 'report.md'), 'utf8');
  fs.rmSync(path.join(f.out, 'report.md'));
  assert.equal(f.run(['report', '--out', f.out]).status, 0);
  assert.equal(fs.readFileSync(path.join(f.out, 'report.md'), 'utf8'), before);
  assert.match(f.run(['compare', '--old', 'zebra', '--max-cost', '9', '--out', f.out]).stderr, /already holds a result/);
  assert.match(f.run(['compare', '--old', 'zebra', '--max-cost', '9', '--out', path.join(f.base, 'tmp/x')]).stderr, /in your home folder/);
});

test('rules takes each rule out of one arm only and gives a verdict', (t) => {
  const f = fixture(t);
  const dry = f.run(['rules', '--sets', '2', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /cut-1: working tree, without alpha\ncut-2: working tree, without beta\n5 rounds x 3 arms x 2 jobs = 30 runs/);
  assert.equal(f.calls().length, 0);
  assert.match(f.run(['rules']).stderr, /--max-cost <usd> is required/);

  const done = f.run(['rules', '--sets', '2', '--max-cost', '20', '--out', f.out]);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(f.calls().slice(0, 3).map(textOf), [SKILL, SKILL.replace('- Alpha rule: ask for a review.\n', ''), SKILL.replace('- Beta rule: write tests.\n', '')]);
  const rows = f.report().rules.map((rule) => [rule.id, rule.with, rule.without, rule.verdict, rule.words, rule.enforced]);
  assert.deepEqual(rows, [
    ['alpha', side([10, 10]), side([0, 5]), 'keep', 7, 'a hook'],
    ['beta', side([10, 10]), side([5, 5]), 'could cut', 5, ''],
  ]);
  assert.match(done.stdout, /covers Claude only/);

  fs.rmSync(f.log);
  assert.equal(f.run(['rules', '--only', 'beta', '--runs', '1', '--max-cost', '5', '--out', `${f.out}-2`]).status, 0);
  assert.equal(f.calls().length, 2);
  assert.ok(f.calls().every((call) => !('evals/first/prompt.md' in call.files)), 'only the jobs of the rule run');
});

test('a rule gets no verdict when one of its jobs has too few runs on a side', (t) => {
  const f = fixture(t);
  f.grader('second/hard', 'never there');
  f.setRules([f.rule('both', ['- Gamma rule: be brief.'], ['first/works', 'second/hard'])]);
  // The harder job times out in each call without the text.
  const modes = JSON.stringify(Object.fromEntries([2, 3, 6, 7, 10].map((n) => [n, 'timeout:second'])));
  const done = f.run(['rules', '--max-cost', '20', '--out', f.out], { FAKE_MODES: modes });
  assert.equal(done.status, 0, done.stderr);
  const [rule] = f.report().rules;
  assert.deepEqual([rule.with, rule.without, rule.verdict], [side([5, 5], [0, 5]), side([5, 5], [0, 0]), 'unclear']);
  assert.match(done.stdout, /\| 5\/5, 0\/5 \| 5\/5, 0\/0 \| unclear \|/);
});

test('rules whose passages overlap are taken out together', (t) => {
  const f = fixture(t);
  f.setRules([f.rule('bullet', ['- Alpha rule: ask for a review.'], ['first/asks-review']), f.rule('part', ['ask for a review.'], ['first/works']),
    f.rule('beta', ['- Beta rule: write tests.'], ['second/writes-tests'])]);
  const done = f.run(['rules', '--runs', '1', '--max-cost', '20', '--out', f.out]);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(f.report().arms.map((arm) => arm.removed), [[], ['bullet', 'part'], ['beta']]);
  assert.match(done.stdout, /passages overlap, so they were taken out together.*: bullet \+ part\./);
});

test('rules names each passage and check that does not fit, before it runs anything', (t) => {
  const f = fixture(t);
  f.setRules([f.rule('gone', ['Not in the text.'], ['first/works']), f.rule('twice', [' rule: '], ['second/none']), f.rule('shared', ['Zeta rule.'], ['first/works'])]);
  const done = f.run(['rules', '--max-cost', '20', '--out', f.out]);
  assert.equal(done.status, 1);
  assert.match(done.stderr, /gone: a passage to remove occurs 0 times/);
  assert.match(done.stderr, /twice: a passage to remove occurs 3 times/);
  assert.match(done.stderr, /twice: no grader file for the check second\/none/);
  assert.match(done.stderr, /shared: the check first\/works also belongs to gone/);
  assert.equal(f.calls().length, 0);
});

test('passages are removed without leftovers', () => {
  const [head, list, last] = SKILL.split('\n\n');
  assert.equal(removePassages(SKILL, ['- Beta rule: write tests.', 'Epsilon rule.']),
    `${head}\n\n${list.replace('- Beta rule: write tests.\n', '')}\n\nDelta rule. Zeta rule.\n`);
  assert.equal(removePassages(SKILL, ['Zeta rule.', 'Delta rule.']), `${head}\n\n${list}\n\nEpsilon rule.\n`);
  assert.equal(removePassages(SKILL, [list]), `${head}\n\n${last}`);
  assert.equal(removePassages(SKILL, ['Delta rule. Epsilon rule.', 'Epsilon rule. Zeta rule.']).trim(), `${head}\n\n${list}`);
});

test('the budget holds for the whole command, and a stopped run still reports', (t) => {
  assert.equal(callCeiling({ left: 10, leftInRound: 2, jobs: 3, atOnce: 2, seen: [] }), 5);
  assert.equal(callCeiling({ left: 2, leftInRound: 1, jobs: 3, atOnce: 2, seen: [] }), 1, 'holds back the runs in flight');
  assert.equal(callCeiling({ left: 1, leftInRound: 1, jobs: 3, atOnce: 2, seen: [0.4] }), null);

  const f = fixture(t);
  const done = f.run(['compare', '--old', path.dirname(f.skill), '--max-cost', '2.4', '--out', f.out], { FAKE_COST: '0.2' });
  assert.equal(done.status, 2, done.stderr);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  calls.forEach((call, i) => {
    const ceiling = Number(call.args[call.args.indexOf('--max-cost-usd') + 1]);
    assert.ok(ceiling + 2 * 0.5 <= 2.4 - i * 0.4 + 1e-9, `call ${i + 1} is planned within what is left`);
  });
  const report = f.report();
  assert.equal(report.partial, true);
  assert.match(report.stopped, /too small for another call/);
  assert.deepEqual([report.checks[0].old.runs, report.checks[0].new.runs], [1, 2]);
  assert.match(done.stdout, /Partial: not every planned run was made/);
});

test('a run that failed for a technical reason is missing, not a failed check', (t) => {
  const f = fixture(t);
  const args = ['compare', '--old', path.dirname(f.skill), '--max-cost', '20', '--out'];
  // Calls 1, 4 and 5 are the old text, 2 and 3 the new.
  assert.equal(f.run([...args, f.out, '--runs', '3'], { FAKE_MODES: '{"1":"api","2":"timeout","3":"skip"}' }).status, 0);
  const report = f.report();
  const row = (name) => report.checks.find((check) => check.name === name);
  assert.deepEqual(row('first/asks-review'), { name: 'first/asks-review', old: { passes: 2, runs: 2 }, new: { passes: 2, runs: 2 }, change: 'no difference seen' });
  assert.deepEqual(row('first/works').new, { passes: 1, runs: 1 }, 'a check that the ceiling skipped has no answer');
  assert.deepEqual(report.arms.map((arm) => arm.missing), [2, 2]);
  assert.deepEqual(report.errors.sort(), ['API error 529', 'timed out after 300s']);

  for (const [mode, message] of [['auth', /not signed in.*ANTHROPIC_CONFIG_DIR/], ['crash', /gave no result \(exit 1: git 2\.30 is too old\)/]]) {
    fs.rmSync(f.log);
    const done = f.run([...args, `${f.out}-${mode}`], { FAKE_MODES: `{"2":"${mode}"}` });
    assert.equal(done.status, 2);
    assert.equal(f.calls().length, 2, 'it stops at once');
    assert.match(done.stdout, message);
  }
});

test('a command with nothing to compare says so and fails', (t) => {
  const f = fixture(t);
  f.grader('second/writes-tests', '# Skill', 'llm');
  for (const mode of ['skip', 'api']) {
    fs.rmSync(f.log, { force: true });
    const out = `${f.out}-${mode}`;
    const done = f.run(['compare', '--old', path.dirname(f.skill), '--case', 'second', '--runs', '2', '--max-cost', '20', '--out', out],
      { FAKE_MODES: JSON.stringify({ 1: mode, 2: mode, 3: mode, 4: mode }) });
    assert.equal(done.status, 2, mode);
    assert.match(done.stdout, /Result: nothing to compare/);
    const { arms } = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
    assert.deepEqual(arms.map((arm) => [arm.counted, arm.missing]), [[0, 2], [0, 2]]);
  }
});

test('an interrupted command keeps what it has', async (t) => {
  const f = fixture(t);
  const child = spawn(process.execPath, [path.join(f.tool, 'run.mjs'), 'compare', '--old', path.dirname(f.skill), '--max-cost', '20', '--out', f.out],
    { env: { ...f.env, FAKE_MODES: '{"2":"hang"}' }, stdio: 'ignore' });
  const closed = new Promise((resolve) => { child.on('close', resolve); });
  const hanging = `${f.log}.hanging`;
  while (!fs.existsSync(hanging) && child.exitCode === null) await new Promise((resolve) => { setTimeout(resolve, 20); });
  child.kill('SIGINT');
  assert.equal(await closed, 2);
  assert.equal(f.report().stopped, 'It was interrupted.');
  assert.deepEqual(fs.readdirSync(path.join(f.out, 'calls')), ['001-new.json', '001-old.json']);
  assert.deepEqual(fs.readdirSync(path.join(f.base, 'tmp')), []);
});

test('verdicts need a clear difference', () => {
  assert.ok(fisher(5, 5, 4, 5) > 0.99);
  assert.ok(Math.abs(fisher(5, 5, 0, 5) - 2 / 252) < 1e-9);
  const v = (a, b, c, d) => verdict(side([a, b]), side([c, d]));
  assert.equal(v(15, 15, 1, 5), 'keep');
  assert.equal(v(5, 5, 4, 5), 'unclear');
  assert.equal(v(15, 15, 14, 15), 'could cut');
  assert.equal(v(4, 10, 2, 5), 'not followed');
  assert.equal(v(4, 4, 0, 4), 'unclear', 'too few runs');
  assert.equal(verdict(side([5, 5], [0, 15]), side([15, 15], [0, 5])), 'unclear', 'the same behavior, with more runs of one job');
  assert.equal(verdict(side([29, 29], [28, 29], [21, 23]), side([9, 9], [3, 9], [5, 5])), 'keep', 'one check falls, though the mean stays high');
});

test('reading the CLI excludes the whole job and hides its validity grader', (t) => {
  const f = fixture(t);
  f.grader('first/valid', 'never present');
  const result = f.run(['compare', '--old', path.dirname(f.skill), '--runs', '1', '--max-cost', '20', '--out', f.out, '--keep-temp']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().every((call) => call.args.includes('--keep-temp')));
  const report = f.report();
  assert.equal(report.exposed, 2);
  assert.deepEqual(report.arms.map((a) => [a.counted, a.missing]), [[1, 1], [1, 1]]);
  assert.deepEqual(report.checks.map((c) => c.name), ['second/writes-tests']);
});

// The stand-in's own tests live beside it; importing them runs them with the suite.
await import(path.join(TOOL, 'stand-in/orch.test.mjs'));
