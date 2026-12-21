// The Claude relay hides the web server's tools that the policy does not list, from the names earlier
// runs saw in the init event.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './helpers.mjs';

const RELAY = fileURLToPath(new URL('../../claude-delegate/scripts/relay.mjs', import.meta.url));
const tool = (name, server = 'pages') => `mcp__${server}__${name}`;

function relayFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-mcp-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  for (const dir of [repo, bin, path.join(root, 'tmp')]) fs.mkdirSync(dir);
  // Like Claude Code, the init event leaves out the disallowed tools.
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.347'); process.exit(0); }
require('node:fs').writeFileSync(process.env.MOCK_OUT, JSON.stringify(args));
const at = args.indexOf('--disallowedTools');
const hidden = at < 0 ? [] : args[at + 1].split(',');
const tools = JSON.parse(process.env.MOCK_TOOLS).filter((name) => !hidden.includes(name));
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', tools }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1' }));
`, { mode: 0o755 });
  const remote = { type: 'http', url: 'https://example.org/synthetic-key/mcp' };
  writeJson(path.join(root, '.claude.json'), { mcpServers: { pages: remote } });
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Run check\n');
  const state = path.join(root, 'state');
  let count = 0;
  return {
    root,
    file: path.join(state, 'claude-mcp-tools-pages.json'),
    run({ tools = [], allowed = ['search'], flags = ['--no-sandbox'], env = {} } = {}) {
      const out = path.join(root, `out-${++count}`);
      const result = spawnSync(process.execPath, [RELAY, '--cd', repo, '--brief', brief, '--out-dir', out, ...flags], {
        encoding: 'utf8',
        env: {
          PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: root, CLAUDE_CONFIG_DIR: root,
          TMPDIR: path.join(root, 'tmp'), AGENT_ORCH_HOME: state,
          AGENT_ORCH_FIRECRAWL: JSON.stringify({ server: 'pages', tools: allowed }),
          MOCK_OUT: `${out}.json`, MOCK_TOOLS: JSON.stringify(tools), ...env,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const args = readJson(`${out}.json`);
      const at = args.indexOf('--disallowedTools');
      return { args, hidden: at < 0 ? null : args[at + 1].split(',') };
    },
  };
}

test('unlisted tools are hidden from the second run on, and the list grows without flipping', (t) => {
  const f = relayFixture(t);
  const tools = ['Bash', tool('search'), tool('map'), tool('crawl'), tool('other', 'elsewhere')];
  assert.equal(f.run({ tools }).hidden, null);
  assert.deepEqual(readJson(f.file), [tool('map'), tool('crawl')]);
  assert.deepEqual(f.run({ tools }).hidden, [tool('map'), tool('crawl')]);
  // The run above listed neither tool, and this one reports a new tool while resuming.
  const resumed = f.run({ tools: [...tools, tool('new')], flags: ['--no-sandbox', '--session', 's1'] });
  assert.deepEqual(resumed.hidden, [tool('map'), tool('crawl')]);
  assert.ok(resumed.args.includes('--resume'));
  assert.deepEqual(f.run({ tools }).hidden, [tool('map'), tool('crawl'), tool('new')]);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), [path.basename(f.file)]);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /synthetic-key|https?:|\//);
});

test('a tool the policy allows is never hidden, even when the file lists it', (t) => {
  const f = relayFixture(t);
  writeJson(f.file, [tool('search'), tool('map')]);
  assert.deepEqual(f.run().hidden, [tool('map')]);
  const both = f.run({ allowed: ['search', 'map'] });
  assert.equal(both.hidden, null);
  assert.match(both.args[both.args.indexOf('--allowedTools') + 1], /mcp__pages__search,mcp__pages__map/);
});

test('a bad file hides nothing it should not and never fails a launch', (t) => {
  const f = relayFixture(t);
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  for (const content of ['{', '', 'null', '{"tools":["mcp__pages__map"]}', '"mcp__pages__map"']) {
    fs.writeFileSync(f.file, content);
    assert.equal(f.run().hidden, null, content);
  }
  writeJson(f.file, ['Bash', 'mcp__*', 'mcp__pages__*', 'mcp__pages__a,Bash', tool('map', 'elsewhere'), 7, null, tool('map'), tool('map')]);
  assert.deepEqual(f.run().hidden, [tool('map')]);
  writeJson(f.file, Array.from({ length: 500 }, (_, i) => tool(`t${i}`)));
  assert.equal(f.run().hidden.length, 100);
  // Neither readable nor writable: a folder in the file's place.
  fs.rmSync(f.file);
  fs.mkdirSync(f.file);
  assert.equal(f.run({ tools: [tool('map')] }).hidden, null);
});

test('runs without MCP keep mcp__* and leave the file alone; without the orchestrator it has its own folder', (t) => {
  const f = relayFixture(t);
  writeJson(f.file, [tool('map')]);
  for (const flags of [['--read-only'], ['--confine']]) {
    const { args, hidden } = f.run({ tools: [tool('crawl')], flags });
    assert.deepEqual(hidden, ['mcp__*']);
    assert.equal(args[args.indexOf('--disallowedTools') - 1], '--strict-mcp-config');
    assert.ok(!args.includes('--mcp-config'));
  }
  assert.deepEqual(readJson(f.file), [tool('map')]);
  f.run({ tools: [tool('crawl')], env: { AGENT_ORCH_HOME: '' } });
  assert.deepEqual(readJson(path.join(f.root, '.local/state/claude-delegate/claude-mcp-tools-pages.json')), [tool('crawl')]);
});
