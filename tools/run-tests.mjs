// Runs test files in the order given, for tools/test.sh. `node --test` sorts the files it is given
// by name, which leaves the slowest ones to start last and run on alone.
// Usage: node run-tests.mjs --test-concurrency=N FILE...
import path from 'node:path';
import { run } from 'node:test';
import { spec as Spec } from 'node:test/reporters';

const [option, ...files] = process.argv.slice(2);
const concurrency = Number(/^--test-concurrency=(\d+)$/.exec(option)?.[1]);
if (!concurrency || !files.length) {
  console.error('usage: run-tests.mjs --test-concurrency=N FILE...');
  process.exit(2);
}
run({ files: files.map((file) => path.resolve(file)), concurrency })
  // Like `node --test`: a failing test fails the run, unless it is marked todo.
  .on('test:fail', (data) => { if (data.todo === undefined || data.todo === false) process.exitCode = 1; })
  .compose(new Spec())
  .pipe(process.stdout);
