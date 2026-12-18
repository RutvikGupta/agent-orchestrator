import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

for (const example of ['claude/settings.example.json', 'codex/hooks.example.json']) {
  test(`${example} runs Stop for main and coordinator sessions only`, t => {
    const file = new URL(`../../../integrations/${example}`, import.meta.url);
    const { command } = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop[0].hooks[0];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const hooks = path.join(home, '.agents/skills/agent-orchestrator/scripts/hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'orch-stop.mjs'), "process.stdout.write('called')");
    const run = env => execFileSync('/bin/sh', ['-c', command], {
      cwd: home, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, ...env },
    });
    assert.equal(run({}), 'called');
    assert.equal(run({ AGENT_ORCH_TASK: 'worker' }), '');
    assert.equal(run({ AGENT_ORCH_TASK: 'lead', AGENT_ORCH_COORDINATOR: '1' }), 'called');
  });
}
