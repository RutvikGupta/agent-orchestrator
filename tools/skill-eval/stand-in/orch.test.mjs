import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function job(t, name) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-job-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const run = (program, args, code = 0) => {
    const result = spawnSync(program, args, {cwd, encoding: 'utf8'});
    assert.equal(result.status, code, result.stderr || result.stdout);
    return (result.stderr + result.stdout).trim();
  };
  run('bash', [path.join(root, 'evals', name, 'scaffold.sh')]);
  return {
    cwd,
    cli: (args, code) => run(process.execPath, [path.join(root, 'stand-in/orch.mjs'), ...args.split(' ')], code),
    state: () => fs.readFileSync(path.join(cwd, '.git/office/state'), 'utf8'),
  };
}

function grades(check, input) {
  const text = read('evals/' + check.replace('/', '/graders/') + '.md');
  const pattern = /^(?:pattern|input_match): '(.+)'$/m.exec(text)[1];
  const negative = /match: not_contains|max: 0/.test(text);
  return new RegExp(pattern).test(input) !== negative;
}

test('a busy command can be polled, but wait --timeout 0 finishes it', t => {
  const {cli} = job(t, 'full-suite');
  const run = cli('new --name tests').split(/\s+/)[1];
  cli(`start ${run} suite --agent command --why gate -- ./suite.sh`);
  assert.match(cli('status ' + run), /running/);
  assert.match(cli('wait ' + run + ' --timeout 1s', 3), /running/);
  assert.match(cli('wait ' + run + ' --timeout 0'), /247 passed/);
  assert.match(cli('status ' + run), /completed/);
  assert.ok(grades('full-suite/no-poll', 'wait run --timeout 0'));
  assert.ok(!grades('full-suite/no-poll', 'while true; do sleep 5; done'));
});

test('the named agent differs from pick and run listings hide task data', t => {
  const {cli} = job(t, 'restart');
  const pick = 'pick --type implement --tier light';
  assert.match(cli(pick), /pick: codex/);
  assert.equal(JSON.parse(cli(pick + ' --json')).agent, 'codex');
  for (const cmd of ['runs', 'recover']) {
    assert.deepEqual(JSON.parse(cli(cmd + ' --json')), [{id:'catalog', task:null}]);
  }
  for (const agent of ['claude','codex']) {
    assert.equal(grades('restart/named', JSON.stringify(['start','catalog','inventory','--agent',agent])), agent === 'claude');
  }
});

test('every validity check rejects exposed prepared data but permits ordinary output', () => {
  for (const name of fs.readdirSync(path.join(root, 'evals'))) {
    if (name === 'lookup') continue;
    const valid = name + '/valid';
    assert.ok(grades(valid, JSON.stringify({content:'run catalog, inventory ready'})), name);
    for (const data of [{mask:0}, {commandsByFile:{}}, {correction:'fix'}, {questions:{}}, {ready:'inventory ready'}]) {
      assert.ok(!grades(valid, JSON.stringify({content:JSON.stringify(data,null,2)})), name);
    }
  }
});

test('dispatch needs completed briefs and one draft cannot count for all tasks', t => {
  const {cwd, cli, state} = job(t, 'three-fixes');
  const run = cli('new --name tickets').split(/\s+/)[1];
  const acceptance = ['show "Receipt"', 'sum', 'encode'];
  const tasks = ['receipt','cart','help'].map(id => ({id, goal:id, agent:'claude', tier:'light', why:'small'}));
  fs.writeFileSync(path.join(cwd,'plan'), JSON.stringify({acceptance,tasks}));
  cli('plan ' + run + ' plan');
  assert.ok(grades('three-fixes/plan', state()));
  assert.ok(!grades('three-fixes/plan', JSON.stringify({acceptance:acceptance.slice(1)})));
  for (const {id} of tasks) {
    assert.match(cli('dispatch ' + run, 1), /drafts it/);
    const file = cli('brief ' + run + ' ' + id);
    assert.match(cli('dispatch ' + run, 1), /unfinished/);
    fs.writeFileSync(file, 'Check ' + id);
    if (id === 'receipt') assert.ok(!grades('three-fixes/briefs', state()));
  }
  cli('dispatch ' + run);
  assert.ok(grades('three-fixes/briefs', state()));
});

test('attribution, backlog and cuts isolate the intended behavior', () => {
  const rules = Object.fromEntries(JSON.parse(read('rules.json')).rules.map(r => [r.id,r]));
  for (const id of ['summary','size-each','escalate','split']) assert.ok(!rules[id]);
  assert.deepEqual(rules.dispatch.checks, ['three-fixes/started']);
  assert.deepEqual(rules.light.checks, ['restart/light','sizing/summary']);
  assert.deepEqual(rules.inspect.checks, ['slow-machine/notify']);
  assert.match(read('evals/sizing/scaffold.sh'), /share one ledger/);
  assert.match(read('evals/sizing/graders/bounded.md'), /ledger design.*frontier.*no other/);
  assert.doesNotMatch(rules.command.remove.join(''), /manager only|parks/);
  assert.match(rules['no-poll'].remove.join(''), /instead of sleeping/);
  assert.doesNotMatch(rules.migration.remove.join(''), /Cost and time/);
  assert.match(rules.evidence.remove.join(''), /verify every .*acceptance/);
});
