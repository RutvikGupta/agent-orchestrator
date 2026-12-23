// Runs test files in the order given, for tools/test.sh. `node --test` sorts the files it is given
// by name, which leaves the slowest ones to start last and run on alone.
// Usage: node run-tests.mjs --test-concurrency=N FILE...
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import { spec as Spec } from 'node:test/reporters';

const [option, ...files] = process.argv.slice(2);
const concurrency = Number(/^--test-concurrency=(\d+)$/.exec(option)?.[1]);
if (!concurrency || !files.length) {
  console.error('usage: run-tests.mjs --test-concurrency=N FILE...');
  process.exit(2);
}

// The tests start the CLI thousands of times: let Node reuse its compiled modules. The cache belongs
// to this run and goes when it ends, since every fixture's copy of the fake relay adds files to it.
if (!process.env.NODE_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-cache-'));
  process.env.NODE_COMPILE_CACHE = cache;
  process.on('exit', () => fs.rmSync(cache, { recursive: true, force: true, maxRetries: 3 }));
}
// A stopped run stops its test files, and exits here so that the cache goes too.
const stop = new AbortController();
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => { stop.abort(); process.exit(code); });
}

run({ files: files.map((file) => path.resolve(file)), concurrency, signal: stop.signal })
  // Like `node --test`: a failing test fails the run, unless it is marked todo.
  .on('test:fail', (data) => { if (data.todo === undefined || data.todo === false) process.exitCode = 1; })
  .compose(new Spec())
  .pipe(process.stdout);
