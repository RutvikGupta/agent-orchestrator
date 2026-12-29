import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

function assertAllowed(result, detail) {
  assert.equal(result.status, 0, detail ?? result.stderr);
  assert.equal(result.stderr, '');
  assert.notEqual(result.stdout && JSON.parse(result.stdout).permission, 'deny', detail);
}

function beforeShellExecution(command) {
  return { hook_event_name: 'beforeShellExecution', command };
}

test('delegated shell calls refuse visible browser commands and script writes', () => {
  for (const command of [
    'node -e "chromium.connectOverCDP(endpoint)"',
    'python3 -c "p.chromium.connect_over_cdp(endpoint)"',
    "node --eval 'puppeteer.connect({ browserURL: endpoint })'",
    "node -e 'chromium.launch({ headless: false })'",
    `node -e 'chromium.launch({ "headless": false })'`,
    "python -c 'p.chromium.launch(headless=False)'",
    "node -e 'page.bringToFront()'",
    'npx --yes playwright test --headed',
    'npm run browser-test -- --headed',
    '/usr/bin/open -a "/Applications/Google Chrome.app"',
    'pwd && open https://example.com',
    'bash -lc "open https://example.com"',
    '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222',
    'chromium --remote-debugging-port 9222',
    "osascript -e 'tell application \"System Events\" to set frontmost of process \"Chrome\" to true'",
    "osascript <<'APPLESCRIPT'\nset frontmost to true\nAPPLESCRIPT",
    "cat > smoke.mjs <<'JS'\nconst browser = chromium.launch({headless: false});\nJS",
    "tee smoke.py <<'PY'\npage = chromium.launch(headless=False)\nPY",
    "printf '%s\\n' 'page.bringToFront()' >smoke.mjs",
    "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: smoke.py\n+p.chromium.launch(headless=False)\n*** End Patch\nPATCH",
  ]) {
    assert.equal(run(claude('Bash', { command })).status, 2, command);
  }
});

test('shell reads, searches, and hidden launches stay allowed', () => {
  for (const command of [
    'rg "connectOverCDP|headless: false|--headed" .',
    "grep 'foo; open https://example.com' test.mjs",
    "printf '%s\\n' 'open https://example.com'",
    'cat open-test.mjs',
    'git show HEAD:test.mjs',
    "cat <<'TEXT'\nopen https://example.com\npage.bringToFront()\nTEXT",
    'pwd; # open https://example.com',
    'chromium --remote-debugging-port=9222 --headless=new',
    'npx playwright test',
    "node -e 'chromium.launch({headless: true})'",
    `node -e 'process.stdout.write(require("fs").readFileSync("test.mjs", "utf8").includes("headless: false"))'`,
    'open -a Preview screenshot.png',
    'osascript -e "tell application \"System Events\" to get frontmost"',
    '"open https://example.com',
  ]) assertAllowed(run(claude('Bash', { command })), command);
});

test('Claude inspects only new file text for Write, Edit and MultiEdit', () => {
  const file_path = 'smoke.mjs';
  const unsafe = 'const b = chromium.launch({headless: false});';
  const safe = 'const b = chromium.launch({headless: true});';
  const write = claude('Write', { file_path, content: unsafe });
  assert.equal(run(write).status, 2);
  assert.equal(run(claude('Edit', { file_path, new_string: unsafe })).status, 2);
  assert.equal(run(claude('MultiEdit', { file_path, edits: [{ new_string: safe }, { new_string: unsafe }] })).status, 2);
  assertAllowed(run(write, false));
  assertAllowed(run(claude('Edit', { file_path, old_string: unsafe, new_string: safe })));
  assertAllowed(run(claude('Read', { file_path, content: unsafe })));
  assertAllowed(run(claude('Write', { file_path, content: '// ' + unsafe })));
  assertAllowed(run(claude('Write', { file_path: 'README.md', content: unsafe })));
});

test('Codex accepts shell argv and inspects only added apply_patch lines', () => {
  const shell = claude('Bash', { command: ['/usr/bin/open', '-a', 'Google Chrome'] });
  assert.equal(run(shell).status, 2);
  assert.equal(run(claude('Bash', { cmd: ['node', '-e', 'chromium.connectOverCDP(endpoint)'] })).status, 2);
  assertAllowed(run(shell, false));
  assertAllowed(run(claude('Bash', { command: ['rg', 'headless: false'] })));
  const patch = lines => claude('apply_patch', {
    command: '*** Begin Patch\n*** Update File: smoke.py\n@@\n' + lines + '\n*** End Patch\n',
  });
  const visible = patch('+p.chromium.launch(headless=False)');
  assert.equal(run(visible).status, 2);
  assertAllowed(run(visible, false));
  assertAllowed(run(patch('-p.chromium.launch(headless=False)\n+p.chromium.launch(headless=True)')));
});

test('the Codex example matches and refuses both captured PreToolUse payloads', () => {
  const config = JSON.parse(readFileSync(new URL('../../../integrations/codex/hooks.example.json', import.meta.url)));
  const entry = config.hooks.PreToolUse.find(group =>
    group.hooks.some(handler => handler.command.includes('block-visible-browser.sh')));
  assert.ok(entry);
  const matcher = new RegExp(entry.matcher);

  // Tool names and command fields captured from codex exec 0.172.0, with synthetic paths.
  for (const [tool_name, command] of [
    ['Bash', 'node -e "const x={connectOverCDP(){return 1}}; console.log(x.connectOverCDP())"'],
    ['apply_patch', '*** Begin Patch\n*** Add File: /tmp/example-workspace/probe.mjs\n+const o = { headless: false };\n*** End Patch'],
  ]) {
    const payload = {
      session_id: 'example-session',
      turn_id: 'example-turn',
      transcript_path: '/tmp/example-workspace/session.jsonl',
      cwd: '/tmp/example-workspace',
      hook_event_name: 'PreToolUse',
      model: 'gpt-6-luna',
      permission_mode: 'bypassPermissions',
      tool_name,
      tool_input: { command },
      tool_use_id: 'example-tool-use',
    };
    assert.match(tool_name, matcher);
    const result = run(payload);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /headless: true/);
    assertAllowed(run(payload, false));
  }
});

test('beforeShellExecution and preToolUse deny shell and Write with JSON and allow main sessions', () => {
  const write = content => ({ hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: 'test.mjs', content } });
  for (const payload of [beforeShellExecution('open https://example.com'), write('await page.bringToFront();')]) {
    const result = run(payload);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.permission, 'deny');
    assert.match(output.user_message, /headless: true/);
    assert.match(output.agent_message, /finally/);
    assertAllowed(run(payload, false));
  }
  assertAllowed(run(beforeShellExecution('rg "connect_over_cdp|bringToFront" .')));
  assertAllowed(run(write('await chromium.launch({headless: true});')));
  assertAllowed(run({ ...write('page.bringToFront()'), hook_event_name: 'afterFileEdit' }));
});

test('unrecognized and malformed tool inputs fail open', () => {
  for (const payload of [
    '', '{not-json', 'null', [], {}, beforeShellExecution(5),
    claude('Bash', { command: ['open', 1] }),
    claude('Unknown', { command: 'open https://example.com' }),
    claude('Edit', { new_string: null }),
    claude('MultiEdit', { edits: [null] }),
  ]) assertAllowed(run(payload));
});

test('pattern-kill retains exit 2 for Claude/Codex and returns JSON for beforeShellExecution', () => {
  const script = fileURLToPath(new URL('../../../integrations/claude/hooks/block-pattern-kill.sh', import.meta.url));
  const command = ['pkill', 'example'].join(' ');
  const claudeResult = run(claude('Bash', { command }), false, script);
  assert.equal(claudeResult.status, 2);
  assert.match(claudeResult.stderr, /kills processes by pattern/);
  const shellResult = run(beforeShellExecution(command), false, script);
  assert.equal(shellResult.status, 0);
  assert.equal(JSON.parse(shellResult.stdout).permission, 'deny');
  assert.match(JSON.parse(shellResult.stdout).agent_message, /kills processes by pattern/);
  assertAllowed(run(beforeShellExecution('kill 12345'), false, script));
});

test('missing Node fails open using the host allow response', t => {
  const path = mkdtempSync(join(tmpdir(), 'browser-hook-path-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const env = { ...process.env, AGENT_ORCH_TASK: 't', PATH: path };
  for (const [payload, stdout] of [
    [claude('Bash', { command: 'ls' }), ''],
    [beforeShellExecution('ls'), '{}\n'],
  ]) {
    const result = spawnSync('/bin/bash', [hook], { env, input: JSON.stringify(payload), encoding: 'utf8' });
    assertAllowed(result);
    assert.equal(result.stdout, stdout);
  }
});

test('an internal exception discards partial output and fails open', t => {
  const folder = mkdtempSync(join(tmpdir(), 'browser-hook-crash-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const crash = join(folder, 'crash.cjs');
  writeFileSync(crash, 'console.log("partial output"); throw new Error("synthetic crash");');
  const env = { ...process.env, AGENT_ORCH_TASK: 't', NODE_OPTIONS: '--require=' + JSON.stringify(crash) };
  for (const [payload, stdout] of [
    [claude('Bash', { command: 'open https://example.com' }), ''],
    [beforeShellExecution('open https://example.com'), '{}\n'],
  ]) {
    const result = spawnSync('/bin/bash', [hook], { env, input: JSON.stringify(payload), encoding: 'utf8' });
    assertAllowed(result);
    assert.equal(result.stdout, stdout);
  }
});

test('escaped double quotes in inline code or a shell script preserve the command', () => {
  for (const command of [
    String.raw`node -e "chromium.launch({ channel: \"chrome\", headless: false })"`,
    String.raw`bash -c "open -a \"Google Chrome\""`,
  ]) assert.equal(run(claude('Bash', { command })).status, 2, command);
});

test('heredocs retain trailing file targets and find their command in a chain', () => {
  for (const command of [
    "cat <<'JS' > smoke.mjs\nchromium.launch({ headless: false });\nJS",
    "cd tmp && node <<'JS'\nchromium.launch({ headless: false });\nJS",
  ]) assert.equal(run(claude('Bash', { command })).status, 2, command);
});

test('apostrophes in inline comments leave later quoted source as data', () => {
  const content = "const ok = true; // don't use visible mode\nconst msg = 'avoid headless: false here';\n";
  assertAllowed(run(claude('Write', { file_path: 'test.mjs', content })));
});

test('heredocs honor documentation paths and descriptor redirects do not write files', () => {
  for (const command of [
    "cat > README.md <<'MD'\nAvoid headless: false\nMD",
    "tee README.md <<'MD'\nAvoid headless: false\nMD",
    "echo 'avoid headless: false' >&2",
  ]) assertAllowed(run(claude('Bash', { command })), command);
});

test('refuses JSON unicode-escaped and shell-split visible browser commands', () => {
  for (const command of [
    'o""pen https://example.com',
    "o'p'en https://example.com",
    String.raw`o\pen https://example.com`,
    'o\\\npen https://example.com',
    'npx playwright test --h""eaded',
    "chromium --remote-debugging-p'o'rt=9222",
    'node -e "chromium.launch({head""less: false})"',
  ]) {
    assert.equal(run(claude('Bash', { command })).status, 2, command);
  }
  for (const raw of [
    '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"\\u006fpen https://example.com"}}',
    '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"node -e \\"chromium.launch({\\u0068eadless: false})\\""}}',
  ]) {
    assert.equal(run(raw).status, 2, raw);
  }
  // Fast-path allow emits empty stdout for modern PreToolUse (never legacy {}) and {} for legacy beforeShellExecution.
  const modernFast = run(claude('Bash', { command: 'ls -la && git status --short' }));
  assertAllowed(modernFast);
  assert.equal(modernFast.stdout, '');
  const legacyFast = run(beforeShellExecution('ls -la && git status --short'));
  assertAllowed(legacyFast);
  assert.equal(legacyFast.stdout, '{}\n');

  // Large quoted Write payload stays fast on macOS bash 3.2 (skips global quote stripping).
  const largeWrite = claude('Write', { file_path: 'data.json', content: '[' + '"demo",'.repeat(500) + '"end"]' });
  const t0 = Date.now();
  const largeRes = run(largeWrite);
  const elapsed = Date.now() - t0;
  assertAllowed(largeRes);
  assert.equal(largeRes.stdout, '');
  assert.ok(elapsed < 2000, `large quoted Write took ${elapsed}ms`);
});
