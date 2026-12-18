import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers.mjs';
import * as briefs from '../scripts/lib/briefs.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

test('browserNote() is at most 5 lines and states all hidden-browser requirements', () => {
  assert.equal(typeof briefs.browserNote, 'function', 'briefs.mjs must export browserNote()');
  const note = briefs.browserNote();
  assert.match(note, /^(\r?\n)+---\r?\n\r?\n## Browser\r?\n\r?\n/);
  const section = note.slice(note.indexOf('## Browser')).trimEnd();
  const lines = section.split('\n');
  assert.ok(lines.length <= 5, `## Browser section must be at most 5 lines, got ${lines.length}`);
  assert.match(section, /hidden|headless/i);
  assert.match(section, /never connect to.*visible|visible browser window/i);
  assert.match(section, /one page.*reuse|reuse.*page/i);
  assert.match(section, /tab per step/i);
  assert.match(section, /close.*`?finally`?/i);
  assert.match(section, /report.*could not be done hidden/i);
});

test('start appends only usable instructions across agents and modes, and no brief to command tasks', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('browser-rule');
  const cases = [
    ['claude-light', { agent: 'claude', flags: ['--tier', 'light'] }],
    ['claude-noedit', { agent: 'claude', flags: ['--no-edit'] }],
    ['gemini-noedit', { agent: 'gemini', flags: ['--no-edit'] }],
    ['gemini-ro', { agent: 'gemini', flags: ['--read-only'] }],
    ['claude-ro', { agent: 'claude', flags: ['--tier', 'complex', '--read-only'] }],
    ['codex-offline', { agent: 'codex', flags: ['--tier', 'light', '--offline'] }],
    ['codex-ro', { agent: 'codex', flags: ['--read-only'] }],
    ['codex-explicit', { agent: 'codex', flags: ['--', '--web-search', 'cached'] }],
    ['codex-std', { agent: 'codex', flags: ['--tier', 'standard'] }],
    ['codex-noedit', { agent: 'codex', flags: ['--tier', 'strong', '--no-edit'] }],
    ['gemini-sandbox', { agent: 'gemini', flags: ['--tier', 'light', '--sandbox'] }],
    ['gemini-std', { agent: 'gemini', flags: ['--tier', 'standard'] }],
    ['gemini-strong', { agent: 'gemini', flags: ['--tier', 'strong'] }],
  ];

  const expected = briefs.browserNote().trim();
  for (const [id, opts] of cases) {
    const started = await f.start(run, id, opts);
    await f.finished(run, id);
    const brief = fs.readFileSync(path.join(started.outDir, 'orch-brief.md'), 'utf8');
    const invocation = JSON.parse(fs.readFileSync(path.join(started.outDir, 'invocation.json'), 'utf8'));
    assert.deepEqual(invocation.firecrawl, JSON.parse(read('skills/agent-orchestrator/policy.json')).firecrawl);
    const modes = invocation.argv.flatMap((arg, i) => arg === '--web-search' ? [invocation.argv[i + 1]] : []);
    assert.deepEqual(modes, opts.agent !== 'codex' || id === 'codex-offline' ? [] :
      [id === 'codex-explicit' ? 'cached' : 'live'], id);
    if (id === 'claude-ro' || id === 'codex-offline' || id === 'gemini-sandbox') assert.doesNotMatch(brief, /Firecrawl/);
    else {
      assert.match(brief, /Firecrawl MCP .*firecrawl_search, firecrawl_scrape.*call fails.*built-in web tools.*Report/);
      assert.match(brief, /retry at most once.*Do not stop or ask because Firecrawl failed.*rest of the task.*Firecrawl failure.*error text.*replacement tool/);
      assert.match(brief, opts.agent === 'claude' ? /other MCP tools are blocked/ : /requests them by name/);
    }
    const readOnly = opts.flags.includes('--read-only');
    const noEdit = opts.flags.includes('--no-edit');
    const shell = id !== 'claude-ro';
    assert.equal(brief.includes(expected), shell, id);
    assert.equal(brief.includes('Simplicity first'), !readOnly && !noEdit, id);
    assert.equal(brief.includes('orch.mjs cost'), shell, id);
    assert.equal(brief.includes('orch.mjs inbox'), shell, id);
    assert.match(brief, /## Decisions[\s\S]*NEEDS DECISION:[\s\S]*```orch-result[\s\S]*## Messages from your orchestrator/);
    if (readOnly || noEdit) {
      assert.doesNotMatch(brief, /minimum code|Surgical edits|Pass checks honestly|## Delegating further|before you start agents|Start an agent only/);
    }
    if (readOnly) {
      assert.match(brief, /Report findings and evidence inline/);
      assert.doesNotMatch(brief, /\$TMPDIR|output to a file|per changed file/);
    } else {
      assert.match(brief, /\$TMPDIR/);
    }
    if (!shell || id === 'codex-ro') {
      assert.match(brief, /Reply to the user:/);
      assert.doesNotMatch(brief, /orch\.mjs (ask|reply|park-until)|--ack/);
    } else {
      assert.match(brief, /orch\.mjs ask[\s\S]*inbox .* --ack[\s\S]*orch\.mjs reply[\s\S]*exit code 143[\s\S]*orch\.mjs park-until/);
    }
    if (!shell) assert.doesNotMatch(brief, /orch\.mjs|## Browser|background command/);
    if (id === 'codex-ro') {
      assert.match(brief, /shell is offline.*hosted tools/);
      assert.match(brief, /inbox .*codex-ro`.*exit code 143.*orch\.mjs nap/);
    }
    assert.equal(brief.includes('Run only focused tests'), shell, id);
    assert.equal(brief.split('List the testing-skill or synthetic end-to-end check').length - 1, shell ? 1 : 0, id);
  }

  const cmd = await f.json([
    'start', run.id, 'cmd-task', '--agent', 'command',
    '--why', 'Runs a command with no model', '--', process.execPath, '-e', 'process.exit(0)',
  ]);
  await f.finished(run, 'cmd-task');
  assert.equal(fs.existsSync(path.join(cmd.outDir, 'orch-brief.md')), false, 'command task has no brief');
});

test('browser agent and chrome-devtools MCP start headless with an isolated profile and close opened pages', () => {
  const mcp = JSON.parse(read('integrations/claude/mcp/chrome-devtools.json'));
  const mcpArgs = mcp?.mcpServers?.['chrome-devtools']?.args || [];
  assert.ok(mcpArgs.includes('--headless'), 'chrome-devtools.json must pass --headless');
  assert.ok(mcpArgs.includes('--isolated'), 'chrome-devtools.json must pass --isolated');

  const agentMd = read('integrations/claude/agents/browser.md');
  const frontmatter = agentMd.split('---')[1] || '';
  assert.match(frontmatter, /--headless/, 'browser.md must pass --headless');
  assert.match(frontmatter, /--isolated/, 'browser.md must pass --isolated');
  const body = agentMd.split('---').slice(2).join('---');
  assert.match(body, /close every page you opened/i);
  assert.doesNotMatch(body, /Open each page in a new tab/i);
});

test('briefing and dispatch references document the Browser rule and hook', () => {
  const briefing = read('skills/agent-orchestrator/references/briefing.md').replace(/\s+/g, ' ');
  const appendedSection = briefing.slice(briefing.indexOf('## What `start` appends'));
  assert.match(appendedSection, /\*\*"Browser"\*\*/);
  assert.match(appendedSection, /a hook refuses these in delegated tasks/);

  const dispatch = read('skills/agent-orchestrator/references/dispatch.md').replace(/\s+/g, ' ');
  assert.match(dispatch, /visible browser window/i);
  assert.match(dispatch, /a hook refuses these in delegated tasks/);
});

test('an empty web server disables the preference', () => {
  assert.doesNotMatch(briefs.webNote({ server: '', tools: ['firecrawl_search'] }), /firecrawl/i);
});
