import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';

const skillRoot = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Fake host binaries (`agy`, `antigravity`, `claude`, `codex`): symlinks to Node running a tiny
// launcher script so `detectOrchestrator` sees the exact host name as the nearest ancestor process,
// independent of whatever host runs the test suite.
function makeHosts(f) {
  const dir = path.join(f.root, 'fake-hosts');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['agy', 'antigravity', 'claude', 'codex']) {
    fs.symlinkSync(process.execPath, path.join(dir, name));
  }
  const runner = path.join(dir, 'run.mjs');
  fs.writeFileSync(runner, [
    "import { spawnSync } from 'node:child_process';",
    "const r = spawnSync(process.argv[2], process.argv.slice(3), { stdio: 'inherit' });",
    'process.exit(r.status ?? 1);',
  ].join('\n'));
  return {
    bin: (name) => path.join(dir, name),
    // Run `cliPath` with `args` under `host` (or nested `[outer, inner]`), asserting `code`.
    run(host, env, args, { code = 0, cliPath = cli } = {}) {
      const chain = Array.isArray(host) ? host : [host];
      let argv = [process.execPath, cliPath, ...args];
      for (let i = chain.length - 1; i >= 0; i--) {
        argv = [path.join(dir, chain[i]), runner, ...argv];
      }
      const r = spawnSync(argv[0], argv.slice(1), {
        cwd: f.repo,
        env: { ...f.env, ...env },
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(r.status, code, `${chain.join('>')} orch.mjs ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
      return r;
    },
  };
}

// Persistent fake `agy` (or `antigravity`) session process that runs commands as its children so
// every command shares one live host PID and start time, matching a live session and its resume.
function sessionHost(t, f, binName, env) {
  const dir = fs.mkdtempSync(path.join(f.root, `host-${binName}-`));
  const bin = path.join(dir, binName);
  fs.symlinkSync(process.execPath, bin);
  const server = path.join(dir, 'host.mjs');
  fs.writeFileSync(server, [
    "import fs from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    'const [dir, cliPath] = process.argv.slice(2);',
    'let n = 0;',
    'setInterval(() => {',
    '  const req = `${dir}/req-${n + 1}.json`;',
    '  if (!fs.existsSync(req)) return;',
    '  n += 1;',
    "  const r = spawnSync(process.execPath, [cliPath, ...JSON.parse(fs.readFileSync(req, 'utf8'))], { encoding: 'utf8' });",
    '  fs.writeFileSync(`${dir}/res.tmp`, JSON.stringify({ code: r.status, stdout: r.stdout, stderr: r.stderr }));',
    '  fs.renameSync(`${dir}/res.tmp`, `${dir}/res-${n}.json`);',
    '}, 30);',
  ].join('\n'));
  const child = spawn(bin, [server, dir, cli], { cwd: f.repo, env: { ...f.env, ...env }, stdio: 'ignore', detached: true });
  const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  t.after(stop);
  let calls = 0;
  return {
    pid: child.pid,
    stop,
    async run(args, { code = 0 } = {}) {
      const k = ++calls;
      fs.writeFileSync(path.join(dir, 'req.tmp'), JSON.stringify(args));
      fs.renameSync(path.join(dir, 'req.tmp'), path.join(dir, `req-${k}.json`));
      const answer = path.join(dir, `res-${k}.json`);
      const res = JSON.parse(await eventually(
        () => fs.existsSync(answer) && fs.readFileSync(answer, 'utf8'),
        `${binName} orch.mjs ${args.join(' ')} did not finish`,
        20_000,
      ));
      assert.equal(res.code, code, `${binName} orch.mjs ${args.join(' ')}\n${res.stdout}\n${res.stderr}`);
      return res;
    },
  };
}

function skillCopy(f) {
  const dir = path.join(f.root, 'skill-copy');
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(skillRoot, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  fs.cpSync(path.join(skillRoot, 'references'), path.join(dir, 'references'), { recursive: true });
  for (const file of ['SKILL.md', 'policy.json']) fs.copyFileSync(path.join(skillRoot, file), path.join(dir, file));
  return { dir, cli: path.join(dir, 'scripts', 'orch.mjs') };
}

function post(url, token, body) {
  const { port, origin } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/send', method: 'POST', headers: { host: `127.0.0.1:${port}`, origin, 'content-type': 'application/json', 'x-orch-token': token } },
      (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (s) => { text += s; }).on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('bare agy and antigravity sessions own their runs across new, status, recover and skill --loaded', async (t) => {
  const f = await fixture(t);
  const hosts = makeHosts(f);
  const convA = 'conv-agy-11111111';
  const convB = 'conv-agy-22222222';
  const envA = { ANTIGRAVITY_CONVERSATION_ID: convA };
  const envB = { ANTIGRAVITY_CONVERSATION_ID: convB };

  // Both `agy` and Homebrew's real executable name `antigravity` record as host `agy`.
  const hostA = sessionHost(t, f, 'antigravity', envA);
  const runA = JSON.parse((await hostA.run(['new', '--repo', f.repo, '--name', 'agy-bare', '--json'])).stdout);
  assert.equal(runA.orchestrator.agent, 'agy');
  assert.equal(runA.orchestrator.sessionId, convA);
  assert.equal(runA.orchestrator.pid, hostA.pid);
  assert.ok(runA.orchestrator.started);
  assert.equal(runA.orchestrator.hostRoot, undefined, 'agy has no host session registry root');

  const runB = JSON.parse(hosts.run('agy', envB, ['new', '--repo', f.repo, '--name', 'agy-other', '--json']).stdout);
  assert.equal(runB.orchestrator.agent, 'agy');
  assert.equal(runB.orchestrator.sessionId, convB);

  const brief = f.brief('work', { hold: true });
  const work = JSON.parse((await hostA.run(['start', runA.id, 'work', '--agent', 'claude', '--tier', 'complex', '--why', 'fixture', '--brief', brief, '--read-only', '--json'])).stdout);
  await f.ready(work);

  const statusA = await hostA.run(['status', runA.id]);
  assert.match(statusA.stdout, /launched by agy session conv-agy/);
  assert.doesNotMatch(statusA.stdout, /read-only for you/);
  const statusJson = JSON.parse((await hostA.run(['status', runA.id, '--json'])).stdout);
  assert.equal(statusJson.ownership.owner, `agy session ${convA} (pid ${hostA.pid})`);
  assert.equal(statusJson.ownership.mine, true);
  assert.equal(statusJson.ownership.readOnly, false);

  // `recover` with no run argument scopes strictly to this agy conversation's runs.
  const recA = JSON.parse((await hostA.run(['recover', '--json'])).stdout);
  assert.equal(recA.scope, `runs launched by agy session ${convA}`);
  assert.deepEqual(recA.runs.map((r) => r.id), [runA.id]);
  await hostA.run(['close', runA.id, 'work']);

  // `skill` and `skill --loaded` track the agy session by `agy:<conversationId>`.
  const copy = skillCopy(f);
  const skillEnv = { ...envA, AGENT_ORCH_SKILL_NOTICE: '1' };
  assert.equal(hosts.run('agy', skillEnv, ['runs'], { cliPath: copy.cli }).stderr, '');
  const stateBefore = JSON.parse(hosts.run('agy', skillEnv, ['skill', '--json'], { cliPath: copy.cli }).stdout);
  assert.equal(stateBefore.caller.key, `agy:${convA}`);
  assert.equal(stateBefore.changed, false);

  fs.appendFileSync(path.join(copy.dir, 'SKILL.md'), '\n<!-- agy-host test edit -->\n');
  const noticed = hosts.run('agy', skillEnv, ['runs'], { cliPath: copy.cli });
  assert.match(noticed.stderr, /the skill changed since this session loaded it/);
  hosts.run('agy', skillEnv, ['skill', '--loaded'], { cliPath: copy.cli });
  assert.equal(hosts.run('agy', skillEnv, ['runs'], { cliPath: copy.cli }).stderr, '');
});

test('nearest host wins over inherited CODEX_THREAD_ID, CODEX_SESSION_ID and CLAUDE_CODE_SESSION_ID; conflicting ids fail closed when ps fails', async (t) => {
  const f = await fixture(t);
  const hosts = makeHosts(f);
  const agyConv = 'conv-agy-nearest';
  const polluted = {
    ANTIGRAVITY_CONVERSATION_ID: agyConv,
    CODEX_THREAD_ID: 'inherited-codex-thread',
    CODEX_SESSION_ID: 'inherited-codex-session',
    CLAUDE_CODE_SESSION_ID: 'inherited-claude-session',
  };

  // An agy session started inside Codex or Claude still records agy + ANTIGRAVITY_CONVERSATION_ID.
  const nestedInCodex = JSON.parse(hosts.run(['codex', 'agy'], polluted, ['new', '--repo', f.repo, '--name', 'in-codex', '--json']).stdout);
  assert.deepEqual([nestedInCodex.orchestrator.agent, nestedInCodex.orchestrator.sessionId], ['agy', agyConv]);

  const nestedInClaude = JSON.parse(hosts.run(['claude', 'antigravity'], polluted, ['new', '--repo', f.repo, '--name', 'in-claude', '--json']).stdout);
  assert.deepEqual([nestedInClaude.orchestrator.agent, nestedInClaude.orchestrator.sessionId], ['agy', agyConv]);

  // Reverse: a Claude or Codex session inheriting ANTIGRAVITY_CONVERSATION_ID keeps its own identity.
  const claudeInsideAgy = JSON.parse(hosts.run(['agy', 'claude'], polluted, ['new', '--repo', f.repo, '--name', 'claude-inner', '--json']).stdout);
  assert.deepEqual([claudeInsideAgy.orchestrator.agent, claudeInsideAgy.orchestrator.sessionId], ['claude', 'inherited-claude-session']);

  const codexInsideAgy = JSON.parse(hosts.run(['agy', 'codex'], polluted, ['new', '--repo', f.repo, '--name', 'codex-inner', '--json']).stdout);
  assert.deepEqual([codexInsideAgy.orchestrator.agent, codexInsideAgy.orchestrator.sessionId], ['codex', 'inherited-codex-thread']);

  // An agy process with only inherited outer variables (no ANTIGRAVITY_CONVERSATION_ID) never steals them.
  const copy = skillCopy(f);
  const noOwnId = {
    CODEX_THREAD_ID: 'inherited-codex-thread',
    CODEX_SESSION_ID: 'inherited-codex-session',
    CLAUDE_CODE_SESSION_ID: 'inherited-claude-session',
    AGENT_ORCH_SKILL_NOTICE: '1',
  };
  const skillState = JSON.parse(hosts.run('agy', noOwnId, ['skill', '--json'], { cliPath: copy.cli }).stdout);
  assert.equal(skillState.caller, null);

  // When process inspection fails and multiple distinct session ids conflict, guarded commands fail closed (exit 4).
  const badPs = path.join(f.root, 'bad-ps');
  fs.mkdirSync(badPs);
  fs.writeFileSync(path.join(badPs, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const task = await f.start(nestedInCodex, 'work', { config: { hold: true }, flags: ['--read-only'], env: {} });
  await f.ready(task);
  hosts.run('agy', { ...polluted, PATH: `${badPs}:${f.env.PATH}` }, ['close', nestedInCodex.id, 'work'], { code: 4 });
  assert.ok(alive(task.pid), 'conflicting session ids with failing ps must not stop the task');
  f.release(task);
});

test('delegated tasks (including delegated gemini tasks inside agy) keep AGENT_ORCH_* identity', async (t) => {
  const f = await fixture(t);
  const hosts = makeHosts(f);
  const mainEnv = { ANTIGRAVITY_CONVERSATION_ID: 'conv-main-owner' };
  const parent = JSON.parse(hosts.run('agy', mainEnv, ['new', '--repo', f.repo, '--name', 'parent', '--json']).stdout);
  const lead = await f.start(parent, 'lead', { agent: 'gemini', config: { hold: true }, flags: ['--read-only'] });
  const sib = await f.start(parent, 'sib', { agent: 'gemini', config: { hold: true }, flags: ['--read-only'] });
  await f.ready(lead);
  await f.ready(sib);

  // Inside the delegated gemini task: process parent is `antigravity` AND ANTIGRAVITY_CONVERSATION_ID
  // is set, alongside AGENT_ORCH_DEPTH/RUN/TASK. Delegated identity must still win.
  const leadEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_RUN: parent.id,
    AGENT_ORCH_TASK: 'lead',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-delegated-gemini-task',
  };
  const sibEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_RUN: parent.id,
    AGENT_ORCH_TASK: 'sib',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-delegated-sibling',
  };

  const nested = JSON.parse(hosts.run('antigravity', leadEnv, ['new', '--repo', f.repo, '--name', 'nested', '--json']).stdout);
  assert.deepEqual(
    [nested.orchestrator.agent, nested.orchestrator.sessionId, nested.orchestrator.parentRun, nested.orchestrator.parentTask, nested.orchestrator.depth],
    ['delegated-agent', null, parent.id, 'lead', 1],
  );

  // Delegated task owns its own nested run, cannot touch its sibling's or parent's run, and its skill key is task:<run>/<task>.
  const kid = await f.start(nested, 'kid', { agent: 'gemini', config: { hold: true }, flags: ['--tier', 'light', '--read-only'], env: leadEnv });
  await f.ready(kid);
  hosts.run('antigravity', sibEnv, ['close', nested.id, 'kid'], { code: 4 });
  hosts.run('antigravity', leadEnv, ['close', parent.id, 'sib'], { code: 4 });
  assert.ok(alive(kid.pid) && alive(sib.pid));

  const copy = skillCopy(f);
  const taskSkill = JSON.parse(hosts.run('antigravity', { ...leadEnv, AGENT_ORCH_SKILL_NOTICE: '1' }, ['skill', '--json'], { cliPath: copy.cli }).stdout);
  assert.equal(taskSkill.caller.key, `task:${parent.id}/lead`);

  // The delegated task closes its own nested task, and the main agy session closes its top-level tasks.
  hosts.run('antigravity', leadEnv, ['close', nested.id, 'kid']);
  hosts.run('agy', mainEnv, ['close', parent.id, '--all']);
});

test('resuming the same agy conversation keeps ownership and updates pid; a second agy session is refused with exit 4', async (t) => {
  const f = await fixture(t);
  const convA = 'conv-agy-owner-aaaa';
  const convB = 'conv-agy-other-bbbb';
  const envA = { ANTIGRAVITY_CONVERSATION_ID: convA };
  const envB = { ANTIGRAVITY_CONVERSATION_ID: convB };

  const first = sessionHost(t, f, 'agy', envA);
  const run = JSON.parse((await first.run(['new', '--repo', f.repo, '--name', 'resume-agy', '--json'])).stdout);
  const runFile = path.join(run.dir, 'run.json');
  const brief = f.brief('work', { hold: true });
  const task = JSON.parse((await first.run(['start', run.id, 'work', '--agent', 'claude', '--tier', 'complex', '--why', 'fixture', '--brief', brief, '--read-only', '--json'])).stdout);
  await f.ready(task);

  // Negative test: a second agy session cannot change the first one's run.
  const other = sessionHost(t, f, 'agy', envB);
  const refusedClose = await other.run(['close', run.id, 'work'], { code: 4 });
  assert.match(refusedClose.stderr, new RegExp(`belongs to agy session ${convA}`));
  assert.match(refusedClose.stderr, /Antigravity sessions take no messages from other sessions, so ask the user to pass the request on/);
  assert.match(refusedClose.stderr, /Nothing was changed/);
  await other.run(['stop', run.id, 'work'], { code: 4 });
  await other.run(['send', run.id, 'work', 'hi', '--steer'], { code: 4 });
  assert.ok(alive(task.pid), 'second agy session must not stop the first session\'s task');

  const otherStatus = await other.run(['status', run.id]);
  assert.match(otherStatus.stdout.split('\n')[0], /another session's: read-only for you/);

  // First agy process exits; another agy session's `gc` must NOT treat it as ended (unknown liveness, never consults Codex).
  first.stop();
  await eventually(() => !alive(first.pid), 'first agy host did not exit');
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  const wt = await f.json(['worktree', run.id, 'idle', '--no-prep']);
  const idleFile = path.join(run.dir, 'tasks', 'idle', 'task.json');
  writeJson(idleFile, { ...readJson(idleFile), createdAt: old, closedAt: old, closedExplicitlyAttempt: 0 });
  fs.utimesSync(idleFile, new Date(old), new Date(old));
  const saved = readJson(runFile);
  writeJson(runFile, { ...saved, createdAt: old, orchestrator: { ...saved.orchestrator, lastSeenAt: old } });
  const gcReport = JSON.parse((await other.run(['gc', '--dry-run', '--json'])).stdout);
  assert.equal(gcReport.runs.find((r) => r.run === run.id).reason, 'ownership refused');
  assert.equal(fs.existsSync(wt.path), true);

  // Resume the same conversation in a new agy process: still the owner, updates PID immediately.
  const resumed = sessionHost(t, f, 'antigravity', envA);
  const statusResumed = JSON.parse((await resumed.run(['status', run.id, '--json'])).stdout);
  assert.equal(statusResumed.ownership.mine, true);
  assert.equal(readJson(runFile).orchestrator.pid, resumed.pid);
  await resumed.run(['close', run.id, 'work']);
  assert.equal(readJson(path.join(run.dir, 'tasks', 'work', 'task.json')).closedBy.sessionId, convA);
});

test('dashboard userEnv clears ANTIGRAVITY_CONVERSATION_ID and CODEX_SESSION_ID so dashboard actions act as the user', async (t) => {
  const f = await fixture(t);
  // helpers.mjs allowlist itself never leaks host vars.
  assert.equal(f.env.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(f.env.CODEX_SESSION_ID, undefined);

  const conv = 'conv-agy-dash-owner';
  const hosts = makeHosts(f);
  const run = JSON.parse(hosts.run('agy', { ANTIGRAVITY_CONVERSATION_ID: conv }, ['new', '--repo', f.repo, '--name', 'dash-agy', '--json']).stdout);
  const task = await f.start(run, 'work', { config: { hold: true, shell: ['/bin/bash', '-c', 'sleep 61; echo done'] }, flags: ['--read-only'] });
  await f.ready(task);
  await eventually(() => fs.existsSync(path.join(task.outDir, 'shell.pid')), 'shell did not start');

  // Start the dashboard with polluted agy/codex session env vars: its user action must still run as user (dashboard).
  const savedAgy = f.env.ANTIGRAVITY_CONVERSATION_ID;
  const savedCodex = f.env.CODEX_SESSION_ID;
  f.env.ANTIGRAVITY_CONVERSATION_ID = 'conv-other-dashboard-parent';
  f.env.CODEX_SESSION_ID = 'codex-other-dashboard-parent';
  let dash;
  try {
    dash = await f.dashboard();
  } finally {
    if (savedAgy === undefined) delete f.env.ANTIGRAVITY_CONVERSATION_ID; else f.env.ANTIGRAVITY_CONVERSATION_ID = savedAgy;
    if (savedCodex === undefined) delete f.env.CODEX_SESSION_ID; else f.env.CODEX_SESSION_ID = savedCodex;
  }
  const token = fs.readFileSync(path.join(f.state, 'dashboard-token'), 'utf8').trim();
  const sent = await post(dash.url, token, { run: run.id, task: 'work', text: 'Check this.', steer: true });
  assert.equal(sent.status, 200, sent.text);
  const notices = JSON.parse(hosts.run('agy', { ANTIGRAVITY_CONVERSATION_ID: conv }, ['status', run.id, '--json']).stdout).changedByOthers;
  assert.equal(notices?.[0]?.by, 'user (dashboard)');
  f.release(task);
});
