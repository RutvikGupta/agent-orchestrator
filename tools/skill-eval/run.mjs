#!/usr/bin/env node
// Measures how agents behave with one version of the skill text against another. See README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { USUAL_RUN, callCeiling, evalCall, planCalls } from './lib/calls.mjs';
import { markdown, writeReport } from './lib/report.mjs';
import { EVAL_DIR, loadJobs, loadVersion, matchJobs, removePassages, ruleFaults, ruleGroups, skillText } from './lib/versions.mjs';

const USAGE = `usage: run.mjs compare --old <version> [--new <version>] --max-cost <usd> [options]
       run.mjs rules [--skill <version>] [--sets 3] [--only <id,id>] --max-cost <usd> [options]
       run.mjs report --out <folder>
A version is a folder with a SKILL.md, or a git ref. The default is the working tree.
Options: --runs <n> (per arm, 5)  --jobs <n> (runs at once, 4, at most 8)  --case <glob>
         --model <id>  --judge-model <id>  --out <folder>  --keep-temp  --dry-run`;

const OPTIONS = {
  compare: ['old', 'new'], rules: ['skill', 'sets', 'only'], report: [],
  shared: ['runs', 'max-cost', 'jobs', 'case', 'model', 'judge-model'],
};

function readArgs() {
  const [command, ...rest] = process.argv.slice(2);
  if (!Object.hasOwn(OPTIONS, command ?? '') || command === 'shared') throw new Error(USAGE);
  const names = [...OPTIONS[command], ...(command === 'report' ? [] : OPTIONS.shared), 'out'];
  const options = Object.fromEntries(names.map((name) => [name, { type: 'string' }]));
  if (command !== 'report') options['keep-temp'] = options['dry-run'] = { type: 'boolean' };
  return { command, args: parseArgs({ args: rest, options }).values };
}

function whole(args, name, fallback, most = 1000) {
  const value = Number(args[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > most) throw new Error(`--${name} must be a whole number from 1 to ${most}`);
  return value;
}

function compareArms(args) {
  if (args.old === undefined) throw new Error('compare needs --old <version>');
  return [['old', args.old], ['new', args.new]].map(([id, version]) => ({ id, removed: [], ...loadVersion(version) }));
}

// The full text, and `sets` further arms that share out the rules: each lacks its own part of them.
function ruleArms(args, suite) {
  const { rules: all } = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, 'rules.json'), 'utf8'));
  const only = args.only?.split(',').map((id) => id.trim());
  const unknown = only?.filter((id) => !all.some((rule) => rule.id === id)) ?? [];
  if (unknown.length) throw new Error(`no such rule in rules.json: ${unknown.join(', ')}`);
  const rules = all.filter((rule) => !only || only.includes(rule.id));
  if (!rules.length) throw new Error('rules.json has no rules');
  const full = loadVersion(args.skill);
  const text = skillText(full);
  const faults = ruleFaults(rules, all, text, suite.files);
  if (faults.length) throw new Error(`rules.json does not fit the skill text:\n${faults.map((fault) => `- ${fault}`).join('\n')}`);
  const groups = ruleGroups(rules, text);
  const sets = Math.min(whole(args, 'sets', 3), groups.length);
  const lacking = Array.from({ length: sets }, (_, set) => {
    const mine = groups.filter((_, i) => i % sets === set).flat();
    const cut = Buffer.from(removePassages(text, mine.flatMap((rule) => rule.remove)));
    return { id: `cut-${set + 1}`, label: full.label, removed: mine.map((rule) => rule.id),
      files: { ...full.files, 'SKILL.md': { data: cut, mode: 0o644 } } };
  });
  return { arms: [{ id: 'full', removed: [], ...full }, ...lacking], rules, together: groups.filter((group) => group.length > 1).map((group) => group.map((rule) => rule.id)) };
}

// The agent can read temporary folders but not the user's home, so the folder that says which arm is
// which has to be in the home.
function outFolder(args) {
  const out = path.resolve(args.out ?? path.join(EVAL_DIR, 'results', new Date().toISOString().replace(/[:.]/g, '-')));
  if (fs.existsSync(path.join(out, 'run.json'))) throw new Error(`${out} already holds a result; choose another --out`);
  let parent = out;
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const inside = (dir) => !path.relative(fs.realpathSync(dir), fs.realpathSync(parent)).startsWith('..');
  if (!inside(os.homedir()) || inside(os.tmpdir())) throw new Error(`--out must be in your home folder and not in a temporary one, where the agent under test could read it: ${out}`);
  fs.mkdirSync(path.join(out, 'calls'), { recursive: true });
  return out;
}

async function measure(command, args) {
  const rounds = whole(args, 'runs', 5);
  const atOnce = whole(args, 'jobs', 4, 8);
  const maxCost = Number(args['max-cost']);
  if (!args['dry-run'] && !(maxCost > 0 && Number.isFinite(maxCost))) throw new Error('--max-cost <usd> is required: the most this command may spend');
  const loaded = loadJobs();
  const { arms, rules, together } = command === 'rules' ? ruleArms(args, loaded) : { arms: compareArms(args) };
  // `rules` reports only the checks of its rules, so jobs without one would cost money for nothing.
  const useful = rules ? loaded.jobs.filter((job) => rules.some((rule) => rule.checks.some((check) => path.posix.dirname(check) === job))) : loaded.jobs;
  const jobs = matchJobs(useful, args.case);
  if (!jobs.length) throw new Error(`no jobs to run under ${path.join(EVAL_DIR, 'evals')}${args.case ? ` that match ${args.case}` : ''}`);
  const calls = planCalls(arms, rounds);
  const total = calls.length * jobs.length;
  for (const arm of arms) console.log(`${arm.id}: ${arm.label}${arm.removed.length ? `, without ${arm.removed.join(', ')}` : ''}`);
  console.log(`${rounds} rounds x ${arms.length} arms x ${jobs.length} jobs = ${total} runs, very roughly $${(total * USUAL_RUN).toFixed(2)}`);
  if (args['dry-run']) return;

  const standIn = { data: fs.readFileSync(path.join(EVAL_DIR, 'stand-in', 'orch.mjs')), mode: 0o755 };
  // Ship only the help text. Never import or execute the installed CLI.
  const source = fs.readFileSync(path.resolve(EVAL_DIR, '../../skills/agent-orchestrator/scripts/orch.mjs'), 'utf8');
  const usage = /const USAGE = `([\s\S]*?)`;/u.exec(source)?.[1].replaceAll('\\`', '`').replace('${STATE_ROOT}', '.git/office');
  const suite = { usage, files: loaded.files, allJobs: loaded.jobs, jobs, standIn };
  const out = outFolder(args);
  const meta = {
    command, runs: rounds, maxCostUsd: maxCost, jobs, model: args.model ?? null, judgeModel: args['judge-model'] ?? null,
    arms: arms.map(({ id, label, removed }) => ({ id, label, removed })),
    ...(rules ? { together, rules: rules.map(({ id, summary, remove, checks, enforced }) => ({ id, summary, checks, enforced, words: remove.join(' ').split(/\s+/).filter(Boolean).length })) } : {}),
  };
  const save = () => fs.writeFileSync(path.join(out, 'run.json'), `${JSON.stringify(meta, null, 1)}\n`);
  save();

  let child = null;
  const stop = () => { meta.stopped = 'It was interrupted.'; child?.kill('SIGINT'); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
  const seen = [];
  let left = maxCost;
  for (const { round, arm, leftInRound } of calls) {
    if (meta.stopped) break;
    const ceiling = callCeiling({ left, leftInRound, jobs: jobs.length, atOnce, seen });
    if (ceiling === null) { meta.stopped = `The $${left.toFixed(2)} left of --max-cost is too small for another call.`; break; }
    const target = path.join(out, 'calls', `${String(round).padStart(3, '0')}-${arm.id}.json`);
    const { doc, error } = await evalCall({ arm, suite, ceiling, atOnce, keepTemp: args['keep-temp'], model: args.model, judgeModel: args['judge-model'], target, onChild: (started) => { child = started; } });
    if (error) { meta.stopped ??= `claude plugin eval gave no result (${error})`; break; }
    left -= doc.costUsd || 0;
    for (const item of doc.cases || []) for (const run of item.arms?.with || []) if (run.costUsd) seen.push(run.costUsd + (run.judgeCostUsd || 0));
    console.log(`round ${round} ${arm.id}: $${(doc.costUsd || 0).toFixed(2)}, $${left.toFixed(2)} left`);
    if (doc.partialReason === 'auth_failed') {
      meta.stopped = 'Claude is not signed in for eval runs. Start `claude`, sign in with /login, and run this again. If your sign-in is not in ~/.config/anthropic, set ANTHROPIC_CONFIG_DIR to its folder.';
    }
  }
  save();
  return out;
}

try {
  const { command, args } = readArgs();
  if (command === 'report' && !args.out) throw new Error('report needs --out <folder>');
  const out = command === 'report' ? path.resolve(args.out) : await measure(command, args);
  if (out) {
    const report = writeReport(out);
    console.log(`\n${markdown(report)}\nSaved in ${out}`);
    if (report.partial || report.empty) process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
