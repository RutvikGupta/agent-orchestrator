import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../../../integrations/claude/hooks/block-pattern-kill.sh', import.meta.url));

function run(payload) {
  return spawnSync('/bin/bash', [hook], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
}

const claude = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const legacy = (command) => ({ hook_event_name: 'beforeShellExecution', command });

test('refuses pkill, killall, kill $(pgrep ...), and pgrep | xargs kill', () => {
  for (const command of [
    'pkill example',
    'pkill -f "example server"',
    '/usr/bin/pkill -9 example',
    'echo ok && pkill example',
    'echo ok; killall node',
    'sudo killall -9 example',
    'env FOO=1 nohup pkill example',
    'bash -lc "pkill example"',
    'sh -c "killall example"',
    'kill $(pgrep -f example)',
    'kill -9 $(/usr/bin/pgrep example)',
    'kill `pgrep example`',
    'pgrep -f example | xargs kill',
    'pgrep example | xargs -r kill -9',
    'echo ok\npkill example',
    String.raw`bash -c "pkill \"example\""`,
    ['pkill', '-f', 'example'],
    ['killall', 'example'],
  ]) {
    const res = run(claude(command));
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(command)}`);
    assert.match(res.stderr, /kills processes by pattern/, JSON.stringify(command));
  }
});

test('refuses JSON unicode-escaped pattern-kill commands', () => {
  for (const raw of [
    '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"\\u0070kill example"}}',
    '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"\\u006billall example"}}',
    '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"kill $(\\u0070grep example)"}}',
    '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"\\u0070grep example | xargs kill"}}',
  ]) {
    const res = run(raw);
    assert.equal(res.status, 2, `expected exit 2 for ${raw}`);
    assert.match(res.stderr, /kills processes by pattern/, raw);
  }
});

test('allows ordinary commands and non-command mentions, and fails open on malformed input', () => {
  for (const command of [
    'ls -la && git status --short',
    'echo "café"',
    'kill 12345',
    'ps -p 12345 -o command=',
    'rg pkill .',
    'grep killall README.md',
    'pgrep -f example',
  ]) {
    const res = run(claude(command));
    assert.equal(res.status, 0, `expected exit 0 for ${command}: ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
  }
  for (const bad of ['', '{not-json', 'null', '{}']) {
    const res = run(bad);
    assert.equal(res.status, 0, bad);
    assert.equal(res.stderr, '');
  }
});

test('legacy beforeShellExecution returns JSON deny and {} on both fast-path and slow-path allow', () => {
  const denied = run(legacy('pkill example'));
  assert.equal(denied.status, 0);
  const out = JSON.parse(denied.stdout);
  assert.equal(out.permission, 'deny');
  assert.match(out.agent_message, /kills processes by pattern/);

  const unicodeDenied = run('{"hook_event_name":"beforeShellExecution","command":"\\u0070kill example"}');
  assert.equal(unicodeDenied.status, 0);
  assert.equal(JSON.parse(unicodeDenied.stdout).permission, 'deny');

  // Fast-path allow (no trigger words) and slow-path allow (trigger word in data position).
  for (const cmd of ['ls -la && git status --short', 'kill 12345', 'rg pkill .']) {
    const allowed = run(legacy(cmd));
    assert.equal(allowed.status, 0, cmd);
    assert.equal(allowed.stdout, '{}\n', cmd);
    assert.equal(allowed.stderr, '', cmd);
  }
});
