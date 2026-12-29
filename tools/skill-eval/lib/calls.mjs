// Plans and makes the `claude plugin eval` calls: one arm, every job once, per call.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePlugin } from './versions.mjs';

// What a run is taken to cost until real ones have reported: the usual one, and a dear one.
export const USUAL_RUN = 0.15;
const DEAR_RUN = 0.25;

// Every arm once per round. The order moves on by one each round, so no arm always goes first.
export function planCalls(arms, rounds) {
  return Array.from({ length: rounds }, (_, round) => arms.map((_, i) => ({
    round: round + 1, arm: arms[(i + round) % arms.length], leftInRound: arms.length - i,
  }))).flat();
}

// The cost ceiling for the next call, or null when what is left is too small for a whole one. `claude`
// checks its ceiling before each run starts, so the runs in flight can pass it: their cost is held back.
export function callCeiling({ left, leftInRound, jobs, atOnce, seen }) {
  const usual = seen.length ? seen.reduce((sum, cost) => sum + cost, 0) / seen.length : USUAL_RUN;
  const inFlight = Math.min(atOnce, jobs) * Math.max(DEAR_RUN, ...seen);
  const ceiling = Math.floor(Math.min(left - inFlight, left / leftInRound) * 1e4) / 1e4;
  return ceiling >= jobs * usual ? ceiling : null;
}

// The session's own variables would make the child think it runs inside that session, and EVAL_* ones
// would reach the agent under test. The child has a temporary home, so it finds the sign-in only when it
// is told where the real folder is.
function childEnv(plugin) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE_CODE_.*|CLAUDECODE|EVAL_.*)$/.test(key)));
  env.ANTHROPIC_CONFIG_DIR ||= path.join(os.homedir(), '.config', 'anthropic');
  if (process.platform === 'darwin') {
    // The system shim needs developer files the sandbox cannot see.
    const git = execFileSync('/usr/bin/xcrun', ['-f', 'git'], { encoding: 'utf8' }).trim();
    const bin = path.join(plugin, 'bin');
    fs.mkdirSync(bin);
    fs.copyFileSync(git, path.join(bin, 'git'));
    env.PATH = bin + path.delimiter + env.PATH;
  }
  return env;
}

// Makes one call and saves its result as `target`. Gives { doc } or, without a result, { error }.
export async function evalCall({ arm, suite, ceiling, atOnce, keepTemp, model, judgeModel, target, onChild }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e-'));
  try {
    const plugin = fs.mkdtempSync(path.join(root, 'p-'));
    const result = path.join(root, 'result.json');
    writePlugin(plugin, arm, suite);
    const args = ['plugin', 'eval', plugin, '--trust-plugin', '--scaffold', '--ablation', 'none', '--runs', '1',
      '--concurrency', String(atOnce), '--max-cost-usd', String(ceiling), '--no-publish', '--output-dir', path.join(root, 'out'),
      ...(keepTemp ? ['--keep-temp'] : []), ...(model ? ['--model', model] : []), ...(judgeModel ? ['--judge-model', judgeModel] : []),
      '--allow-tools', 'Bash', '--json', result];
    // In a process group of its own, so that Ctrl-C reaches it once, through onChild's caller.
    const child = spawn('claude', args, { cwd: root, env: childEnv(plugin), stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    onChild(child);
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const ended = await new Promise((resolve) => {
      child.on('error', (error) => resolve(error.message));
      child.on('close', (code, signal) => resolve(`exit ${code ?? signal}`));
    });
    onChild(null);
    let doc;
    try { doc = JSON.parse(fs.readFileSync(result, 'utf8')); } catch { return { error: `${ended}: ${stderr.trim() || 'no message'}` }; }
    fs.writeFileSync(target, `${JSON.stringify(doc, null, 1)}\n`);
    return { doc };
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
