// The looper and daily-sweep skills are text that agents follow literally: these checks keep them
// short and installed, and run the commands they print against fake relays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, jsonl, readJson } from './helpers.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const LIMITS = { looper: 120, 'daily-sweep': 100 };
const read = (skill) => fs.readFileSync(path.join(REPO, 'skills', skill, 'SKILL.md'), 'utf8');

// The arguments of the skill's `$ORCH <command>` line in a code block, with `values` filled in.
function commandOf(skill, command, values = {}) {
  const blocks = [...read(skill).matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\\\n\s*/g, '')).join('');
  let line = blocks.split('\n').find((l) => l.startsWith(`$ORCH ${command} `)) ?? assert.fail(`${skill} has no ${command} command`);
  for (const [name, value] of Object.entries(values)) line = line.replaceAll(`<${name}>`, value);
  const out = spawnSync('sh', ['-c', `set -- ${line.slice('$ORCH '.length)}\nfor a in "$@"; do printf '%s\\0' "$a"; done`], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.split('\0').slice(0, -1);
}

test('looper and daily-sweep have front matter that says when to use them, and stay short', () => {
  for (const [skill, limit] of Object.entries(LIMITS)) {
    const text = read(skill);
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? assert.fail(`${skill} has no front matter`);
    assert.match(front, new RegExp(`^name: ${skill}$`, 'm'));
    assert.match(front, /^description: >-\n(?: {2}.*\n)*? {2}.*\bUse\s+only when the user asks/m);
    assert.ok(text.trimEnd().split('\n').length <= limit, `${skill} is over ${limit} lines`);
  }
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
  const values = { run: run.id, area: 'tests', 'brief-file': f.brief('looper', { hold: true }) };
  const { path: worktree } = await f.json(commandOf('looper', 'worktree', values));
  const task = await f.json(commandOf('looper', 'start', values));
  await f.ready(task);
  assert.equal(task.agent, 'gemini');
  assert.equal(readJson(f.taskFile(run, 'looper')).cd, worktree);

  const env = { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'looper', AGENT_ORCH_DEPTH: '1' };
  const park = await f.json(commandOf('looper', 'park-until'), { env });
  assert.deepEqual([park.command, park.for], [['false'], 20 * 60_000]);
  const card = await f.json(commandOf('looper', 'ask'), { env });
  assert.deepEqual([card.kind, card.to, card.options], ['todo', 'user', ['do it', 'leave it']]);
  f.release(task);
  await f.finished(run, 'looper');
});

test('the daily-sweep commands start a lead that can clean its run, ask in one card, and park until tomorrow', async (t) => {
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
  await f.command(['worktree', run.id, 'gates'], { env });
  await f.command(['close', run.id, 'gates'], { env });
  await f.command(['cleanup', run.id], { env });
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
