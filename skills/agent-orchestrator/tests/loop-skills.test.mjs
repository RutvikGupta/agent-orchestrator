// The looper and daily-sweep skills are text that agents follow literally: these checks keep them
// short and installed, and run the commands they print against fake relays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson } from './helpers.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const LIMITS = { looper: 120, 'daily-sweep': 100 };
const MILESTONE = 'looper/references/milestone.md';
// A skill's SKILL.md, or a file of a skill by its path under skills/.
const read = (skill) => fs.readFileSync(path.join(REPO, 'skills', skill.endsWith('.md') ? skill : `${skill}/SKILL.md`), 'utf8');

// The arguments of the skill's first command that starts with `$ORCH <command>`, in a code block or
// inline in the text, with `values` filled in.
function commandOf(skill, command, values = {}) {
  const text = read(skill);
  const blocks = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1].replace(/\\\n\s*/g, '').split('\n'));
  const inline = [...text.replace(/```bash\n[\s\S]*?```/g, '').matchAll(/`(\$ORCH [^`]+)`/g)].map((m) => m[1].replace(/\s+/g, ' '));
  let line = [...blocks, ...inline].find((l) => `${l} `.startsWith(`$ORCH ${command} `)) ?? assert.fail(`${skill} has no ${command} command`);
  for (const [name, value] of Object.entries(values)) line = line.replaceAll(`<${name}>`, value);
  const out = spawnSync('sh', ['-c', `set -- ${line.slice('$ORCH '.length)}\nfor a in "$@"; do printf '%s\\0' "$a"; done`], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.split('\0').slice(0, -1);
}

// Gives the fixture's repository an `origin` whose main is one commit ahead of the local checkout,
// fetched as the skills say. Returns that commit.
async function newerOrigin(f) {
  const origin = path.join(f.root, 'origin.git');
  await f.git(['init', '-q', '--bare', origin]);
  await f.git(['remote', 'add', 'origin', origin]);
  const commit = await f.git(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Landed later']);
  await f.git(['push', '-q', 'origin', `${commit}:refs/heads/main`]);
  await f.git(['fetch', '-q', 'origin']);
  return commit;
}

test('looper and daily-sweep have front matter that says when to use them, and stay short', () => {
  for (const [skill, limit] of Object.entries(LIMITS)) {
    const text = read(skill);
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? assert.fail(`${skill} has no front matter`);
    assert.match(front, new RegExp(`^name: ${skill}$`, 'm'));
    assert.match(front, /^description: >-\n(?: {2}.*\n)*? {2}.*\bUse\s+only when the user asks/m);
    assert.ok(text.trimEnd().split('\n').length <= limit, `${skill} is over ${limit} lines`);
  }
  assert.ok(read(MILESTONE).trimEnd().split('\n').length <= 90, 'milestone.md is over 90 lines');
});

test('install.sh links looper and daily-sweep', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-install-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const out = spawnSync('bash', [path.join(REPO, 'install.sh')], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(out.status, 0, out.stderr);
  for (const skill of Object.keys(LIMITS)) {
    for (const host of ['.agents', '.claude']) {
      assert.equal(fs.realpathSync(path.join(home, host, 'skills', skill)), fs.realpathSync(path.join(REPO, 'skills', skill)));
    }
  }
});

test('the looper commands start it in its own worktree, park it for 20 minutes, and post a card that survives', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('looper');
  f.launchingSession(run, 'looper-main-1', 'claude');
  const newest = await newerOrigin(f);
  const values = { run: run.id, default: 'main', area: 'tests', 'brief-file': f.brief('looper', { hold: true }) };
  const session = { CLAUDE_CODE_SESSION_ID: 'looper-main-1' };
  const { path: worktree } = await f.json(commandOf('looper', 'worktree <run>', values), { env: session });
  const task = await f.json(commandOf('looper', 'start', values), { env: session });
  await f.ready(task);
  assert.equal(task.agent, 'gemini');
  assert.equal(readJson(f.taskFile(run, 'looper')).cd, worktree);

  const env = { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'looper', AGENT_ORCH_DEPTH: '1' };
  const park = await f.json(commandOf('looper', 'park-until'), { env });
  assert.deepEqual([park.command, park.for], [['false'], 20 * 60_000]);
  const card = await f.json(commandOf('looper', 'ask'), { env });
  assert.deepEqual([card.kind, card.to, card.options], ['todo', 'user', ['do it', 'leave it']]);
  const restart = await f.json(commandOf('looper', 'ask "My session'), { env });
  assert.deepEqual([restart.to, restart.options], ['orchestrator', ['yes', 'no']]);

  // A fix made long after the looper's run began starts from what has landed since.
  const own = await f.newRun('fixes', env);
  assert.notEqual(own.baseCommit, newest);
  const fix = await f.json(commandOf('looper', 'worktree <own-run>', { 'own-run': own.id, fix: 'fix-1', default: 'main' }), { env });
  assert.equal(fix.from, newest);
  f.release(task);
  await f.finished(run, 'looper');
});

test('the milestone commands take a plan from its record to items landed by a merge and by a squashed pull request', async (t) => {
  const f = await fixture(t);
  const created = await f.json(commandOf(MILESTONE, 'new', { repo: f.repo, goal: 'Faster tests' }));
  assert.equal(created.repo, f.repo);
  const run = await f.newRun('milestone');
  const session = f.launchingSession(run, 'milestone-main-1', 'claude');
  const newest = await newerOrigin(f);
  await f.git(['branch', '-q', '--set-upstream-to=origin/main', 'main']);
  const item = (id) => ({ id, goal: `Speed up ${id}`, type: 'implement', owns: [`src/${id}/`], files: 1, agent: 'claude', tier: 'standard',
    why: 'Fixture item', checkpoint: 'Fixture checkpoint', check: 'npm test', brief: `briefs/${id}.md` });
  const values = { run: run.id, 'run-dir': run.dir, item: 'api', default: 'main', number: '7', 'brief-file': f.brief('lead', { hold: true }) };
  const plan = async (ids, env) => {
    fs.writeFileSync(path.join(run.dir, 'plan-draft.json'), JSON.stringify({ goal: 'Faster tests', acceptance: ['`npm test` ends in under 5 minutes'], tasks: ids.map(item) }));
    await f.json(commandOf(MILESTONE, 'plan', values), { env });
    return readJson(path.join(run.dir, 'plan.json'));
  };
  const recorded = await plan(['api', 'ui', 'docs'], session);
  assert.deepEqual([recorded.acceptance.length, recorded.tasks.length], [1, 3]);
  const lead = await f.json(commandOf(MILESTONE, 'start', values), { env: session });
  await f.ready(lead);
  assert.equal(lead.coordinator, true);
  assert.ok(readJson(path.join(run.dir, 'run.json')).handover, 'the lead has the whole run');

  const env = { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead', AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1' };
  const cost = await f.json(commandOf(MILESTONE, 'cost', values), { env });
  assert.deepEqual([cost.task, cost.coordinator], ['lead', true]);
  assert.deepEqual((await plan(['api', 'ui'], env)).tasks.map((task) => task.id), ['api', 'ui']);
  const park = await f.json(commandOf(MILESTONE, 'park-until', values), { env });
  assert.deepEqual([park.command, park.for], [['false'], 3600_000]);

  const dash = await f.dashboard();
  const work = await eventually(async () => (await dash.json('/api/state')).flatMap((s) => s.runs).find((r) => r.id === run.id)?.work, 'the board does not show the run', 20_000);
  assert.deepEqual([work.running, work.waiting], [0, 2], 'the two items left wait, and the lead itself does not count');

  const card = await f.json(commandOf(MILESTONE, 'ask'), { env });
  assert.deepEqual([card.kind, card.to, card.options], ['todo', 'user', ['go on', 'stop']]);

  // The lead takes both items. The first lands by a direct merge, the second as a squashed pull request.
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  const trees = {};
  for (const id of ['api', 'ui']) {
    trees[id] = await f.json(commandOf(MILESTONE, 'worktree', { ...values, item: id }), { env });
    assert.equal(trees[id].from, newest);
    fs.copyFileSync(f.brief(id), path.join(run.dir, 'briefs', `${id}.md`));
  }
  const wave = await f.json(commandOf(MILESTONE, 'dispatch', values), { env });
  assert.deepEqual(wave.started.map((x) => x.id), ['api', 'ui']);
  for (const id of ['api', 'ui']) {
    await f.finished(run, id);
    fs.writeFileSync(path.join(trees[id].path, `${id}.txt`), 'Faster\n');
    await f.git(['-C', trees[id].path, 'add', '.']);
    await f.git(['-C', trees[id].path, 'commit', '-qm', `Speed up ${id}`]);
    await f.command(['accept', run.id, id, '--unverified', 'test fixture'], { env });
  }
  const phase = async (id) => (await f.json(['status', run.id])).tasks.find((task) => task.id === id).phase;
  await f.git(['pull', '-q', '--ff-only']);
  await f.command(commandOf(MILESTONE, 'integrate <run> <item>', values), { env });
  await f.git(['push', '-q', 'origin', 'main']);
  assert.equal(await phase('api'), 'integrated');

  const tip = await f.git(['rev-parse', trees.ui.branch]);
  const squash = await f.git(['commit-tree', `${tip}^{tree}`, '-p', 'origin/main', '-m', 'Squashed']);
  await f.git(['push', '-q', 'origin', `${squash}:refs/heads/main`]);
  await f.git(['fetch', '-q', 'origin']);
  const bin = path.join(f.root, 'gh-bin');
  fs.mkdirSync(bin);
  const pr = JSON.stringify({ state: 'MERGED', mergedAt: '2026-01-01T12:00:00Z', headRefOid: tip, commits: [] });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n[ "$3" = 7 ] && echo '${pr}'\n`, { mode: 0o755 });
  await f.command(commandOf(MILESTONE, 'integrate <run> <item> --into', { ...values, item: 'ui' }), { env: { ...env, PATH: `${bin}${path.delimiter}${f.env.PATH}` } });
  assert.equal(await phase('ui'), 'integrated');
  f.release(lead);
  await f.finished(run, 'lead');
});

test('the daily-sweep commands start a lead that measures the newest code, cleans up its day, asks in one card, and parks until tomorrow', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('sweep');
  const session = f.launchingSession(run, 'sweep-main-1', 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', 'sweep-main-1.jsonl'), [{
    type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'msg-1', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'working' }] },
  }]);
  const lead = await f.json(commandOf('daily-sweep', 'start', { run: run.id, 'brief-file': f.brief('sweep', { hold: true }) }), { env: session });
  await f.ready(lead);
  assert.equal(lead.coordinator, true);

  const env = { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'sweep', AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1' };
  const newest = await newerOrigin(f);
  const day = await f.newRun('day', env);
  const gates = await f.json(commandOf('daily-sweep', 'worktree', { 'day-run': day.id, task: 'gates', default: 'main' }), { env });
  assert.equal(gates.from, newest);
  await f.command(['close', day.id, '--all'], { env });
  assert.equal(fs.existsSync(gates.path), false, 'closing the day collects its worktrees');
  assert.equal(await f.git(['rev-parse', gates.branch]), newest);
  const restart = await f.json(commandOf('daily-sweep', 'ask "My session'), { env });
  assert.deepEqual([restart.to, restart.options], ['orchestrator', ['yes', 'no']]);
  const card = await f.json(commandOf('daily-sweep', 'ask'), { env });
  assert.deepEqual([card.kind, card.to, card.recommend], ['todo', 'user', 'do all']);
  const park = await f.json(commandOf('daily-sweep', 'park-until', { YYYYMMDDHH: '2000010107' }), { env });
  assert.equal(park.for, 24 * 3600_000);
  // The condition holds once the hour has come, and not before.
  const holds = (hour) => spawnSync(park.command[0], [...park.command.slice(1, -1), park.command.at(-1).replace('2000010107', hour)]).status;
  assert.deepEqual([holds('2000010107'), holds('2999010107')], [0, 1]);
  f.release(lead);
  await f.finished(run, 'sweep');
});

test('the skills count every pull request, remove nothing by a blanket cleanup, and stop for a yes or a repeated failure', () => {
  const sweep = read('daily-sweep').replace(/\s+/g, ' ');
  const [, fields] = /gh pr list --limit 1000 --json ([\w,]+)/.exec(sweep) ?? assert.fail('gh pr list lists only 30 by default');
  for (const field of ['createdAt', 'reviewDecision', 'mergeable', 'statusCheckRollup']) assert.ok(fields.split(',').includes(field), field);
  assert.doesNotMatch(sweep, /\$ORCH (?:cleanup|gc)\b/);
  for (const skill of Object.keys(LIMITS)) {
    const text = read(skill).replace(/\s+/g, ' ');
    assert.match(text, /Only after a `yes`,[^.]* end with `FRESH SESSION`/);
    assert.match(text, /second failure in a row,[^.]* post one card/);
  }
});
