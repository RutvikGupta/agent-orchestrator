import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson } from './helpers.mjs';
import { policyProblems } from '../scripts/lib/policy.mjs';

const policy = readJson(new URL('../policy.json', import.meta.url));
const codexComplexModel = policy.codex.tiers.complex.model;
const minCli = policy.codex.tiers.complex.persistent.minCli;

function fakeCodexPath(f, versionLine) {
  const bin = path.join(f.root, `bin-${versionLine.replace(/[^a-z0-9.-]+/gi, '_')}`);
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, 'codex');
  fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${JSON.stringify(versionLine)}; exit 0; fi\nexit 0\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${f.env.PATH}`;
}

test('policy.json validates persistent spec on codex tiers only', () => {
  assert.deepEqual(policyProblems(policy), []);
  assert.equal(typeof minCli, 'string');
  const badAgent = {
    ...policy,
    claude: { ...policy.claude, tiers: { ...policy.claude.tiers, complex: { ...policy.claude.tiers.complex, persistent: { minCli: '0.177.1' } } } },
  };
  assert.match(policyProblems(badAgent).join('\n'), /claude\.tiers\.complex\.persistent is only supported on codex tiers/);
  const badVer = {
    ...policy,
    codex: { ...policy.codex, tiers: { ...policy.codex.tiers, complex: { ...policy.codex.tiers.complex, persistent: { minCli: 'bad' } } } },
  };
  assert.match(policyProblems(badVer).join('\n'), /codex\.tiers\.complex\.persistent must be \{ minCli: "X\.Y\.Z" \}/);
});

test('start --persistent succeeds on Codex complex and passes --effort persistent to the relay', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);
  const started = await f.start(run, 'long-codex', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent'],
    env: { PATH },
  });
  assert.equal(started.tier, 'complex');
  assert.equal(started.model, codexComplexModel);
  assert.equal(started.effort, 'persistent');
  assert.equal(started.persistent, true);
  await f.finished(run, 'long-codex');

  const saved = readJson(f.taskFile(run, 'long-codex'));
  assert.equal(saved.persistent, true);
  assert.equal(saved.effort, 'persistent');

  const { argv } = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--model') + 1], codexComplexModel);
  assert.equal(argv[argv.indexOf('--effort') + 1], 'persistent');
});

test('start --persistent is refused with one clear line on other agents, tiers, commands, coordinators, and older Codex CLI', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const okPath = fakeCodexPath(f, `codex-cli ${minCli}`);

  const refusedCases = [
    ['claude-complex', ['--agent', 'claude', '--tier', 'complex', '--persistent'], /--persistent needs Codex complex .*claude complex does not/],
    ['claude-strong', ['--agent', 'claude', '--tier', 'strong', '--persistent'], /--persistent needs Codex complex .*claude strong does not/],
    ['claude-frontier', ['--agent', 'claude', '--tier', 'frontier', '--persistent'], /--persistent needs Codex complex .*claude frontier does not/],
    ['gemini-complex', ['--agent', 'gemini', '--tier', 'complex', '--persistent'], /--persistent needs Codex complex .*gemini complex does not/],
    ['codex-light', ['--agent', 'codex', '--tier', 'light', '--persistent'], /--persistent needs Codex complex .*codex light does not/],
    ['codex-standard', ['--agent', 'codex', '--tier', 'standard', '--persistent'], /--persistent needs Codex complex .*codex standard does not/],
    ['codex-strong', ['--agent', 'codex', '--tier', 'strong', '--persistent'], /--persistent needs Codex complex .*codex strong does not/],
  ];
  for (const [id, flags, pattern] of refusedCases) {
    const res = await f.command(['start', run.id, id, ...flags, '--why', 'Persistent refusal test', '--brief', f.brief(id)], { code: 2, env: { PATH: okPath } });
    const lines = res.stderr.trim().split('\n');
    assert.equal(lines.length, 1, res.stderr);
    assert.match(lines[0], pattern);
  }

  // Command task refusal
  const cmdRes = await f.command(['start', run.id, 'cmd-task', '--agent', 'command', '--persistent', '--why', 'Refuse command', '--', 'true'], { code: 2, env: { PATH: okPath } });
  assert.equal(cmdRes.stderr.trim().split('\n').length, 1, cmdRes.stderr);
  assert.match(cmdRes.stderr, /--persistent needs Codex complex .*a command task does not/);

  // Coordinator refusal
  const coordRes = await f.command(['start', run.id, 'coord-task', '--coordinator', '--persistent', '--why', 'Refuse coordinator', '--brief', f.brief('coord')], { code: 2, env: { PATH: okPath } });
  assert.equal(coordRes.stderr.trim().split('\n').length, 1, coordRes.stderr);
  assert.match(coordRes.stderr, /--persistent needs Codex complex .*a coordinator does not/);

  // Older Codex CLI refusal
  const oldPath = fakeCodexPath(f, 'codex-cli 0.176.0');
  const oldRes = await f.command(['start', run.id, 'old-cli', '--agent', 'codex', '--tier', 'complex', '--persistent', '--why', 'Old CLI test', '--brief', f.brief('old-cli')], { code: 2, env: { PATH: oldPath } });
  assert.equal(oldRes.stderr.trim().split('\n').length, 1, oldRes.stderr);
  assert.match(oldRes.stderr, new RegExp(`--persistent requires codex ${minCli.replace(/\./g, '\\.')} or newer; found codex-cli 0\\.176\\.0`));

  // Nothing was started
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')), []);
});
