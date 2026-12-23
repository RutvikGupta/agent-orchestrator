// SKILL.md is read in full by every session that loads the skill, so it stays a short core that
// sends the agent to a reference file for each step's detail. These checks keep it within its line
// budget and keep every pointer true: the files it names exist, every reference file is reachable
// from it, and every section that the scripts and references cite by name is still a heading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MAX_LINES = 300;

test('light tier descriptions exclude test and gate runs', () => {
  const policy = JSON.parse(read('policy.json'));
  for (const agent of ['claude', 'codex', 'gemini']) {
    assert.doesNotMatch(policy[agent].tiers.light.use, /\b(?:tests?|gates?)\b/i, agent);
  }
});

const read = (rel) => fs.readFileSync(path.join(SKILL_DIR, rel), 'utf8');

function filesUnder(rel, ext) {
  const dir = path.join(SKILL_DIR, rel);
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) return filesUnder(child, ext);
    return entry.name.endsWith(ext) ? [child] : [];
  });
}

// Headings outside fenced code blocks, without their `#` marks.
function headings(text) {
  let fenced = false;
  const out = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    else if (!fenced && /^#{1,6} /.test(line)) out.push(line.replace(/^#+ +/, '').trim());
  }
  return out;
}

// Paths that start with `references/` on their own. A path inside another skill, such as
// `~/.agents/skills/codex-delegate/references/x.md`, is not this skill's, so a preceding path
// character rules a match out; a placeholder such as `<type>` ends one.
function referencePaths(text) {
  const found = new Set();
  for (const match of text.matchAll(/(?<![\w./~<>-])references\/[\w./-]*/g)) {
    found.add(match[0].replace(/\.+$/, ''));
  }
  return [...found];
}

// Citations of a section by name, such as (SKILL.md, "Usage limits") or
// `references/agents.md` ("Command tasks"), and of a SKILL.md step by number ("SKILL.md step 8").
// Comment markers and line breaks inside a citation are folded away first, and escaped quotes in
// script strings count as quotes.
function citations(text) {
  const flat = text.replace(/\n\s*(\/\/|\*)?\s*/g, ' ').replace(/\\"/g, '"');
  const named = [...flat.matchAll(/(SKILL\.md|references\/[\w-]+\.md)(?:[^"]{0,20}?[ (])"(\w[^"]{0,59})"/g)]
    .map((m) => ({ file: m[1], section: m[2] }));
  const steps = [...flat.matchAll(/SKILL\.md`? steps? (\d+)/g)].map((m) => ({ file: 'SKILL.md', step: m[1] }));
  return [...named, ...steps];
}

test('SKILL.md stays within its line budget', () => {
  const text = read('SKILL.md');
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  assert.ok(lines <= MAX_LINES, `SKILL.md has ${lines} lines, over ${MAX_LINES}: move detail into a file under references/ and point to it`);
});

test('every reference file that SKILL.md names exists', () => {
  const named = referencePaths(read('SKILL.md'));
  assert.ok(named.length > 0, 'SKILL.md names no reference files');
  assert.deepEqual(named.filter((rel) => !fs.existsSync(path.join(SKILL_DIR, rel))), []);
});

test('SKILL.md names every top-level reference file', () => {
  const named = new Set(referencePaths(read('SKILL.md')));
  const files = filesUnder('references', '.md').filter((rel) => rel.split('/').length === 2);
  assert.deepEqual(files.filter((rel) => !named.has(rel)), []);
});

test('every section that scripts and references cite by name is a heading', () => {
  const sources = [...filesUnder('scripts', '.mjs'), ...filesUnder('references', '.md'), 'SKILL.md'];
  const cited = sources.flatMap((source) => citations(read(source)).map((c) => ({ ...c, source })));
  assert.ok(cited.some((c) => c.section === 'Delegate well'), 'the citation scan found no known citation');
  const broken = cited.filter((c) => {
    if (!fs.existsSync(path.join(SKILL_DIR, c.file))) return true;
    const heads = headings(read(c.file));
    return c.step ? !heads.some((h) => h.startsWith(`${c.step}. `)) : !heads.includes(c.section);
  });
  assert.deepEqual(broken.map((c) => `${c.source}: ${c.file} ${c.step ? `step ${c.step}` : `"${c.section}"`}`), []);
});

test('review docs route diff reading to reviewers, gates to command tasks, and later rounds to their own ids', () => {
  const reviewDoc = read('references/review.md');
  assert.doesNotMatch(reviewDoc, /result <run> review-<task-id>/);
  assert.match(reviewDoc, /result <run> <review-task>/);
  assert.doesNotMatch(reviewDoc, /After a rework the task finishes again: start\s+over at `result` and `review` the new attempt/);
  assert.match(reviewDoc, /One review round is the default/);
  assert.doesNotMatch(reviewDoc, /Also follow the agent's\s+delegate skill/);
  for (const delegate of ['codex-delegate', 'claude-delegate']) {
    const guide = fs.readFileSync(path.join(SKILL_DIR, '..', delegate, 'references', 'review-and-land.md'), 'utf8');
    assert.match(guide, /\$ORCH review/, `${delegate} review-and-land routes diff reading to $ORCH review`);
    assert.match(guide, /command task/, `${delegate} review-and-land routes gate reruns to a command task`);
  }
});

test('lead and review docs keep splits, questions, hourly reports and clean verdicts workable', () => {
  const flat = (rel) => read(rel).replace(/\s+/g, ' ');
  const lead = flat('references/coordinator.md');
  assert.match(lead, /outside the files that worker still holds; otherwise let the worker finish first/);
  assert.match(lead, /for at most an hour at a time.*park-until --for 1h -- false/);
  assert.match(lead, /reviews and tests took longer than building: why, and which check you dropped/);
  assert.match(lead, /may start a coordinator, on Gemini or Claude/);
  // A question wakes the parent's `wait`; a `tell` note does not.
  assert.match(flat('SKILL.md'), /When its work splits, it `ask`s its lead/);
  assert.match(flat('references/patterns.md'), /shared breakage: a feature lead that meets some uses `ask`/);
  for (const rel of ['SKILL.md', 'references/coordinator.md']) assert.doesNotMatch(flat(rel), /--notes/, rel);
  assert.match(flat('references/briefs/review.md'), /A clean verdict is a normal result, and a limit on findings is not a target.*Duplicated logic, only where an existing helper/);
});

test('agent web docs accurately describe offline, sandbox, and shell limits per agent', () => {
  const agents = read('references/agents.md').replace(/\s+/g, ' ');
  assert.match(agents, /--read-only` is `plan` mode with no shell either, while `--offline` and domain-restricted write\/`--no-edit` modes keep the shell/);
  assert.match(agents, /--offline` adds a brief instruction to stay offline and keeps shell networking off, but does not disable `-c web_search=live` or suppress Codex's user config/);
  assert.match(agents, /explicit `--allow 'WebFetch\(\.\.\.\)'` or `--allow 'execute_url\(\*\)'` flags/);

  const agyPoll = fs.readFileSync(path.join(SKILL_DIR, '..', 'antigravity-delegate', 'references', 'dispatch-and-poll.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(agyPoll, /explicit `--allow` flags \(such as `WebFetch\(example\.org\)` or `execute_url\(\*\)`\)/);
});

test('codex-delegate, memory, tiers, and delegate result docs match verified relay and CLI behavior', () => {
  const codexSkill = fs.readFileSync(path.join(SKILL_DIR, '..', 'codex-delegate', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(codexSkill, /--no-edit --sandbox workspace-write --network-access/);
  assert.match(codexSkill, /"\/" = "write"/);
  assert.match(codexSkill, /exits 2 on Windows/);

  const codexPoll = fs.readFileSync(path.join(SKILL_DIR, '..', 'codex-delegate', 'references', 'dispatch-and-poll.md'), 'utf8');
  const codexPollFlat = codexPoll.replace(/\s+/g, ' ');
  assert.match(codexPollFlat, /macOS and Linux[^\n]*--no-edit --sandbox workspace-write --network-access/);
  assert.match(codexPollFlat, /Windows \(`win32`\), `--no-edit` is not supported yet and exits 2 before dispatch.*--sandbox workspace-write --network-access.*`touchedFiles` came back empty/);

  const codexResultSection = codexPoll.slice(codexPoll.indexOf('## The result'), codexPoll.indexOf('## Waiting for completion'));
  assert.doesNotMatch(codexResultSection, /relay\.mjs --help/);
  for (const field of ['schema', 'status', 'exitCode', 'codexVersion', 'threadId', 'touchedFiles', 'readOnlyViolation', 'subagentModel', 'ignoreUserConfig', 'keepEnv', 'stderrTail']) {
    assert.match(codexResultSection, new RegExp(`\`${field}\``), `codex result docs include ${field}`);
  }

  const claudePoll = fs.readFileSync(path.join(SKILL_DIR, '..', 'claude-delegate', 'references', 'dispatch-and-poll.md'), 'utf8');
  const claudeResultSection = claudePoll.slice(claudePoll.indexOf('## `result.json`'), claudePoll.indexOf('## Wait for completion'));
  assert.doesNotMatch(claudeResultSection, /relay\.mjs --help/);
  for (const field of ['schema', 'tool', 'status', 'exitCode', 'claudeVersion', 'permissionMode', 'sessionId', 'touchedFiles', 'readOnlyViolation', 'toolSurface', 'shellSandbox', 'settingsPath', 'stderrTail']) {
    assert.match(claudeResultSection, new RegExp(`\`${field}\``), `claude result docs include ${field}`);
  }

  const memoryDoc = read('references/memory.md').replace(/\s+/g, ' ');
  assert.match(memoryDoc, /busy lock never lets a task start uncounted/);
  assert.match(memoryDoc, /lock cannot be read or written or the process start time cannot be read.*skipping the live-agent count check while keeping the memory check/);

  const tiersDoc = read('references/tiers.md').replace(/\s+/g, ' ');
  assert.match(tiersDoc, /`agents` and `start`'s missing-tier error hide measured figures/);
  assert.match(tiersDoc, /`stats` still displays measured counts, acceptance, tokens, and dollar cost for smaller samples/);
  assert.match(tiersDoc, /`pick` under default capability ranking blends in judged tasks from the first one/);
});
