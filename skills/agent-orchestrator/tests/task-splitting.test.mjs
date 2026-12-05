import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';
import { attentionOf, byUrgency } from '../scripts/lib/dashboard-state.mjs';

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

test('plan and plan --check require checkpoint at strong/complex/frontier and whole on sole complex/frontier write tasks', async (t) => {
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
    assert.match(rBad.stderr, /task multiline-whole: whole must be a single non-empty line/);
    assert.match(rBad.stderr, /task multiline-cp: checkpoint must be a single non-empty line/);
  }
  assert.equal(fs.existsSync(path.join(run.dir, 'plan.json')), false);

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

test('brief carries the plan checkpoint and slow-side-work guidance, and start appends the nesting note', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const plan = {
    goal: 'Carry checkpoint',
    tasks: [
      entry(f, 'build', { tier: 'strong', checkpoint: 'shared parser interface committed', brief: 'briefs/build.md' }),
      entry(f, 'inspect', { type: 'research', readOnly: true, owns: [], files: undefined, checkpoint: undefined, brief: 'briefs/inspect.md' }),
    ],
  };
  await f.command(['plan', run.id, planFile(f, 'cp-plan', plan)]);

  const drafted = await f.json(['brief', run.id, 'build']);
  const buildText = fs.readFileSync(drafted.path, 'utf8');
  assert.match(buildText, /## First checkpoint\n\nshared parser interface committed/);
  assert.match(buildText, /Commit your work on this branch as soon as you reach this checkpoint[\s\S]*tell "checkpoint reached: shared parser interface committed"/);
  assert.match(buildText, /more than about 5 minutes[\s\S]*--agent command[\s\S]*never in your foreground/);
  assert.doesNotMatch(buildText, /\{\{checkpoint\}\}/);

  const roDrafted = await f.json(['brief', run.id, 'inspect']);
  assert.doesNotMatch(fs.readFileSync(roDrafted.path, 'utf8'), /## First checkpoint|\{\{checkpoint\}\}/);

  const task = await f.start(run, 'other', { flags: ['--unplanned'] });
  await f.finished(run, 'other');
  const sent = fs.readFileSync(path.join(task.outDir, 'orch-brief.md'), 'utf8');
  assert.match(sent, /## Delegating further[\s\S]*more than about 5 minutes[\s\S]*--agent command[\s\S]*never in your foreground/);
});

test('held flag marks long-running write tasks in status, watch, dashboard and wait once per attempt, names missed checkpoint, clears on commit, and turns off at 0', async (t) => {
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
  await f.json(['worktree', run.id, 'writer', '--no-prep']);
  const task = await f.start(run, 'writer', { config: { hold: true } });
  await f.ready(task);

  // Fresh task: not held.
  const fresh = (await f.json(['status', run.id])).tasks[0];
  assert.equal(fresh.held, null);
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

  // AGENT_ORCH_HOLD_AFTER=0 turns it off completely.
  const offRow = (await f.json(['status', run.id], { env: { AGENT_ORCH_HOLD_AFTER: '0' } })).tasks[0];
  assert.equal(offRow.held, null);
  assert.doesNotMatch((await f.command(['status', run.id], { env: { AGENT_ORCH_HOLD_AFTER: '0' } })).stdout, /held /);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3, env: { AGENT_ORCH_HOLD_AFTER: '0' } });

  // wait returns it ONCE per task and attempt (exit 5, naming missed checkpoint and split / steer / leave).
  const firstWait = await f.command(['wait', run.id, '--timeout', '0'], { code: 5 });
  assert.match(firstWait.stdout, /writer: held — no new commit for 50m\d\ds; missed checkpoint: failing parser test committed/);
  assert.match(firstWait.stdout, /writer: held for 50m\d\ds with no new commit \(missed checkpoint: failing parser test committed\); split it, steer it .*, or leave it/);
  assert.match(firstWait.stdout, /\(a task needs attention\)/);

  // Second wait on the same attempt does not wake for the same held task.
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  // Landing a commit on the branch clears the held flag in status and dashboard.
  await commit(f, task.cd, 'progress.txt', 'committed progress\n');
  const cleared = (await f.json(['status', run.id])).tasks[0];
  assert.equal(cleared.held, null);
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /held /);
  await eventually(async () => {
    const state2 = await board.json('/api/state');
    const sec2 = state2.find((s) => s.tasks.some((r) => r.id === 'writer'));
    return sec2 && sec2.attention.length === 0;
  }, 'dashboard did not clear held attention after commit');

  f.release(task);
  await f.finished(run, 'writer');

  // Attempt 2: crossing the threshold mid-wait wakes wait once for the new attempt.
  const attempt2 = await f.start(run, 'writer', { config: { hold: true } });
  await f.ready(attempt2);
  const midWait = await f.waitAfterPoll([run.id, '--timeout', '0'], async () => {
    const rec = readJson(f.taskFile(run, 'writer'));
    writeJson(f.taskFile(run, 'writer'), { ...rec, startedAt: new Date(Date.now() - 50 * 60_000).toISOString() });
    await f.git(['-C', attempt2.cd, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '--amend', '--no-edit', '--date', '2026-01-01T00:00:00Z']);
  }, { code: 5 });
  assert.match(midWait.stdout, /writer: held — no new commit for 50m\d\ds; missed checkpoint: failing parser test committed/);
  assert.match(midWait.stdout, /split it, steer it .*, or leave it/);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  f.release(attempt2);
  await f.finished(run, 'writer');
});

test('parked, read-only and command tasks are never flagged as held', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();

  // Read-only task.
  const reader = await f.start(run, 'reader', { flags: ['--read-only'], config: { hold: true } });
  await f.ready(reader);
  writeJson(f.taskFile(run, 'reader'), { ...readJson(f.taskFile(run, 'reader')), startedAt: twoHoursAgo });

  // Command task waiting on a release file.
  const stopCmd = path.join(f.root, 'stop-cmd');
  await f.json([
    'start', run.id, 'cmd', '--agent', 'command', '--why', 'Fixture command', '--',
    process.execPath, '-e', `const fs=require('fs');const iv=setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopCmd)})){clearInterval(iv);process.exit(0)}},20);`,
  ]);
  await eventually(() => readJson(f.taskFile(run, 'cmd'))?.pid, 'command task did not record pid');
  writeJson(f.taskFile(run, 'cmd'), { ...readJson(f.taskFile(run, 'cmd')), startedAt: twoHoursAgo });

  // Parked write task.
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
    assert.equal(r.held, null, `${id} must never be flagged as held`);
  }
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /held /);
  await f.command(['wait', run.id, '--timeout', '50ms'], { code: 3 });

  f.release(reader);
  fs.writeFileSync(stopCmd, '');
  await f.command(['close', run.id, 'sitter']);
  await f.finished(run, 'reader');
  await f.finished(run, 'cmd');
});

test('attentionOf ranks held after silent, includes missed checkpoint when present, and styles .a-held in dashboard CSS', () => {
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
  assert.equal(attentionOf({ ...heldRow, health: 'silent', quietMs: 20 * 60_000 }, false, now).kind, 'silent', 'silent outranks held');
  const lane = [attentionOf(heldRow, false, now), attentionOf({ state: 'running', health: 'silent', quietMs: 20 * 60_000, lastActiveMs: now }, false, now)];
  assert.deepEqual(lane.sort(byUrgency).map((x) => [x.kind, x.rank]), [['silent', 4], ['held', 4.5]]);

  const css = fs.readFileSync(new URL('../scripts/dashboard/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.a-held \.tag\{color:var\(--run\)\}/);
});
