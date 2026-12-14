import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';
import { attentionOf, byUrgency, heldAttention } from '../scripts/lib/dashboard-state.mjs';

const CLI = new URL('../scripts/orch.mjs', import.meta.url).pathname;
function runOrch(f, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: f.repo, env: { ...f.env, ...extraEnv } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function entry(f, id, extra = {}, config = {}) {
  return {
    id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}/`], files: 2, dependsOn: [],
    agent: 'claude', tier: 'standard', why: 'Fixture assessment', readOnly: false,
    checkpoint: `failing test for ${id} committed`, check: 'node --test', brief: f.brief(id, config), ...extra,
  };
}

function planFile(f, name, plan) {
  const file = path.join(f.root, `${name}.json`);
  writeJson(file, plan);
  return file;
}

async function commit(f, dir, file = 'work.txt', content = 'work\n', when = new Date().toISOString()) {
  fs.writeFileSync(path.join(dir, file), content);
  await f.git(['-C', dir, 'add', file]);
  execFileSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', `Add ${file}`], {
    env: { ...f.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
  });
  return f.git(['-C', dir, 'rev-parse', 'HEAD']);
}

function ageBranchRef(f, dir, branch, msAgo) {
  const rel = execFileSync('git', ['-C', dir, 'rev-parse', '--git-path', `refs/heads/${branch}`], { env: f.env, encoding: 'utf8' }).trim();
  const full = path.resolve(dir, rel);
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(full, when, when);
}

test('plan and plan --check require checkpoint at strong/complex/frontier and whole on sole complex/frontier write tasks, and accept files: 0 on read-only tasks', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const noCheckpoint = {
    goal: 'Ship feature',
    tasks: [
      entry(f, 's-task', { tier: 'strong', checkpoint: undefined }),
      entry(f, 'c-task', { tier: 'complex', checkpoint: undefined }),
      entry(f, 'f-task', { tier: 'frontier', checkpoint: undefined }),
      entry(f, 'ro-complex', { type: 'research', tier: 'complex', readOnly: true, owns: [], files: undefined, checkpoint: undefined }),
    ],
  };
  const soleComplex = {
    goal: 'Ship feature',
    tasks: [
      entry(f, 'explore', { type: 'research', readOnly: true, owns: [], files: undefined, checkpoint: undefined }),
      entry(f, 'monolith', { tier: 'complex' }),
    ],
  };
  const soleFrontier = { goal: 'Ship feature', tasks: [entry(f, 'giant', { tier: 'frontier' })] };
  const badFields = {
    goal: 'Bad fields',
    tasks: [
      entry(f, 'zero-files', { files: 0 }),
      entry(f, 'float-files', { files: 2.5 }),
      entry(f, 'neg-ro', { type: 'research', readOnly: true, owns: [], files: -1, checkpoint: undefined }),
      entry(f, 'multiline-whole', { tier: 'complex', whole: 'line one\nline two' }),
      entry(f, 'multiline-cp', { tier: 'strong', checkpoint: 'line one\nline two' }),
    ],
  };

  for (const flags of [[], ['--check']]) {
    const rCp = await f.command(['plan', run.id, planFile(f, 'no-cp', noCheckpoint), ...flags], { code: 1 });
    assert.match(rCp.stderr, /task s-task: at strong tier needs a "checkpoint"/);
    assert.match(rCp.stderr, /task c-task: at complex tier needs a "checkpoint"/);
    assert.match(rCp.stderr, /task f-task: at frontier tier needs a "checkpoint"/);
    assert.doesNotMatch(rCp.stderr, /ro-complex/);

    const rComplex = await f.command(['plan', run.id, planFile(f, 'complex', soleComplex), ...flags], { code: 1 });
    assert.match(rComplex.stderr, /task monolith: is the plan's only write task at complex tier; split it into smaller tasks.*references\/plan\.md, "How to split the work"/);

    const rFrontier = await f.command(['plan', run.id, planFile(f, 'frontier', soleFrontier), ...flags], { code: 1 });
    assert.match(rFrontier.stderr, /task giant: is the plan's only write task at frontier tier; split it into smaller tasks.*references\/plan\.md, "How to split the work"/);

    const rBad = await f.command(['plan', run.id, planFile(f, 'bad', badFields), ...flags], { code: 1 });
    assert.match(rBad.stderr, /task zero-files: files must be a positive whole number/);
    assert.match(rBad.stderr, /task float-files: files must be a positive whole number/);
    assert.match(rBad.stderr, /task neg-ro: files must be a non-negative whole number/);
    assert.match(rBad.stderr, /task multiline-whole: whole must be a single non-empty line/);
    assert.match(rBad.stderr, /task multiline-cp: checkpoint must be a single non-empty line/);
  }
  assert.equal(fs.existsSync(path.join(run.dir, 'plan.json')), false);

  // Read-only task with files: 0 is accepted by both plan and plan --check.
  const roZero = {
    goal: 'Investigate only',
    tasks: [entry(f, 'inspect', { type: 'research', readOnly: true, owns: [], files: 0, checkpoint: undefined })],
  };
  for (const flags of [['--check'], []]) {
    await f.command(['plan', run.id, planFile(f, 'ro-zero', roZero), ...flags]);
  }

  // Two complex write tasks with checkpoints, or a sole standard write task, pass without whole.
  const okStandard = { goal: 'Small change', tasks: [entry(f, 'small', { files: 5, owns: ['a/', 'b/', 'c/'], tier: 'standard' })] };
  assert.match((await f.command(['plan', run.id, planFile(f, 'ok-std', okStandard), '--check'])).stdout, /checked only/);

  const okTwoComplex = { goal: 'Split feature', tasks: [entry(f, 'part-a', { tier: 'complex' }), entry(f, 'part-b', { tier: 'complex' })] };
  const okOut = await f.command(['plan', run.id, planFile(f, 'ok-two', okTwoComplex), '--check']);
  assert.doesNotMatch(okOut.stdout, /no file count named|no checkpoint named|large write/);

  // Adding `whole` accepts a sole complex write task and silences the large-task note; `plan` and `status` show the reason.
  const withWhole = {
    goal: 'Tightly coupled refactor',
    tasks: [entry(f, 'coupled', {
      tier: 'complex', files: 8, owns: ['a/', 'b/', 'c/', 'd/'],
      whole: 'atomic schema rename across all four modules cannot build apart',
    })],
  };
  const checked = await f.command(['plan', run.id, planFile(f, 'whole', withWhole), '--check']);
  assert.match(checked.stdout, /kept whole:\n  coupled: atomic schema rename across all four modules cannot build apart/);
  assert.doesNotMatch(checked.stdout, /large write/);
  const recorded = await f.command(['plan', run.id, planFile(f, 'whole', withWhole)]);
  assert.match(recorded.stdout, /kept whole:\n  coupled: atomic schema rename across all four modules cannot build apart/);

  const statusText = (await f.command(['status', run.id])).stdout;
  assert.match(statusText, /coupled\s+ready\s+whole: atomic schema rename across all four modules cannot build apart/);
  const statusJson = await f.json(['status', run.id]);
  assert.equal(statusJson.plannedTasks[0].whole, 'atomic schema rename across all four modules cannot build apart');
});

test('plan and plan --check note missing files, missing checkpoint on lighter tiers, and oversized write tasks without refusing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const plan = {
    goal: 'Notes without refusal',
    tasks: [
      entry(f, 'light-nocp', { tier: 'light', checkpoint: undefined, files: 2 }),
      entry(f, 'std-nofiles', { tier: 'standard', files: undefined }),
      entry(f, 'many-files', { tier: 'standard', files: 6 }),
      entry(f, 'many-owns', { tier: 'standard', owns: ['a/', 'b/', 'c/', 'd/'], files: 4 }),
      entry(f, 'reader', { type: 'research', readOnly: true, owns: [], files: undefined, checkpoint: undefined }),
    ],
  };
  const file = planFile(f, 'notes', plan);
  for (const flags of [['--check'], []]) {
    const out = await f.command(['plan', run.id, file, ...flags]);
    assert.match(out.stdout, /no checkpoint named \(add "checkpoint": the first result to commit and check early\): light-nocp\n/);
    assert.doesNotMatch(out.stdout, /no checkpoint named[^\n]*reader\b/);
    assert.match(out.stdout, /no file count named \(add "files": expected files to change\): std-nofiles\n/);
    assert.doesNotMatch(out.stdout, /no file count named[^\n]*light-nocp\b|no file count named[^\n]*reader\b/);
    assert.match(out.stdout, /large write tasks \(split along seams — references\/plan\.md, "How to split the work" — or add "whole": "<why>"\): many-files \(6 files\), many-owns \(4 owned paths\)/);
  }
  assert.ok(fs.existsSync(path.join(run.dir, 'plan.json')));
});

test('historical saved plans with non-string whole, checkpoint or files do not crash status or dispatch', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  writeJson(path.join(run.dir, 'plan.json'), {
    goal: 'Legacy saved plan',
    tasks: [
      {
        id: 'legacy', goal: 'Old task', type: 'implement', owns: ['src/legacy/'], dependsOn: [],
        agent: 'claude', tier: 'standard', why: 'Old plan', readOnly: false,
        whole: true, checkpoint: 42, files: 'many', brief: f.brief('legacy'),
      },
    ],
  });
  const text = (await f.command(['status', run.id])).stdout;
  assert.match(text, /legacy\s+ready/);
  assert.doesNotMatch(text, /whole: true/);
  const json = await f.json(['status', run.id]);
  assert.equal(json.plannedTasks[0].whole, undefined);
  await f.command(['dispatch', run.id, '--dry-run']);
});

test('brief carries checkpoint for every write-mode type without interpolating prose into shell commands, and start appends nesting note', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const hazardous = 'test `$TARGET` and $(uname) committed';
  const plan = {
    goal: 'Carry checkpoint',
    tasks: [
      entry(f, 'build', { tier: 'strong', checkpoint: hazardous, brief: 'briefs/build.md' }),
      entry(f, 'write-review', { type: 'review', readOnly: false, owns: ['docs/rev/'], checkpoint: 'review patch committed', brief: 'briefs/write-review.md' }),
      entry(f, 'write-research', { type: 'research', readOnly: false, owns: ['docs/res/'], checkpoint: 'notes table committed', brief: 'briefs/write-research.md' }),
      entry(f, 'ro-review', { type: 'review', readOnly: true, owns: [], files: undefined, checkpoint: 'ignored', brief: 'briefs/ro-review.md' }),
      entry(f, 'ro-research', { type: 'research', readOnly: true, owns: [], files: undefined, checkpoint: 'ignored', brief: 'briefs/ro-research.md' }),
    ],
  };
  await f.command(['plan', run.id, planFile(f, 'cp-plan', plan)]);

  const drafted = await f.json(['brief', run.id, 'build']);
  const buildText = fs.readFileSync(drafted.path, 'utf8');
  assert.match(buildText, /## First checkpoint\n\ntest `\$TARGET` and \$\(uname\) committed/);
  // Checkpoint prose stays outside the shell command so $TARGET and backticks cannot expand.
  const tellCmd = buildText.match(/`node [^`]+ tell [^`]+`/);
  assert.ok(tellCmd, 'brief contains tell command');
  assert.doesNotMatch(tellCmd[0], /\$TARGET|\$\(uname\)/);
  assert.match(buildText, /full suite is the orchestrator.s command task[\s\S]*Leave builds, long gates and slow app starts to the orchestrator\. Only if you need the result to\s+finish, start a command task .*--agent command.*in your own run and park until it ends/);
  assert.doesNotMatch(buildText, /\{\{checkpoint\}\}/);

  for (const [id, cp] of [['write-review', 'review patch committed'], ['write-research', 'notes table committed']]) {
    const out = await f.json(['brief', run.id, id]);
    const text = fs.readFileSync(out.path, 'utf8');
    assert.match(text, new RegExp(`## First checkpoint\\n\\n${cp}`));
    assert.doesNotMatch(text, /\{\{checkpoint\}\}/);
  }
  for (const id of ['ro-review', 'ro-research']) {
    const out = await f.json(['brief', run.id, id]);
    assert.doesNotMatch(fs.readFileSync(out.path, 'utf8'), /## First checkpoint|\{\{checkpoint\}\}/);
  }

  const task = await f.start(run, 'other', { flags: ['--unplanned'] });
  await f.finished(run, 'other');
  const sent = fs.readFileSync(path.join(task.outDir, 'orch-brief.md'), 'utf8');
  assert.match(sent, /## Delegating further[\s\S]*Run only focused tests that take a few minutes at most\./);
});

test('held flag omits field when unheld, wakes once per attempt (including under concurrency), clears on old-dated commit, and re-flags when tip ages', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const plan = {
    goal: 'Held with checkpoint',
    tasks: [
      entry(f, 'writer', { tier: 'strong', checkpoint: 'failing parser test committed' }, { hold: true }),
      entry(f, 'other', { tier: 'standard' }),
    ],
  };
  await f.command(['plan', run.id, planFile(f, 'held-plan', plan)]);
  const wt = await f.json(['worktree', run.id, 'writer', '--no-prep']);
  const task = await f.start(run, 'writer', { config: { hold: true } });
  await f.ready(task);

  // Fresh task: no `held` field at all in status or wait JSON.
  const fresh = (await f.json(['status', run.id])).tasks[0];
  assert.equal('held' in fresh, false);
  const freshWait = await f.json(['wait', run.id, '--timeout', '50ms'], { code: 3 });
  assert.equal('held' in freshWait.tasks[0], false);
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /held /);

  // Backdate startedAt by 50 minutes with no commits on the branch -> held under default 45m.
  const fiftyMinAgo = new Date(Date.now() - 50 * 60_000).toISOString();
  writeJson(f.taskFile(run, 'writer'), { ...readJson(f.taskFile(run, 'writer')), startedAt: fiftyMinAgo });

  const heldRow = (await f.json(['status', run.id])).tasks[0];
  assert.ok(heldRow.held, 'task should be flagged as held');
  assert.equal(heldRow.held.since, fiftyMinAgo);
  assert.equal(heldRow.held.checkpoint, 'failing parser test committed');
  assert.ok(heldRow.held.ms >= 49 * 60_000);
  assert.match((await f.command(['status', run.id])).stdout, /held 50m\d\ds · /);
  assert.match((await f.command(['watch', run.id, '--once'])).stdout, /held 50m\d\ds · /);

  // Dashboard shows held with the missed checkpoint in the attention lane.
  const board = await f.dashboard();
  const state1 = await board.json('/api/state');
  const sec1 = state1.find((s) => s.tasks.some((r) => r.id === 'writer'));
  assert.ok(sec1, 'section present on dashboard');
  assert.deepEqual(
    sec1.attention.map((a) => [a.id, a.kind, a.label]),
    [['writer', 'held', 'held']],
  );
  assert.match(sec1.attention[0].reason, /^no new commit for 50m\d\ds; missed checkpoint: failing parser test committed$/);

  // AGENT_ORCH_HOLD_AFTER=0 turns it off completely and omits `held` from JSON.
  const offRow = (await f.json(['status', run.id], { env: { AGENT_ORCH_HOLD_AFTER: '0' } })).tasks[0];
  assert.equal('held' in offRow, false);
  const offWait = await f.json(['wait', run.id, '--timeout', '50ms'], { code: 3, env: { AGENT_ORCH_HOLD_AFTER: '0' } });
  assert.equal('held' in offWait.tasks[0], false);

  // Two overlapping owner waits race: exactly ONE claims the hold and returns exit 5; the other returns exit 3.
  const [w1, w2] = await Promise.all([
    runOrch(f, ['wait', run.id, '--timeout', '150ms']),
    runOrch(f, ['wait', run.id, '--timeout', '150ms']),
  ]);
  const codes = [w1.code, w2.code].sort();
  assert.deepEqual(codes, [3, 5], `expected exactly one exit 5 and one exit 3, got ${codes}`);
  const winner = w1.code === 5 ? w1 : w2;
  const loser = w1.code === 5 ? w2 : w1;
  assert.match(winner.stdout, /writer: held — no new commit for 50m\d\ds; missed checkpoint: failing parser test committed/);
  assert.match(winner.stdout, /writer: held for 50m\d\ds with no new commit \(missed checkpoint: failing parser test committed\); split it, steer it .*, or leave it/);
  assert.match(winner.stdout, /\(a task needs attention\)/);
  assert.doesNotMatch(loser.stdout, /split it, steer it/);

  // Subsequent wait on the same attempt does NOT repeat `held` in attention JSON or print the action hint,
  // while `status` still keeps the ongoing hold.
  const repeatText = await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });
  assert.doesNotMatch(repeatText.stdout, /writer: held —|split it, steer it/);
  const repeatJson = await f.json(['wait', run.id, '--timeout', '50ms'], { code: 3 });
  assert.deepEqual(repeatJson.attention.filter((a) => a.kind === 'held'), []);
  assert.ok((await f.json(['status', run.id])).tasks[0].held, 'ongoing hold remains in status');

  // Landing a commit WITH AN OLD COMMITTER DATE (2020-01-01) still clears the hold immediately
  // because the branch tip changed now, not in 2020.
  await commit(f, task.cd, 'progress.txt', 'committed progress\n', '2020-01-01T00:00:00Z');
  const cleared = (await f.json(['status', run.id])).tasks[0];
  assert.equal('held' in cleared, false, 'old-dated new tip must clear hold immediately');
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /held /);
  await eventually(async () => {
    const state2 = await board.json('/api/state');
    const sec2 = state2.find((s) => s.tasks.some((r) => r.id === 'writer'));
    return sec2 && sec2.attention.length === 0;
  }, 'dashboard did not clear held attention after commit');

  // Later, once the branch tip itself has not moved for >45m, the hold re-engages (measured by tip change time).
  ageBranchRef(f, task.cd, wt.branch, 50 * 60_000);
  const reheld = (await f.json(['status', run.id])).tasks[0];
  assert.ok(reheld.held, 'aging the branch tip past threshold re-engages hold');

  f.release(task);
  await f.finished(run, 'writer');

  // Attempt 2: fresh tip change stays unheld; aging the tip past threshold mid-wait wakes wait once for attempt 2.
  const attempt2 = await f.start(run, 'writer', { config: { hold: true } });
  await f.ready(attempt2);
  await commit(f, attempt2.cd, 'attempt2.txt', 'attempt 2 work\n', '2020-01-01T00:00:00Z');
  assert.equal('held' in (await f.json(['status', run.id])).tasks[0], false, 'fresh attempt-2 commit is not held');

  const midWait = await f.waitAfterPoll([run.id, '--timeout', '0'], async () => {
    const rec = readJson(f.taskFile(run, 'writer'));
    writeJson(f.taskFile(run, 'writer'), { ...rec, startedAt: new Date(Date.now() - 50 * 60_000).toISOString() });
    ageBranchRef(f, attempt2.cd, wt.branch, 50 * 60_000);
  }, { code: 5 });
  assert.match(midWait.stdout, /writer: held — no new commit for 50m\d\ds; missed checkpoint: failing parser test committed/);
  assert.match(midWait.stdout, /split it, steer it .*, or leave it/);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  f.release(attempt2);
  await f.finished(run, 'writer');
});

test('a prior silent condition does not mask a new hold in wait or the dashboard', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.json(['worktree', run.id, 'quiet-writer', '--no-prep']);
  const task = await f.start(run, 'quiet-writer', { config: { hold: true } });
  await f.ready(task);

  // Make the task silent (20m quiet) BEFORE wait starts, and still under 45m held.
  const twentyMinAgo = new Date(Date.now() - 20 * 60_000);
  writeJson(f.taskFile(run, 'quiet-writer'), { ...readJson(f.taskFile(run, 'quiet-writer')), startedAt: twentyMinAgo.toISOString() });
  const eventsFile = path.join(task.outDir, 'events.jsonl');
  fs.writeFileSync(eventsFile, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } })}\n`);
  fs.utimesSync(eventsFile, twentyMinAgo, twentyMinAgo);

  const pre = (await f.json(['status', run.id])).tasks[0];
  assert.equal(pre.health, 'silent');
  assert.equal('held' in pre, false);

  // While wait runs, the already-silent writer crosses 45m held -> wait MUST wake with exit 5.
  const woke = await f.waitAfterPoll([run.id, '--timeout', '2s'], async () => {
    const rec = readJson(f.taskFile(run, 'quiet-writer'));
    writeJson(f.taskFile(run, 'quiet-writer'), { ...rec, startedAt: new Date(Date.now() - 50 * 60_000).toISOString() });
  }, { code: 5 });
  assert.match(woke.stdout, /quiet-writer: held — no new commit for 50m\d\ds/);
  assert.match(woke.stdout, /quiet-writer: held for 50m\d\ds with no new commit; split it, steer it/);

  // Dashboard preserves silent as primary reason and shows the hold alongside it.
  const rowNow = (await f.json(['status', run.id])).tasks[0];
  const att = attentionOf(rowNow, false, Date.now());
  assert.equal(att.kind, 'silent');
  assert.match(att.reason, /no events for 20m\d\ds/);
  assert.match(att.reason, /held: no new commit for 50m\d\ds/);

  // Second wait does not wake again for the already-claimed hold while still silent.
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  f.release(task);
  await f.finished(run, 'quiet-writer');
});

test('a nested held writer passed up through a stopped parent wakes the ancestor wait once', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent');
  const owner = f.launchingSession(parent, 'heldtop1-0001');
  const coord = await f.start(parent, 'coord', { config: { hold: true }, env: owner });
  await f.ready(coord);

  // Create a nested run under `coord`, stop `coord`, then have `leaf` running and held past 45m.
  const asCoord = { AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'coord', AGENT_ORCH_DEPTH: '1' };
  const nested = await f.newRun('nested', asCoord);
  await f.command(['stop', parent.id, 'coord'], { env: owner });
  await f.finished(parent, 'coord');
  await f.json(['worktree', nested.id, 'leaf', '--no-prep'], { env: asCoord });
  const leaf = await f.start(nested, 'leaf', { config: { hold: true }, env: asCoord });
  await f.ready(leaf);
  const fiftyMinAgo = new Date(Date.now() - 50 * 60_000).toISOString();
  writeJson(f.taskFile(nested, 'leaf'), { ...readJson(f.taskFile(nested, 'leaf')), startedAt: fiftyMinAgo });

  // Also keep one healthy running task in parent so parent's wait does not exit 0 as done.
  const anchor = await f.start(parent, 'anchor', { config: { hold: true }, env: owner });
  await f.ready(anchor);

  // Ancestor's first wait wakes with exit 5 for the passed-up held writer.
  const first = await f.command(['wait', parent.id, '--timeout', '200ms'], { code: 5, env: owner });
  assert.match(first.stdout, new RegExp(`${nested.id}/leaf: held — no new commit for 50m\\d\\ds \\(passed on: task ${parent.id}/coord is not running\\)`));
  assert.match(first.stdout, /split it, steer it/);

  // Ancestor's second wait does not wake again for the same nested attempt.
  const second = await f.command(['wait', parent.id, '--timeout', '50ms'], { code: 3, env: owner });
  assert.doesNotMatch(second.stdout, /leaf: held —|split it, steer it/);

  f.release(leaf);
  f.release(anchor);
  await f.finished(nested, 'leaf');
  await f.finished(parent, 'anchor');
});

test('held skips writers without a branch of their own or on detached HEAD, and follows the recorded worktree branch', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();

  // 1. Writer with neither a task checkout (`cd`) nor a recorded worktree branch: never flagged from run.repo.
  const noCheckout = await f.start(run, 'no-checkout', { config: { hold: true } });
  await f.ready(noCheckout);
  const recNoCheckout = readJson(f.taskFile(run, 'no-checkout'));
  delete recNoCheckout.cd;
  delete recNoCheckout.worktree;
  writeJson(f.taskFile(run, 'no-checkout'), { ...recNoCheckout, startedAt: twoHoursAgo });

  // 2. Writer whose checkout is on detached HEAD with no recorded worktree branch: skipped.
  const detachedDir = path.join(f.root, 'detached-wt');
  await f.git(['worktree', 'add', '-q', '--detach', detachedDir, 'HEAD']);
  const detached = await f.start(run, 'detached', { flags: ['--cd', detachedDir], config: { hold: true } });
  await f.ready(detached);
  writeJson(f.taskFile(run, 'detached'), { ...readJson(f.taskFile(run, 'detached')), startedAt: twoHoursAgo });

  // 3. Writer with a recorded worktree branch whose worktree switches to another branch and commits there:
  //    its recorded branch tip has not moved, so it stays held (does not follow the wrong branch).
  const wt = await f.json(['worktree', run.id, 'switched', '--no-prep']);
  const switched = await f.start(run, 'switched', { config: { hold: true } });
  await f.ready(switched);
  writeJson(f.taskFile(run, 'switched'), { ...readJson(f.taskFile(run, 'switched')), startedAt: twoHoursAgo });
  await f.git(['-C', wt.path, 'checkout', '-qb', 'other-branch']);
  await commit(f, wt.path, 'other.txt', 'wrong branch\n');

  const status = await f.json(['status', run.id]);
  assert.equal('held' in status.tasks.find((x) => x.id === 'no-checkout'), false, 'no checkout/branch must not fall back to run.repo');
  assert.equal('held' in status.tasks.find((x) => x.id === 'detached'), false, 'detached HEAD with no recorded branch must be skipped');
  assert.ok(status.tasks.find((x) => x.id === 'switched').held, 'recorded worktree branch must still be tracked when checkout switches branches');

  for (const [id, tObj] of [['no-checkout', noCheckout], ['detached', detached], ['switched', switched]]) {
    f.release(tObj);
    await f.finished(run, id);
  }
});

test('parked, read-only and command tasks are never flagged as held', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();

  const reader = await f.start(run, 'reader', { flags: ['--read-only'], config: { hold: true } });
  await f.ready(reader);
  writeJson(f.taskFile(run, 'reader'), { ...readJson(f.taskFile(run, 'reader')), startedAt: twoHoursAgo });

  const stopCmd = path.join(f.root, 'stop-cmd');
  await f.json([
    'start', run.id, 'cmd', '--agent', 'command', '--why', 'Fixture command', '--',
    process.execPath, '-e', `const fs=require('fs');const iv=setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopCmd)})){clearInterval(iv);process.exit(0)}},20);`,
  ]);
  await eventually(() => readJson(f.taskFile(run, 'cmd'))?.pid, 'command task did not record pid');
  writeJson(f.taskFile(run, 'cmd'), { ...readJson(f.taskFile(run, 'cmd')), startedAt: twoHoursAgo });

  const parkedMsg = 'PARKED: waits for external check\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const sitter = await f.start(run, 'sitter', { config: { finalMessage: parkedMsg } });
  await f.finished(run, 'sitter');
  writeJson(path.join(sitter.outDir, 'park-until.json'), {
    attempt: 1, command: [process.execPath, '-e', 'process.exit(1)'], every: 60000, for: 3600000,
    why: 'external check', at: twoHoursAgo, until: new Date(Date.now() + 3600000).toISOString(),
  });
  writeJson(f.taskFile(run, 'sitter'), { ...readJson(f.taskFile(run, 'sitter')), startedAt: twoHoursAgo });

  const status = await f.json(['status', run.id]);
  for (const id of ['reader', 'cmd', 'sitter']) {
    const r = status.tasks.find((x) => x.id === id);
    assert.ok(r, id);
    assert.equal('held' in r, false, `${id} must never be flagged as held`);
  }
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /held /);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  f.release(reader);
  fs.writeFileSync(stopCmd, '');
  await f.command(['close', run.id, 'sitter']);
  await f.finished(run, 'reader');
  await f.finished(run, 'cmd');
});

test('attentionOf ranks held after silent, preserves primary reason with hold alongside, styles .a-held, and plan.md gives every task a check', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const sinceMs = now - 50 * 60_000;
  const heldRow = { state: 'running', held: { since: new Date(sinceMs).toISOString(), sinceMs, ms: 50 * 60_000 }, lastActiveMs: now - 1000 };
  assert.deepEqual(attentionOf(heldRow, false, now), {
    kind: 'held', rank: 4.5, label: 'held', reason: 'no new commit for 50m00s', sinceMs,
  });
  const heldWithCp = { ...heldRow, held: { ...heldRow.held, checkpoint: 'interface committed' } };
  assert.deepEqual(attentionOf(heldWithCp, false, now), {
    kind: 'held', rank: 4.5, label: 'held', reason: 'no new commit for 50m00s; missed checkpoint: interface committed', sinceMs,
  });
  assert.equal(attentionOf(heldRow, true, now), null, 'closed task');
  assert.equal(attentionOf({ ...heldRow, phase: 'parked' }, false, now), null, 'parked task');
  assert.equal(attentionOf({ ...heldRow, state: 'completed' }, false, now).kind, 'awaiting-review', 'finished task');
  const silentAndHeld = attentionOf({ ...heldRow, health: 'silent', quietMs: 20 * 60_000 }, false, now);
  assert.equal(silentAndHeld.kind, 'silent', 'silent outranks held');
  assert.match(silentAndHeld.reason, /no events for 20m00s.*held: no new commit for 50m00s/);
  assert.equal(heldAttention({ ...heldRow, health: 'silent', quietMs: 20 * 60_000 }, false, now).kind, 'held');
  const lane = [attentionOf(heldRow, false, now), attentionOf({ state: 'running', health: 'silent', quietMs: 20 * 60_000, lastActiveMs: now }, false, now)];
  assert.deepEqual(lane.sort(byUrgency).map((x) => [x.kind, x.rank]), [['silent', 4], ['held', 4.5]]);

  const css = fs.readFileSync(new URL('../scripts/dashboard/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.a-held \.tag\{color:var\(--run\)\}/);

  const planDoc = fs.readFileSync(new URL('../references/plan.md', import.meta.url), 'utf8');
  assert.match(planDoc, /every task\b[\s\S]{0,80}\bhas one clear goal and its own `check`/i);
});
