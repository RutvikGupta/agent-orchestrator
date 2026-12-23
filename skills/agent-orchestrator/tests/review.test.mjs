import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson } from './helpers.mjs';

const block = (unresolved = []) => `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved })}\n\`\`\`\n`;
// An author's final report, and a reviewer's: its findings, its verdict line, then the block.
const report = (text) => `${text}\n\n${block()}`;
const verdict = (prose, word, unresolved) => `${prose}\n\nVERDICT: ${word}\n\n${block(unresolved)}`;
// The fake relay takes its controls from the first fake-relay comment of its brief. A review brief
// quotes --focus before the author's brief, so a focus that carries one controls the reviewer.
const controls = (config) => `<!-- fake-relay ${JSON.stringify(config).replaceAll('-->', '--\\u003e')} -->`;
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = async (f, cwd, message) => {
  await f.git(['-C', cwd, 'add', '-A']);
  await f.git(['-C', cwd, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', message]);
};
const numbered = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const briefOf = (task) => fs.readFileSync(path.join(task.outDir, 'orch-brief.md'), 'utf8');
const roundsOf = (run, id) => {
  const file = path.join(run.dir, 'tasks', id, 'reviews.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

test('review starts Codex on Claude work at the standard tier for a small diff, with the brief, the whole diff and the report', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const wt = (await f.json(['worktree', run.id, 'work', '--no-prep'])).path;
  // A brief with no fake-relay comment takes the relay's controls from FAKE_RELAY_CONFIG: this report
  // quotes a marker, which `start` would refuse in a brief.
  const authorBrief = path.join(f.root, 'work-brief.md');
  fs.writeFileSync(authorBrief, 'Fixture task work.\n');
  const finalMessage = report('Added greet() and its test. Left a <fill in: example> marker in the docs.');
  await f.command(['start', run.id, 'work', '--agent', 'claude', '--tier', 'complex', '--why', 'fixture author', '--brief', authorBrief], { env: { FAKE_RELAY_CONFIG: JSON.stringify({ finalMessage }) } });
  await f.finished(run, 'work');
  write(wt, 'greet.mjs', 'export const greet = (name) => `hi ${name}`;\n');
  await commit(f, wt, 'Add greet');
  fs.appendFileSync(path.join(wt, 'README.md'), 'Uncommitted line.\n');
  write(wt, 'notes.txt', 'A new untracked file.\n');

  const review = await f.json(['review', run.id, 'work']);
  assert.deepEqual([review.review, review.round, review.attempt, review.agent, review.tier], ['review-work', 1, 1, 'codex', 'standard']);
  assert.deepEqual([review.size.lines, review.size.files, review.size.tier], [3, 3, 'standard']);
  await f.finished(run, 'review-work');
  const saved = readJson(f.taskFile(run, 'review-work'));
  assert.deepEqual([saved.agent, saved.tier, saved.readOnly, saved.cd], ['codex', 'standard', true, wt]);
  assert.deepEqual(saved.reviews, { task: 'work', attempt: 1, round: 1 });
  assert.equal(saved.why, "codex reviews work's claude work, the other model; 3 changed lines in 3 files, no shared module: standard tier");
  assert.ok(readJson(path.join(saved.outDir, 'invocation.json')).argv.includes('--read-only'));

  const brief = briefOf(review.started);
  assert.match(brief, /Fixture task work\./, "the author's brief");
  assert.match(brief, /^\+export const greet/m, 'a committed change');
  assert.match(brief, /^\+Uncommitted line\.$/m, 'an uncommitted change');
  assert.match(brief, /^\+A new untracked file\.$/m, 'a new file');
  assert.match(brief, /Added greet\(\) and its test\./, "the author's report");
  assert.ok(brief.includes('<​fill in: example>'), 'a quoted marker does not stop the start');
  assert.ok(brief.includes(`git -C ${wt} diff `), 'Codex gets the command to see the diff itself');
  for (const rule of [/file and line/, /severity/, /failing input/, /the fix you would make/, /Leave out style/, /`VERDICT: changes`/, /`VERDICT: clean`/]) assert.match(brief, rule);
  // The author's brief is quoted without the notes `start` appended to it; the reviewer's own follow.
  assert.equal(brief.split('\n## Decisions\n').length, 2);
});

test('a Claude reviewer of Codex work gets the diff in its brief; a large diff gets strong on a fast pass, complex on --full, and a later round its own name', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'big', { agent: 'codex', config: { finalMessage: report('Wrote the table.') } });
  await f.finished(run, 'big');
  write(f.repo, 'table.txt', numbered(200));

  const clean = controls({ finalMessage: verdict('Looks good.', 'clean', []) });
  const first = await f.json(['review', run.id, 'big', '--focus', clean]);
  assert.deepEqual([first.review, first.agent, first.tier, first.size.lines, first.size.files, first.mode, first.timeout], ['review-big', 'claude', 'strong', 200, 1, 'fast', '20m']);
  assert.match(first.started.why, /200 changed lines in 1 file, more than the standard tier's 150 lines in 3 files \(fast pass\): strong tier$/);
  const brief = briefOf(first.started);
  assert.match(brief, /^\+line 200$/m);
  assert.match(brief, /no shell, so the diff follows/);
  assert.doesNotMatch(brief, /git -C /);

  await f.finished(run, 'review-big');
  const second = await f.json(['review', run.id, 'big', '--full', '--focus', clean]);
  assert.deepEqual([second.review, second.round, second.tier, second.size.tier, second.mode, second.timeout], ['review-big-2', 2, 'complex', 'complex', 'full', undefined]);
  assert.match(second.started.why, /200 changed lines in 1 file, more than the standard tier's 150 lines in 3 files: complex tier$/);
  assert.deepEqual(readJson(f.taskFile(run, 'review-big-2')).reviews, { task: 'big', attempt: 1, round: 2 });

  await f.finished(run, 'review-big-2');
  const invalid = await f.command(['review', run.id, 'big', '--agent', 'robot'], { code: 2 });
  assert.match(invalid.stderr, /--agent must name the reviewing agent/);
  const refused = await f.command(['review', run.id, 'big', '--full'], { code: 1 });
  assert.match(refused.stderr, /limit reached.*accept.*--full.*ask the user.*--force-round/);
  const third = await f.json(['review', run.id, 'big', '--full', '--force-round', '--tier', 'standard']);
  assert.deepEqual([third.review, third.round, third.tier, third.size.tier], ['review-big-3', 3, 'standard', 'complex']);
  assert.match(third.started.why, /complex tier; --tier standard given$/);
});

test('a small change to a module that other files import is reviewed at the complex tier', async (t) => {
  const f = await fixture(t);
  write(f.repo, 'lib/util.mjs', 'export const one = 1;\n');
  write(f.repo, 'main.mjs', "import { one } from './lib/util.mjs';\nconsole.log(one);\n");
  write(f.repo, 'pkg/helpers.py', 'def helper():\n    return 1\n');
  write(f.repo, 'app.py', 'from pkg import helpers\n');
  write(f.repo, 'solo.mjs', 'export const solo = 1;\n');
  await commit(f, f.repo, 'Add modules');
  const cases = [
    ['lib/util.mjs', 'export const two = 2;\n', 'complex', /with a shared module \(lib\/util\.mjs, imported by main\.mjs\): complex tier/],
    ['pkg/helpers.py', 'TWO = 2\n', 'complex', /with a shared module \(pkg\/helpers\.py, imported by app\.py\): complex tier/],
    ['solo.mjs', 'export const two = 2;\n', 'standard', /1 changed line in 1 file, no shared module: standard tier/],
  ];
  for (const [i, [file, added, tier, why]] of cases.entries()) {
    const run = await f.newRun(`shared-${i}`);
    await f.start(run, 'edit');
    await f.finished(run, 'edit');
    fs.appendFileSync(path.join(f.repo, file), added);
    const review = await f.json(['review', run.id, 'edit']);
    assert.equal(review.tier, tier, file);
    assert.match(review.size.text, why);
    await f.git(['checkout', '--', '.']);
  }

  // A new module that another file imports is shared as well.
  const run = await f.newRun('shared-new');
  await f.start(run, 'edit');
  await f.finished(run, 'edit');
  write(f.repo, 'lib/fresh.mjs', 'export const fresh = 1;\n');
  fs.appendFileSync(path.join(f.repo, 'main.mjs'), "import { fresh } from './lib/fresh.mjs';\n");
  const review = await f.json(['review', run.id, 'edit']);
  assert.equal(review.tier, 'complex');
  assert.match(review.size.text, /2 changed lines in 2 files, with a shared module \(lib\/fresh\.mjs, imported by main\.mjs\): complex tier/);
});

test('a diff too large for the brief is cut at file boundaries, and the top of the brief names every file left out or cut short', async (t) => {
  const f = await fixture(t);
  // About 207 KB of diff for one file, more than the brief holds (about 195 KB).
  const big = Array.from({ length: 4000 }, (_, i) => `a long line of text in the big change, number ${String(i + 1).padStart(5, '0')}`).join('\n') + '\n';

  // One file too large on its own: the brief shows its first part, and names it as cut short.
  const one = await f.newRun('one');
  await f.start(one, 'huge');
  await f.finished(one, 'huge');
  fs.appendFileSync(path.join(f.repo, 'README.md'), big);
  const brief = briefOf((await f.json(['review', one.id, 'huge'])).started);
  const top = brief.indexOf('## Files not shown in full');
  assert.ok(top > 0 && top < brief.indexOf("## The author's brief"), 'named at the top of the brief');
  assert.match(brief, /^- `README\.md` \(\+4000 −0, a 2\d\d KB diff\): cut short: the brief shows its first 19\d KB$/m);
  assert.ok(brief.includes(`\`git -C ${f.repo} diff `) && brief.includes(' -- <file>`'), 'Codex is told to read it with git diff');
  assert.match(brief, /number 00001$/m);
  assert.doesNotMatch(brief, /number 04000$/m);
  assert.match(brief, /This diff leaves out or cuts short 1 file, named under "Files not shown in full"/);
  await f.git(['checkout', '--', '.']);

  // Several files: each that fits is shown whole; one that does not is left out, never cut.
  const two = await f.newRun('two');
  await f.start(two, 'mixed', { agent: 'codex' });
  await f.finished(two, 'mixed');
  fs.appendFileSync(path.join(f.repo, 'README.md'), big);
  write(f.repo, 'small.txt', 'a small new file\n');
  write(f.repo, 'large.txt', big + big);
  const brief2 = briefOf((await f.json(['review', two.id, 'mixed'])).started);
  assert.match(brief2, /^- `README\.md` \(\+4000 −0, a 2\d\d KB diff\): left out$/m);
  assert.match(brief2, /^- `large\.txt` \(new, 8000 lines, 4\d\d KB, not diffed\): left out$/m);
  assert.match(brief2, /^\+a small new file$/m, 'a file that fits is shown whole');
  assert.doesNotMatch(brief2, /number 00001$/m, 'a file left out is not cut short');
  assert.ok(brief2.includes(`Read each of them directly with the Read tool, in \`${f.repo}\`, which holds the author's version`), 'Claude is told to read them');
});

test('an author that worked in a subfolder has the whole checkout reviewed, with paths from its top', async (t) => {
  const f = await fixture(t);
  write(f.repo, 'lib/util.mjs', 'export const one = 1;\n');
  write(f.repo, 'app/main.mjs', "import { one } from '../lib/util.mjs';\n");
  await commit(f, f.repo, 'Add modules');
  const run = await f.newRun();
  const app = path.join(f.repo, 'app');
  await f.start(run, 'sub', { flags: ['--cd', app] });
  await f.finished(run, 'sub');
  fs.appendFileSync(path.join(f.repo, 'lib/util.mjs'), 'export const two = 2;\n');
  write(app, 'new.mjs', 'export const n = 1;\n');
  const review = await f.json(['review', run.id, 'sub']);
  assert.deepEqual([review.size.lines, review.size.files, review.tier], [2, 2, 'complex']);
  assert.match(review.size.text, /lib\/util\.mjs, imported by app\/main\.mjs/);
  assert.match(briefOf(review.started), /`app\/new\.mjs` \(new, \+1 −0\)/);
  assert.equal(readJson(f.taskFile(run, 'review-sub')).cd, app, 'the reviewer works where the author worked');
});

test('rework resumes the author in its own session with the findings, its scope and gates, as a rework; the verdict is recorded once', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const authorBrief = path.join(f.root, 'work-brief.md');
  fs.writeFileSync(authorBrief, `## Goal\n\nParse comma lists.\n\n## Scope\n\nChange only parse.mjs.\n\n## Gates\n\nnode --test parse.test.mjs\n\n## Report\n\nKeep it short.\n${controls({ finalMessage: report('Parsed the input.') })}\n`);
  await f.command(['start', run.id, 'work', '--agent', 'claude', '--tier', 'complex', '--why', 'fixture author', '--brief', authorBrief]);
  const first = await f.finished(run, 'work');
  write(f.repo, 'parse.mjs', 'export const parse = (s) => s.split(",");\n');
  const finding = 'parse.mjs:1 (medium): parse("") returns [""] instead of []; fix: return [] for an empty string.';
  const message = verdict(`1. ${finding}\n\nCommands run: none.`, 'changes', [finding]);
  await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: message })]);
  await f.finished(run, 'review-work');

  // `status` records the reviewer's verdict line as a review round of the author.
  const row = (await f.json(['status', run.id])).tasks.find((task) => task.id === 'work');
  assert.deepEqual(row.reviewRounds.map((r) => [r.round, r.attempt, r.verdict, r.reviewer]), [[1, 1, 'changes', 'review-work']]);
  assert.match(row.reviewRounds[0].note, /^1 finding: parse\.mjs:1 \(medium\)/);

  const rework = await f.json(['rework', run.id, 'work', '--note', 'Fix the empty input only.']);
  assert.deepEqual([rework.from, rework.reviewed, rework.round, rework.started.attempt], ['review-work', 1, 1, 2]);
  await f.finished(run, 'work');
  const saved = readJson(f.taskFile(run, 'work'));
  assert.deepEqual([saved.attemptReason, saved.agent, saved.tier, saved.readOnly], ['rework', 'claude', 'complex', false]);
  assert.deepEqual(saved.reworkFrom, { 2: 'review-work' });
  const argv = readJson(path.join(saved.outDir, 'invocation.json')).argv;
  assert.equal(argv[argv.indexOf('--session') + 1], first.session);
  const brief = briefOf(saved);
  assert.ok(brief.includes(finding));
  assert.match(brief, /Fix the empty input only\./);
  assert.match(brief, /### Scope\n\nChange only parse\.mjs\.\n\n### Gates\n\nnode --test parse\.test\.mjs/);
  assert.doesNotMatch(brief, /Keep it short|VERDICT/);
  assert.equal(roundsOf(run, 'work').length, 1, 'status and rework record the round once');
  assert.equal((await f.json(['status', run.id])).tasks.find((task) => task.id === 'work').attemptReason, 'rework');
});

test('rework refuses a clean review and points to accept, which sees the clean verdict', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'tidy');
  await f.finished(run, 'tidy');
  write(f.repo, 'tidy.txt', 'tidy\n');
  await f.json(['review', run.id, 'tidy', '--focus', controls({ finalMessage: verdict('I found no defect.', 'clean', []) })]);
  await f.finished(run, 'review-tidy');
  await commit(f, f.repo, 'Tidy');

  const accepted = await f.json(['accept', run.id, 'tidy', '--unverified', 'test fixture']);
  assert.equal(accepted.cleanVerdict, true);
  assert.deepEqual(roundsOf(run, 'tidy').map((r) => [r.round, r.attempt, r.verdict, r.reviewer, r.note]), [[1, 1, 'clean', 'review-tidy', null]]);
  const refused = await f.command(['rework', run.id, 'tidy'], { code: 1 });
  assert.match(refused.stderr, /review-tidy found nothing to fix \(VERDICT: clean\), so there is nothing to rework\. Accept tidy instead: .* accept \S+ tidy/);
  assert.equal(readJson(f.taskFile(run, 'tidy')).attempt, 1, 'the author is not resumed');
  assert.equal(roundsOf(run, 'tidy').length, 1);
});

test('rework takes the findings of a reviewer started by hand, and refuses one that found nothing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work', { agent: 'codex' });
  await f.finished(run, 'work');
  const finding = 'a.mjs:2 (high): crashes on null.';
  await f.start(run, 'look', { flags: ['--read-only'], config: { finalMessage: `1. ${finding}\n\n${block([finding])}` } });
  await f.start(run, 'blank', { flags: ['--read-only'], config: { finalMessage: block() } });
  // A clean review that adds a field of its own, such as a summary, is still clean.
  const summary = '```orch-result\n' + JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved: [], summary: 'No defects found.' }) + '\n```';
  await f.start(run, 'tidy', { flags: ['--read-only'], config: { finalMessage: summary } });
  await f.finished(run, 'look');
  await f.finished(run, 'blank');
  await f.finished(run, 'tidy');
  assert.match((await f.command(['rework', run.id, 'work', '--from', 'tidy'], { code: 1 })).stderr, /no verdict line, and no finding/);
  assert.match((await f.command(['rework', run.id, 'work'], { code: 1 })).stderr, /no review of work/);
  assert.match((await f.command(['rework', run.id, 'work', '--from', 'blank'], { code: 1 })).stderr, /no verdict line, and no finding under unresolved/);
  const rework = await f.json(['rework', run.id, 'work', '--from', 'look']);
  assert.equal(rework.started.attempt, 2);
  await f.finished(run, 'work');
  const saved = readJson(f.taskFile(run, 'work'));
  assert.deepEqual([saved.attemptReason, saved.agent, saved.tier], ['rework', 'codex', 'standard']);
  assert.ok(briefOf(saved).includes(finding));
  assert.match(briefOf(saved), /## Which findings to fix\n\nAll of them\./);
  assert.deepEqual(roundsOf(run, 'work').map((r) => [r.verdict, r.reviewer, r.note]), [['changes', 'look', `1 finding: ${finding}`]]);
});

test('rework passes on the findings of the report block with the prose, and --tier to start', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work', { agent: 'codex' });
  await f.finished(run, 'work');
  const listed = 'x.mjs:3 (medium): parse("") throws; fix: return [] for an empty string.';
  const detail = { file: 'y.mjs', line: 7, severity: 'low', input: 'parse(null)', fix: 'guard null' };
  const block2 = JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved: [listed], findings: [detail] });
  const message = `Found two defects; the details are in the block.\n\nVERDICT: changes\n\n\`\`\`orch-result\n${block2}\n\`\`\`\n`;
  await f.start(run, 'look', { flags: ['--read-only'], config: { finalMessage: message } });
  await f.finished(run, 'look');
  const rework = await f.json(['rework', run.id, 'work', '--from', 'look', '--tier', 'complex']);
  assert.equal(rework.started.tier, 'complex');
  await f.finished(run, 'work');
  const saved = readJson(f.taskFile(run, 'work'));
  assert.deepEqual([saved.attempt, saved.attemptReason, saved.agent, saved.tier], [2, 'rework', 'codex', 'complex']);
  assert.equal(saved.why, "rework of look's findings on attempt 1, which ran the standard tier, at the complex tier");
  const brief = briefOf(saved);
  assert.match(brief, /Found two defects; the details are in the block\./);
  assert.ok(brief.includes(`From \`unresolved\`:\n\n- ${listed}`), 'the findings under unresolved');
  assert.ok(brief.includes(`From \`findings\`:\n\n- ${JSON.stringify(detail)}`), 'a finding field of its own');
  assert.doesNotMatch(brief, /VERDICT/);
  assert.ok(!brief.includes(block2), 'the findings, not the raw block');
});

test('review refuses a running task, one with no changes, and a second round while the first runs', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const busy = await f.start(run, 'busy', { config: { hold: true } });
  await f.ready(busy);
  assert.match((await f.command(['review', run.id, 'busy'], { code: 1 })).stderr, /task busy is running; review it once it finishes/);
  f.release(busy);
  await f.finished(run, 'busy');
  assert.match((await f.command(['review', run.id, 'busy'], { code: 1 })).stderr, /busy has no changes since [0-9a-f]{12} .*nothing to review/);
  assert.ok(!fs.existsSync(f.taskFile(run, 'review-busy')));

  // One round at a time: a second review waits for the first.
  write(f.repo, 'busy.txt', 'busy\n');
  const first = (await f.json(['review', run.id, 'busy', '--focus', controls({ hold: true })])).started;
  await f.ready(first);
  assert.match((await f.command(['review', run.id, 'busy'], { code: 1 })).stderr, /review-busy is still reviewing busy/);
  f.release(first);
  await f.finished(run, 'review-busy');
});

test('a delegated agent cannot start a reviewer on a stronger tier than its own', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent');
  await f.start(parent, 'boss', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(parent, 'boss');
  const as = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'boss' };
  const run = await f.newRun('nested', as);
  await f.command(['start', run.id, 'small', '--agent', 'codex', '--tier', 'light', '--why', 'fixture author', '--brief', f.brief('small')], { env: as });
  await f.finished(run, 'small');
  write(f.repo, 'small.txt', 'one line\n');
  const refused = await f.command(['review', run.id, 'small'], { code: 2, env: as });
  assert.match(refused.stderr, /never starts a stronger model than its own/);
  assert.match(refused.stderr, /The diff's size chose the standard tier; --tier picks another\./);
  assert.ok(!fs.existsSync(f.taskFile(run, 'review-small')));
  const light = await f.json(['review', run.id, 'small', '--tier', 'light'], { env: as });
  assert.deepEqual([light.review, light.agent, light.tier], ['review-small', 'claude', 'light']);
});

test('a second rework of a Codex task moves it one tier up, as start does for any follow-up', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work', { agent: 'codex' });
  await f.finished(run, 'work');
  const finding = 'a.mjs:2 (high): crashes on null.';
  for (const [n, name] of [[1, 'look-1'], [2, 'look-2']]) {
    await f.start(run, name, { flags: ['--read-only'], config: { finalMessage: `1. ${finding}\n\n${block([finding])}` } });
    await f.finished(run, name);
    await f.command(['rework', run.id, 'work', '--from', name]);
    await f.finished(run, 'work');
    const saved = readJson(f.taskFile(run, 'work'));
    // One `changes` round keeps the tier; the second is the second counted failure.
    assert.deepEqual([saved.attempt, saved.tier], [n + 1, n === 1 ? 'standard' : 'strong'], `after rework ${n}`);
  }
});

test("a reviewer's brief names the user's review method only with --full when its file exists", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const wt = (await f.json(['worktree', run.id, 'work', '--no-prep'])).path;
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(wt, 'greet.mjs', 'export const greet = (name) => `hi ${name}`;\n');
  await commit(f, wt, 'Add greet');

  await f.json(['review', run.id, 'work', '--full']);
  await f.finished(run, 'review-work');
  assert.doesNotMatch(briefOf(readJson(f.taskFile(run, 'review-work'))), /review method/);

  const method = path.join(f.root, 'method.md');
  fs.writeFileSync(method, '# Code review method\n');
  await f.json(['review', run.id, 'work'], { env: { AGENT_ORCH_REVIEW_METHOD: method } });
  await f.finished(run, 'review-work-2');
  assert.doesNotMatch(briefOf(readJson(f.taskFile(run, 'review-work-2'))), /review method/, 'fast pass does not include the review method');

  await f.json(['review', run.id, 'work', '--full', '--force-round'], { env: { AGENT_ORCH_REVIEW_METHOD: method } });
  await f.finished(run, 'review-work-3');
  const brief = briefOf(readJson(f.taskFile(run, 'review-work-3')));
  assert.match(brief, /## The user's review method/);
  assert.ok(brief.includes(method));
});

test('review defaults to a fast-pass brief with a 20m timeout, and --full restores the thorough brief with no default timeout', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'solo.txt', 'hello\n');

  const fast = await f.json(['review', run.id, 'work']);
  await f.finished(run, 'review-work');
  const fastArgv = readJson(path.join(fast.started.outDir, 'invocation.json')).argv;
  assert.equal(fastArgv[fastArgv.indexOf('--timeout') + 1], '20m', 'fast pass defaults to 20m timeout');
  const fastBrief = briefOf(fast.started);
  for (const text of [
    'This is a fast pass before a human reviews. Spend about 15 minutes',
    'A clean verdict is a normal result.',
    'Report a defect only if it breaks behavior in ordinary use, or if it can lose data, open a security hole for someone who does not already control the machine, give wrong money or health results, or break the base branch',
    'Report at most 5: that is a limit, not a target.',
    'how it happens, in one line',
    'Do not be pedantic. Leave out style, naming, structure, formatting and test-organisation findings',
    'in at most 3 short lines under a `## For the human reviewer` heading, and do not expand on them',
    'Behavior-breaking defects against the brief\'s goal and done criteria',
    'Edits to existing tests that weaken or drop what they checked before.',
    'Whether the checks the author reported cover the change.',
  ]) assert.ok(fastBrief.includes(text), `fast brief includes: ${text}`);
  assert.doesNotMatch(fastBrief, /Error paths and edge cases: empty, missing and malformed input/);

  const customTimeout = await f.json(['review', run.id, 'work', '--timeout', '12m']);
  await f.finished(run, 'review-work-2');
  const customArgv = readJson(path.join(customTimeout.started.outDir, 'invocation.json')).argv;
  assert.equal(customArgv[customArgv.indexOf('--timeout') + 1], '12m', 'caller --timeout overrides the 20m default');

  const full = await f.json(['review', run.id, 'work', '--full', '--force-round']);
  await f.finished(run, 'review-work-3');
  const fullArgv = readJson(path.join(full.started.outDir, 'invocation.json')).argv;
  assert.equal(fullArgv.includes('--timeout'), false, '--full sets no default timeout');
  const fullBrief = briefOf(full.started);
  assert.doesNotMatch(fullBrief, /A clean verdict is a normal result|Do not be pedantic/, '--full keeps its own report rules');
  assert.ok(fullBrief.includes("against its brief and the code around it, and report its defects: behavior that is wrong, missing, or inconsistent with the brief or with the surrounding code."));
  assert.ok(fullBrief.includes(`## What to check

- Each goal and done criterion of the brief: implemented, connected to its callers, and covered by a test that fails without the change.
- Edits to existing tests: each must still check what it checked before.
- Error paths and edge cases: empty, missing and malformed input, failures of what the code calls, and concurrent use.
- Files changed outside the brief's scope.
- The checks the author reported: whether they cover the change, and whether their results support it.`));
  assert.ok(fullBrief.includes(`## Report

Report only defects you reproduced, or can show from the code. Leave out style, naming and formatting notes, and anything you only suspect. For each defect, most severe first, give:

- the file and line;
- its severity: high (wrong results, lost data, a crash or a security hole), medium (a requirement not met, or an edge case that fails), or low (a minor defect with little effect);
- a failing input: the command, input or sequence that shows it, and what happens instead of what should;
- the fix you would make.

Say plainly when you found none. Then list the commands you ran, and what you could not check.`));
  assert.doesNotMatch(fullBrief, /fast pass|For the human reviewer/);
});

test('a large diff that touches a shared module stays at complex even on a fast pass', async (t) => {
  const f = await fixture(t);
  write(f.repo, 'lib/util.mjs', 'export const one = 1;\n');
  write(f.repo, 'main.mjs', "import { one } from './lib/util.mjs';\nconsole.log(one);\n");
  await commit(f, f.repo, 'Add shared module');
  const run = await f.newRun();
  await f.start(run, 'big-shared');
  await f.finished(run, 'big-shared');
  fs.appendFileSync(path.join(f.repo, 'lib/util.mjs'), numbered(200));
  const review = await f.json(['review', run.id, 'big-shared']);
  assert.equal(review.tier, 'complex');
  assert.match(review.size.text, /with a shared module \(lib\/util\.mjs, imported by main\.mjs\): complex tier/);
});

test('rework sends only defects, not For the human reviewer notes, and result on the author shows those notes', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'parse.mjs', 'export const parse = (s) => s.split(",");\n');
  const defect = 'parse.mjs:1 (high): parse("") returns [""] instead of [].';
  const note1 = '- Consider whether parse should trim whitespace around commas.';
  const note2 = '- Check whether callers expect a frozen array.';
  const message = verdict(
    `1. ${defect}\n\n## For the human reviewer\n\n${note1}\n${note2}\n\n## Commands run\n\n- node --test`,
    'changes',
    [defect],
  );
  await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: message })]);
  await f.finished(run, 'review-work');

  const rework = await f.json(['rework', run.id, 'work']);
  await f.finished(run, 'work');
  const reworkBrief = briefOf(readJson(f.taskFile(run, 'work')));
  assert.ok(reworkBrief.includes(defect), 'rework carries the defect');
  assert.ok(!reworkBrief.includes('For the human reviewer'), 'rework strips the human reviewer heading');
  assert.ok(!reworkBrief.includes('trim whitespace'), 'rework strips the human reviewer notes');
  assert.ok(!reworkBrief.includes('frozen array'), 'rework strips all human reviewer notes');

  const resultText = (await f.command(['result', run.id, 'work'])).stdout;
  assert.match(resultText, /## For the human reviewer\n- Consider whether parse should trim whitespace around commas\.\n- Check whether callers expect a frozen array\./);
  const resultJson = await f.json(['result', run.id, 'work']);
  assert.deepEqual(resultJson.humanReviewerNotes, [note1, note2]);
  assert.equal(rework.from, 'review-work');
});

test('review fetches REVIEW.md from the remote default and flags the cached copy offline', async (t) => {
  const f = await fixture(t);
  const upstream = path.join(f.root, 'upstream');
  await f.git(['clone', '-q', f.repo, upstream]);
  await f.git(['-C', upstream, 'switch', '-qc', 'stable']);
  write(upstream, 'REVIEW.md', '# Cached contract.\n');
  await commit(f, upstream, 'Cached rules');
  await f.git(['remote', 'add', 'origin', upstream]);
  await f.git(['fetch', 'origin']);
  await f.git(['remote', 'set-head', 'origin', 'stable']);
  const before = await f.git(['rev-parse', 'origin/stable', 'FETCH_HEAD']);
  write(upstream, 'REVIEW.md', '# Check the stable contract.\n');
  await commit(f, upstream, 'Publish review rules');
  write(f.repo, 'REVIEW.md', 'Branch rule.\n');
  await commit(f, f.repo, 'Different rules on the local branch');
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'feature.txt', 'feature\n');
  const first = await f.json(['review', run.id, 'work']);
  await f.finished(run, first.review);
  assert.equal(await f.git(['rev-parse', 'origin/stable', 'FETCH_HEAD']), before);
  assert.equal(await f.git(['for-each-ref', 'refs/orch']), '');
  assert.match(briefOf(first.started), /From `origin\/HEAD`\.\s+### Check the stable contract\./);
  assert.doesNotMatch(briefOf(first.started), /Branch rule/);

  await f.git(['remote', 'set-url', 'origin', path.join(f.root, 'offline')]);
  const full = await f.json(['review', run.id, 'work', '--full']);
  await f.finished(run, full.review);
  assert.match(briefOf(full.started), /Fetch failed.*local ref `origin\/stable`.*\s+### Cached contract\./);
  assert.doesNotMatch(briefOf(full.started), /Branch rule/);

  await f.git(['remote', 'set-url', 'origin', upstream]);
  await f.git(['-C', upstream, 'rm', '-q', 'REVIEW.md']);
  await commit(f, upstream, 'Remove the rules');
  // Observe the timeout without a timed wait. The real git still runs against the fixture.
  const probe = path.join(f.root, 'fetch-probe.cjs');
  const trace = path.join(f.root, 'fetch.log');
  fs.writeFileSync(probe, `
    const child = require('node:child_process');
    const run = child.spawnSync;
    child.spawnSync = (bin, args, options) => {
      if (bin === 'git' && args.some(a => a === 'fetch' || a === 'ls-remote')) {
        require('node:fs').appendFileSync(process.env.FETCH_LOG, options.timeout + '\\n');
      }
      return run(bin, args, options);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const absent = await f.json(['review', run.id, 'work'], {
    env: { NODE_OPTIONS: `--require=${JSON.stringify(probe)}`, FETCH_LOG: trace },
  });
  await f.finished(run, absent.review);
  assert.doesNotMatch(briefOf(absent.started), /Repository review rules|Branch rule|stable contract|Cached contract/);
  assert.equal(fs.readFileSync(trace, 'utf8'), '5000\n', 'one network call with a five-second timeout');
});

test('after rework the diff starts at the reviewed commit unless --whole is given', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work', { config: { finalMessage: report('Added the feature.') } });
  await f.finished(run, 'work');
  write(f.repo, 'first.txt', 'initial change\n');
  await commit(f, f.repo, 'First version');
  const reviewed = await f.git(['rev-parse', 'HEAD']);
  const first = await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: verdict('Missing fix.', 'changes', ['Missing fix.']) })]);
  await f.finished(run, first.review);
  write(f.repo, 'between.txt', 'before rework\n');
  await commit(f, f.repo, 'Move HEAD before rework');
  await f.json(['rework', run.id, 'work']);
  await f.finished(run, 'work');
  write(f.repo, 'fix.txt', 'fixed\n');
  await commit(f, f.repo, 'Fix');
  const second = await f.json(['review', run.id, 'work']);
  await f.finished(run, second.review);
  const brief = briefOf(second.started);
  assert.ok(brief.includes('Review only the changes since the last reviewed commit `' + reviewed + '`'));
  assert.equal(second.size.files, 2);
  assert.match(brief, /^\+before rework$/m);
  assert.match(brief, /^\+fixed$/m);
  assert.doesNotMatch(brief, /^\+initial change$/m);
  const whole = await f.json(['review', run.id, 'work', '--force-round', '--whole']);
  await f.finished(run, whole.review);
  assert.equal(whole.size.files, 3);
  assert.match(briefOf(whole.started), /^\+initial change$/m);
});

test('only completed reviews with a verdict count toward the limit', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'feature.txt', 'feature\n');
  const clean = verdict('Reviewed.', 'clean', []);
  for (const [status, finalMessage] of [
    ['failed', clean], ['timeout', 'Timed out.'], ['stopped', 'Stopped.'],
    ['completed', 'No verdict.'], ['completed', clean], ['completed', clean],
  ]) {
    const review = await f.json(['review', run.id, 'work', '--focus', controls({ status, finalMessage })]);
    await f.finished(run, review.review);
    if (status !== 'completed') {
      const retry = await f.command(['rework', run.id, 'work'], { code: 1 });
      assert.match(retry.stderr, /review work again/);
    }
  }
  assert.equal(roundsOf(run, 'work').length, 2);
  const refused = await f.command(['review', run.id, 'work'], { code: 1 });
  assert.match(refused.stderr, /limit reached/);
});

test('empty rework points to --whole for the original diff', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'original.txt', 'original\n');
  await commit(f, f.repo, 'Original change');
  const first = await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: verdict('Fix this.', 'changes', ['Fix this.']) })]);
  await f.finished(run, first.review);
  await f.json(['rework', run.id, 'work']);
  await f.finished(run, 'work');
  const empty = await f.command(['review', run.id, 'work'], { code: 1 });
  assert.match(empty.stderr, /no changes since [0-9a-f]{12}.*--whole/);
  const whole = await f.json(['review', run.id, 'work', '--whole']);
  await f.finished(run, whole.review);
  assert.match(briefOf(whole.started), /^\+original$/m);
});

test('offline without a remote HEAD uses local main, never the reviewed branch or checkout', async (t) => {
  const f = await fixture(t);
  write(f.repo, 'REVIEW.md', 'Local main rules.\n');
  await commit(f, f.repo, 'Local rules');
  await f.git(['switch', '-qc', 'feature']);
  write(f.repo, 'REVIEW.md', 'Feature rules.\n');
  await commit(f, f.repo, 'Feature rules');
  await f.git(['remote', 'add', 'origin', path.join(f.root, 'offline')]);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'feature.txt', 'feature\n');
  const review = await f.json(['review', run.id, 'work']);
  await f.finished(run, review.review);
  assert.match(briefOf(review.started), /Fetch failed.*local ref `main`.*\s+Local main rules/);
  assert.doesNotMatch(briefOf(review.started), /Feature rules/);
});

test('risk follows default-branch owners and personal recipes, with a one-review fast override', async (t) => {
  const f = await fixture(t);
  const upstream = path.join(f.root, 'upstream');
  await f.git(['clone', '-q', f.repo, upstream]);
  write(upstream, '.github/CODEOWNERS', '# policy\n*.js @default\n/src/**/gate.js @first @second # important\n/src/skip.js\n');
  write(upstream, 'CODEOWNERS', '* @wrong-location\n');
  await commit(f, upstream, 'Publish ownership');
  await f.git(['remote', 'add', 'origin', upstream]);
  write(f.repo, '.github/CODEOWNERS', '* @branch\n');
  await commit(f, f.repo, 'Different local rules');
  write(f.env.HOME, '.agents/orch-recipes/example.json', JSON.stringify({ match: path.basename(f.repo), riskyPaths: ['checks/**/*.txt'] }));
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'src/gate.js', 'gate\n');
  write(f.repo, 'src/skip.js', 'skip\n');
  write(f.repo, 'checks/sub/test.txt', 'test\n');
  const review = await f.json(['review', run.id, 'work', '--tier', 'standard']);
  await f.finished(run, review.review);
  assert.deepEqual([review.mode, review.tier, review.timeout], ['full', 'complex', undefined]);
  assert.match(briefOf(review.started), /Risky path `src\/gate.js` \(@first, @second\)/);
  const result = await f.json(['result', run.id, 'work']);
  assert.deepEqual(result.humanReviewerNotes, ['Risky path `checks/sub/test.txt` (recipe)', 'Risky path `src/gate.js` (@first, @second)']);
  const fast = await f.json(['review', run.id, 'work', '--fast']);
  await f.finished(run, fast.review);
  assert.deepEqual([fast.mode, fast.tier, fast.timeout], ['fast', 'standard', '20m']);
});

const validationReport = (...validation) => JSON.stringify({
  finalMessage: `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', validation, unresolved: [] })}\n\`\`\``,
});

test('full validation records one round and passes only confirmed findings to rework, preserving the delta', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'before.txt', 'original change\n');
  await commit(f, f.repo, 'First attempt');
  const finalMessage = verdict('## Finding 1\nbefore.txt:7 — return early for empty input.\n\n## Finding 2\nDo not forward this rejected claim', 'changes', ['real defect', 'false alarm']);
  f.env.FAKE_RELAY_CONFIG = validationReport({ id: 1, status: 'confirmed', evidence: 'empty input fails' },
    { id: 2, status: 'not reproduced', evidence: 'guard handles zero' });
  const review = await f.json(['review', run.id, 'work', '--full', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  const validator = await f.finished(run, 'validate-work');
  assert.equal(validator.agent, 'gemini');
  assert.equal(validator.tier, 'standard');
  assert.match(briefOf(validator), /\+original change/);
  assert.match(briefOf(validator), /2\. false alarm/);
  const result = await f.json(['result', run.id, 'work']);
  assert.equal(result.reviewRounds.length, 1);
  assert.deepEqual(roundsOf(run, 'work')[0].validation.notConfirmed, [{ finding: 'false alarm', evidence: 'guard handles zero' }]);
  assert.match(result.humanReviewerNotes.join(' '), /Not confirmed: false alarm — guard handles zero/);
  const rework = await f.json(['rework', run.id, 'work']);
  assert.deepEqual(rework.findings, ['real defect']);
  assert.match(briefOf(rework.started), /empty input fails/);
  assert.match(briefOf(rework.started), /before.txt:7 — return early for empty input/);
  assert.doesNotMatch(briefOf(rework.started), /false alarm|guard handles zero|rejected claim/);
  await f.finished(run, 'work');
  write(f.repo, 'after.txt', 'delta\n');
  const next = await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: verdict('ok', 'clean', []) })]);
  await f.finished(run, next.review);
  assert.equal(next.round, 2);
  assert.equal(next.size.files, 1);
  assert.equal(roundsOf(run, 'work').length, 2);
  assert.match((await f.command(['review', run.id, 'work'], { code: 1 })).stderr, /limit reached/);
});

test('explicit validation rejects incomplete evidence and never forwards unverified findings', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'new.txt', 'change\n');
  const finalMessage = verdict('bad', 'changes', ['one', 'two']);
  f.env.FAKE_RELAY_CONFIG = validationReport({ id: 1, status: 'confirmed', evidence: 'only one checked' });
  const review = await f.json(['review', run.id, 'work', '--validate', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  await f.finished(run, 'validate-work');
  assert.match((await f.command(['rework', run.id, 'work'], { code: 1 })).stderr, /incomplete validation/);
  assert.deepEqual(roundsOf(run, 'work'), []);
  assert.equal(readJson(f.taskFile(run, 'work')).attempt, 1);
});

test('no validation for a clean full review or explicit opt-out', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'new.txt', 'change\n');
  for (const flags of [['--full', '--fast'], ['--validate', '--no-validate']]) {
    await f.command(['review', run.id, 'work', ...flags], { code: 2 });
  }
  const clean = await f.json(['review', run.id, 'work', '--full', '--focus', controls({ finalMessage: verdict('ok', 'clean', []) })]);
  await f.finished(run, clean.review);
  const opted = await f.json(['review', run.id, 'work', '--full', '--no-validate', '--focus', controls({ finalMessage: verdict('bad', 'changes', ['fix']) })]);
  await f.finished(run, opted.review);
  assert.deepEqual(roundsOf(run, 'work').map((r) => r.verdict), ['clean', 'changes']);
  assert.equal(fs.readdirSync(path.join(run.dir, 'tasks')).some((id) => id.startsWith('validate-')), false);
});

test('pending validation blocks rework and only rejected findings yield one clean round', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'new.txt', 'change\n');
  const finalMessage = verdict('bad', 'changes', ['suspected defect']);
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({
    ...JSON.parse(validationReport({ id: 1, status: 'not reproduced', evidence: 'test passes' })), hold: true,
  });
  const review = await f.json(['review', run.id, 'work', '--validate', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  await f.json(['result', run.id, 'work']);
  const validator = readJson(f.taskFile(run, 'validate-work'));
  await f.ready(validator);
  try {
    assert.match((await f.command(['rework', run.id, 'work'], { code: 1 })).stderr, /validation pending/);
    assert.deepEqual(roundsOf(run, 'work'), []);
  } finally {
    f.release(validator);
  }
  await f.finished(run, validator.id);
  assert.match((await f.command(['rework', run.id, 'work'], { code: 1 })).stderr, /no confirmed findings/);
  assert.deepEqual(roundsOf(run, 'work').map((r) => r.verdict), ['clean']);
  assert.equal(readJson(f.taskFile(run, validator.id)).attempt, 1);
});

test('with only two providers validation uses a fresh session and rework can proceed', async (t) => {
  const f = await fixture(t);
  write(f.root, 'probe-bin/agy', '#!/bin/sh\nexit 1\n');
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'change.txt', 'change\n');
  const finalMessage = verdict('change.txt:1 — remove the duplicate.', 'changes', ['duplicate']);
  f.env.FAKE_RELAY_CONFIG = validationReport({ id: 1, status: 'confirmed', evidence: 'two copies' });
  const review = await f.json(['review', run.id, 'work', '--full', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  const validator = await f.finished(run, 'validate-work');
  assert.ok(['claude', 'codex'].includes(validator.agent));
  assert.equal(validator.tier, 'standard');
  const { argv } = readJson(path.join(validator.outDir, 'invocation.json'));
  assert.ok(argv.includes('--read-only'));
  assert.ok(!argv.includes('--session'));
  const rework = await f.json(['rework', run.id, 'work']);
  assert.match(briefOf(rework.started), /change.txt:1 — remove the duplicate/);
  await f.finished(run, 'work');
});

test('a full review with prose alone records changes and reworks without validation', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'change.txt', 'change\n');
  const finalMessage = verdict('change.txt:1 — restore the prefix.', 'changes', []);
  const review = await f.json(['review', run.id, 'work', '--full', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  await f.json(['result', run.id, 'work']);
  assert.deepEqual(roundsOf(run, 'work').map((r) => r.verdict), ['changes']);
  const rework = await f.json(['rework', run.id, 'work']);
  assert.match(briefOf(rework.started), /restore the prefix/);
  assert.equal(fs.existsSync(f.taskFile(run, 'validate-work')), false);
  await f.finished(run, 'work');
});

test('a stale validation lock without a task is recovered on verdict sync', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'change.txt', 'change\n');
  const lock = path.join(run.dir, 'reviews', 'validate-work.md.lock');
  write(run.dir, 'reviews/validate-work.md.lock', '');
  fs.utimesSync(lock, new Date(0), new Date(0));
  const finalMessage = verdict('defect', 'changes', ['duplicate']);
  f.env.FAKE_RELAY_CONFIG = validationReport({ id: 1, status: 'confirmed', evidence: 'two copies' });
  const review = await f.json(['review', run.id, 'work', '--full', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  await f.finished(run, 'validate-work');
  await f.json(['result', run.id, 'work']);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(roundsOf(run, 'work')[0].validation.confirmed[0].finding, 'duplicate');
});

test('catch-all CODEOWNERS entries alone do not escalate root or nested paths', async (t) => {
  const f = await fixture(t);
  const upstream = path.join(f.root, 'upstream');
  await f.git(['clone', '-q', f.repo, upstream]);
  await f.git(['remote', 'add', 'origin', upstream]);
  const run = await f.newRun();
  await f.start(run, 'work');
  await f.finished(run, 'work');
  write(f.repo, 'readme.txt', 'change\n');
  write(f.repo, 'docs/guide.txt', 'change\n');
  for (const pattern of ['*', '/**', '**/*']) {
    write(upstream, 'CODEOWNERS', pattern + ' @everyone\n/src/ @specific\n');
    await commit(f, upstream, 'Update default owner');
    const review = await f.json(['review', run.id, 'work']);
    await f.finished(run, review.review);
    assert.deepEqual([review.mode, review.tier], ['fast', 'standard']);
    assert.doesNotMatch(briefOf(review.started), /Risky path/);
  }
});

async function reviewedTask(t, config = {}, resolveAuthor = false) {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'work', resolveAuthor ? { config: { finalMessage: 'NEEDS DECISION: Keep the old route?' } } : {});
  await f.finished(run, 'work');
  if (resolveAuthor) await f.command(['resolve', run.id, 'work', '--note', 'keep the route']);
  write(f.repo, 'change.txt', 'change\n');
  const finalMessage = verdict('check the input', 'changes', ['one', 'two']);
  f.env.FAKE_RELAY_CONFIG = JSON.stringify(config);
  const review = await f.json(['review', run.id, 'work', '--validate', '--focus', controls({ finalMessage })]);
  await f.finished(run, review.review);
  const validator = readJson(f.taskFile(run, 'validate-work'));
  if (config.hold) await f.ready(validator);
  else await f.finished(run, validator.id);
  delete f.env.FAKE_RELAY_CONFIG;
  return { f, run, validator };
}

test('validation warning follows only its author and stops on explicit closure', async (t) => {
  const { f, run } = await reviewedTask(t);
  const warning = /incomplete validation/;
  for (const cmd of ['status', 'recover']) {
    assert.match((await f.command([cmd, run.id])).stderr, warning);
  }
  const start = await f.command(['start', run.id, 'other', '--agent', 'claude', '--tier', 'standard',
    '--why', 'another task', '--brief', f.brief('other')]);
  assert.doesNotMatch(start.stderr, warning);
  await f.finished(run, 'other');
  assert.doesNotMatch((await f.command(['result', run.id, 'other'])).stderr, warning);
  assert.match((await f.command(['result', run.id, 'work'])).stderr, warning);
  await f.command(['close', run.id, 'work']);
  assert.doesNotMatch((await f.command(['status', run.id])).stderr, warning);
});

test('validation warning stops after acceptance, validator resolution or reviewer closure', async (t) => {
  for (const cmd of ['resolve', 'accept', 'close']) {
    const { f, run, validator } = await reviewedTask(t, { status: 'failed' });
    assert.match((await f.command(['status', run.id])).stderr, /incomplete validation/);
    if (cmd === 'resolve') await f.command(['resolve', run.id, validator.id, '--note', 'checked manually']);
    else if (cmd === 'close') await f.command(['close', run.id, 'review-work']);
    else {
      await commit(f, f.repo, 'Save the reviewed change');
      await f.command(['accept', run.id, 'work', '--unverified', 'checked manually']);
    }
    assert.doesNotMatch((await f.command(['recover', run.id])).stderr, /incomplete validation/);
  }
});

test('failed validation offers a retry or explicit unvalidated rework even after close', async (t) => {
  const { f, run, validator } = await reviewedTask(t);
  const failure = await f.command(['rework', run.id, 'work'], { code: 1 });
  assert.match(failure.stderr, /start .*validate-work.*--read-only/);
  assert.match(failure.stderr, /--allow-unvalidated/);
  await f.command(['close', run.id, validator.id]);
  assert.doesNotMatch((await f.command(['status', run.id])).stderr, /incomplete validation/);
  await f.command(['close', run.id, 'review-work']);
  const rework = await f.json(['rework', run.id, 'work', '--allow-unvalidated']);
  assert.deepEqual(rework.findings, ['one', 'two']);
  assert.equal(roundsOf(run, 'work')[0].verdict, 'changes');
  await f.finished(run, 'work');
});

const checkedPair = JSON.parse(validationReport({ id: 1, status: 'confirmed', evidence: 'empty input fails' },
  { id: 2, status: 'not reproduced', evidence: 'guard handles zero' }));

test('validation can rerun from its saved brief after closure', async (t) => {
  const { f, run, validator } = await reviewedTask(t);
  await f.command(['close', run.id, validator.id]);
  await f.command(['start', run.id, validator.id, '--agent', validator.agent, '--read-only', '--brief', validator.briefSource],
    { env: { FAKE_RELAY_CONFIG: JSON.stringify(checkedPair) } });
  await f.finished(run, validator.id);
  const rework = await f.json(['rework', run.id, 'work', '--allow-unvalidated']);
  assert.deepEqual(rework.findings, ['one']);
  await f.finished(run, 'work');
});

test('validation after resolving an author decision still warns about missing evidence', async (t) => {
  const { f, run } = await reviewedTask(t, { status: 'failed' }, true);
  for (const args of [['status', run.id], ['recover', run.id], ['result', run.id, 'work']]) {
    assert.match((await f.command(args)).stderr, /incomplete validation/);
  }
});

test('validation requires explicit rework to use evidence after a tripwire-only failure', async (t) => {
  for (const failure of [
    { terminalReason: 'read_only_violation', error: 'read-only violation: output.txt' },
    { error: 'read-only violation: the worktree or index changed during the Antigravity run' },
    { error: 'agent failed' },
  ]) {
    const { f, run, validator } = await reviewedTask(t, { ...checkedPair, status: 'failed', readOnlyViolation: true, ...failure });
    assert.equal(readJson(path.join(validator.outDir, 'result.json')).status, 'failed');
    if (failure.error === 'agent failed') {
      assert.deepEqual(roundsOf(run, 'work'), []);
      continue;
    }
    assert.deepEqual(roundsOf(run, 'work'), []);
    const refused = await f.command(['rework', run.id, 'work'], { code: 1 });
    assert.ok(refused.stderr.includes(failure.error));
    assert.match(refused.stderr, /--allow-unvalidated/);
    assert.equal(readJson(f.taskFile(run, 'work')).attempt, 1);
    const allowed = await f.command(['rework', run.id, 'work', '--allow-unvalidated', '--json']);
    assert.ok(allowed.stderr.includes(failure.error));
    const rework = JSON.parse(allowed.stdout);
    assert.deepEqual(rework.findings, ['one']);
    assert.match(briefOf(rework.started), /empty input fails/);
    await f.finished(run, 'work');
    assert.ok((await f.command(['result', run.id, 'work'])).stdout.includes(failure.error));
  }
});

test('late validation after a forced start records evidence against the reviewed attempt', async (t) => {
  const { f, run, validator } = await reviewedTask(t, { ...checkedPair, hold: true });
  try {
    await f.start(run, 'work', { flags: ['--force'] });
    await f.finished(run, 'work');
  } finally {
    f.release(validator);
  }
  await f.finished(run, validator.id);
  const rounds = roundsOf(run, 'work');
  assert.deepEqual(rounds.map((r) => r.attempt), [1]);
  assert.equal(rounds[0].validation.confirmed[0].evidence, 'empty input fails');
  assert.match((await f.command(['result', run.id, 'work'])).stdout, /Not confirmed: two — guard handles zero/);
});

test('result warns about changed files even when a read-only task timed out', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'probe', { agent: 'gemini', flags: ['--read-only'],
    config: { status: 'timeout', readOnlyViolation: true, error: 'agy timed out after 10m' } });
  await f.finished(run, 'probe');
  const result = await f.command(['result', run.id, 'probe']);
  assert.match(result.stdout, /WARNING: readOnlyViolation=true; the read-only run changed files/);
});

test('pending validation blocks start until forced, even after reading the author result', async (t) => {
  const { f, run, validator } = await reviewedTask(t, { hold: true });
  try {
    await f.json(['result', run.id, 'work']);
    const args = ['start', run.id, 'work', '--agent', 'claude', '--brief', f.brief('again')];
    assert.match((await f.command(['rework', run.id, 'work', '--allow-unvalidated'], { code: 1 })).stderr, /validation pending/);
    assert.match((await f.command(args, { code: 1 })).stderr, /validation pending.*validate-work.*--force/);
    assert.equal(readJson(f.taskFile(run, 'work')).attempt, 1);
    await f.command([...args, '--force']);
    assert.equal(readJson(f.taskFile(run, 'work')).attempt, 2);
  } finally {
    f.release(validator);
  }
  await f.finished(run, validator.id);
  assert.doesNotMatch((await f.command(['status', run.id])).stderr, /incomplete validation/);
});

test('start and rework warn about a running command in the same worktree only for writers', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const subdir = path.join(f.repo, 'tests');
  fs.mkdirSync(subdir);
  await f.json(['start', run.id, 'suite', '--agent', 'command', '--cd', subdir, '--why', 'test fixture', '--',
    process.execPath, '-e', 'setTimeout(() => {}, 30000)']);
  try {
    const author = await f.start(run, 'work');
    assert.match(author.warnings.join(' '), /command.*suite/);
    await f.finished(run, 'work');
    write(f.repo, 'change.txt', 'change\n');
    const review = await f.json(['review', run.id, 'work', '--focus', controls({ finalMessage: verdict('fix', 'changes', ['one']) })]);
    assert.doesNotMatch((review.warnings || []).join(' '), /command.*suite/);
    await f.finished(run, review.review);
    const rework = await f.json(['rework', run.id, 'work']);
    assert.match(rework.warnings.join(' '), /command.*suite/);
    await f.finished(run, 'work');
  } finally {
    await f.command(['close', run.id, 'suite']);
  }
});

test('rework keeps --force independent of --allow-unvalidated', async (t) => {
  const { f, run } = await reviewedTask(t);
  const args = ['rework', run.id, 'work'];
  assert.match((await f.command([...args, '--force'], { code: 1 })).stderr, /incomplete validation/);
  const writer = await f.start(run, 'writer', { config: { hold: true } });
  try {
    await f.ready(writer);
    const blocked = await f.command([...args, '--allow-unvalidated'], { code: 1 });
    assert.match(blocked.stderr, /writer is already writing/);
    const rework = await f.json([...args, '--force', '--allow-unvalidated']);
    assert.deepEqual(rework.findings, ['one', 'two']);
    await f.finished(run, 'work');
  } finally {
    f.release(writer);
  }
});

test('review and rework accept --force for the parallel task limit without bypassing --force-round', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('force-limit');
  const env = { AGENT_ORCH_DEPTH: '1' };
  const brief = path.join(f.root, 'author.md');
  fs.writeFileSync(brief, 'Fixture author task.\n');
  await f.command(['start', run.id, 'work', '--agent', 'claude', '--tier', 'standard', '--why', 'fixture author', '--brief', brief], { env: { ...env, FAKE_RELAY_CONFIG: JSON.stringify({ finalMessage: report('Made a change.') }) } });
  await f.finished(run, 'work');
  write(f.repo, 'change.txt', 'change\n');

  const holders = [];
  for (let i = 0; i < 6; i += 1) {
    const id = `hold-${i}`;
    holders.push(id);
    await f.start(run, id, { config: { hold: true }, flags: ['--read-only'], env });
  }
  try {
    const limitReview = await f.command(['review', run.id, 'work', '--full'], { code: 1, env });
    assert.match(limitReview.stderr, /6 tasks already running \(limit 6\); wait for one, or pass --force/);
    const changes = controls({ finalMessage: verdict('Found a bug.', 'changes', ['change.txt:1 bug']) });
    const r1 = await f.json(['review', run.id, 'work', '--full', '--force', '--no-validate', '--focus', changes], { env });
    assert.equal(r1.review, 'review-work');
    await f.finished(run, 'review-work');

    const limitRework = await f.command(['rework', run.id, 'work'], { code: 1, env });
    assert.match(limitRework.stderr, /6 tasks already running \(limit 6\); wait for one, or pass --force/);
    const rw = await f.json(['rework', run.id, 'work', '--force'], { env });
    assert.equal(rw.task, 'work');
    await f.finished(run, 'work');

    const r2 = await f.json(['review', run.id, 'work', '--force', '--whole', '--focus', controls({ finalMessage: verdict('Looks good.', 'clean', []) })], { env });
    assert.equal(r2.review, 'review-work-2');
    await f.finished(run, 'review-work-2');

    const roundRefused = await f.command(['review', run.id, 'work', '--full', '--force'], { code: 1, env });
    assert.match(roundRefused.stderr, /limit reached.*--force-round/);
    const stillFull = await f.command(['review', run.id, 'work', '--whole', '--force-round'], { code: 1, env });
    assert.match(stillFull.stderr, /6 tasks already running .*pass --force/);
  } finally {
    await f.command(['close', run.id, '--all']);
  }
});

test('rework --force forwards --force when launching mandatory validation at capacity', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('rework-force-validate');
  const env = { AGENT_ORCH_DEPTH: '1' };
  const brief = path.join(f.root, 'author.md');
  fs.writeFileSync(brief, 'Fixture author task.\n');
  await f.command(['start', run.id, 'work', '--agent', 'claude', '--tier', 'standard', '--why', 'fixture author', '--brief', brief], { env: { ...env, FAKE_RELAY_CONFIG: JSON.stringify({ finalMessage: report('Made a change.') }) } });
  await f.finished(run, 'work');
  write(f.repo, 'change.txt', 'change\n');

  for (let i = 0; i < 6; i += 1) {
    await f.start(run, `hold-${i}`, { config: { hold: true }, flags: ['--read-only'], env });
  }
  try {
    const changes = controls({ finalMessage: verdict('Found a bug.', 'changes', ['change.txt:1 bug']) });
    const r1 = await f.json(['review', run.id, 'work', '--full', '--force', '--focus', changes], { env });
    // Poll result.json directly so status's verdict sync does not start validate-work at depth 0.
    const resultFile = path.join(r1.started.outDir, 'result.json');
    for (let i = 0; i < 100 && !fs.existsSync(resultFile); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(resultFile), true, 'review-work did not finish');

    const refused = await f.command(['rework', run.id, 'work'], { code: 1, env });
    assert.match(refused.stderr, /6 tasks already running \(limit 6\); wait for one, or pass --force/);
    assert.equal(fs.existsSync(f.taskFile(run, 'validate-work')), false);

    const pending = await f.command(['rework', run.id, 'work', '--force'], { code: 1, env });
    assert.match(pending.stderr, /validation pending; wait for validate-work/);
    assert.doesNotMatch(pending.stderr, /pass --force/);
    assert.equal(fs.existsSync(f.taskFile(run, 'validate-work')), true);
  } finally {
    await f.command(['close', run.id, '--all']);
  }
});
