import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../../../integrations/claude/hooks/block-visible-browser.sh', import.meta.url));

function run(payload, delegated = true, script = hook) {
  const env = { ...process.env };
  delete env.AGENT_ORCH_TASK;
  if (delegated) env.AGENT_ORCH_TASK = 'example-task';
  return spawnSync('bash', [script], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env,
  });
}

function claude(tool_name, tool_input) {
  return { hook_event_name: 'PreToolUse', tool_name, tool_input };
}

test('Claude refuses a visible launch in a delegated shell command', () => {
  const result = run(claude('Bash', { command: 'open https://example.com' }));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /headless: true/);
  assert.match(result.stderr, /own context/);
  assert.match(result.stderr, /finally/);
});
