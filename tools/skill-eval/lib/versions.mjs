// Reads the versions of the skill and the jobs into memory, takes rules out of the text, and writes
// the plugin folder of one call. Everything is read once at the start, so an edit made while a long
// comparison runs does not change what it measures.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVAL_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const REPO = path.resolve(EVAL_DIR, '..', '..');
const SKILL = 'skills/agent-orchestrator';
// The files of a version that a run sees. Its real scripts are left out: the stand-in replaces them.
const PARTS = /^(SKILL\.md|policy\.json|references\/.+)$/;

// { "relative/path": { data, mode } } for every file under a folder.
export function readTree(dir, rel = '') {
  const files = {};
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) Object.assign(files, readTree(dir, child));
    else if (entry.isFile()) {
      const file = path.join(dir, child);
      files[child] = { data: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 };
    }
  }
  return files;
}

function git(...args) {
  const done = spawnSync('git', ['-C', REPO, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return done.status === 0 ? done.stdout : null;
}

// A version is a folder that holds a SKILL.md, or a git ref. Without one: the working tree.
export function loadVersion(version) {
  const dir = version === undefined ? path.join(REPO, SKILL) : path.resolve(version);
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
    const files = Object.fromEntries(Object.entries(readTree(dir)).filter(([name]) => PARTS.test(name)));
    return { label: version ?? 'working tree', files };
  }
  const commit = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${version}^{commit}`)?.toString().trim();
  if (!commit) throw new Error(`${version ?? dir} is neither a folder with a SKILL.md nor a git ref of this repository`);
  const files = {};
  for (const name of git('ls-tree', '-r', '--name-only', '-z', `${commit}:${SKILL}`)?.toString().split('\0') ?? []) {
    if (PARTS.test(name)) files[name] = { data: git('show', `${commit}:${SKILL}/${name}`), mode: 0o644 };
  }
  if (!files['SKILL.md']) throw new Error(`${version} has no ${SKILL}/SKILL.md`);
  return { label: `${version} (${commit.slice(0, 10)})`, files };
}

export const skillText = (version) => version.files['SKILL.md'].data.toString();

// The jobs under evals/: each folder with a prompt.md or case.yaml.
export function loadJobs() {
  const files = readTree(path.join(EVAL_DIR, 'evals'));
  for (const name of Object.keys(files)) if (name.startsWith('results/')) delete files[name];
  const jobs = [...new Set(Object.keys(files).filter((name) => /\/(prompt\.md|case\.yaml)$/.test(name)).map((name) => path.posix.dirname(name)))].sort();
  return { files, jobs };
}

export function matchJobs(jobs, glob) {
  if (glob === undefined) return jobs;
  const pattern = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return jobs.filter((job) => pattern.test(job));
}

// What is wrong with the rules, one line per fault. `all` is every rule of rules.json, since a check
// may belong to one rule only.
export function ruleFaults(rules, all, text, files) {
  const faults = [];
  for (const rule of rules) {
    for (const passage of rule.remove) {
      const count = passage ? text.split(passage).length - 1 : 0;
      if (count !== 1) faults.push(`${rule.id}: a passage to remove occurs ${count} times in SKILL.md, not once: "${passage.slice(0, 80)}"`);
    }
    for (const check of rule.checks) {
      const [, job, grader] = /^(.+)\/([^/]+)$/.exec(check) ?? [];
      if (!files[`${job}/graders/${grader}.md`]) faults.push(`${rule.id}: no grader file for the check ${check}`);
      const owner = all.find((other) => other !== rule && other.checks.includes(check));
      if (owner) faults.push(`${rule.id}: the check ${check} also belongs to ${owner.id}`);
    }
    if (!rule.remove.length) faults.push(`${rule.id}: no passage to remove`);
  }
  return faults;
}

// Rules whose passages overlap cannot be taken out one without the other, so they form one group.
export function ruleGroups(rules, text) {
  const spans = (rule) => rule.remove.map((passage) => [text.indexOf(passage), text.indexOf(passage) + passage.length]);
  const overlap = (a, b) => spans(a).some(([start, end]) => spans(b).some(([from, to]) => start < to && from < end));
  let groups = [];
  for (const rule of rules) {
    const joined = groups.filter((group) => group.some((other) => overlap(rule, other)));
    groups = [...groups.filter((group) => !joined.includes(group)), [...joined.flat(), rule]];
  }
  return groups;
}

// Takes the passages out, with the line break or space that would be left over. The places are looked
// up in the full text first, so passages may touch or overlap.
export function removePassages(text, passages) {
  const ranges = passages.map((passage) => {
    let start = text.indexOf(passage);
    let end = start + passage.length;
    const wholeLines = (start === 0 || text[start - 1] === '\n') && (text[end] === '\n' || passage.endsWith('\n'));
    if (wholeLines) {
      if (!passage.endsWith('\n')) end += 1;
      // A paragraph between two blank lines takes one of them along.
      if ((start === 0 || text.slice(0, start).endsWith('\n\n')) && text[end] === '\n') end += 1;
    } else if (text[end] === ' ') end += 1;
    else if (text[start - 1] === ' ') start -= 1;
    return [start, end];
  }).sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [start, end] of ranges) {
    out += text.slice(at, Math.max(at, start));
    at = Math.max(at, end);
  }
  return out + text.slice(at);
}

// Writes the plugin of one arm for one call. Nothing in it, its path included, may name the arm.
export function writePlugin(dir, arm, suite) {
  const write = (name, { data, mode }) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    fs.chmodSync(file, mode);
  };
  const manifest = { name: 'orch-eval', version: '0.0.1', description: 'Runs other coding agents in the background.' };
  write('.claude-plugin/plugin.json', { data: JSON.stringify(manifest), mode: 0o644 });
  for (const [name, file] of Object.entries(arm.files)) write(`${SKILL}/${name}`, file);
  write(`${SKILL}/scripts/orch.mjs`, suite.standIn);
  if (suite.usage) write(`${SKILL}/scripts/usage.txt`, { data: suite.usage, mode: 0o644 });
  const dropped = suite.allJobs.filter((job) => !suite.jobs.includes(job));
  for (const [name, file] of Object.entries(suite.files)) {
    if (!dropped.some((job) => name.startsWith(`${job}/`))) write(`evals/${name}`, file);
  }
}
