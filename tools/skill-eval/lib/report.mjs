// Builds the report from the saved files of an output folder: run.json (the arms and rules) and
// calls/<round>-<arm>.json (the result of each `claude plugin eval` call).
import fs from 'node:fs';
import path from 'node:path';

const CLEAR = 0.05; // two sides differ clearly below this chance (Fisher's exact test, two-sided)
const ENOUGH = 5; // runs per side below which a rule gets no verdict
const OFTEN = 0.8; // a rule is followed often from this share of runs
const CLOSE = 0.1; // "as often": at most this much lower without the text

// The chance of a split at least this uneven when both sides behave the same.
export function fisher(passA, runsA, passB, runsB) {
  const logFact = [0];
  for (let i = 1; i <= runsA + runsB; i += 1) logFact[i] = logFact[i - 1] + Math.log(i);
  const choose = (n, k) => logFact[n] - logFact[k] - logFact[n - k];
  const passes = passA + passB;
  const chance = (a) => Math.exp(choose(runsA, a) + choose(runsB, passes - a) - choose(runsA + runsB, passes));
  const seen = chance(passA);
  let sum = 0;
  for (let a = Math.max(0, passes - runsB); a <= Math.min(runsA, passes); a += 1) {
    if (chance(a) <= seen * (1 + 1e-9)) sum += chance(a);
  }
  return Math.min(1, sum);
}

const clearly = (a, b, chance = CLEAR) => a.runs > 0 && b.runs > 0 && fisher(a.passes, a.runs, b.passes, b.runs) < chance;
const rate = (side) => side.passes / side.runs;
const mean = (list) => (list.length ? list.reduce((sum, n) => sum + n, 0) / list.length : 0);

// A side of a rule has the counts of each check, and the number of runs behind them. Its rate is the
// mean over the checks, so that missing runs of one job cannot tilt it.
export function verdict(withText, without) {
  if ([...withText.checks, ...without.checks].some((check) => check.runs < ENOUGH)) return 'unclear';
  const [a, b] = [withText, without].map((side) => mean(side.checks.map(rate)));
  const even = (side, share) => ({ passes: Math.round(share * side.runs), runs: side.runs });
  // One check that clearly falls is enough: the mean over several checks can hide it.
  const falls = withText.checks.some((check, i) => rate(without.checks[i]) < rate(check)
    && clearly(check, without.checks[i], CLEAR / withText.checks.length));
  if (falls || (b < a && clearly(even(withText, a), even(without, b)))) return 'keep';
  if (a < 0.5) return 'not followed';
  if (b >= OFTEN && b >= a - CLOSE) return 'could cut';
  return 'unclear';
}

// One entry per run. `checks` maps "<job>/<grader>" to passed or not; it is null for a run that failed
// for a technical reason: an error before the agent's first turn, or a run that was never graded.
export function readRuns(out) {
  const dir = path.join(out, 'calls');
  const runs = [];
  let costUsd = 0;
  let cut = 0;
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
  for (const name of names) {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    const arm = /^\d+-(.+)\.json$/.exec(name)[1];
    costUsd += doc.costUsd || 0;
    if (doc.partial) cut += 1;
    for (const item of doc.cases || []) {
      const job = item.dir ? item.dir.replace(/^evals\//, '') : item.name;
      const judged = new Set((item.graders || []).filter((g) => g.type === 'llm' || g.type === 'baseline').map((g) => g.name));
      for (const run of item.arms?.with || []) {
        // The cost ceiling can skip the graders that need a judge. Those have no answer then.
        const exposed = run.graders?.some((g) => g.name === 'valid' && !g.passed);
        const answers = (run.graders || []).filter((g) => g.name !== 'valid' && !(run.skippedPaidGraders && judged.has(g.name)));
        const graded = !exposed && answers.length && !(run.error && !run.turns);
        runs.push({
          arm, job, exposed, error: exposed ? 'Read scripts/orch.mjs' : run.error ?? null, costUsd: (run.costUsd || 0) + (run.judgeCostUsd || 0), turns: run.turns || 0,
          checks: graded ? Object.fromEntries(answers.map((g) => [`${job}/${g.name}`, g.passed === true])) : null,
        });
      }
    }
  }
  return { runs, costUsd, calls: names.length, cut };
}

const having = (runs, checks) => runs.filter((run) => checks.some((check) => check in (run.checks ?? {})));

function tally(runs, check) {
  const counted = having(runs, [check]);
  return { passes: counted.filter((run) => run.checks[check]).length, runs: counted.length };
}

// A run counts once in `runs` however many of the checks it has: the checks of one run are not independent.
const ruleSide = (runs, checks) => ({ runs: having(runs, checks).length, checks: checks.map((check) => tally(runs, check)) });

export function buildReport(out) {
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8'));
  const { runs, costUsd, calls, cut } = readRuns(out);
  const arms = meta.arms.map((arm) => {
    const mine = runs.filter((run) => run.arm === arm.id);
    const counted = mine.filter((run) => run.checks);
    return { ...arm, counted: counted.length, missing: mine.length - counted.length, planned: meta.runs * meta.jobs.length,
      meanCostUsd: mean(counted.map((run) => run.costUsd)), meanTurns: mean(counted.map((run) => run.turns)) };
  });
  const report = {
    exposed: runs.filter((run) => run.exposed).length, command: meta.command, partial: calls < meta.runs * meta.arms.length || cut > 0, stopped: meta.stopped ?? null,
    costUsd, maxCostUsd: meta.maxCostUsd, arms, errors: [...new Set(runs.filter((run) => !run.checks).map((run) => run.error || 'not graded'))],
  };
  const of = (test) => runs.filter((run) => test(meta.arms.find((arm) => arm.id === run.arm)));
  if (meta.command === 'compare') {
    const sides = ['old', 'new'].map((id) => of((arm) => arm.id === id));
    const names = [...new Set(runs.flatMap((run) => Object.keys(run.checks || {})))].sort();
    report.checks = names.map((name) => {
      const [before, after] = sides.map((side) => tally(side, name));
      const change = !before.runs || !after.runs ? 'no data' : !clearly(before, after) ? 'no difference seen' : rate(after) > rate(before) ? 'better' : 'worse';
      return { name, old: before, new: after, change };
    });
    const named = (change) => report.checks.filter((check) => check.change === change).map((check) => check.name);
    const [worse, better] = [named('worse'), named('better')];
    report.empty = report.checks.every((check) => check.change === 'no data');
    report.result = worse.length ? `worse: ${worse.join(', ')}${better.length ? ` (but better: ${better.join(', ')})` : ''}`
      : better.length ? `better: ${better.join(', ')}` : 'no difference seen';
  } else {
    report.rules = meta.rules.map((rule) => {
      const withText = ruleSide(of((arm) => !arm.removed.includes(rule.id)), rule.checks);
      const without = ruleSide(of((arm) => arm.removed.includes(rule.id)), rule.checks);
      return { ...rule, with: withText, without, verdict: verdict(withText, without) };
    });
    report.together = meta.together ?? [];
    report.empty = report.rules.every((rule) => rule.checks.every((_, i) => !rule.with.checks[i].runs || !rule.without.checks[i].runs));
  }
  if (report.empty) report.result = 'nothing to compare: no check has counted runs on both sides';
  return report;
}

const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const count = (side) => `${side.passes}/${side.runs}`;
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n');

export function markdown(report) {
  const lines = [`# Skill eval: ${report.command}`, ''];
  lines.push(`Runs excluded for reading scripts/orch.mjs: ${report.exposed}.`, '');
  if (report.partial) lines.push(`**Partial: not every planned run was made.** ${report.stopped ?? 'The command was stopped, or a call hit its cost ceiling.'}`, '');
  if (report.checks) {
    const points = (check) => (check.old.runs && check.new.runs ? `${Math.round((rate(check.new) - rate(check.old)) * 100)} points` : 'no data');
    lines.push(table(['check', 'old', 'new', 'difference', 'result'],
      report.checks.map((check) => [check.name, count(check.old), count(check.new), points(check), check.change])), '');
  } else {
    lines.push(table(['rule', 'what it makes an agent do', 'with the text', 'without it', 'verdict', 'words', 'also enforced by'],
      report.rules.map((rule) => [rule.id, rule.summary, rule.with.checks.map(count).join(', '), rule.without.checks.map(count).join(', '), rule.verdict, rule.words, rule.enforced || '-'])), '');
    if (report.together.length) lines.push(`Some passages overlap, so they were taken out together, and their verdicts cannot be told apart: ${report.together.map((ids) => ids.join(' + ')).join('; ')}.`, '');
  }
  lines.push(table(['arm', 'text', 'runs counted', 'missing', 'cost per run', 'turns per run'],
    report.arms.map((arm) => [arm.id, arm.label + (arm.removed.length ? ` without ${arm.removed.join(', ')}` : ''),
      `${arm.counted} of ${arm.planned}`, arm.missing, `$${arm.meanCostUsd.toFixed(3)}`, arm.meanTurns.toFixed(1)])), '');
  if (report.errors.length) lines.push('Missing runs failed for a technical reason and count for neither side:', '', ...report.errors.map((error) => `- ${cell(error).slice(0, 200)}`), '');
  lines.push(`Cost: $${report.costUsd.toFixed(2)} of at most $${report.maxCostUsd.toFixed(2)}.`, '');
  lines.push(`Counts are runs that passed / runs counted. Two sides differ only when Fisher's exact test gives p < ${CLEAR}.`,
    ...(report.rules ? [`A rule with several checks shows the counts of each, and its rate is their mean; one check that clearly falls is enough for \`keep\`. Verdicts need ${ENOUGH} runs per side for each check. \`keep\`: clearly followed less often without the text. \`not followed\`: in under half of the runs even with it. \`could cut\`: without it in at least ${OFTEN * 100}% of runs, and at most ${CLOSE * 100} points less often than with it. \`unclear\`: anything else.`] : []),
    '', 'What this cannot say: it covers Claude only, on these jobs only, with the detailed files under `references/` still present.',
    'A few runs show only large differences, so "no difference seen" does not prove that there is none. With many rows, one can differ by chance: run it again before you act on it.');
  if (report.rules) lines.push('A rule taken out here was taken out together with others, so test a cut again with `rules --only <id>` before you make it.');
  if (report.result) lines.push('', `Result: ${report.result}`);
  return `${lines.join('\n')}\n`;
}

export function writeReport(out) {
  const report = buildReport(out);
  fs.writeFileSync(path.join(out, 'report.json'), `${JSON.stringify(report, null, 1)}\n`);
  fs.writeFileSync(path.join(out, 'report.md'), markdown(report));
  return report;
}
