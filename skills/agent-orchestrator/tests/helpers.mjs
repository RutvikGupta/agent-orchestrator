import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { after } from 'node:test';

const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
const relay = fileURLToPath(new URL('./fixtures/relay.mjs', import.meta.url));
// Each agent's relay folder, where the harness puts a copy of the fake relay.
export const RELAY_FOLDERS = { claude: 'claude-delegate', codex: 'codex-delegate', gemini: 'antigravity-delegate' };
// The tier `f.start` names unless its flags name another.
const DEFAULT_TIERS = { claude: 'complex', codex: 'standard', gemini: 'standard' };
// Make the test worker the nearest fake host. CLI children stop here instead of
// walking the user's session ancestry; explicit fake hosts below it still win.
// All process scans keep using the real table, including PID and group checks.
process.title = 'codex';
let baseRepository;
let baseRoot;
after(() => { if (baseRoot) fs.rmSync(baseRoot, { recursive: true, force: true }); });
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
export function jsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}
export async function eventually(check, message = 'condition did not become true', timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(30);
  }
  assert.fail(message);
}

const processExists = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

const names = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const record = (file) => { try { return readJson(file); } catch { return null; } };
// The task folders of a run that hold a task record; `close --all` refuses a run without any.
const taskFolders = (runDir) => names(path.join(runDir, 'tasks')).map((id) => path.join(runDir, 'tasks', id))
  .filter((dir) => record(path.join(dir, 'task.json')));

// Whether anything under a fixture's state root may still run, so that its runs need an orderly
// `close` before the folder is deleted: a launchd job, a relay that is alive or left no result, a
// park, a resume that neither saved its attempt nor was released, or a command's process group that its
// relay did not end.
export function needsClose(state) {
  if (names(path.join(state, 'launchd')).length) return true;
  return names(path.join(state, 'runs')).flatMap((run) => taskFolders(path.join(state, 'runs', run))).some((dir) => {
    const task = record(path.join(dir, 'task.json'));
    if (task.pid && (processExists(task.pid) || !fs.existsSync(path.join(task.outDir ?? dir, 'result.json')))) return true;
    return names(dir).filter((name) => /^attempt-\d+$/.test(name)).some((attempt) => names(path.join(dir, attempt)).some((name) => {
      const read = () => record(path.join(dir, attempt, name));
      if (/^park-(until|check|watcher-\d+|claim-\d+)\.json$/.test(name)) return true;
      if (name === 'command-group.json') return !read()?.cleared;
      if (!/^resume-\d+\.json$/.test(name)) return false;
      const claim = read();
      return !claim?.attempt && !claim?.released;
    }));
  });
}

function execute(bin, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000); // only ends a hang
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

// A persistent fake host session process (`agy`, `antigravity`, `claude` or `codex`) that runs
// orch.mjs commands as its children, one at a time, so every command shares one live host PID and
// start time, matching a live session and its resume. `args` end its command line, as
// `--conversation <id>` does in a session resumed by id.
export function sessionHost(t, f, binName, env, args = []) {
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
  const child = spawn(bin, [server, dir, cli, ...args], { cwd: f.repo, env: { ...f.env, ...env }, stdio: 'ignore', detached: true });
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

export async function fixture(t) {
  // realpath avoids macOS /var -> /private/var differences in git's output.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-')));
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const skills = path.join(root, 'skills');
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  const home = path.join(root, 'home');
  for (const dir of [repo, state, home, path.join(root, 'tmp'), path.join(claude, 'projects'), path.join(codex, 'sessions')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // One fake per relay folder; gemini runs the antigravity-delegate relay.
  for (const folder of Object.values(RELAY_FOLDERS)) {
    const target = path.join(skills, folder, 'scripts', 'relay.mjs');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(relay, target);
  }
  // Fake CLIs keep the installed CLIs and their accounts out of fixtures so start/pick see ready
  // agents without spawning real binaries. Login/readiness tests supply their own PATH.
  const probeBin = path.join(root, 'probe-bin');
  fs.mkdirSync(probeBin);
  fs.writeFileSync(path.join(probeBin, 'claude'), '#!/bin/sh\ncase "$1" in --version) echo 2.1.347-fixture ;; auth) echo \'{"loggedIn":true}\' ;; agents) echo \'[]\' ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(probeBin, 'codex'), '#!/bin/sh\ncase "$1" in --version) echo "codex-cli 0.177.1" ;; login) exit 0 ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(probeBin, 'agy'), '#!/bin/sh\ncase "$1" in --version) echo 1.5.30-fixture ;; login) exit 0 ;; models) printf "gemini-helium-low\\tGemini Helium (Low)\\ngemini-helium-high\\tGemini Helium (High)\\ngemini-helium-xhigh\\tGemini Helium (XHigh)\\ngemini-4-neon-medium\\tGemini 4 Neon (Medium)\\ngemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n" ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  // An allowlist prevents inherited nesting, git overrides, session IDs, Node preloads,
  // credentials, or user configuration from influencing any child process.
  // AGENT_ORCH_LAUNCHD=off keeps every start direct: no test loads a job into the real launchd
  // unless it overrides this (detach.test.mjs).
  const env = {
    PATH: probeBin + path.delimiter + process.env.PATH, HOME: home, TMPDIR: path.join(root, 'tmp'),
    LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
    AGENT_ORCH_HOME: state, AGENT_ORCH_SKILLS_DIR: skills, AGENT_ORCH_LAUNCHD: 'off',
    AGENT_ORCH_WAIT_POLL_MS: '100', AGENT_ORCH_NOTICE_POLL_MS: '200', AGENT_ORCH_MAX_TOTAL: '0',
    AGENT_ORCH_HEAVY_FREE_BYTES: '9999999999', AGENT_ORCH_HEAVY_PRESSURE_LEVEL: '0',
    CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    // tools/run-tests.mjs sets it, so that the CLI's many short processes start faster.
    ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
  };
  const runs = [];
  const dashboards = [];
  let waitNumber = 0;
  const options = (extra = {}) => ({ cwd: repo, env: { ...env, ...extra } });
  const f = {
    root, repo, state, skills, claude, codex, env,
    async command(args, { code = 0, env: extra = {} } = {}) {
      const result = await execute(process.execPath, [f.cli ?? cli, ...args], options(extra));
      assert.equal(result.code, code, `node orch.mjs ${args.join(' ')}\n${result.stdout}\n${result.stderr}\nsignal: ${result.signal}`);
      return result;
    },
    // --json goes before `--`: the words after it are the relay's, or a command task's, own.
    async json(args, opts) {
      const at = args.indexOf('--');
      const head = at < 0 ? args : args.slice(0, at);
      const withJson = head.includes('--json') ? args : [...head, '--json', ...(at < 0 ? [] : args.slice(at))];
      return JSON.parse((await f.command(withJson, opts)).stdout);
    },
    async git(args) {
      const result = await execute('git', args, options());
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    },
    async newRun(name = `run-${runs.length}`, extra = {}) {
      // Wait discovery scans the real process table across all fixture state roots.
      // Encode case losslessly and reserve the suffix within the CLI's 40-character
      // slug limit, even when an explicit name is long.
      const suffix = Buffer.from(path.basename(root)).toString('hex');
      const uniqueName = `${String(name).slice(0, 39 - suffix.length)}-${suffix}`;
      const run = await f.json(['new', '--repo', repo, '--name', uniqueName, '--goal', 'Black-box CLI fixture'], { env: extra });
      runs.push(run);
      return run;
    },
    brief(name, config = {}) {
      const file = path.join(root, `${name}.md`);
      fs.writeFileSync(file, `Fixture task ${name}.\n<!-- fake-relay ${JSON.stringify(config).replaceAll('-->', '--\\u003e')} -->\n`);
      return file;
    },
    // Every new task names its tier. The default keeps the model the fixtures assumed (`complex`
    // for Claude, `standard` for Codex and Gemini); `flags` may name another tier, which wins.
    async start(run, id, { agent = 'claude', config = {}, flags = [], env: extra = {} } = {}) {
      return f.json(['start', run.id, id, '--agent', agent,
        '--tier', DEFAULT_TIERS[agent] ?? 'complex',
        '--why', 'Exercises the CLI with a local fake relay', '--brief', f.brief(id, config), ...flags], { env: extra });
    },
    taskFile(run, id) { return path.join(run.dir, 'tasks', id, 'task.json'); },
    async finished(run, id) {
      return eventually(async () => {
        // A live relay without a result, or one that wrote it in the last second and is exiting, has
        // not finished: wait for it here, not with one CLI process per poll. A test that replaces
        // f.json watches those status calls, so it gets them all.
        if (f.json === json) {
          const task = record(f.taskFile(run, id));
          if (task?.pid && task.outDir && processExists(task.pid)) {
            const written = fs.statSync(path.join(task.outDir, 'result.json'), { throwIfNoEntry: false })?.mtimeMs;
            if (!written || Date.now() - written < 1000) return null;
          }
        }
        const row = (await f.json(['status', run.id])).tasks.find((task) => task.id === id);
        // describe() reads the result before checking the PID. The relay can publish
        // and exit between those reads, yielding one aborted snapshot with no result.
        return row?.result && !['running', 'prepared'].includes(row.state) ? row : null;
      }, `${id} did not produce a finished result`);
    },
    async ready(task) {
      await eventually(() => fs.existsSync(path.join(task.outDir, 'ready')), 'relay did not start');
    },
    release(task) { fs.writeFileSync(path.join(task.outDir, 'release'), ''); },
    async waitAfterPoll(args, change, opts = {}) {
      // Observe wait's first completed poll, then change the fixture before its next
      // poll. A preload controls only this child's timer; no production hooks needed.
      const marker = path.join(root, `wait-${++waitNumber}`);
      const pending = f.command(['wait', ...args], { ...opts, env: {
        ...opts.env,
        NODE_OPTIONS: `--require=${JSON.stringify(fileURLToPath(new URL('./fixtures/wait-poll.cjs', import.meta.url)))}`,
        TEST_WAIT_MARKER: marker,
      } });
      try {
        await Promise.race([
          eventually(() => fs.existsSync(marker), 'wait did not complete its first poll'),
          pending.then(() => assert.fail('wait exited before its first polling interval')),
        ]);
        await change();
      } finally {
        fs.writeFileSync(`${marker}.release`, '');
        // Always reap the child, including when the fixture mutation fails.
        await pending;
      }
      return pending;
    },
    // The CLI discovers the launching session by inspecting ancestors. Seed only that
    // external metadata so transcript tests work in terminal, Codex, Claude, and CI alike. Returns
    // that session's environment: commands run with it act as the run's owner, whatever the host.
    launchingSession(run, sessionId, agent = 'claude') {
      const file = path.join(run.dir, 'run.json');
      writeJson(file, { ...readJson(file), orchestrator: { agent, sessionId } });
      return agent === 'agy' ? { ANTIGRAVITY_CONVERSATION_ID: sessionId } : { CLAUDE_CODE_SESSION_ID: sessionId, CODEX_THREAD_ID: sessionId };
    },
    async dashboard() {
      const probe = net.createServer();
      await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
      const port = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      assert.notEqual(port, 4777);
      const child = spawn(process.execPath, [cli, 'dashboard', '--host', '127.0.0.1', '--port', String(port)], {
        ...options(), stdio: ['ignore', 'pipe', 'pipe'],
      });
      const entry = { child, output: '', url: null };
      dashboards.push(entry);
      child.stdout.on('data', (chunk) => { entry.output += chunk; });
      child.stderr.on('data', (chunk) => { entry.output += chunk; });
      child.on('error', (error) => { entry.output += error.message; });
      await eventually(() => {
        const file = path.join(state, 'dashboard.json');
        if (!fs.existsSync(file)) return false;
        const record = readJson(file);
        if (record.pid !== child.pid) return false;
        entry.url = record.url;
        return true;
      }, 'dashboard failed to start');
      assert.notEqual(new URL(entry.url).port, '4777');
      return {
        url: entry.url,
        async get(route) { return fetch(new URL(route, entry.url), { signal: AbortSignal.timeout(5000) }); },
        async json(route) {
          const response = await this.get(route);
          assert.equal(response.status, 200, await response.clone().text());
          return response.json();
        },
        async checkScript(script) {
          const file = path.join(root, 'dashboard-inline.js');
          fs.writeFileSync(file, script);
          const result = await execute(process.execPath, ['--check', file], options());
          assert.equal(result.code, 0, result.stderr);
        },
      };
    },
  };
  const { json } = f;
  t.after(async () => {
    try {
      if (needsClose(state)) {
        for (const run of runs) {
          if (taskFolders(run.dir).length) await f.command(['close', run.id, '--all']);
        }
      }
    } finally {
      try {
        for (const entry of dashboards) {
          // Stop the exact foreground child we own, then verify its port is released.
          if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill('SIGTERM');
          await eventually(() => entry.child.exitCode !== null || entry.child.signalCode !== null, 'dashboard did not exit');
          if (entry.url) {
            const server = net.createServer();
            await new Promise((resolve, reject) => {
              server.once('error', reject);
              server.listen(Number(new URL(entry.url).port), '127.0.0.1', resolve);
            });
            await new Promise((resolve) => server.close(resolve));
          }
        }
      } finally {
        // A finish notice can still be writing after its relay and park were
        // closed. Only fixtures that launched watchers need a process scan.
        const watcherFiles = fs.readdirSync(state, { recursive: true }).some((file) =>
          path.basename(file) === 'parent-notice.log' || /^park-watcher-\d+\.json$/.test(path.basename(file)));
        // The folder is removed whether or not the writers exit in time.
        try {
          if (watcherFiles) await eventually(() => {
            const result = spawnSync('ps', ['-axww', '-o', 'pid=,command='], {
              encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024,
            });
            if (result.status !== 0) return false;
            return !result.stdout.split('\n').some((line) => line.includes(`${root}${path.sep}`)
              && (line.includes('finish-notice.mjs') || line.includes(' park-watch ')));
          }, 'fixture background writers did not exit');
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  });
  // Build the immutable initial commit once per test file. Copy its files, rather than
  // sharing a checkout or hard links: each fixture may change refs, config and objects.
  const initializesBase = !baseRepository;
  if (initializesBase) {
    baseRepository = (async () => {
      await f.git(['init', '-q', '--initial-branch=main']);
      fs.writeFileSync(path.join(repo, 'README.md'), 'Temporary fixture repository.\n');
      await f.git(['add', 'README.md']);
      await f.git(['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fixture base']);
      baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-base-'));
      fs.cpSync(repo, baseRoot, { recursive: true });
    })();
  }
  await baseRepository;
  if (!initializesBase) fs.cpSync(baseRoot, repo, { recursive: true });
  return f;
}
