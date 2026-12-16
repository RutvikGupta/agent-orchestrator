import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson, writeJson } from './helpers.mjs';
import { briefModeWarnings } from '../scripts/lib/mode-warnings.mjs';

const writeBrief = (f, name, body) => {
  const file = path.join(f.root, `${name}.md`);
  fs.writeFileSync(file, `${body}\n`);
  return file;
};

test('briefModeWarnings: each rule fires once with first sign and skips clean or negated briefs', () => {
  const claude = briefModeWarnings('Check the app:\n```bash\ncurl http://localhost:3000\n```\nAlso run pytest.', {
    agent: 'claude', readOnly: true, offline: false, sandbox: false, noPublish: false,
  });
  assert.equal(claude.length, 1);
  assert.equal(claude[0].id, 'claude-read-only-shell');
  assert.equal(claude[0].sign, '```bash');
  assert.match(claude[0].message, /Read, Glob, Grep only/);

  const codexRo = briefModeWarnings('Fetch https://example.com/health and inspect postgres.', {
    agent: 'codex', readOnly: true, offline: false, sandbox: false, noPublish: false,
  });
  assert.equal(codexRo.length, 1);
  assert.equal(codexRo[0].id, 'codex-read-only-network');
  assert.equal(codexRo[0].sign, 'https://example.com/health');

  const offline = briefModeWarnings('Query psql against localhost:5432.', {
    agent: 'claude', readOnly: false, offline: true, sandbox: false, noPublish: false,
  });
  assert.equal(offline.length, 1);
  assert.equal(offline[0].id, 'offline-network');
  assert.equal(offline[0].sign, 'psql');

  const noPub = briefModeWarnings('Run checks and then gh pr edit 42 --title ok.', {
    agent: 'codex', readOnly: false, offline: false, sandbox: false, noPublish: true,
  });
  assert.equal(noPub.length, 1);
  assert.equal(noPub[0].id, 'no-publish');
  assert.equal(noPub[0].sign, 'gh pr edit');

  // Clean, negated, partial-word, and template-only briefs stay silent.
  const negated = briefModeWarnings([
    'Inspect the runner, github links, rebuild notes, and node_modules.',
    'Never run git push or gh pr create.',
    'Do not curl https://example.com/api.json or execute npm install.',
    '```orch-result',
    '{"outcome":"done","changed":[],"checks":[{"cmd":"pytest","result":"not-run","note":"none"}],"decisions":[],"unresolved":[]}',
    '```',
  ].join('\n'), {
    agent: 'claude', readOnly: true, offline: true, sandbox: false, noPublish: true,
  });
  assert.deepEqual(negated, []);

  // Non-research briefs must not trigger web warnings on incidental keywords (Finding 1).
  assert.deepEqual(briefModeWarnings('Check the Firecrawl docs for typos.', {
    agent: 'claude', type: 'review', readOnly: true, offline: false, sandbox: false, noPublish: false,
  }), []);
  assert.deepEqual(briefModeWarnings('Check the Firecrawl docs for typos.', {
    agent: 'claude', readOnly: true, offline: false, sandbox: false, noPublish: false,
  }), []);
  assert.deepEqual(briefModeWarnings('Rename the PostgreSQL heading.', {
    agent: 'gemini', type: 'implement', readOnly: false, offline: false, sandbox: true, noPublish: false,
  }), []);
  assert.deepEqual(briefModeWarnings('Rename the PostgreSQL heading.', {
    agent: 'gemini', readOnly: false, offline: false, sandbox: true, noPublish: false,
  }), []);

  // Unplanned researcher role triggers the web warnings, and offline Claude read-only advises a fresh task (Findings 1 & 2).
  const unplannedResearch = 'You are a delegated researcher working in this directory.';
  const offlineClaudeRes = briefModeWarnings(unplannedResearch, {
    agent: 'claude', readOnly: true, offline: true, sandbox: false, noPublish: false,
  });
  assert.equal(offlineClaudeRes.length, 1);
  assert.equal(offlineClaudeRes[0].id, 'claude-read-only-web');
  assert.match(offlineClaudeRes[0].message, /start a fresh task without `--offline` using `--no-edit`/);

  const unplannedGeminiSb = briefModeWarnings(unplannedResearch, {
    agent: 'gemini', readOnly: false, offline: false, sandbox: true, noPublish: false,
  });
  assert.equal(unplannedGeminiSb.length, 1);
  assert.equal(unplannedGeminiSb[0].id, 'gemini-sandbox-web');
  assert.match(unplannedGeminiSb[0].message, /start a fresh task without `--sandbox`/);
});

test('start prints warning: lines, warnings[] in --json, and per-agent read-only line', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const badClaudeBrief = writeBrief(f, 'bad-claude', 'Please curl http://localhost:3000 and run gh pr edit 12.');
  const claudeOut = await f.command([
    'start', run.id, 'c-warn', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'Test warning', '--brief', badClaudeBrief,
  ]);
  assert.match(claudeOut.stdout, /mode: read-only — Claude plan mode: Read, Glob, and Grep only \(no shell or web\)/);
  assert.match(claudeOut.stdout, /^warning: Claude read-only has no shell/m);
  assert.match(claudeOut.stdout, /^warning: this mode cannot publish.*gh pr edit/m);
  await f.finished(run, 'c-warn');

  const badJsonBrief = writeBrief(f, 'bad-json', 'Run npm install and curl https://example.com');
  const codexJson = await f.json([
    'start', run.id, 'x-warn', '--agent', 'codex', '--tier', 'light', '--read-only',
    '--why', 'Test json warning', '--brief', badJsonBrief,
  ]);
  assert.equal(codexJson.warnings.length, 1);
  assert.match(codexJson.warnings[0], /Codex read-only runs in an offline sandbox/);
  await f.finished(run, 'x-warn');

  const cleanBrief = writeBrief(f, 'clean', 'Read src/app.js and report findings. Never run git push.');
  const codexClean = await f.command([
    'start', run.id, 'x-clean', '--agent', 'codex', '--tier', 'light', '--read-only',
    '--why', 'Test clean read-only', '--brief', cleanBrief,
  ]);
  assert.match(codexClean.stdout, /mode: read-only — Codex: shell commands in an offline read-only sandbox/);
  assert.doesNotMatch(codexClean.stdout, /^warning:/m);
  await f.finished(run, 'x-clean');

  const geminiOut = await f.command([
    'start', run.id, 'g-ro', '--agent', 'gemini', '--tier', 'light', '--read-only',
    '--why', 'Test gemini read-only', '--brief', cleanBrief,
  ]);
  assert.match(geminiOut.stdout, /mode: read-only — Gemini: Antigravity with file-tool writes denied and shell commands allowed/);
  await f.finished(run, 'g-ro');

  const cleanJson = await f.json([
    'start', run.id, 'c-clean', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'Test clean json', '--brief', cleanBrief,
  ]);
  assert.deepEqual(cleanJson.warnings, []);
  await f.finished(run, 'c-clean');

  // Research tasks in modes without web access warn at start (Claude --read-only, Gemini --sandbox).
  const researchRun = await f.newRun('research-warn');
  const researchBrief = writeBrief(f, 'research-b', 'You are a delegated researcher working in this directory. Investigate the release notes.');
  const planFile = path.join(f.root, 'research-plan.json');
  writeJson(planFile, {
    goal: 'Research warning test',
    acceptance: ['findings reported'],
    tasks: [
      { id: 'c-res', goal: 'Check notes', type: 'research', owns: [], dependsOn: [], agent: 'claude', tier: 'standard', why: 'fixture', readOnly: true, brief: researchBrief },
      { id: 'g-ro', goal: 'Check notes', type: 'research', owns: [], dependsOn: [], agent: 'gemini', tier: 'standard', why: 'fixture', readOnly: true, brief: researchBrief },
      { id: 'g-sb', goal: 'Check notes', type: 'research', owns: [], dependsOn: [], agent: 'gemini', tier: 'standard', why: 'fixture', readOnly: true, brief: researchBrief },
    ],
  });
  await f.command(['plan', researchRun.id, planFile]);

  const cRes = await f.json(['start', researchRun.id, 'c-res', '--agent', 'claude', '--tier', 'standard', '--read-only', '--why', 'Research test', '--brief', researchBrief]);
  assert.ok(cRes.warnings.some((w) => /Claude read-only has no web access or shell/.test(w)), JSON.stringify(cRes.warnings));
  await f.finished(researchRun, 'c-res');

  const gRo = await f.json(['start', researchRun.id, 'g-ro', '--agent', 'gemini', '--tier', 'standard', '--read-only', '--why', 'Research test', '--brief', researchBrief]);
  assert.deepEqual(gRo.warnings, []);
  await f.finished(researchRun, 'g-ro');

  const gSb = await f.json(['start', researchRun.id, 'g-sb', '--agent', 'gemini', '--tier', 'standard', '--read-only', '--sandbox', '--why', 'Research test', '--brief', researchBrief]);
  assert.ok(gSb.warnings.some((w) => /Gemini --sandbox disables MCP tools and terminal network.*start a fresh task without `--sandbox`/.test(w)), JSON.stringify(gSb.warnings));
  await f.finished(researchRun, 'g-sb');

  const startHelp = await f.command(['start', '--help']);
  assert.match(startHelp.stdout, /--read-only means: Claude plan mode/);
});

test('result and wait print a blocked-on-mode resume hint without --read-only, and stay silent on ordinary failures', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  await f.start(run, 'blocked-ro', {
    agent: 'claude',
    tier: 'light',
    flags: ['--read-only'],
    config: {
      session: 'sess-blocked',
      finalMessage: 'Blocked: Bash is disabled in this session (plan mode).\n\n```orch-result\n{"outcome":"blocked","changed":[],"checks":[],"decisions":[],"unresolved":["Bash is disabled"]}\n```',
    },
  });
  await f.finished(run, 'blocked-ro');

  // Ordinary failure on a read-only task (no missing tool/permission in finalMessage).
  await f.start(run, 'ordinary-fail', {
    agent: 'codex',
    tier: 'light',
    flags: ['--read-only'],
    config: {
      exitCode: 1,
      status: 'failed',
      session: 'sess-ordinary',
      finalMessage: '2 tests failed in tests/example.test.mjs.',
    },
  });
  await f.finished(run, 'ordinary-fail');

  // Same message after >5 minutes must not trigger the <5m hint.
  await f.start(run, 'slow-blocked', {
    agent: 'claude',
    tier: 'light',
    flags: ['--read-only'],
    config: {
      session: 'sess-slow',
      finalMessage: 'Blocked: Bash is disabled in this session.\n\n```orch-result\n{"outcome":"blocked","changed":[],"checks":[],"decisions":[],"unresolved":["Bash is disabled"]}\n```',
    },
  });
  const slowRow = await f.finished(run, 'slow-blocked');
  const slowTask = readJson(f.taskFile(run, 'slow-blocked'));
  writeJson(f.taskFile(run, 'slow-blocked'), {
    ...slowTask,
    startedAt: new Date(Date.parse(slowRow.result.finishedAt) - 6 * 60_000).toISOString(),
  });

  const expectedBrief = readJson(f.taskFile(run, 'blocked-ro')).briefSource;
  const waited = await f.command(['wait', run.id, '--all']);
  const blockedWaitLine = waited.stdout.split('\n').find((l) => l.startsWith('blocked-ro: blocked on'));
  assert.ok(blockedWaitLine, `expected blocked-ro hint line in wait output:\n${waited.stdout}`);
  assert.match(blockedWaitLine, /blocked on read-only mode/);
  assert.match(blockedWaitLine, new RegExp(`--agent claude --brief ${expectedBrief.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -- --session fixture-claude$`));
  assert.doesNotMatch(blockedWaitLine, / --read-only /);
  assert.doesNotMatch(waited.stdout, /^ordinary-fail: blocked on/m);
  assert.doesNotMatch(waited.stdout, /^slow-blocked: blocked on/m);

  const resBlocked = await f.command(['result', run.id, 'blocked-ro']);
  const hintLine = resBlocked.stdout.split('\n').find((l) => l.startsWith('hint:'));
  assert.ok(hintLine, `expected hint line in result:\n${resBlocked.stdout}`);
  assert.match(hintLine, /blocked on read-only mode/);
  assert.doesNotMatch(hintLine, / --read-only /);
  assert.match(hintLine, /-- --session fixture-claude$/);

  const resOrdinary = await f.command(['result', run.id, 'ordinary-fail']);
  assert.doesNotMatch(resOrdinary.stdout, /^hint:/m);

  const resSlow = await f.command(['result', run.id, 'slow-blocked']);
  assert.doesNotMatch(resSlow.stdout, /^hint:/m);

  // Also test needs-decision on an --offline task whose final message says network is disabled.
  await f.start(run, 'offline-ask', {
    agent: 'codex',
    tier: 'light',
    flags: ['--offline'],
    config: {
      finalMessage: 'NEEDS DECISION:\n- Network access is disabled in offline mode; should this run online? (allow|skip) Recommend: allow',
    },
  });
  await f.finished(run, 'offline-ask');
  const resOffline = await f.command(['result', run.id, 'offline-ask']);
  const offlineHint = resOffline.stdout.split('\n').find((l) => l.startsWith('hint:'));
  assert.ok(offlineHint, `expected hint line for offline needs-decision:\n${resOffline.stdout}`);
  assert.match(offlineHint, /blocked on --offline/);
  const offlineResumeCmd = offlineHint.slice(offlineHint.lastIndexOf(': ') + 2);
  assert.doesNotMatch(offlineResumeCmd, / --offline\b/);
  assert.match(offlineResumeCmd, /--agent codex --tier standard --brief /);
});
