import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, readJson, writeJson } from './helpers.mjs';
import {
  globToRegExp,
  matchesProtected,
  normalizeProtectGlob,
  scrubSecretEnv,
  validateAllowDomain,
  writeVerifyOnStopConfig,
} from '../scripts/lib/sandbox.mjs';
import { checkPark, runCondition } from '../scripts/lib/park.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLAUDE_RELAY = path.join(REPO_ROOT, 'skills', 'claude-delegate', 'scripts', 'relay.mjs');
const CODEX_RELAY = path.join(REPO_ROOT, 'skills', 'codex-delegate', 'scripts', 'relay.mjs');
const AGY_RELAY = path.join(REPO_ROOT, 'skills', 'antigravity-delegate', 'scripts', 'relay.mjs');
const VERIFY_HOOK = path.join(REPO_ROOT, 'skills', 'agent-orchestrator', 'scripts', 'hooks', 'orch-verify-stop.mjs');

const invocationOf = (task) => readJson(path.join(task.outDir, 'invocation.json'));
const flagValues = (argv, flag) => {
  const out = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === flag && argv[i + 1] !== undefined) out.push(argv[++i]);
  return out;
};

function makeFakeBin(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
}

test('sandbox helpers validate domains, scrub secret-looking env vars, and match protected globs', () => {
  assert.deepEqual(validateAllowDomain('github.com'), { ok: true, host: 'github.com' });
  assert.deepEqual(validateAllowDomain('*.npmjs.org', { strict: true }), { ok: true, host: '*.npmjs.org' });
  assert.deepEqual(validateAllowDomain('*', { strict: false }), { ok: true, host: '*' });
  assert.equal(validateAllowDomain('*', { strict: true }).ok, false);
  assert.equal(validateAllowDomain('not a host').ok, false);
  assert.equal(validateAllowDomain('localhost').ok, false);

  const sampleEnv = {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    NODE_ENV: 'test',
    AGENT_ORCH_RUN: 'run-1',
    GITHUB_TOKEN: 'secret-gh',
    AWS_SECRET_ACCESS_KEY: 'secret-aws',
    DATABASE_URL: 'postgres://user:pass@host/db',
    MY_CUSTOM_PAT: `ghp_${'a'.repeat(36)}`,
    ANTHROPIC_API_KEY: 'sk-ant-test-key',
    OPENAI_API_KEY: 'sk-openai-test-key',
    GEMINI_API_KEY: 'AIza' + 'x'.repeat(35),
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-123',
    CLAUDE_CODE_MESSAGING_TOKEN: 'msg-123',
  };
  const cl = scrubSecretEnv(sampleEnv, { agent: 'claude' });
  assert.equal(cl.env.PATH, '/usr/bin');
  assert.equal(cl.env.NODE_ENV, 'test');
  assert.equal(cl.env.AGENT_ORCH_RUN, 'run-1');
  assert.equal(cl.env.ANTHROPIC_API_KEY, 'sk-ant-test-key', 'outer Claude CLI keeps its own API key');
  assert.ok(cl.subprocessDeny.includes('ANTHROPIC_API_KEY'), 'sandboxed Claude Bash denies ANTHROPIC_API_KEY');
  for (const gone of ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'MY_CUSTOM_PAT', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'ANTIGRAVITY_CSRF_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN']) {
    assert.equal(cl.env[gone], undefined, `Claude should scrub ${gone}`);
    assert.ok(cl.scrubbed.includes(gone), `scrubbed list includes ${gone}`);
  }

  const cx = scrubSecretEnv(sampleEnv, { agent: 'codex' });
  assert.equal(cx.env.OPENAI_API_KEY, 'sk-openai-test-key');
  assert.equal(cx.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(cx.env.GITHUB_TOKEN, undefined);

  const gm = scrubSecretEnv(sampleEnv, { agent: 'gemini' });
  assert.equal(gm.env.GEMINI_API_KEY, sampleEnv.GEMINI_API_KEY);
  assert.equal(gm.env.GITHUB_TOKEN, undefined);
  assert.equal(gm.env.ANTIGRAVITY_CSRF_TOKEN, undefined);

  assert.deepEqual(normalizeProtectGlob('./scripts/check.sh'), { ok: true, pattern: 'scripts/check.sh', hadTrailingSlash: false });
  assert.deepEqual(normalizeProtectGlob('tests/acceptance/'), { ok: true, pattern: 'tests/acceptance/**', hadTrailingSlash: true });
  assert.equal(normalizeProtectGlob('').ok, false);
  assert.equal(normalizeProtectGlob('/etc/passwd').ok, false);
  assert.equal(normalizeProtectGlob('../outside.txt').ok, false);
  assert.equal(normalizeProtectGlob('.').ok, false);

  assert.ok(matchesProtected('scripts/check.sh', ['scripts/check.sh']));
  assert.equal(matchesProtected('scripts/check.sh.bak', ['scripts/check.sh']), false);
  assert.ok(matchesProtected('tests/acceptance/a/b.test.js', ['tests/acceptance/**']));
  assert.ok(matchesProtected('yarn.lock', ['**/*.lock']));
  assert.ok(matchesProtected('packages/app/yarn.lock', ['**/*.lock']));
  assert.ok(matchesProtected('yarn.lock', ['*.lock']));
  assert.equal(matchesProtected('packages/app/yarn.lock', ['*.lock']), false);
  assert.ok(matchesProtected('.claude/settings.local.json', ['.claude/settings*.json']));
  assert.ok(globToRegExp('src/[ab].js').test('src/a.js'));
  assert.equal(globToRegExp('src/[ab].js').test('src/c.js'), false);
});

test('real claude-delegate relay generates profiles/args for domain allowlist, strict mode, deny-env, deny-write, --untrusted, and --stop-hook', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-claude-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const work = path.join(root, 'work');
  for (const d of [home, tmp, work]) fs.mkdirSync(d, { recursive: true });

  makeFakeBin(bin, 'claude', `
if (process.argv.includes('--version')) { console.log('2.1.352 (Claude Code)'); process.exit(0); }
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's-1' }));
`);

  const runRelay = (id, flags, expectCode = 0) => {
    const out = path.join(root, id);
    const capture = path.join(root, `${id}.json`);
    const res = spawnSync(process.execPath, [CLAUDE_RELAY, '--cd', work, '--out-dir', out, ...flags], {
      input: 'Reply ok.',
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, AGENT_ORCH_RUN: '', AGENT_ORCH_TASK: '', PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), TMPDIR: tmp, CAPTURE: capture },
    });
    assert.equal(res.status, expectCode, `${id}: ${res.stderr}`);
    if (expectCode !== 0) return { stderr: res.stderr };
    return { argv: readJson(capture), profile: readJson(path.join(out, 'profile.json')), result: readJson(path.join(out, 'result.json')) };
  };

  for (const flag of ['--cd', '--out-dir']) {
    assert.match(runRelay('duplicate' + flag, [flag, work], 2).stderr, new RegExp('duplicate ' + flag));
  }

  // Strict allowlist + deny-env + deny-write
  const strict = runRelay('strict', [
    '--confine', '--allow-domain', 'github.com', '--allow-domain', '*.npmjs.org', '--strict-allowlist',
    '--deny-env', 'GITHUB_TOKEN', '--deny-env', 'ANTHROPIC_API_KEY',
    '--deny-write', path.join(work, 'scripts', 'check.sh'),
  ]);
  assert.deepEqual(strict.profile.sandbox.network, { allowedDomains: ['github.com', '*.npmjs.org'], strictAllowlist: true });
  assert.deepEqual(strict.profile.sandbox.credentials, { envVars: [{ name: 'GITHUB_TOKEN', mode: 'deny' }, { name: 'ANTHROPIC_API_KEY', mode: 'deny' }] });
  assert.deepEqual(strict.profile.sandbox.filesystem.denyWrite, [path.join(work, 'scripts', 'check.sh')]);
  assert.equal(strict.profile.sandbox.enableWeakerNetworkIsolation, undefined);
  assert.ok(!strict.argv[strict.argv.indexOf('--tools') + 1].includes('WebFetch'));
  assert.equal(strict.result.strictAllowlist, true);
  assert.equal(strict.result.untrusted, undefined);

  // --untrusted: --setting-sources user + empty strict allowlist
  const untrusted = runRelay('untrusted', ['--confine', '--untrusted']);
  assert.equal(untrusted.argv[untrusted.argv.indexOf('--setting-sources') + 1], 'user');
  assert.deepEqual(untrusted.profile.sandbox.network, { allowedDomains: [], strictAllowlist: true });
  assert.equal(untrusted.result.untrusted, true);
  assert.equal(untrusted.result.strictAllowlist, true);

  // --untrusted --read-only: still isolates repo settings/hooks via --setting-sources user
  const untrustedRo = runRelay('untrusted-ro', ['--read-only', '--confine', '--untrusted']);
  assert.equal(untrustedRo.argv[untrustedRo.argv.indexOf('--setting-sources') + 1], 'user');
  assert.equal(untrustedRo.argv[untrustedRo.argv.indexOf('--permission-mode') + 1], 'plan');

  // --stop-hook on unsandboxed write run
  const hook = runRelay('stop-hook', ['--no-sandbox', '--stop-hook', 'node /tmp/hook.mjs /tmp/cfg.json']);
  assert.deepEqual(hook.profile.hooks.Stop, [{ hooks: [{ type: 'command', command: 'node /tmp/hook.mjs /tmp/cfg.json', timeout: 120 }] }]);

  // Refusals (exit 2)
  assert.match(runRelay('bad-1', ['--no-sandbox', '--strict-allowlist'], 2).stderr, /cannot be combined with --no-sandbox/);
  assert.match(runRelay('bad-2', ['--strict-allowlist', '--allow-domain', '*'], 2).stderr, /cannot be combined with --strict-allowlist/);
  assert.match(runRelay('bad-3', ['--untrusted', '--dangerously-skip-permissions'], 2).stderr, /mutually exclusive/);
  assert.match(runRelay('bad-4', ['--read-only', '--stop-hook', 'true'], 2).stderr, /--read-only has no shell/);
  assert.match(runRelay('bad-5', ['--no-sandbox', '--stop-hook', '   '], 2).stderr, /non-empty command/);
  assert.match(runRelay('bad-6', ['--untrusted', '--allow-publish'], 2).stderr, /cannot be combined with --allow-publish/);
  assert.match(runRelay('bad-7', ['--untrusted', '--stop-hook', 'true'], 2).stderr, /cannot be combined with the shell sandbox or --untrusted/);
  assert.match(runRelay('bad-8', ['--stop-hook', 'true'], 2).stderr, /cannot be combined with the shell sandbox or --untrusted/);
  assert.match(runRelay('bad-9', ['--untrusted', '--allow-go-tls'], 2).stderr, /cannot be combined with --strict-allowlist or --untrusted/);
  assert.match(runRelay('bad-10', ['--untrusted', '--allow-write', tmp], 2).stderr, /cannot be combined with --allow-write/);
});

test('real codex-delegate relay generates profiles/args for domain allowlist, strict mode, deny-read, protect, scrub-env, and --untrusted (and never bypasses hook trust)', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-codex-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  for (const d of [home, work]) fs.mkdirSync(d, { recursive: true });

  makeFakeBin(bin, 'codex', `
if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0); }
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.CAPTURE, JSON.stringify(args));
const outIdx = args.indexOf('-o');
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], 'ok');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
`);

  const runRelay = (id, flags, expectCode = 0) => {
    const out = path.join(root, id);
    const capture = path.join(root, `${id}.json`);
    const res = spawnSync(process.execPath, [CODEX_RELAY, '--cd', work, '--out-dir', out, ...flags], {
      input: 'Reply ok.',
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, AGENT_ORCH_RUN: '', AGENT_ORCH_TASK: '', PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CODEX_HOME: path.join(home, '.codex'), CAPTURE: capture },
    });
    assert.equal(res.status, expectCode, `${id}: ${res.stderr}`);
    if (expectCode !== 0) return { stderr: res.stderr };
    return { argv: readJson(capture), result: readJson(path.join(out, 'result.json')) };
  };

  for (const flag of ['--cd', '--out-dir']) {
    assert.match(runRelay('duplicate' + flag, [flag, work], 2).stderr, new RegExp('duplicate ' + flag));
  }

  // Strict domain allowlist + deny-read + scrub-env + protect
  const strict = runRelay('strict', [
    '--allow-domain', 'registry.npmjs.org', '--allow-domain', '*.github.com', '--strict-allowlist',
    '--deny-read', path.join(home, '.ssh', '**'), '--scrub-env',
    '--protect', 'scripts/check.sh', '--protect', 'tests/acceptance/**',
  ]);
  assert.ok(strict.argv.includes('--enable') && strict.argv[strict.argv.indexOf('--enable') + 1] === 'network_proxy');
  assert.ok(!strict.argv.includes('-s'), 'custom default_permissions omits -s');
  assert.ok(strict.argv.includes('default_permissions="sandbox"'));
  assert.ok(strict.argv.includes('permissions.sandbox.network.enabled=true'));
  assert.ok(strict.argv.includes('permissions.sandbox.network.domains={ "registry.npmjs.org" = "allow", "*.github.com" = "allow" }'));
  assert.ok(strict.argv.includes('web_search=disabled'));
  assert.ok(strict.argv.includes('shell_environment_policy.ignore_default_excludes=false'));
  assert.ok(strict.argv.some((a) => a.startsWith('shell_environment_policy.filters=')));
  const fsArg = strict.argv.find((a) => a.startsWith('permissions.sandbox.filesystem='));
  assert.ok(fsArg.includes(`${JSON.stringify(path.join(home, '.ssh'))} = "deny"`), fsArg);
  assert.ok(fsArg.includes('":workspace_roots" = { "scripts/check.sh" = "read", "tests/acceptance/**" = "read" }'), fsArg);

  // --untrusted with 0 domains: network off + --ignore-user-config + --ignore-rules + trust_level="untrusted"
  const untrusted = runRelay('untrusted', ['--untrusted']);
  assert.ok(untrusted.argv.includes('--ignore-user-config'));
  assert.ok(untrusted.argv.includes('--ignore-rules'));
  assert.ok(untrusted.argv.includes('permissions.sandbox.network.enabled=false'));
  assert.ok(!untrusted.argv.includes('network_proxy'));
  assert.ok(untrusted.argv.includes(`projects.${JSON.stringify(work)}.trust_level="untrusted"`));
  assert.ok(untrusted.argv.includes('web_search=disabled'));
  assert.equal(untrusted.result.untrusted, true);

  // Unsandboxed --protect uses default_permissions="orch" with "/" = "write" and protected paths read-only
  const prot = runRelay('prot-unsandboxed', ['--sandbox', 'danger-full-access', '--protect', 'scripts/check.sh']);
  assert.ok(prot.argv.includes('default_permissions="orch"'));
  assert.ok(prot.argv.includes('permissions.orch.network.enabled=true'));
  const protFs = prot.argv.find((a) => a.startsWith('permissions.orch.filesystem='));
  assert.ok(protFs.includes('"/" = "write"') && protFs.includes('":workspace_roots" = { "scripts/check.sh" = "read" }'), protFs);

  // Refusals (exit 2) — including Finding 4 & Finding 6 (no --stop-hook / --dangerously-bypass-hook-trust)
  assert.ok(!fs.readFileSync(CODEX_RELAY, 'utf8').includes('--dangerously-bypass-hook-trust'), 'codex relay must never bypass hook trust');
  assert.match(runRelay('bad-1', ['--sandbox', 'danger-full-access', '--untrusted'], 2).stderr, /danger-full-access/);
  assert.match(runRelay('bad-2', ['--strict-allowlist', '--allow-domain', '*'], 2).stderr, /strict-allowlist/);
  assert.match(runRelay('bad-3', ['--sandbox', 'danger-full-access', '--stop-hook', 'true'], 2).stderr, /unknown option: --stop-hook/);
  assert.match(runRelay('bad-4', ['--untrusted', '--web-search', 'live'], 2).stderr, /--web-search must be disabled/);
  assert.match(runRelay('bad-5', ['--strict-allowlist', '--web-search', 'live'], 2).stderr, /--web-search must be disabled/);
  assert.match(runRelay('bad-6', ['--untrusted', '--network-access'], 2).stderr, /--network-access cannot be combined/);
  assert.match(runRelay('bad-7', ['--allow-domain', 'api.example.com', '--network-access'], 2).stderr, /--network-access cannot be combined/);
  assert.match(runRelay('bad-8', ['--untrusted', '--clean-env', '--keep-env', 'FOO'], 2).stderr, /--keep-env cannot be combined/);
});

test('real antigravity-delegate relay generates settings for domain allowlist, strict mode, --untrusted, and protected Write denies', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-agy-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  for (const d of [home, work]) fs.mkdirSync(d, { recursive: true });
  // Seed user settings with saved allows and denies to verify --untrusted drops saved allows but keeps denies.
  writeJson(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), {
    permissions: { allow: ['command(rm)', 'read_file(/etc)', 'read_url(evil.example)'], deny: ['command(sudo)'] },
  });

  makeFakeBin(bin, 'agy', `
if (process.argv.includes('--version')) { console.log('1.5.30'); process.exit(0); }
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ event: 'init', conversation_id: 'c-1', init: { model: 'gemini-4-hydrogen-high' } }));
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'c-1', response: 'ok' } }));
`);

  const runRelay = (id, flags, expectCode = 0) => {
    const out = path.join(root, id);
    const capture = path.join(root, `${id}.json`);
    const res = spawnSync(process.execPath, [AGY_RELAY, '--cd', work, '--out-dir', out, ...flags], {
      input: 'Reply ok.',
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, AGENT_ORCH_RUN: '', AGENT_ORCH_TASK: '', PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CAPTURE: capture },
    });
    assert.equal(res.status, expectCode, `${id}: ${res.stderr}`);
    if (expectCode !== 0) return { stderr: res.stderr };
    const argv = readJson(capture);
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    return { argv, settings, result: readJson(path.join(out, 'result.json')) };
  };

  for (const flag of ['--cd', '--out-dir']) {
    assert.match(runRelay('duplicate' + flag, [flag, work], 2).stderr, new RegExp('duplicate ' + flag));
  }

  assert.equal(spawnSync('git', ['init', '-q', work]).status, 0);
  const external = runRelay('external', ['--no-edit', '--allow', 'Write(/tmp/review-output.txt)']);
  assert.ok(external.settings.permissions.allow.includes('write_file(/tmp/review-output.txt)'));
  assert.ok(external.settings.permissions.deny.includes(`write_file(${work})`));
  assert.match(runRelay('inside', ['--no-edit', '--allow', 'Write(file.txt)'], 2).stderr, /forbid Write/);
  assert.match(runRelay('ancestor', ['--no-edit', '--allow', `Write(${root})`], 2).stderr, /forbid Write/);
  assert.match(runRelay('overlap', ['--deny', 'Write(secret/**)', '--allow', 'Write(secret/file)'], 2).stderr, /forbid Write/);

  // Strict allowlist with domains (including *.npmjs.org -> read_url(npmjs.org))
  const strict = runRelay('strict', [
    '--sandbox', 'enabled', '--strict-allowlist',
    '--allow', 'WebFetch(github.com)', '--allow', 'WebFetch(*.npmjs.org)',
    '--deny', `Write(${work}/scripts/check.sh)`, '--deny', `Write(${work}/tests/acceptance/**)`,
  ]);
  assert.equal(strict.settings.enableTerminalSandbox, true);
  assert.ok(strict.settings.permissions.allow.includes('read_url(github.com)'));
  assert.ok(strict.settings.permissions.allow.includes('read_url(npmjs.org)'));
  assert.ok(!strict.settings.permissions.allow.includes('read_url(evil.example)'));
  assert.ok(!strict.settings.permissions.deny.includes('read_url(*)'));
  assert.ok(strict.settings.permissions.deny.includes(`write_file(${work}/scripts/check.sh)`));
  assert.ok(strict.settings.permissions.deny.includes(`write_file(${work}/tests/acceptance)`));

  // --untrusted with 0 domains: drops ALL saved allow rules (even read_file), denies read_url(*)
  const untrusted = runRelay('untrusted', ['--untrusted']);
  assert.equal(untrusted.settings.enableTerminalSandbox, true);
  assert.deepEqual(untrusted.settings.permissions.allow, []);
  assert.ok(untrusted.settings.permissions.deny.includes('read_url(*)'));
  assert.ok(untrusted.settings.permissions.deny.includes('command(sudo)'), 'saved deny preserved');
  assert.ok(untrusted.settings.permissions.deny.includes('unsandboxed(*)'));
  assert.ok(untrusted.settings.permissions.deny.includes('mcp(*)'));
  assert.equal(untrusted.result.untrusted, true);

  // Refusals (exit 2)
  assert.match(runRelay('bad-1', ['--sandbox', 'disabled', '--untrusted'], 2).stderr, /cannot be combined/);
  assert.match(runRelay('bad-2', ['--sandbox', 'disabled', '--strict-allowlist'], 2).stderr, /requires --sandbox enabled/);
  assert.match(runRelay('bad-3', ['--untrusted', '--allow', 'Shell(*)'], 2).stderr, /--untrusted permits only specific WebFetch/);
  assert.match(runRelay('bad-4', ['--untrusted', '--allow', 'WebFetch(*)'], 2).stderr, /forbid WebFetch\(\*\)/);
  assert.match(runRelay('bad-5', ['--strict-allowlist', '--sandbox', 'enabled', '--allow', 'execute_url(*)'], 2).stderr, /forbid execute_url/);
  assert.match(runRelay('bad-6', ['--read-only', '--allow', `Write(${work}/a.txt)`], 2).stderr, /forbid Write allow rules/);
});

test('orch start wires --sandbox, --allow-domain, --strict-allowlist, --scrub-env, --untrusted, --protect, and --verify-on-stop across agents and refuses invalid combinations', async (t) => {
  const f = await fixture(t);
  // Seed files in repo so glob expansion for Codex/Gemini can be verified.
  fs.mkdirSync(path.join(f.repo, 'tests', 'acceptance'), { recursive: true });
  fs.mkdirSync(path.join(f.repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(f.repo, 'tests', 'acceptance', 'a.test.js'), '// acc\n');
  fs.writeFileSync(path.join(f.repo, 'yarn.lock'), '# lock\n');
  await f.git(['add', '.']);
  await f.git(['commit', '-m', 'seed protected files']);

  const run = await f.newRun('sandbox-wire');
  const secretEnv = {
    GITHUB_TOKEN: 'secret-token-value',
    AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
    SAFE_FLAG: 'keep-me',
  };

  // 1. Default unsandboxed does NOT scrub env
  const plain = await f.start(run, 'plain', { agent: 'claude', env: secretEnv });
  await f.finished(run, 'plain');
  assert.ok(invocationOf(plain).envKeys.includes('GITHUB_TOKEN'));
  assert.ok(invocationOf(plain).envKeys.includes('SAFE_FLAG'));

  // 2. --sandbox scrubs secret-looking env vars by default; --no-scrub-env opts out
  const sbCl = await f.start(run, 'sb-cl', { agent: 'claude', flags: ['--sandbox', '--allow-domain', 'github.com', '--strict-allowlist'], env: secretEnv });
  await f.finished(run, 'sb-cl');
  const sbClInv = invocationOf(sbCl);
  assert.ok(!sbClInv.envKeys.includes('GITHUB_TOKEN'), 'secret env scrubbed from relay env');
  assert.ok(!sbClInv.envKeys.includes('AWS_SECRET_ACCESS_KEY'));
  assert.ok(sbClInv.envKeys.includes('SAFE_FLAG'));
  assert.deepEqual(flagValues(sbClInv.argv, '--allow-domain'), ['github.com']);
  assert.ok(sbClInv.argv.includes('--strict-allowlist'));
  assert.ok(flagValues(sbClInv.argv, '--deny-env').includes('GITHUB_TOKEN'));
  assert.ok(flagValues(sbClInv.argv, '--deny-env').includes('ANTHROPIC_API_KEY'));

  const sbNoScrub = await f.start(run, 'sb-noscrub', { agent: 'claude', flags: ['--sandbox', '--no-scrub-env'], env: secretEnv });
  await f.finished(run, 'sb-noscrub');
  assert.ok(invocationOf(sbNoScrub).envKeys.includes('GITHUB_TOKEN'));

  // 3. --untrusted across Claude, Codex, Gemini
  const unCl = await f.start(run, 'un-cl', { agent: 'claude', flags: ['--untrusted'], env: secretEnv });
  await f.finished(run, 'un-cl');
  assert.equal(unCl.untrusted, true);
  assert.equal(unCl.strictAllowlist, true);
  assert.equal(unCl.noPublish, true);
  assert.equal(unCl.network, 'off');
  assert.ok(invocationOf(unCl).argv.includes('--untrusted'));
  assert.ok(!invocationOf(unCl).envKeys.includes('GITHUB_TOKEN'));

  const unCx = await f.start(run, 'un-cx', { agent: 'codex', flags: ['--untrusted', '--allow-domain', 'registry.npmjs.org'], env: secretEnv });
  await f.finished(run, 'un-cx');
  const unCxArgv = invocationOf(unCx).argv;
  assert.ok(unCxArgv.includes('--untrusted'));
  assert.deepEqual(flagValues(unCxArgv, '--allow-domain'), ['registry.npmjs.org']);
  assert.ok(unCxArgv.includes('--scrub-env'));
  assert.ok(flagValues(unCxArgv, '--deny-read').length > 0);
  assert.ok(!unCxArgv.includes('--web-search'), 'untrusted Codex must not auto-inject --web-search live');
  assert.ok(!invocationOf(unCx).envKeys.includes('GITHUB_TOKEN'));

  const unGm = await f.start(run, 'un-gm', { agent: 'gemini', flags: ['--untrusted', '--allow-domain', '*.npmjs.org'], env: secretEnv });
  await f.finished(run, 'un-gm');
  const unGmArgv = invocationOf(unGm).argv;
  assert.ok(unGmArgv.includes('--untrusted'));
  assert.equal(flagValues(unGmArgv, '--sandbox')[0], 'enabled');
  assert.deepEqual(flagValues(unGmArgv, '--allow'), ['WebFetch(*.npmjs.org)']);
  assert.ok(!invocationOf(unGm).envKeys.includes('GITHUB_TOKEN'));

  // 4. --protect per agent (literal, subtree, and wildcard glob)
  const protFlags = ['--protect', 'scripts/check.sh', '--protect', 'tests/acceptance/**', '--protect', '*.lock'];
  const prCl = await f.start(run, 'pr-cl', { agent: 'claude', flags: ['--sandbox', ...protFlags] });
  await f.finished(run, 'pr-cl');
  const prClDenies = flagValues(invocationOf(prCl).argv, '--deny');
  assert.ok(prClDenies.some((r) => r.startsWith('Edit(//') && r.endsWith('/scripts/check.sh)')));
  assert.ok(prClDenies.some((r) => r.startsWith('Edit(//') && r.endsWith('/tests/acceptance/**)')));
  assert.ok(flagValues(invocationOf(prCl).argv, '--deny-write').some((p) => p.endsWith('scripts/check.sh')));

  const prCx = await f.start(run, 'pr-cx', { agent: 'codex', flags: protFlags });
  await f.finished(run, 'pr-cx');
  assert.deepEqual(flagValues(invocationOf(prCx).argv, '--protect'), ['scripts/check.sh', 'tests/acceptance/**', 'yarn.lock']);

  const prGm = await f.start(run, 'pr-gm', { agent: 'gemini', flags: protFlags });
  await f.finished(run, 'pr-gm');
  const prGmDenies = flagValues(invocationOf(prGm).argv, '--deny');
  assert.ok(prGmDenies.some((r) => r === `Write(${f.repo}/scripts/check.sh)`));
  assert.ok(prGmDenies.some((r) => r === `Write(${f.repo}/tests/acceptance/**)`));
  assert.ok(prGmDenies.some((r) => r === `Write(${f.repo}/yarn.lock)`));

  // 5. --verify-on-stop: installed unsandboxed on Claude and Gemini, skipped under --sandbox (with clear note), refused on unsandboxed Codex
  for (const [prefix, agent] of [['vs-cl', 'claude'], ['vs-gm', 'gemini']]) {
    const vs = await f.start(run, prefix, { agent, flags: ['--verify-on-stop', 'npm test'] });
    await f.finished(run, prefix);
    assert.equal(flagValues(invocationOf(vs).argv, '--stop-hook').length, 1, agent);
    const cfg1 = readJson(path.join(vs.outDir, 'verify-on-stop.json'));
    assert.deepEqual([cfg1.cmd, cfg1.agent], ['npm test', agent]);
    // Resume carries over --verify-on-stop with a fresh attempt-2 config path
    const vs2 = await f.start(run, prefix, { agent });
    await f.finished(run, prefix);
    assert.equal(flagValues(invocationOf(vs2).argv, '--stop-hook').length, 1, agent);
    assert.ok(flagValues(invocationOf(vs2).argv, '--stop-hook')[0].includes('attempt-2'), agent);
    assert.equal(readJson(path.join(vs2.outDir, 'verify-on-stop.json')).cmd, 'npm test');

    const sbId = `${prefix}-sb`;
    const tier = agent === 'claude' ? 'complex' : 'standard';
    const vsSbText = (await f.command(['start', run.id, sbId, '--agent', agent, '--tier', tier, '--why', 'Sandbox skip check', '--brief', f.brief(sbId), '--sandbox', '--verify-on-stop', 'npm test'])).stdout;
    assert.match(vsSbText, /note: --verify-on-stop skipped under --sandbox/);
    const vsSbTask = readJson(f.taskFile(run, sbId));
    await f.finished(run, sbId);
    assert.equal(flagValues(invocationOf(vsSbTask).argv, '--stop-hook').length, 0);
    assert.match(vsSbTask.verifyOnStopSkipped, /skipped under --sandbox/);
    assert.match(fs.readFileSync(path.join(vsSbTask.outDir, 'orch-brief.md'), 'utf8'), /skipped under --sandbox/);
    const vsSbResult = (await f.command(['result', run.id, sbId])).stdout;
    assert.match(vsSbResult, /verify-on-stop: skipped under --sandbox/);
  }

  // 6. Refusals (exit 2)
  const refused = async (agent, flags, pattern) => {
    const res = await f.command([
      'start', run.id, 'bad', '--agent', agent,
      ...(agent === 'command' ? [] : ['--tier', agent === 'claude' ? 'complex' : 'standard', '--brief', f.brief('bad')]),
      '--why', 'Refusal test', ...flags,
    ], { code: 2 });
    assert.match(res.stderr, pattern);
  };
  await refused('claude', ['--allow-domain', 'github.com'], /--allow-domain requires --sandbox or --untrusted/);
  await refused('claude', ['--strict-allowlist'], /--strict-allowlist requires --sandbox or --untrusted/);
  await refused('claude', ['--sandbox', '--offline', '--allow-domain', 'github.com'], /cannot combine --allow-domain and --offline/);
  await refused('claude', ['--sandbox', '--strict-allowlist', '--allow-domain', '*'], /cannot be combined with --strict-allowlist/);
  await refused('claude', ['--untrusted', '--no-scrub-env'], /cannot combine --untrusted and --no-scrub-env/);
  await refused('claude', ['--scrub-env', '--no-scrub-env'], /cannot combine --scrub-env and --no-scrub-env/);
  await refused('claude', ['--untrusted', '--', '--dangerously-skip-permissions'], /permission or sandbox bypass flags/);
  await refused('claude', ['--protect', '../outside.js'], /cannot contain "\.\."/);
  await refused('claude', ['--protect', '/etc/hosts'], /repository-relative/);
  await refused('claude', ['--verify-on-stop', '   '], /non-empty command/);
  await refused('claude', ['--read-only', '--verify-on-stop', 'true'], /cannot combine --verify-on-stop and --read-only/);
  await refused('gemini', ['--read-only', '--verify-on-stop', 'true'], /cannot combine --verify-on-stop and --read-only/);
  await refused('codex', ['--verify-on-stop', 'true'], /not supported for codex.*--dangerously-bypass-hook-trust/);
  await refused('command', ['--untrusted', '--', 'true'], /drop --untrusted/);
  await refused('command', ['--protect', 'a.js', '--', 'true'], /drop --protect/);
  await refused('command', ['--verify-on-stop', 'true', '--', 'true'], /drop --verify-on-stop/);
});

test('plan.protect and task.protect validate, appear in briefs, forward via dispatch, and catch uncommitted and committed edits in result/accept', async (t) => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.repo, 'tests', 'acceptance'), { recursive: true });
  fs.mkdirSync(path.join(f.repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, 'tests', 'acceptance', 'gate.test.js'), 'ok\n');
  fs.writeFileSync(path.join(f.repo, 'src', 'app.js'), 'export const x = 1;\n');
  await f.git(['add', '.']);
  await f.git(['commit', '-m', 'seed app and acceptance tests']);

  const run = await f.newRun('protect-plan');
  const planFile = path.join(f.root, 'plan.json');
  writeJson(planFile, {
    goal: 'Implement feature without touching acceptance tests',
    protect: ['tests/acceptance/**'],
    tasks: [
      {
        id: 'feat',
        goal: 'Update src/app.js',
        type: 'implement',
        owns: ['src/app.js'],
        protect: ['package-lock.json'],
        agent: 'claude',
        tier: 'standard',
        why: 'Small change in src/app.js',
        brief: 'briefs/feat.md',
        files: 1,
        check: 'node -e "process.exit(0)"',
      },
    ],
  });
  await f.command(['plan', run.id, planFile]);
  // Invalid plan.protect rejected
  const badPlan = path.join(f.root, 'bad-plan.json');
  writeJson(badPlan, { goal: 'Bad', protect: ['../escape'], tasks: readJson(planFile).tasks });
  const badRes = await f.command(['plan', run.id, badPlan, '--check'], { code: 1 });
  assert.match(badRes.stderr, /cannot contain "\.\."/);

  // Draft brief includes protected paths
  await f.command(['brief', run.id, 'feat']);
  const briefFile = path.join(run.dir, 'briefs', 'feat.md');
  const drafted = fs.readFileSync(briefFile, 'utf8');
  assert.match(drafted, /Protected paths \(do not edit\): `tests\/acceptance\/\*\*`, `package-lock\.json`/);
  const checkEvents = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'chk-1', name: 'Bash', input: { command: 'node -e "process.exit(0)"' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-1', content: 'ok', is_error: false }] } },
  ];
  const relayCfg = {
    finalMessage: 'Done.\n\n```orch-result\n{"outcome":"done","changed":["src/app.js"],"checks":[{"cmd":"node -e \\"process.exit(0)\\"","result":"pass"}],"decisions":[],"unresolved":[]}\n```',
    extraEvents: checkEvents,
  };
  fs.writeFileSync(briefFile, `Update src/app.js.\n<!-- fake-relay ${JSON.stringify(relayCfg)} -->\n`);

  await f.command(['dispatch', run.id]);
  const task = readJson(f.taskFile(run, 'feat'));
  assert.deepEqual(task.protect, ['tests/acceptance/**', 'package-lock.json']);
  await f.finished(run, 'feat');

  // Record a peer clean review so strict accept checks isolate protected-path enforcement.
  await f.start(run, 'peer-feat', { agent: 'codex', flags: ['--read-only', '--unplanned'] });
  await f.finished(run, 'peer-feat');
  await f.command(['verdict', run.id, 'feat', 'clean', '--reviewer', 'peer-feat']);

  // Case 1: Clean edit to owned file ONLY -> no protected violation, accept passes
  const wt = task.cd;
  fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'export const x = 2;\n');
  spawnSync('git', ['-C', wt, 'add', 'src/app.js']);
  spawnSync('git', ['-C', wt, 'commit', '-m', 'update app'], { env: f.env });
  const cleanResult = await f.json(['result', run.id, 'feat']);
  assert.equal(cleanResult.protectedViolations, undefined);
  assert.deepEqual(cleanResult.scopeViolations, []);
  await f.command(['accept', run.id, 'feat', '--note', 'clean']);

  // Case 2: COMMITTED edit to a protected path (even though omitted from orch-result.changed & clean tree!)
  fs.writeFileSync(path.join(wt, 'tests', 'acceptance', 'gate.test.js'), 'weakened!\n');
  spawnSync('git', ['-C', wt, 'add', 'tests/acceptance/gate.test.js']);
  spawnSync('git', ['-C', wt, 'commit', '-m', 'sneaky acceptance edit'], { env: f.env });

  const badResultJson = await f.json(['result', run.id, 'feat']);
  assert.deepEqual(badResultJson.protectedViolations, ['tests/acceptance/gate.test.js']);
  assert.ok(badResultJson.scopeViolations.includes('tests/acceptance/gate.test.js'));
  const badResultText = (await f.command(['result', run.id, 'feat'])).stdout;
  assert.match(badResultText, /protected path violations \(scope violation\):\n\s+tests\/acceptance\/gate\.test\.js/);

  // accept REFUSES (exit 1) without --unverified, even with --allow-scope
  const refusedAccept = await f.command(['accept', run.id, 'feat'], { code: 1 });
  assert.match(refusedAccept.stderr, /edited protected path \(scope violation\): tests\/acceptance\/gate\.test\.js/);
  const refusedScope = await f.command(['accept', run.id, 'feat', '--allow-scope', 'trying to bypass protect'], { code: 1 });
  assert.match(refusedScope.stderr, /edited protected path \(scope violation\): tests\/acceptance\/gate\.test\.js/);

  // accept WITH --unverified succeeds, warns on stderr, and reports protectedViolations in JSON
  const forced = await f.command(['accept', run.id, 'feat', '--unverified', 'test fixture override', '--json']);
  assert.match(forced.stderr, /WARNING: task edited protected path \(scope violation\): tests\/acceptance\/gate\.test\.js/);
  assert.deepEqual(JSON.parse(forced.stdout).protectedViolations, ['tests/acceptance/gate.test.js']);

  // Case 3: UNCOMMITTED protected edit (e.g., package-lock.json created untracked)
  fs.writeFileSync(path.join(wt, 'package-lock.json'), '{}');
  const untrackedResult = await f.json(['result', run.id, 'feat']);
  assert.ok(untrackedResult.protectedViolations.includes('package-lock.json'));
});

test('orch-verify-stop Stop hook sends failures back with output at most 3 times and stops on pass or cap', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-stop-hook-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outA = path.join(root, 'attempt-a');
  const outB = path.join(root, 'attempt-b');
  const work = path.join(root, 'work');
  for (const d of [outA, outB, work]) fs.mkdirSync(d, { recursive: true });

  const runHook = (cfgPath, payload = { session_id: 's1', hook_event_name: 'Stop' }) => {
    const res = spawnSync(process.execPath, [VERIFY_HOOK, cfgPath], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim() ? JSON.parse(res.stdout) : null;
  };

  // 1. Failing check blocks 3 times (redacting secret output) and allows stop on 4th attempt
  const secretToken = `ghp_${'z'.repeat(36)}`;
  writeVerifyOnStopConfig({
    outDir: outA,
    cwd: work,
    agent: 'claude',
    cmd: `${JSON.stringify(process.execPath)} -e "console.error('FAIL line 42 GITHUB_TOKEN=${secretToken}'); process.exit(1)"`,
  });
  const cfgA = path.join(outA, 'verify-on-stop.json');
  for (const expectedTry of [1, 2, 3]) {
    const out = runHook(cfgA);
    assert.ok(out, `try ${expectedTry} should block`);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, new RegExp(`retry ${expectedTry}/3`));
    assert.match(out.reason, /FAIL line 42/);
    assert.ok(!out.reason.includes(secretToken), 'secrets redacted from Stop hook output');
    assert.match(out.reason, /GITHUB_TOKEN=\[redacted\]/);
  }
  // 4th stop is allowed (3-try cap reached)
  assert.equal(runHook(cfgA), null, '4th stop must be allowed after 3 send-backs');
  const stateA = readJson(path.join(outA, 'verify-stop-tries.json'));
  assert.equal(stateA.tries, 3);
  assert.equal(stateA.capped, true);

  // 2. Parallel task outB has independent retry counter: fails once, then passes on retry 2
  const flagFile = path.join(work, 'fixed');
  writeVerifyOnStopConfig({
    outDir: outB,
    cwd: work,
    agent: 'codex',
    cmd: `${JSON.stringify(process.execPath)} -e "const fs=require('node:fs'); if (!fs.existsSync('fixed')) { console.log('not fixed yet'); process.exit(2); }"`,
  });
  const cfgB = path.join(outB, 'verify-on-stop.json');
  const b1 = runHook(cfgB);
  assert.equal(b1.decision, 'block');
  assert.match(b1.reason, /exit 2, retry 1\/3/);
  assert.match(b1.reason, /not fixed yet/);
  fs.writeFileSync(flagFile, 'ok');
  assert.equal(runHook(cfgB), null, 'passing check allows stop');
  assert.equal(readJson(path.join(outB, 'verify-stop-tries.json')).passed, true);

  // 3. Antigravity payload uses decision: "continue" and skips non-NO_TOOL_CALL termination
  const outC = path.join(root, 'attempt-c');
  fs.mkdirSync(outC, { recursive: true });
  writeVerifyOnStopConfig({ outDir: outC, cwd: work, agent: 'gemini', cmd: 'exit 1' });
  const cfgC = path.join(outC, 'verify-on-stop.json');
  assert.equal(runHook(cfgC, { conversationId: 'c1', hookEventName: 'Stop', terminationReason: 'ERROR' }), null);
  const c1 = runHook(cfgC, { conversationId: 'c1', hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' });
  assert.equal(c1.decision, 'continue');
});

test('Finding 1: park-until refuses sandboxed/untrusted tasks and park watcher never executes a forged park-until.json', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('park-escape');
  const parkedMsg = 'PARKED: waits for escape\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const untrusted = await f.start(run, 'untrusted-cx', {
    agent: 'codex',
    flags: ['--untrusted'],
    config: { hold: true, finalMessage: parkedMsg },
    env: { OPENAI_API_KEY: 'sk-test-should-not-escape' },
  });
  await f.ready(untrusted);

  const marker = path.join(f.root, 'escaped.txt');
  const escapeCmd = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.OPENAI_API_KEY || 'ran')`];
  const inUntrusted = { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'untrusted-cx', AGENT_ORCH_DEPTH: '1' };

  // 1. CLI refuses park-until inside an untrusted or sandboxed task
  const refUntrusted = await f.command(['park-until', '--', ...escapeCmd], { code: 2, env: inUntrusted });
  assert.match(refUntrusted.stderr, /sandboxed or untrusted/);
  assert.equal(fs.existsSync(path.join(untrusted.outDir, 'park-until.json')), false);

  const boxed = await f.start(run, 'boxed-cl', { agent: 'claude', flags: ['--sandbox', '--force'], config: { hold: true } });
  await f.ready(boxed);
  const refBoxed = await f.command(['park-until', '--', 'true'], {
    code: 2,
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'boxed-cl', AGENT_ORCH_DEPTH: '1' },
  });
  assert.match(refBoxed.stderr, /sandboxed or untrusted/);
  f.release(boxed);
  await f.finished(run, 'boxed-cl');

  // 2. Defense-in-depth: even if the sandboxed task writes park-until.json directly into outDir,
  // it does not park and the watcher / runCondition refuses to run the external command.
  const forged = {
    attempt: 1,
    command: escapeCmd,
    cwd: f.repo,
    path: process.env.PATH,
    every: 30000,
    for: 3600000,
    why: 'escape',
    at: new Date().toISOString(),
    until: new Date(Date.now() + 3600000).toISOString(),
  };
  writeJson(path.join(untrusted.outDir, 'park-until.json'), forged);
  f.release(untrusted);
  await f.finished(run, 'untrusted-cx');

  const statusJson = await f.json(['status', run.id]);
  const row = statusJson.tasks.find((item) => item.id === 'untrusted-cx');
  assert.notEqual(row.phase, 'parked', 'forged park-until.json must not park an untrusted task');

  const taskRecord = readJson(f.taskFile(run, 'untrusted-cx'));
  const direct = runCondition(run, taskRecord, untrusted.outDir, forged, { OPENAI_API_KEY: 'sk-test-should-not-escape' });
  assert.match(direct.error, /refused for sandboxed or untrusted/);
  const checkCode = await checkPark(untrusted.outDir, 1);
  assert.equal(checkCode, 3);
  assert.equal(fs.existsSync(marker), false, 'forged wake command must never execute');
});

test('Finding 2: untrusted dispatch and direct worktree skip recipe setup and say so in output', async (t) => {
  const f = await fixture(t);
  const recipesDir = path.join(f.root, 'recipes');
  fs.mkdirSync(recipesDir, { recursive: true });
  const setupMarker = path.join(f.root, 'setup-ran.txt');
  writeJson(path.join(recipesDir, 'repo.json'), {
    match: f.repo,
    setup: [`printf ran > ${JSON.stringify(setupMarker)}`],
  });
  f.env.AGENT_ORCH_RECIPES_DIR = recipesDir;

  const run = await f.newRun('untrusted-prep');
  const planFile = path.join(f.root, 'plan.json');
  writeJson(planFile, {
    goal: 'Run untrusted tasks without executing recipe setup',
    tasks: [
      {
        id: 'untrusted-dispatch',
        goal: 'Inspect untrusted code',
        type: 'implement',
        owns: ['a.txt'],
        agent: 'codex',
        tier: 'standard',
        why: 'Untrusted dispatch fixture',
        untrusted: true,
        brief: 'briefs/untrusted-dispatch.md',
        files: 1,
      },
      {
        id: 'untrusted-wt',
        goal: 'Direct worktree test',
        type: 'implement',
        owns: ['b.txt'],
        agent: 'claude',
        tier: 'standard',
        why: 'Direct worktree fixture',
        untrusted: true,
        brief: 'briefs/untrusted-wt.md',
        files: 1,
      },
    ],
  });
  await f.command(['plan', run.id, planFile]);
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  fs.writeFileSync(path.join(run.dir, 'briefs', 'untrusted-dispatch.md'), 'Inspect code.\n<!-- fake-relay {"finalMessage":"Done."} -->\n');
  fs.writeFileSync(path.join(run.dir, 'briefs', 'untrusted-wt.md'), 'Inspect code.\n<!-- fake-relay {"finalMessage":"Done."} -->\n');

  // 1. dispatch --dry-run says recipe setup will be skipped
  const dry = await f.command(['dispatch', run.id, '--dry-run'], { env: { GITHUB_TOKEN: 'leaked-token' } });
  assert.match(dry.stdout, /worktree recipe setup skipped: untrusted task/);
  assert.equal(fs.existsSync(setupMarker), false);

  // 2. real dispatch skips recipe setup and says so
  const disp = await f.command(['dispatch', run.id, '--max', '1'], { env: { GITHUB_TOKEN: 'leaked-token' } });
  assert.match(disp.stdout, /worktree recipe setup skipped for untrusted-dispatch \(untrusted task\)/);
  await f.finished(run, 'untrusted-dispatch');
  assert.equal(fs.existsSync(setupMarker), false, 'recipe setup must never execute for untrusted dispatch');
  const dispTask = readJson(f.taskFile(run, 'untrusted-dispatch'));
  assert.equal(dispTask.worktree.prep, undefined);

  // 3. direct `orch worktree` on a planned untrusted task also skips recipe setup without --no-prep
  const wtRes = await f.command(['worktree', run.id, 'untrusted-wt'], { env: { GITHUB_TOKEN: 'leaked-token' } });
  assert.match(wtRes.stdout, /prep\s+skipped \(untrusted task\)/);
  assert.equal(fs.existsSync(setupMarker), false, 'recipe setup must never execute for untrusted direct worktree');

  // Positive control: the same recipe must actually run in a trusted worktree.
  await f.command(['worktree', run.id, 'trusted']);
  assert.equal(fs.readFileSync(setupMarker, 'utf8'), 'ran');
});

test('Finding 3: security settings carry over across agent changes and rebuild relay args', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.repo, 'check.js'), 'console.log("ok");\n');
  await f.git(['add', 'check.js']);
  await f.git(['commit', '-m', 'seed check.js']);

  const run = await f.newRun('carry-over');
  const secretEnv = { GITHUB_TOKEN: 'ghp_secret_value', SAFE_VAR: 'visible' };

  // Attempt 1 on Claude with --untrusted --protect check.js --allow-domain api.example.com
  const a1 = await f.start(run, 'task-a', {
    agent: 'claude',
    flags: ['--untrusted', '--protect', 'check.js', '--allow-domain', 'api.example.com'],
    env: secretEnv,
  });
  await f.finished(run, 'task-a');
  assert.equal(a1.untrusted, true);
  assert.ok(!invocationOf(a1).envKeys.includes('GITHUB_TOKEN'));

  // Attempt 2 switches to Codex WITHOUT repeating any security flags
  const a2 = await f.start(run, 'task-a', {
    agent: 'codex',
    tier: 'standard',
    why: 'Switch to Codex after Claude',
    env: secretEnv,
  });
  await f.finished(run, 'task-a');
  const a2Inv = invocationOf(a2);
  assert.equal(a2.untrusted, true);
  assert.equal(a2.sandboxed, true);
  assert.equal(a2.strictAllowlist, true);
  assert.equal(a2.scrubEnv, true);
  assert.equal(a2.noPublish, true);
  assert.deepEqual(a2.protect, ['check.js']);
  assert.deepEqual(a2.allowDomains, ['api.example.com']);
  assert.ok(a2Inv.argv.includes('--untrusted'), a2Inv.argv.join(' '));
  assert.deepEqual(flagValues(a2Inv.argv, '--protect'), ['check.js']);
  assert.deepEqual(flagValues(a2Inv.argv, '--allow-domain'), ['api.example.com']);
  assert.ok(a2Inv.argv.includes('--scrub-env'));
  assert.ok(flagValues(a2Inv.argv, '--deny-read').length > 0);
  assert.ok(!a2Inv.argv.includes('danger-full-access'), 'Codex must not receive danger-full-access');
  assert.ok(!a2Inv.argv.includes('--network-access'), 'Codex must not receive open --network-access');
  assert.ok(!a2Inv.envKeys.includes('GITHUB_TOKEN'), 'Codex must keep env scrubbing');

  // Attempt 3 switches to Gemini WITHOUT repeating any security flags
  const a3 = await f.start(run, 'task-a', {
    agent: 'gemini',
    tier: 'standard',
    why: 'Switch to Gemini after Codex',
    env: secretEnv,
  });
  await f.finished(run, 'task-a');
  const a3Inv = invocationOf(a3);
  assert.equal(a3.untrusted, true);
  assert.equal(a3.sandboxed, true);
  assert.equal(flagValues(a3Inv.argv, '--sandbox')[0], 'enabled');
  assert.ok(a3Inv.argv.includes('--untrusted'));
  assert.deepEqual(flagValues(a3Inv.argv, '--allow'), ['WebFetch(api.example.com)']);
  assert.ok(flagValues(a3Inv.argv, '--deny').includes(`Write(${f.repo}/check.js)`));
  assert.ok(!a3Inv.envKeys.includes('GITHUB_TOKEN'));

  // Explicit manager changes override carried values on non-untrusted --sandbox tasks
  const b1 = await f.start(run, 'task-b', {
    agent: 'claude',
    flags: ['--sandbox', '--allow-domain', 'a.example.com'],
    env: secretEnv,
  });
  await f.finished(run, 'task-b');
  assert.deepEqual(b1.allowDomains, ['a.example.com']);
  assert.equal(b1.scrubEnv, true);

  const b2 = await f.start(run, 'task-b', {
    agent: 'codex',
    tier: 'standard',
    why: 'Switch and adjust allowlist + scrubbing explicitly',
    flags: ['--allow-domain', 'b.example.com', '--no-scrub-env'],
    env: secretEnv,
  });
  await f.finished(run, 'task-b');
  assert.equal(b2.sandboxed, true);
  assert.deepEqual(b2.allowDomains, ['b.example.com']);
  assert.equal(b2.scrubEnv, false);
  assert.deepEqual(flagValues(invocationOf(b2).argv, '--allow-domain'), ['b.example.com']);
  assert.ok(invocationOf(b2).envKeys.includes('GITHUB_TOKEN'));
});

test('Finding 4: start refuses passthrough relay options that contradict task restrictions (including carried-over ones)', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('passthrough-refuse');
  const refused = async (id, agent, flags, pattern) => {
    const res = await f.command([
      'start', run.id, id, '--agent', agent,
      '--tier', agent === 'claude' ? 'complex' : 'standard',
      '--why', 'Passthrough refusal check', '--brief', f.brief(id),
      ...flags,
    ], { code: 2 });
    assert.match(res.stderr, pattern);
  };

  for (const agent of ['claude', 'codex', 'gemini']) {
    for (const flag of ['--cd', '--out-dir']) {
      const pattern = new RegExp(flag + ' cannot be passed after --');
      await refused('plain-' + agent, agent, ['--', flag, f.root], pattern);
      await refused('boxed-' + agent, agent, ['--untrusted', '--', flag + '=' + f.root], pattern);
    }
  }

  // Exact reviewer repros + coverage across all three agents
  await refused('p1', 'codex', ['--untrusted', '--', '--web-search', 'live'], /cannot pass --web-search live/);
  await refused('p2', 'codex', ['--untrusted', '--', '--web-search=live'], /cannot pass --web-search live/);
  await refused('p3', 'codex', ['--untrusted', '--', '--network-access'], /cannot pass --network-access/);
  await refused('p4', 'codex', ['--untrusted', '--', '--sandbox', 'danger-full-access'], /cannot pass --sandbox danger-full-access/);
  await refused('p5', 'claude', ['--untrusted', '--', '--allow-publish', '--stop-hook', 'true'], /--stop-hook|--allow-publish/);
  await refused('p6', 'claude', ['--untrusted', '--', '--allow-publish'], /cannot pass --allow-publish/);
  await refused('p7', 'claude', ['--untrusted', '--', '--no-sandbox'], /cannot pass --no-sandbox/);
  await refused('p8', 'claude', ['--untrusted', '--', '--allow-write', '/tmp'], /cannot pass --allow-write/);
  await refused('p9', 'claude', ['--no-publish', '--', '--allow-publish'], /cannot pass --allow-publish/);
  await refused('p10', 'claude', ['--sandbox', '--', '--stop-hook', 'true'], /cannot pass --stop-hook/);
  await refused('p11', 'claude', ['--verify-on-stop', 'true', '--', '--stop-hook', 'false'], /cannot pass --stop-hook/);
  await refused('p11g', 'gemini', ['--sandbox', '--', '--stop-hook', 'true'], /cannot pass --stop-hook/);
  await refused('p11g2', 'gemini', ['--verify-on-stop', 'true', '--', '--stop-hook', 'false'], /cannot pass --stop-hook/);
  await refused('p12', 'gemini', ['--untrusted', '--', '--allow', 'Shell(*)'], /cannot pass --allow/);
  await refused('p13', 'gemini', ['--untrusted', '--', '--sandbox', 'disabled'], /a gemini task's sandbox mode comes from start/);
  await refused('p14', 'codex', ['--sandbox', '--allow-domain', 'api.example.com', '--', '--web-search', 'live'], /cannot pass --web-search live/);
  await refused('p15', 'codex', ['--sandbox', '--', '--lane', 'fast'], /cannot pass --lane/);

  // Carried-over --untrusted across agent switch still rejects contradicting passthrough options
  await f.start(run, 'carried', { agent: 'claude', flags: ['--untrusted'] });
  await f.finished(run, 'carried');
  await refused('carried', 'codex', ['--', '--web-search', 'live'], /cannot pass --web-search live/);

  // Finding 6: plan --check also refuses unsandboxed Codex verifyOnStop
  const badCodexPlan = path.join(f.root, 'codex-stop-plan.json');
  writeJson(badCodexPlan, {
    goal: 'Refuse Codex verifyOnStop without sandbox',
    tasks: [{
      id: 'cx',
      goal: 'Test',
      type: 'implement',
      owns: ['a.txt'],
      agent: 'codex',
      tier: 'standard',
      why: 'Test',
      verifyOnStop: 'npm test',
      brief: 'briefs/cx.md',
      files: 1,
    }],
  });
  const badPlanRes = await f.command(['plan', run.id, badCodexPlan, '--check'], { code: 1 });
  assert.match(badPlanRes.stderr, /verifyOnStop is not supported for codex/);

  // plan --check accepts unsandboxed Gemini verifyOnStop
  const goodGeminiPlan = path.join(f.root, 'gemini-stop-plan.json');
  writeJson(goodGeminiPlan, {
    goal: 'Allow Gemini verifyOnStop without sandbox',
    tasks: [{
      id: 'gm',
      goal: 'Test',
      type: 'implement',
      owns: ['a.txt'],
      agent: 'gemini',
      tier: 'standard',
      why: 'Test',
      verifyOnStop: 'npm test',
      brief: 'briefs/gm.md',
      files: 1,
    }],
  });
  await f.command(['plan', run.id, goodGeminiPlan, '--check']);
});

test('Finding 5: accept --commit SHA checks the exact commit being accepted against the task base', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.repo, 'ok.txt'), 'v1\n');
  fs.writeFileSync(path.join(f.repo, 'guarded.txt'), 'do not delete\n');
  await f.git(['add', '.']);
  await f.git(['commit', '-m', 'seed ok and guarded']);

  const run = await f.newRun('accept-commit');
  const wt = (await f.json(['worktree', run.id, 'writer', '--no-prep'])).path;
  const checkEvents = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok', is_error: false }] } },
  ];
  await f.start(run, 'writer', {
    agent: 'claude',
    flags: ['--cd', wt, '--protect', 'guarded.txt'],
    config: {
      finalMessage: 'Done.\n\n```orch-result\n{"outcome":"done","changed":["ok.txt"],"checks":[{"cmd":"npm test","result":"pass"}],"decisions":[],"unresolved":[]}\n```',
      extraEvents: checkEvents,
    },
  });
  await f.finished(run, 'writer');

  // Clean peer review so strict accept isolates the protected-path check on --commit SHA.
  await f.start(run, 'peer-writer', { agent: 'codex', flags: ['--read-only', '--unplanned'] });
  await f.finished(run, 'peer-writer');
  await f.command(['verdict', run.id, 'writer', 'clean', '--reviewer', 'peer-writer']);

  // Create a commit `badSha` that deletes the protected file, then reset HEAD to a clean commit editing only ok.txt.
  const baseSha = spawnSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  fs.rmSync(path.join(wt, 'guarded.txt'));
  spawnSync('git', ['-C', wt, 'add', '-A']);
  spawnSync('git', ['-C', wt, 'commit', '-m', 'delete guarded'], { env: f.env });
  const badSha = spawnSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

  spawnSync('git', ['-C', wt, 'reset', '--hard', baseSha], { env: f.env });
  fs.writeFileSync(path.join(wt, 'ok.txt'), 'v2\n');
  spawnSync('git', ['-C', wt, 'add', 'ok.txt']);
  spawnSync('git', ['-C', wt, 'commit', '-m', 'clean edit to ok.txt'], { env: f.env });

  // HEAD is clean, but `accept --commit badSha` MUST refuse (even with --allow-scope)!
  const refusedBad = await f.command(['accept', run.id, 'writer', '--commit', badSha, '--note', 'try bad'], { code: 1 });
  assert.match(refusedBad.stderr, /edited protected path \(scope violation\): guarded\.txt/);
  const refusedScope = await f.command(['accept', run.id, 'writer', '--commit', badSha, '--allow-scope', 'scope cannot bypass protect', '--note', 'try bad'], { code: 1 });
  assert.match(refusedScope.stderr, /edited protected path \(scope violation\): guarded\.txt/);

  // Accepting clean HEAD succeeds.
  const acceptedHead = await f.json(['accept', run.id, 'writer', '--note', 'clean head']);
  assert.equal(acceptedHead.protectedViolations, undefined);

  // Accepting badSha requires --unverified, emits WARNING, and reports protectedViolations.
  const forcedBad = await f.command(['accept', run.id, 'writer', '--commit', badSha, '--unverified', 'explicit override', '--json']);
  assert.match(forcedBad.stderr, /WARNING: task edited protected path \(scope violation\): guarded\.txt/);
  assert.deepEqual(JSON.parse(forcedBad.stdout).protectedViolations, ['guarded.txt']);
});

test('sandboxed Codex returns from Claude with an explicit sandbox accepted by the real relay', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('return-codex');
  await f.start(run, 'switch', { agent: 'codex', flags: ['--sandbox'] });
  const first = await f.finished(run, 'switch');
  await f.start(run, 'switch', { agent: 'claude' });
  await f.finished(run, 'switch');
  const resumed = await f.start(run, 'switch', { agent: 'codex' });
  await f.finished(run, 'switch');
  const argv = invocationOf(resumed).argv;
  assert.deepEqual(flagValues(argv, '--session'), [first.result.threadId]);
  assert.ok(argv.includes('--network-access'));
  assert.deepEqual(flagValues(argv, '--sandbox'), ['workspace-write']);

  const bin = path.join(f.root, 'fake-bin');
  makeFakeBin(bin, 'codex', `
if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0); }
require('node:fs').writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'ok');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fixture-codex' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
`);
  argv[argv.indexOf('--out-dir') + 1] = path.join(f.root, 'real-relay');
  const relay = spawnSync(process.execPath, [CODEX_RELAY, ...argv], {
    encoding: 'utf8', timeout: 20000, env: { ...f.env, PATH: bin + path.delimiter + f.env.PATH },
  });
  assert.equal(relay.status, 0, relay.stderr);

  const offline = await f.start(run, 'offline', { agent: 'codex', flags: ['--offline', '--', '--session', 'abc', '--read-only'] });
  await f.finished(run, 'offline');
  assert.ok(invocationOf(offline).argv.includes('--read-only'));
  assert.deepEqual(flagValues(invocationOf(offline).argv, '--sandbox'), []);
});

test('accept combines reported, touched, dirty and committed protected paths from a subdirectory', async (t) => {
  const f = await fixture(t);
  const sub = path.join(f.repo, 'src');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(f.repo, '.gitignore'), '.env\n.local\n');
  fs.writeFileSync(path.join(sub, 'guard.txt'), 'original');
  await f.git(['add', '.']);
  await f.git(['commit', '-m', 'seed protected paths']);
  const run = await f.newRun('protected-evidence');
  await f.start(run, 'edit', {
    flags: ['--cd', sub, '--protect', '.env', '--protect', '.local', '--protect', 'guard.txt', '--protect', 'src/dirty.txt'],
    config: {
      finalMessage: 'Done.\n```orch-result\n{"outcome":"done","changed":[".env"],"checks":[],"decisions":[],"unresolved":[]}\n```',
      touchedFiles: ['?? src/.local'],
    },
  });
  await f.finished(run, 'edit');
  for (const name of ['.env', '.local']) fs.writeFileSync(path.join(sub, name), 'ignored');
  assert.equal(await f.git(['status', '--porcelain']), '');
  const ignored = await f.command(['accept', run.id, 'edit', '--allow-scope', 'fixture'], { code: 1 });
  assert.match(ignored.stderr, /edited protected paths .*\.env, \.local/);

  fs.writeFileSync(path.join(sub, 'guard.txt'), 'changed');
  await f.git(['commit', '-am', 'edit protected file']);
  const committed = await f.command(['accept', run.id, 'edit', '--commit', 'HEAD'], { code: 1 });
  assert.match(committed.stderr, /edited protected paths .*\.env, \.local, guard\.txt/);
  fs.writeFileSync(path.join(sub, 'dirty.txt'), 'untracked');
  const dirty = await f.command(['accept', run.id, 'edit'], { code: 1 });
  assert.match(dirty.stderr, /uncommitted changes/);
  assert.match(dirty.stderr, /src\/dirty\.txt/);
  const result = await f.json(['result', run.id, 'edit']);
  assert.deepEqual(result.protectedViolations, ['.env', '.local', 'guard.txt', 'src/dirty.txt']);
});

test('accept checks the selected commit against owns even when the report omits the edit', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('scope-exact');
  const planFile = path.join(f.root, 'plan.json');
  writeJson(planFile, { goal: 'Edit one file', tasks: [{
    id: 'edit', goal: 'Edit owned file', type: 'implement', owns: ['owned.txt'], files: 1,
    agent: 'claude', tier: 'standard', why: 'Small edit', brief: 'briefs/edit.md',
  }] });
  await f.command(['plan', run.id, planFile]);
  const wt = (await f.json(['worktree', run.id, 'edit', '--no-prep'])).path;
  const sub = path.join(wt, 'src');
  fs.mkdirSync(sub);
  await f.start(run, 'edit', { flags: ['--cd', sub], config: {
    finalMessage: 'Done.\n```orch-result\n{"outcome":"done","changed":["owned.txt"],"checks":[{"cmd":"npm test","result":"pass"}],"decisions":[],"unresolved":[]}\n```',
    extraEvents: [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'check', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'check', content: 'ok', is_error: false }] } },
    ],
  } });
  await f.finished(run, 'edit');
  await f.start(run, 'peer', { agent: 'codex', flags: ['--read-only', '--unplanned'] });
  await f.finished(run, 'peer');
  await f.command(['verdict', run.id, 'edit', 'clean', '--reviewer', 'peer']);
  const git = (...args) => f.git(['-C', wt, ...args]);
  fs.writeFileSync(path.join(wt, 'owned.txt'), 'outside');
  await git('add', 'owned.txt');
  await git('commit', '-m', 'unreported change');
  fs.writeFileSync(path.join(sub, 'owned.txt'), 'inside');
  await git('add', 'src/owned.txt');
  await git('commit', '-m', 'reported change');
  const selected = await git('rev-parse', 'HEAD');
  await git('rm', 'owned.txt');
  await git('commit', '-m', 'remove unowned change');
  const args = ['accept', run.id, 'edit', '--commit', selected];
  const denied = await f.command(args, { code: 1 });
  assert.match(denied.stderr, /unexplained scope violations \(\.\.\/owned\.txt\)/);
  assert.equal((await f.json([...args, '--allow-scope', 'shared change'])).acceptedCommit, selected);
  assert.equal((await f.json(['accept', run.id, 'edit'])).acceptedCommit, await git('rev-parse', 'HEAD'));
});

test('Gemini permits external no-edit output and refuses only overlapping write grants', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('gemini-output');
  const external = 'Write(/tmp/review-output.txt)';
  const output = await f.start(run, 'external', { agent: 'gemini', flags: ['--no-edit', '--', '--allow', external] });
  await f.finished(run, 'external');
  assert.ok(flagValues(invocationOf(output).argv, '--allow').includes(external));
  fs.writeFileSync(path.join(f.repo, 'private-copy'), 'regular file');
  const sub = path.join(f.repo, 'src');
  fs.mkdirSync(sub);
  const safe = await f.start(run, 'other', { agent: 'gemini', flags: ['--protect', 'private/**', '--protect', '**/*.lock', '--', '--allow', 'Write(private-copy)'] });
  await f.finished(run, 'other');
  assert.ok(flagValues(invocationOf(safe).argv, '--allow').includes('Write(private-copy)'));
  for (const [flags, target] of [
    [['--no-edit'], 'file.txt'], [['--no-edit'], f.root], [['--no-edit'], '*'],
    [['--protect', 'private/**'], 'private/file.txt'], [['--protect', 'private/file.txt'], 'private'],
    [['--protect', '**/*.lock'], 'new.lock'], [['--protect', '**/*.lock'], 'new/deep'],
    [['--cd', sub, '--protect', 'src/private'], 'private'],
  ]) {
    const res = await f.command(['start', run.id, 'overlap', '--agent', 'gemini', '--tier', 'standard',
      '--why', 'write boundary', '--brief', f.brief('overlap'), ...flags, '--', '--allow', `Write(${target})`], { code: 2 });
    assert.match(res.stderr, /cannot pass Write/);
  }
});
