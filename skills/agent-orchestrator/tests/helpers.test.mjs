import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backoff } from '../scripts/lib/backoff.mjs';
import { eventually, fixture, needsClose, readJson, writeJson } from './helpers.mjs';

test('fixtures copy the initial repository without sharing writable Git state', async (t) => {
  // Guard against sharing writable state between fixtures. Pinned commit dates
  // mean this also passes with per-fixture git init; it does not enforce reuse.
  const one = await fixture(t);
  const two = await fixture(t);
  assert.equal(await one.git(['rev-parse', 'HEAD']), await two.git(['rev-parse', 'HEAD']));
  await one.git(['config', 'fixture.private', 'one']);
  await one.git(['checkout', '-qb', 'private-branch']);
  fs.writeFileSync(path.join(one.repo, 'README.md'), 'Changed in one fixture.\n');
  assert.equal(await two.git(['branch', '--show-current']), 'main');
  assert.equal(await two.git(['status', '--porcelain']), '');
  assert.equal((await two.git(['config', '--list'])).includes('fixture.private'), false);
});

test('fixture run IDs stay distinct across roots at the same clock and name', async (t) => {
  const one = await fixture(t);
  const two = await fixture(t);
  const preload = path.join(one.root, 'clock.cjs');
  fs.writeFileSync(preload, "const D=Date;global.Date=class extends D{constructor(...a){super(...(a.length?a:['2026-11-09T12:00:00Z']))}static now(){return D.parse('2026-11-09T12:00:00Z')}};");
  const clock = { NODE_OPTIONS: `--require=${JSON.stringify(preload)}` };
  for (const name of [undefined, 'shared-name', 'long-name'.repeat(8)]) {
    const [a, b] = await Promise.all([one.newRun(name, clock), two.newRun(name, clock)]);
    assert.notEqual(a.id, b.id, `name: ${name}`);
    for (const [run, f] of [[a, one], [b, two]]) {
      assert.ok(run.id.endsWith(Buffer.from(path.basename(f.root)).toString('hex')), 'explicit and default names retain the full fixture suffix');
      assert.equal(readJson(path.join(run.dir, 'run.json')).id, run.id);
    }
  }
});

test('fixture cleanup waits for its last finish-notice writer before deleting state', async (t) => {
  const callbacks = [];
  const f = await fixture({ after(callback) { callbacks.push(callback); } });
  const control = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-writer-control-'));
  const release = path.join(control, 'release');
  const ready = path.join(control, 'ready');
  const writer = path.join(f.root, 'finish-notice.mjs');
  fs.writeFileSync(path.join(f.state, 'parent-notice.log'), '');
  fs.writeFileSync(writer, `import fs from 'node:fs';
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(release)})) return;
  fs.writeFileSync(${JSON.stringify(path.join(f.state, 'last-record.json'))}, '{}');
  clearInterval(timer);
}, 10);
setTimeout(() => process.exit(99), 30000).unref();
fs.writeFileSync(${JSON.stringify(ready)}, '');\n`);
  const child = spawn(process.execPath, [writer], { env: f.env, stdio: 'ignore' });
  const ended = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  t.after(async () => {
    fs.writeFileSync(release, '');
    await ended;
    if (fs.existsSync(f.root)) await callbacks[0]();
    fs.rmSync(control, { recursive: true, force: true });
  });
  await eventually(() => fs.existsSync(ready), 'writer did not become ready');
  const cleaning = callbacks[0]();
  try {
    assert.equal(fs.existsSync(f.root), true, 'cleanup must leave state intact while a writer is alive');
  } finally {
    fs.writeFileSync(release, '');
    await cleaning;
  }
  assert.equal(await ended, 0, 'the final write must succeed before deletion');
  assert.equal(fs.existsSync(f.root), false);
});

test('fixture cleanup closes runs only while something of theirs may still run', async (t) => {
  const f = await fixture(t);
  assert.equal(needsClose(f.state), false, 'no run');
  const run = await f.newRun();
  const task = await f.start(run, 'held', { config: { hold: true }, flags: ['--read-only'] });
  assert.equal(needsClose(f.state), true, 'a live relay');
  await f.ready(task);
  f.release(task);
  await f.finished(run, 'held');
  await eventually(() => !needsClose(f.state), 'a finished task needs no close');
  for (const [name, value] of [['park-until.json', {}], ['park-check.json', {}], ['park-watcher-1.json', {}],
    ['park-claim-1.json', {}], ['resume-1.json', {}], ['command-group.json', { pgid: 1 }]]) {
    const file = path.join(task.outDir, name);
    writeJson(file, value);
    assert.equal(needsClose(f.state), true, name);
    fs.rmSync(file);
  }
  writeJson(path.join(task.outDir, 'command-group.json'), { pgid: 1, cleared: true });
  writeJson(path.join(task.outDir, 'resume-1.json'), { released: true });
  writeJson(path.join(task.outDir, 'resume-2.json'), { attempt: 2 });
  assert.equal(needsClose(f.state), false, 'a process group its relay ended, and settled resumes');
  const result = path.join(task.outDir, 'result.json');
  fs.renameSync(result, `${result}.away`);
  assert.equal(needsClose(f.state), true, 'a started task without a result');
  fs.renameSync(`${result}.away`, result);
  fs.mkdirSync(path.join(f.state, 'launchd', 'job'), { recursive: true });
  assert.equal(needsClose(f.state), true, 'a launchd job');
  fs.rmSync(path.join(f.state, 'launchd'), { recursive: true });
});

test('fixture launchers stop at the test worker instead of the user session', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  assert.equal(run.orchestrator.agent, 'codex');
  assert.equal(run.orchestrator.pid, process.pid);
  assert.equal(run.orchestrator.sessionId, null);
  assert.ok(run.orchestrator.started);
});

test('test entry point clears session variables and accepts a named file', async (t) => {
  const f = await fixture(t);
  const file = path.join(f.root, 'session.test.mjs');
  fs.writeFileSync(file, `import assert from 'node:assert/strict';
import test from 'node:test';
test('clean session', () => {
  for (const key of ['AGENT_ORCH_DEPTH', 'AGENT_ORCH_RUN', 'AGENT_ORCH_TASK', 'AGENT_ORCH_ATTEMPT_DIR', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID']) assert.equal(process.env[key], undefined, key);
});\n`);
  const script = fileURLToPath(new URL('../../../tools/test.sh', import.meta.url));
  const result = spawnSync('bash', [script, file], { encoding: 'utf8', timeout: 10_000, env: {
    ...f.env, AGENT_ORCH_DEPTH: '3', AGENT_ORCH_RUN: 'parent', AGENT_ORCH_TASK: 'child', AGENT_ORCH_ATTEMPT_DIR: 'attempt',
    CLAUDE_CODE_SESSION_ID: 'session', CODEX_THREAD_ID: 'thread', CODEX_SESSION_ID: 'codex-session',
    ANTIGRAVITY_CONVERSATION_ID: 'agy-conv',
  } });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /clean session/);
});

test('the test runner shields fixtures from an agy ancestor even without a worker title', async (t) => {
  const f = await fixture(t);
  const file = path.join(f.root, 'ancestor.test.mjs');
  fs.writeFileSync(file, `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { fixture } from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
    process.title = 'node';
    test('isolated caller', async (t) => {
      const f = await fixture(t);
      const run = await f.newRun();
      assert.equal(run.orchestrator.agent, 'codex');
      assert.equal(run.orchestrator.sessionId, null);
      f.launchingSession(run, 'fixture-conversation', 'agy');
      await f.start(run, 'done', { flags: ['--read-only'] });
      await f.finished(run, 'done');
    });
  `);
  const script = fileURLToPath(new URL('../../../tools/test.sh', import.meta.url));
  const result = spawnSync(process.execPath, ['-e', `
    const { spawnSync } = require('node:child_process');
    process.exit(spawnSync('bash', process.argv.slice(1), { stdio: 'inherit' }).status ?? 1);
  `, script, file], {
    argv0: 'agy', encoding: 'utf8', timeout: 15_000,
    env: { ...f.env, ANTIGRAVITY_CONVERSATION_ID: 'outer' },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /isolated caller/);
});

test('repository test instructions describe the current entry points and fixture behavior', () => {
  for (const location of ['../../../AGENTS.md', '../AGENTS.md', './README.md']) {
    const text = fs.readFileSync(new URL(location, import.meta.url), 'utf8');
    assert.ok(text.includes('bash tools/test.sh'), location);
    assert.ok(text.includes('--quick') && text.includes('<file>...'), location);
    assert.doesNotMatch(text, /node --test tests\//, 'instructions must not direct agents to serial directory imports');
  }
  const readme = fs.readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  assert.match(readme, /process\.title = 'codex'/);
  assert.match(readme, /100 ms/);
  assert.match(readme, /3000 ms/);
  assert.doesNotMatch(readme, /without impersonating a host|preserving the real three-second interval/);
});

test('wait polling defaults to three seconds and accepts a shorter configured interval', async (t) => {
  const f = await fixture(t);
  const config = new URL('../scripts/lib/config.mjs', import.meta.url).href;
  for (const [value, expected] of [[undefined, 3000], ['100', 100], ['0', 3000], ['-1', 3000], ['invalid', 3000]]) {
    const env = { ...f.env };
    delete env.AGENT_ORCH_WAIT_POLL_MS;
    if (value !== undefined) env.AGENT_ORCH_WAIT_POLL_MS = value;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { WAIT_POLL_MS } from ${JSON.stringify(config)}; console.log(WAIT_POLL_MS);`],
      { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(Number(result.stdout.trim()), expected, `configured interval: ${value}`);
  }
});

test('a finish watcher looks every second by default and accepts a shorter configured interval', async (t) => {
  const f = await fixture(t);
  const notice = new URL('../scripts/lib/finish-notice.mjs', import.meta.url).href;
  for (const [value, seconds] of [[undefined, '1'], ['200', '0.2'], ['0', '1'], ['1; exit', '1']]) {
    const env = { ...f.env };
    delete env.AGENT_ORCH_NOTICE_POLL_MS;
    if (value !== undefined) env.AGENT_ORCH_NOTICE_POLL_MS = value;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { WAIT_SCRIPT } from ${JSON.stringify(notice)}; console.log(/sleep ([^;]*);/.exec(WAIT_SCRIPT)[1]);`],
      { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), seconds, `configured interval: ${value}`);
  }
});

test('a blocking wait starts short and grows to its maximum', (t) => {
  const waits = [];
  t.mock.method(Atomics, 'wait', (cell, index, value, ms) => { waits.push(ms); return 'timed-out'; });
  const pause = backoff(100);
  for (let i = 0; i < 6; i++) pause();
  assert.deepEqual(waits, [20, 30, 45, 67.5, 100, 100]);
});

test('test entry point bounds file workers and permits an explicit override', async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.root, 'node-bin');
  fs.mkdirSync(bin);
  // A version-manager shim must resolve Node before the runner changes argv[0].
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh
[ "$1" = -p ] && [ "$2" = process.execPath ] || exit 1
echo "$0-real"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'node-real'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const script = fileURLToPath(new URL('../../../tools/test.sh', import.meta.url));
  // A run on the host, or a command task, gets half the processors, from four to six; a delegated
  // model agent gets two.
  const command = { AGENT_ORCH_TASK: 'child', AGENT_ORCH_ATTEMPT_DIR: 'attempt' };
  for (const [processors, extra, workers] of [[12, {}, 6], [12, command, 6], [10, {}, 5], [8, command, 4], [2, {}, 4], [64, {}, 6],
    [12, { AGENT_ORCH_TASK: 'child' }, 2], [12, { ...command, AGENT_ORCH_TEST_CONCURRENCY: '1' }, 1],
    [12, { AGENT_ORCH_TASK: 'child', AGENT_ORCH_TEST_CONCURRENCY: '3' }, 3]]) {
    fs.writeFileSync(path.join(bin, 'getconf'), `#!/bin/sh\necho ${processors}\n`, { mode: 0o755 });
    const result = spawnSync('bash', [script, '--quick'], { encoding: 'utf8', timeout: 5000,
      env: { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}`, ...extra } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^--test-concurrency=${workers}$`, 'm'), `${processors} processors, ${JSON.stringify(extra)}`);
  }
  const invalid = spawnSync('bash', [script, '--quick'], { encoding: 'utf8', timeout: 5000,
    env: { ...f.env, AGENT_ORCH_TEST_CONCURRENCY: '0' } });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /positive integer/);
  const all = spawnSync('bash', [script], { encoding: 'utf8', timeout: 5000,
    env: { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}` } });
  assert.equal(all.status, 0, all.stderr);
  const files = all.stdout.trim().split('\n').filter((arg) => arg.startsWith('tests/'));
  const imported = ['memory-heavy.test.mjs', 'memory-reclaim.test.mjs'];
  const expected = fs.readdirSync(new URL('./', import.meta.url))
    .filter((name) => name.endsWith('.test.mjs') && !imported.includes(name)).map((name) => `tests/${name}`);
  assert.deepEqual([...files].sort(), expected.sort(), 'every test group is scheduled exactly once');
  const sizes = files.map((file) => fs.statSync(new URL(`../${file}`, import.meta.url)).size);
  assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a), 'the largest files start first');
  const memory = fs.readFileSync(new URL('./memory.test.mjs', import.meta.url), 'utf8');
  for (const name of imported) assert.ok(memory.includes(`import './${name}'`), `${name} must run through the memory group`);
  assert.ok(files.includes('tests/memory.test.mjs'), 'the memory aggregate is scheduled');
});

test('the test runner keeps the order of its files and fails when a test fails', async (t) => {
  const f = await fixture(t);
  const log = path.join(f.root, 'order');
  const write = (name, body) => {
    const file = path.join(f.root, `${name}.test.mjs`);
    fs.writeFileSync(file, `import fs from 'node:fs'; import test from 'node:test';
test('${name}', () => { fs.appendFileSync(${JSON.stringify(log)}, '${name} '); ${body} });\n`);
    return file;
  };
  const script = fileURLToPath(new URL('../../../tools/test.sh', import.meta.url));
  const files = [write('c', ''), write('a', ''), write('b', '')];
  const run = (...args) => spawnSync('bash', [script, ...args], { encoding: 'utf8', timeout: 10_000, env: { ...f.env, AGENT_ORCH_TEST_CONCURRENCY: '1' } });
  const passed = run(...files);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /^ℹ pass 3$/m);
  assert.equal(fs.readFileSync(log, 'utf8'), 'c a b ');
  const failed = run(write('d', "throw new Error('broken');"), files[1]);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /^ℹ fail 1$/m);
});

test('a test run has a compile cache of its own, which goes when the run ends or is stopped', async (t) => {
  const f = await fixture(t);
  const seen = path.join(f.root, 'seen.json');
  const write = (name, body) => {
    const file = path.join(f.root, `${name}.test.mjs`);
    fs.writeFileSync(file, `import fs from 'node:fs'; import test from 'node:test';
test('${name}', async () => {
  const cache = process.env.NODE_COMPILE_CACHE ?? null;
  fs.writeFileSync(${JSON.stringify(`${seen}.tmp`)}, JSON.stringify({ pid: process.pid, cache, exists: Boolean(cache) && fs.existsSync(cache) }));
  fs.renameSync(${JSON.stringify(`${seen}.tmp`)}, ${JSON.stringify(seen)});
  ${body}
});\n`);
    return file;
  };
  const env = { ...f.env };
  delete env.NODE_COMPILE_CACHE;
  const script = fileURLToPath(new URL('../../../tools/test.sh', import.meta.url));
  const quick = write('quick', '');
  const run = (extra) => {
    fs.rmSync(seen, { force: true });
    const result = spawnSync('bash', [script, quick], { encoding: 'utf8', timeout: 10_000, env: { ...env, ...extra } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return readJson(seen);
  };
  const left = () => fs.readdirSync(env.TMPDIR).filter((name) => /compile-cache|orch-test-cache/.test(name));

  const own = run({});
  assert.equal(own.exists, true, 'the cache is there while the tests run');
  assert.equal(path.dirname(own.cache), env.TMPDIR);
  assert.deepEqual(left(), [], 'and gone afterwards');

  const given = path.join(f.root, 'given-cache');
  fs.mkdirSync(given);
  assert.equal(run({ NODE_COMPILE_CACHE: given }).cache, given);
  assert.equal(fs.existsSync(given), true, 'a cache folder the caller set is kept');
  assert.equal(run({ NODE_DISABLE_COMPILE_CACHE: '1' }).cache, null);
  assert.deepEqual(left(), []);

  fs.rmSync(seen);
  const held = spawn('bash', [script, write('held', 'await new Promise((resolve) => setTimeout(resolve, 20_000));')], { env, stdio: 'ignore' });
  const ended = new Promise((resolve) => held.once('close', resolve));
  try {
    const during = await eventually(() => fs.existsSync(seen) && readJson(seen), 'the held test did not start');
    assert.equal(during.exists, true);
    held.kill('SIGTERM'); // test.sh execs the runner, so this is the runner's PID
    assert.equal(await ended, 143);
    assert.deepEqual(left(), [], 'a stopped run removes its cache too');
    await eventually(() => { try { process.kill(during.pid, 0); return false; } catch { return true; } }, 'the test file outlived its run');
  } finally {
    held.kill('SIGKILL');
  }
});

for (const [name, config, health, limited] of [
  ['provider error', { finalMessage: 'API Error: 529 overloaded', error: 'claude returned an error result' }, 'transient-error', false],
  ['usage limit', { finalMessage: 'Could not finish.', error: 'Usage limit reached; resets at 20:00 UTC.' }, 'ok', true],
]) {
  test(`status reports the real outcome when ${name} exits between result read and PID check`, async (t) => {
    const f = await fixture(t);
    const run = await f.newRun();
    const task = await f.start(run, 'race', { config: { ...config, status: 'failed', hold: true } });
    await f.ready(task);
    const json = f.json;
    let raced;
    f.json = async (args, opts) => {
      if (args[0] !== 'status' || raced) return json(args, opts);
      const result = await json(args, { env: {
        NODE_OPTIONS: `--require=${JSON.stringify(fileURLToPath(new URL('./fixtures/finish-during-read.cjs', import.meta.url)))}`,
        TEST_RACE_RESULT: path.join(task.outDir, 'result.json'),
        TEST_RACE_RELEASE: path.join(task.outDir, 'release'),
        TEST_RACE_PID: String(task.pid),
      } });
      raced = result.tasks[0];
      return result;
    };
    const row = await f.finished(run, 'race');
    // describe() reads result.json again when the relay finished between the read and the PID
    // check, so even the forced interleaving reports the real outcome instead of "aborted".
    assert.equal(raced.state, 'failed', 'the forced interleaving no longer yields a stale aborted row');
    assert.equal(raced.result.exitCode, 1);
    assert.equal(raced.health, health);
    assert.equal(row.state, 'failed');
    assert.equal(row.result.exitCode, 1);
    assert.equal(row.health, health);
    assert.equal(row.limitHit, limited);
  });
}
