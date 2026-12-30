import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, sessionHost } from './helpers.mjs';
import { HEADS_UP_MAX_CHARS, ownerRepoFromUrl, samePlace } from '../scripts/lib/commands/heads-up.mjs';

const storePath = (f) => path.join(f.state, 'heads-up.jsonl');
const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('record and list: other session shown with guidance and 24h other places, own session and own tasks hidden, terminal sees all', async (t) => {
  const f = await fixture(t);
  const claude = sessionHost(t, f, 'claude', { CLAUDE_CODE_SESSION_ID: 'aaaa1111-2222-3333-4444-555566667777' });
  const codex = sessionHost(t, f, 'codex', { CODEX_THREAD_ID: 'bbbb9999-8888-7777-6666-555544443333' });

  // Empty store prints the exact quiet message.
  const empty = await claude.run(['heads-up', 'web-1/review-bot']);
  assert.equal(empty.stdout, 'no other session recorded a change there\n');

  // Claude records on web-1/review-bot and on another place.
  await claude.run(['heads-up', 'web-1/review-bot', 'deployed webhook handler v2']);
  await claude.run(['heads-up', 'db-primary', 'added index on jobs']);

  // Claude's own session does not see its own lines.
  const selfList = await claude.run(['heads-up', 'web-1/review-bot']);
  assert.equal(selfList.stdout, 'no other session recorded a change there\n');

  // A delegated task launched by Claude belongs to Claude's session: it neither sees Claude's lines
  // nor does Claude see its lines, while Codex sees both.
  const run = JSON.parse((await claude.run(['new', '--repo', f.repo, '--name', 'hu', '--goal', 'heads-up', '--json'])).stdout);
  const taskEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'worker-1' };
  const fromTask = await f.command(['heads-up', 'web-1/review-bot', 'restarted worker unit'], { env: taskEnv });
  assert.equal(fromTask.stdout, 'recorded your change to web-1/review-bot: restarted worker unit\nno other session recorded a change there\n');

  // Claude still sees nothing for web-1/review-bot (its own task's line is own).
  const claudeAfterTask = await claude.run(['heads-up', 'web-1/review-bot']);
  assert.equal(claudeAfterTask.stdout, 'no other session recorded a change there\n');

  // Codex sees both Claude's line and Claude's task's line (newest first), with first 8 chars of
  // session id, guidance line, and db-primary as another place changed in the last 24h.
  const codexView = await codex.run(['heads-up', 'web-1/review-bot']);
  assert.match(codexView.stdout, /other sessions changed web-1\/review-bot in the last 7 days:/);
  assert.match(codexView.stdout, /claude session aaaa1111 \(worker-1\): restarted worker unit/);
  assert.match(codexView.stdout, /claude session aaaa1111: deployed webhook handler v2/);
  assert.ok(
    codexView.stdout.indexOf('restarted worker unit') < codexView.stdout.indexOf('deployed webhook handler v2'),
    'newest first',
  );
  assert.doesNotMatch(codexView.stdout, /2222-3333/, 'only first 8 chars of session id are shown');
  assert.match(codexView.stdout, /compare the live files or fetch.*keep their change.*tell the user if the two clash/);
  assert.match(codexView.stdout, /other places changed in the last 24h: db-primary \(\d+[mhd] ago\)/);

  // --json output includes matches and otherPlaces.
  const codexJson = JSON.parse((await codex.run(['heads-up', 'web-1/review-bot', '--json'])).stdout);
  assert.equal(codexJson.place, 'web-1/review-bot');
  assert.equal(codexJson.matches.length, 2);
  assert.equal(codexJson.otherPlaces.length, 1);
  assert.equal(codexJson.otherPlaces[0].place, 'db-primary');

  // Codex records its own change; Claude's task now sees Codex's change, not Claude's.
  await codex.run(['heads-up', 'web-1/review-bot', 'updated nginx timeout']);
  const taskView = await f.json(['heads-up', 'web-1/review-bot'], { env: taskEnv });
  assert.deepEqual(taskView.matches.map((m) => m.text), ['updated nginx timeout']);

  // A plain terminal (no session id) sees everything.
  const terminal = await f.json(['heads-up', 'web-1/review-bot']);
  assert.equal(terminal.matches.length, 3);
});

test('place matching: word-part prefix rules, web-10 does not match web-1, and caps at 5 hits / 5 other places', async (t) => {
  assert.equal(samePlace('web-1', 'Web 1/review-bot'), true);
  assert.equal(samePlace('Web 1/review-bot', 'web-1/review-bot'), true);
  assert.equal(samePlace('web-1/review-bot', 'web-1'), true);
  assert.equal(samePlace('web-10', 'web-1'), false);
  assert.equal(samePlace('web-1', 'web-10/review-bot'), false);

  const f = await fixture(t);
  const now = Date.now();
  const by = { agent: 'claude', sessionId: 'cccc1111-0000' };
  const rows = [
    // 6 matching entries across spellings of web-1
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `m${i}`,
      time: new Date(now - (6 - i) * 60_000).toISOString(),
      place: i % 2 === 0 ? 'Web 1/review-bot' : 'web-1',
      by,
      text: `change ${i}`,
    })),
    // Non-matching web-10
    { id: 'w10', time: new Date(now - 30_000).toISOString(), place: 'web-10', by, text: 'other server' },
    // 6 other places in last 24h + 1 older than 24h (within 7d)
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `o${i}`,
      time: new Date(now - (i + 2) * 60_000).toISOString(),
      place: `svc-${i}`,
      by,
      text: `svc change ${i}`,
    })),
    { id: 'old-other', time: new Date(now - 36 * 3600_000).toISOString(), place: 'svc-old', by, text: 'older than 24h' },
  ];
  fs.writeFileSync(storePath(f), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));

  const res = await f.json(['heads-up', 'web-1/review-bot']);
  assert.deepEqual(res.matches.map((m) => m.id), ['m5', 'm4', 'm3', 'm2', 'm1'], 'at most 5 matches, newest first, web-10 excluded');
  assert.equal(res.otherPlaces.length, 5, 'at most 5 other places in last 24h');
  assert.ok(res.otherPlaces.some((p) => p.place === 'web-10'), 'web-10 appears under other places, not matches');
  assert.ok(!res.otherPlaces.some((p) => p.place === 'svc-old'), 'places older than 24h are omitted from other places');

  // Two spellings of one place take one slot, under the newest name.
  const names = ['web-01', 'Web 01/review-bot', 'db-2', 'db-2/replica', 'proxy', 'web1', 'cache'];
  fs.writeFileSync(storePath(f), names.map((place, i) => `${JSON.stringify({ id: `d${i}`, time: new Date(now - (i + 1) * 60_000).toISOString(), place, by, text: 'x' })}\n`).join(''));
  assert.deepEqual((await f.json(['heads-up', 'mail-1'])).otherPlaces.map((p) => p.place), ['web-01', 'db-2', 'proxy', 'web1', 'cache']);
});

test('git folder resolves to owner/repo without ever storing or printing a URL or token, or repo basename without origin', async (t) => {
  assert.equal(ownerRepoFromUrl('https://x-access-token:ghp_secret123@github.com/example-org/example-repo.git'), 'example-org/example-repo');
  assert.equal(ownerRepoFromUrl('git@github.com:example-org/example-repo.git'), 'example-org/example-repo');
  assert.equal(ownerRepoFromUrl('ssh://git@git.example.com:2222/team/service.git'), 'team/service');
  assert.equal(ownerRepoFromUrl('git@git.example.com:/team/service.git'), 'team/service');
  assert.equal(ownerRepoFromUrl('/tmp/local/bare.git'), null);

  const f = await fixture(t);
  // Repo without origin -> folder basename ("repo").
  const noOrigin = await f.json(['heads-up', '.', 'pushed release tag']);
  assert.equal(noOrigin.place, path.basename(f.repo));
  assert.equal(noOrigin.recorded.place, path.basename(f.repo));

  // Add origin with an embedded secret token; resolve from both `.` and a nested subfolder.
  const secret = 'ghp_superSecretTokenValue999';
  await f.git(['remote', 'add', 'origin', `https://user:${secret}@github.com/example-org/example-repo.git`]);
  const sub = path.join(f.repo, 'packages', 'api');
  fs.mkdirSync(sub, { recursive: true });

  const recorded = await f.command(['heads-up', sub, 'pushed main fix']);
  assert.doesNotMatch(recorded.stdout, new RegExp(secret));
  assert.doesNotMatch(recorded.stdout, /https?:\/\//);

  const raw = fs.readFileSync(storePath(f), 'utf8');
  assert.doesNotMatch(raw, new RegExp(secret), 'token never stored');
  assert.doesNotMatch(raw, /https?:\/\//, 'URL never stored');
  const lines = readLines(storePath(f));
  assert.equal(lines.at(-1).place, 'example-org/example-repo');

  const listed = await f.json(['heads-up', '.']);
  assert.equal(listed.place, 'example-org/example-repo');
  assert.equal(listed.matches[0].text, 'pushed main fix');
});

test('prunes entries older than 7 days, skips torn lines, and strips control characters on print', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  const old = { id: 'old1', time: new Date(now - 8 * 24 * 3600_000).toISOString(), place: 'web-1', by: { agent: 'claude', sessionId: '11112222' }, text: 'ancient' };
  const fresh = { id: 'new1', time: new Date(now - 60_000).toISOString(), place: 'web-1', by: { agent: 'claude', sessionId: '11112222' }, text: 'kept\x1b[31m\x07 line' };
  fs.writeFileSync(storePath(f), `${JSON.stringify(old)}\n{torn json line\n${JSON.stringify(fresh)}\n`);

  // Listing skips the torn line and the >7d entry, and strips ANSI/control characters.
  const listed = await f.command(['heads-up', 'web-1']);
  assert.doesNotMatch(listed.stdout, /ancient/);
  assert.doesNotMatch(listed.stdout, /\x1b|\x07/);
  assert.match(listed.stdout, /kept line/);

  // Recording prunes the >7d entry and torn line from disk.
  await f.command(['heads-up', 'web-1', 'second fresh change']);
  const stored = readLines(storePath(f));
  assert.deepEqual(stored.map((e) => e.id).filter((id) => id === 'old1' || id === 'new1'), ['new1']);
  assert.equal(stored.length, 2);

  // A last line without its line break stays a line of its own.
  fs.writeFileSync(storePath(f), JSON.stringify(fresh));
  await f.command(['heads-up', 'web-1', 'third change']);
  assert.deepEqual(readLines(storePath(f)).map((e) => e.text), [fresh.text, 'third change']);
});

test('two sessions recording at once lose nothing', async (t) => {
  const f = await fixture(t);
  await Promise.all([
    f.command(['heads-up', 'shared-cfg', 'edit from session one'], { env: { CLAUDE_CODE_SESSION_ID: 'sess-one-1111' } }),
    f.command(['heads-up', 'shared-cfg', 'edit from session two'], { env: { CODEX_THREAD_ID: 'sess-two-2222' } }),
    f.command(['heads-up', 'shared-cfg', 'edit from session three'], { env: { CLAUDE_CODE_SESSION_ID: 'sess-thr-3333' } }),
  ]);
  const stored = readLines(storePath(f));
  assert.deepEqual(
    stored.map((e) => e.text).sort(),
    ['edit from session one', 'edit from session three', 'edit from session two'],
  );
});

test('refuses invalid WHAT (empty, line break, over 300 chars) with exit 2', async (t) => {
  const f = await fixture(t);
  const refuse = async (args, pattern) => {
    const r = await f.command(['heads-up', ...args], { code: 2 });
    assert.match(r.stderr, pattern);
  };
  await refuse(['web-1', '   '], /empty/);
  await refuse(['web-1', 'line one\nline two'], /one line/);
  await refuse(['web-1', 'line one\rline two'], /one line/);
  await refuse(['web-1', 'x'.repeat(HEADS_UP_MAX_CHARS + 1)], /301 characters.*300/);
  for (const url of ['https://user:demo-secret@git.example.com/team/repo.git', 'git@git.example.com:team/repo.git']) {
    await refuse([url, 'deploy'], /is a URL/);
    assert.doesNotMatch((await f.command(['heads-up', url], { code: 2 })).stderr, /demo-secret/);
  }
  assert.equal(fs.existsSync(storePath(f)), false, 'nothing was written');
});

test('unwritable or unreadable store exits 1 in one line with no stack trace', async (t) => {
  const f = await fixture(t);
  // Directory in place of heads-up.jsonl
  fs.mkdirSync(storePath(f));
  const writeDirErr = await f.command(['heads-up', 'web-1', 'deploy'], { code: 1 });
  assert.equal(writeDirErr.stderr.trim().split('\n').length, 1, writeDirErr.stderr);
  assert.match(writeDirErr.stderr, /not recorded/);
  assert.doesNotMatch(writeDirErr.stderr, /\n\s+at /);

  const readDirErr = await f.command(['heads-up', 'web-1'], { code: 1 });
  assert.equal(readDirErr.stderr.trim().split('\n').length, 1, readDirErr.stderr);
  assert.doesNotMatch(readDirErr.stderr, /\n\s+at /);
  fs.rmdirSync(storePath(f));

  // Read-only state folder
  fs.chmodSync(f.state, 0o555);
  t.after(() => { try { fs.chmodSync(f.state, 0o755); } catch {} });
  const roErr = await f.command(['heads-up', 'web-1', 'deploy'], { code: 1 });
  assert.equal(roErr.stderr.trim().split('\n').length, 1, roErr.stderr);
  assert.match(roErr.stderr, /not recorded/);
  assert.doesNotMatch(roErr.stderr, /\n\s+at /);
});

test('listing heads-up from a plain terminal or empty store runs no ps call', async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.root, 'fake-bin');
  const log = path.join(f.root, 'ps.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\necho "$*" >> "${log}"\nexec /bin/ps "$@"\n`, { mode: 0o755 });

  await f.command(['heads-up'], { env: { PATH: `${bin}:${f.env.PATH}` } });
  assert.equal(fs.existsSync(log), false, 'no ps call on empty store');

  // Even with entries in the store, a plain terminal needs no ps call.
  fs.writeFileSync(storePath(f), `${JSON.stringify({ id: 'a1', time: new Date().toISOString(), place: 'web-1', by: { agent: 'claude', sessionId: '11112222' }, text: 'hi' })}\n`);
  const listed = await f.command(['heads-up', 'web-1'], { env: { PATH: `${bin}:${f.env.PATH}` } });
  assert.match(listed.stdout, /hi/);
  assert.equal(fs.existsSync(log), false, 'no ps call for plain terminal list');
});
