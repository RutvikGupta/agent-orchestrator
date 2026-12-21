// The recipe field `brief`: the user's standing note for every agent task in a repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, writeJson } from './helpers.mjs';

const HEADING = "## The user's note for this repository";
const briefOf = (task) => fs.readFileSync(path.join(task.outDir, 'orch-brief.md'), 'utf8');
const count = (text, part) => text.split(part).length - 1;

async function withRecipe(t, brief, match) {
  const f = await fixture(t);
  f.env.AGENT_ORCH_RECIPES_DIR = path.join(f.root, 'recipes');
  f.recipe = (value) => writeJson(path.join(f.root, 'recipes', 'repo.json'), { match: match ?? f.repo, brief: value });
  f.recipe(brief);
  return f;
}

test('a string reaches agents with a shell in any folder of the repository, once per attempt', async (t) => {
  for (const match of [undefined, 'repo']) {
    const f = await withRecipe(t, '  Use the small fixtures.  ', match);
    const run = await f.newRun('brief-folders');
    const hand = path.join(f.root, 'made-by-hand');
    await f.git(['worktree', 'add', '-q', '-b', 'by-hand', hand]);
    const made = await f.json(['worktree', run.id, 'made']);
    const other = path.join(f.root, 'other');
    await f.git(['init', '-q', other]);
    const folders = { main: [], hand: ['--cd', hand], made: ['--cd', made.path ?? made.worktree?.path] };
    for (const [id, flags] of Object.entries(folders)) {
      const task = await f.start(run, id, { flags });
      const brief = briefOf(task);
      assert.ok(brief.includes(`${HEADING}\n\nUse the small fixtures.\n`), id);
      assert.ok(brief.indexOf(HEADING) < brief.indexOf('## Messages from your orchestrator'), id);
      assert.deepEqual(task.warnings, [], id);
      await f.finished(run, id);
    }
    assert.ok(!briefOf(await f.start(run, 'elsewhere', { flags: ['--cd', other] })).includes(HEADING));
    await f.finished(run, 'elsewhere');
    const again = await f.start(run, 'main', { flags: ['--', '--session', 'fixture-claude'] });
    assert.equal(again.attempt, 2);
    assert.equal(count(briefOf(again), HEADING), 1);
    await f.finished(run, 'main');
  }
});

test('an object picks the agent\'s own text, else default, else nothing', async (t) => {
  const f = await withRecipe(t, { claude: 'For Claude.', gemini: '', default: 'For the rest.' });
  const run = await f.newRun('brief-agents');
  const expected = { claude: 'For Claude.', codex: 'For the rest.', gemini: null };
  for (const [agent, text] of Object.entries(expected)) {
    const brief = briefOf(await f.start(run, agent, { agent }));
    if (text) assert.ok(brief.includes(`${HEADING}\n\n${text}\n`), agent);
    else assert.ok(!brief.includes(HEADING), agent);
    await f.finished(run, agent);
  }
  f.recipe({ codex: 'For Codex.' });
  assert.ok(!briefOf(await f.start(run, 'no-default')).includes(HEADING));
  await f.finished(run, 'no-default');
});

test('untrusted tasks, agents without a shell and command tasks do not get it', async (t) => {
  const f = await withRecipe(t, 'Use the small fixtures.');
  const run = await f.newRun('brief-excluded');
  const cases = {
    untrusted: { agent: 'codex', flags: ['--untrusted'] },
    'no-shell': { agent: 'claude', flags: ['--read-only'] },
  };
  for (const [id, options] of Object.entries(cases)) {
    assert.ok(!briefOf(await f.start(run, id, options)).includes(HEADING), id);
    await f.finished(run, id);
  }
  const shell = await f.start(run, 'codex-read-only', { agent: 'codex', flags: ['--read-only'] });
  assert.ok(briefOf(shell).includes(HEADING));
  await f.finished(run, 'codex-read-only');
  const command = await f.json(['start', run.id, 'command', '--agent', 'command', '--why', 'Runs a fixed command', '--', process.execPath, '-e', '0']);
  await f.finished(run, 'command');
  assert.ok(!fs.existsSync(path.join(command.outDir, 'orch-brief.md')));
});

test('long text is cut at 2,000 characters and a wrong type is ignored, each with a warning', async (t) => {
  const f = await withRecipe(t, `${'é'.repeat(1999)}😀TAIL`);
  const run = await f.newRun('brief-limits');
  const long = await f.start(run, 'long');
  assert.ok(briefOf(long).includes(`${HEADING}\n\n${'é'.repeat(1999)}😀\n`));
  assert.ok(!briefOf(long).includes('TAIL'));
  assert.match(long.warnings.join('\n'), /"brief" in .*repo\.json has 2004 characters; only the first 2000/);
  await f.finished(run, 'long');
  for (const [id, value] of Object.entries({ number: 7, list: ['text'], inner: { claude: 7, default: 'text' } })) {
    f.recipe(value);
    const task = await f.start(run, id);
    assert.ok(!briefOf(task).includes(HEADING), id);
    assert.match(task.warnings.join('\n'), /ignoring invalid "brief" in .*repo\.json/, id);
    await f.finished(run, id);
  }
});

test('a plan task gets it once, also in a follow-up attempt', async (t) => {
  const f = await withRecipe(t, 'Use the small fixtures.');
  const run = await f.newRun('brief-plan');
  const planFile = path.join(f.root, 'plan.json');
  writeJson(planFile, { goal: 'Check the note', tasks: [{
    id: 'planned', goal: 'Do it', type: 'implement', owns: ['a.txt'], agent: 'codex', tier: 'standard',
    why: 'Plan fixture', brief: 'briefs/planned.md', files: 1,
  }] });
  await f.command(['plan', run.id, planFile]);
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  const source = path.join(run.dir, 'briefs', 'planned.md');
  fs.writeFileSync(source, 'Do it.\n<!-- fake-relay {"finalMessage":"Done."} -->\n');
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'planned');
  const task = () => JSON.parse(fs.readFileSync(f.taskFile(run, 'planned'), 'utf8'));
  assert.equal(count(briefOf(task()), HEADING), 1);
  await f.command(['start', run.id, 'planned', '--agent', 'codex', '--tier', 'standard', '--why', 'Follow-up', '--brief', source, '--', '--session', 'fixture-codex']);
  await f.finished(run, 'planned');
  assert.equal(task().attempt, 2);
  assert.equal(count(briefOf(task()), HEADING), 1);
});

test('a sandboxed author\'s note never reaches its reviewer, and its rework gets it once', async (t) => {
  const f = await withRecipe(t, { codex: '## Gates\n\nOnly for Codex.' });
  const run = await f.newRun('brief-review');
  const author = await f.start(run, 'work', { agent: 'codex', flags: ['--sandbox'] });
  assert.equal(count(briefOf(author), 'Only for Codex.'), 1);
  await f.finished(run, 'work');
  fs.writeFileSync(path.join(f.repo, 'parse.mjs'), 'export const parse = (s) => s.split(",");\n');
  const block = `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved: ['parse("") is wrong'] })}\n\`\`\``;
  const focus = `<!-- fake-relay ${JSON.stringify({ finalMessage: `parse("") is wrong.\n\nVERDICT: changes\n\n${block}` })} -->`;
  const review = (await f.json(['review', run.id, 'work', '--agent', 'claude', '--focus', focus])).started;
  assert.match(briefOf(review), /Fixture task work\./);
  assert.doesNotMatch(briefOf(review), /Only for Codex\.|Simplicity first/);
  await f.finished(run, 'review-work');
  const rework = (await f.json(['rework', run.id, 'work'])).started;
  assert.equal(rework.attempt, 2);
  assert.equal(count(briefOf(rework), 'Only for Codex.'), 1);
  assert.equal(count(briefOf(rework), HEADING), 1);
  await f.finished(run, 'work');
});
