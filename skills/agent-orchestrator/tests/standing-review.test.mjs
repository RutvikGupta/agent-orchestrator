import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson } from './helpers.mjs';

const block = (unresolved = []) => `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed: [], checks: [], decisions: [], unresolved })}\n\`\`\`\n`;
// The standing reviewer's answer on one diff: its heading, its findings, its verdict, its block.
const answer = (task, word, unresolved = []) => `# Review of ${task}\n\nRead ${task}'s diff.\n\nVERDICT: ${word}\n\n${block(unresolved)}`;
// The first fake-relay comment of a turn's brief controls the turn: the --focus of its first diff.
const controls = (config) => `<!-- fake-relay ${JSON.stringify(config)} -->`;
const argvOf = (task) => readJson(path.join(task.outDir, 'invocation.json')).argv;
const sessionOf = (task) => (argvOf(task).includes('--session') ? argvOf(task)[argvOf(task).indexOf('--session') + 1] : null);
const roundsOf = (run, id) => {
  const file = path.join(run.dir, 'tasks', id, 'reviews.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

// Finished Claude tasks, each in its own worktree with one new committed file to review.
async function authored(f, run, ids) {
  for (const id of ids) {
    const wt = (await f.json(['worktree', run.id, id, '--no-prep'])).path;
    await f.start(run, id, { config: { finalMessage: `Wrote ${id}.\n\n${block()}` } });
    await f.finished(run, id);
    fs.writeFileSync(path.join(wt, `${id}.txt`), `${id} content\n`);
    await f.git(['-C', wt, 'add', '-A']);
    await f.git(['-C', wt, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', `Add ${id}`]);
  }
}
const standing = (f, run, id, config) => f.json(['review', run.id, id, '--standing', '--focus', controls(config)]);

test("two tasks' --standing reviews use one reviewer session, and each records its own verdict", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one', 'two']);
  const finding = 'two.txt:1 (medium): wrong content; fix: write the right content.';

  const first = await standing(f, run, 'one', { hold: true, finalMessage: answer('one', 'clean') });
  assert.deepEqual([first.review, first.agent, first.tier, first.mode, first.queued], ['review-one', 'codex', 'strong', 'standing', 0]);
  assert.ok(argvOf(first.started).includes('--read-only'));
  assert.equal(sessionOf(first.started), null, 'the first call starts the session');
  await f.ready(first.started);

  const second = await standing(f, run, 'two', { finalMessage: answer('two', 'changes', [finding]) });
  assert.deepEqual([second.review, second.queued, second.started], ['review-two', 1, null]);
  f.release(first.started);

  await f.finished(run, 'review-two');
  const reviewer = readJson(f.taskFile(run, first.reviewer));
  assert.equal(reviewer.attempt, 2, 'one reviewer task ran both turns');
  assert.equal(sessionOf(reviewer), 'fixture-codex', 'the second turn resumed the first one\'s session');
  await f.json(['status', run.id]);
  assert.deepEqual(roundsOf(run, 'one').map((r) => [r.verdict, r.reviewer]), [['clean', 'review-one']]);
  assert.deepEqual(roundsOf(run, 'two').map((r) => [r.verdict, r.reviewer, r.note]), [['changes', 'review-two', `1 finding: ${finding}`]]);
});
