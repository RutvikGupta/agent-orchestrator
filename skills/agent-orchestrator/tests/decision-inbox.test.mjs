import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';

const dashboardDir = new URL('../scripts/dashboard/', import.meta.url);
const appScript = fs.readFileSync(new URL('app.js', dashboardDir), 'utf8');
const appStyles = fs.readFileSync(new URL('app.css', dashboardDir), 'utf8');
const indexMarkup = fs.readFileSync(new URL('index.html', dashboardDir), 'utf8');

const asTask = (run, task) => ({ AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: task, AGENT_ORCH_DEPTH: '1' });

function tokenOf(f) {
  return fs.readFileSync(path.join(f.state, 'dashboard-token'), 'utf8').trim();
}

const waitedNow = (run) => writeJson(path.join(run.dir, 'main-wait.json'), { pid: process.pid, at: new Date().toISOString() });

async function postJson(url, pathname, body, { token = null, origin = new URL(url).origin } = {}) {
  const headers = { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...(token ? { 'x-orch-token': token } : {}) };
  const res = await fetch(new URL(pathname, url), { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('state shape for each inbox kind, oldest-first order, agent items stay in lane, and digest', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('inbox-kinds');
  // Active launching session with a recent wait so agent-owned items stay for the agent.
  const sessEnv = f.launchingSession(run, 'inboxses-0001', 'claude');
  waitedNow(run);

  // 1. Session-posted question and to-do (depth 0).
  const sQ = await f.json(['ask', '--user', '--run', run.id, 'Which rollout window should we use?\nLine two of the question.', '--options', 'tonight|tomorrow', '--recommend', 'tomorrow'], { env: sessEnv });
  const sTodo = await f.json(['ask', '--user', '--run', run.id, 'Run the smoke check on staging and reply here.', '--title', 'Manual staging check', '--link', 'https://example.org/pr/42'], { env: sessEnv });

  // Invalid link is refused.
  const badLink = await f.command(['ask', '--user', '--run', run.id, 'Bad link', '--title', 'Bad', '--link', 'javascript:alert(1)'], { code: 2, env: sessEnv });
  assert.match(badLink.stderr, /http:\/\/ or https:\/\//);

  // 2. Running agents asking user questions, an agent-owned question, and a task to-do.
  const asker = await f.start(run, 'asker', { config: { hold: true }, flags: ['--read-only'], env: sessEnv });
  await f.ready(asker);
  const tUserQ = await f.json(['ask', 'Pick cache strategy', '--options', 'lru|lfu', '--recommend', 'lru', '--user'], { env: asTask(run, 'asker') });
  await f.json(['ask', 'Should I split helper.mjs?'], { env: asTask(run, 'asker') }); // for orchestrator -> NOT in inbox
  const tTodo = await f.json(['ask', 'Verify migration dry-run output', '--todo', '--title', 'Check migration'], { env: asTask(run, 'asker') });
  const agentAsker = await f.start(run, 'agent-asker', { config: { hold: true }, flags: ['--read-only'], env: sessEnv });
  await f.ready(agentAsker);
  await f.json(['ask', 'Which helper should I import?'], { env: asTask(run, 'agent-asker') }); // for orchestrator -> stays in lane, NOT inbox

  // 3. Usage-limit stopped task -> always user's inbox.
  await f.start(run, 'limited', { config: { status: 'failed', error: 'Usage limit reached for this window' }, flags: ['--read-only'], env: sessEnv });
  await f.finished(run, 'limited');

  // 4. Routine completion (awaiting review for the active orchestrator) -> digest, NOT inbox.
  await f.start(run, 'routine', { config: { finalMessage: 'All checks passed.' }, flags: ['--read-only'], env: sessEnv });
  await f.finished(run, 'routine');

  // 5. Second run with no launching session (terminal): handed-back decision and question reach user.
  const run2 = await f.newRun('user-run');
  f.launchingSession(run2, null, 'terminal');
  await f.start(run2, 'decider', {
    config: { finalMessage: 'NEEDS DECISION: Keep legacy endpoint?\n```orch-result\n{"outcome":"partial","changed":[],"checks":[],"decisions":[{"question":"Keep legacy endpoint?","options":["keep","remove"],"recommendation":"keep"}],"unresolved":[]}\n```' },
    flags: ['--read-only'],
  });
  await f.finished(run2, 'decider');
  const passer = await f.start(run2, 'passer', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(passer);
  const passedQ = await f.json(['ask', 'Passed up to user automatically?'], { env: asTask(run2, 'passer') });

  // `questions` lists session items as well as task items.
  const listed = await f.json(['questions', run.id]);
  assert.ok(listed.questions.some((q) => q.id === sQ.id && q.source === 'session'));
  assert.ok(listed.questions.some((q) => q.id === sTodo.id && q.kind === 'todo' && q.title === 'Manual staging check' && q.link === 'https://example.org/pr/42'));
  assert.ok(listed.questions.some((q) => q.id === tTodo.id && q.kind === 'todo' && q.task === 'asker'));

  const dash = await f.dashboard();
  const state = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const open = sections.flatMap((s) => s.inbox || []);
    return open.length >= 7 ? sections : null;
  }, 'inbox did not collect all 7 user items');

  const sec1 = state.find((s) => s.runs.some((r) => r.id === run.id));
  const sec2 = state.find((s) => s.runs.some((r) => r.id === run2.id));
  assert.ok(sec1 && sec2);

  // Oldest first within each section.
  for (const sec of [sec1, sec2]) {
    for (let i = 1; i < sec.inbox.length; i++) {
      assert.ok(sec.inbox[i - 1].sinceMs <= sec.inbox[i].sinceMs, 'inbox cards must be oldest first');
    }
  }

  const allOpen = [...sec1.inbox, ...sec2.inbox];
  const byItem = (id) => allOpen.find((c) => c.itemId === id);

  // Check each item kind's shape.
  const cSessionQ = byItem(sQ.id);
  assert.equal(cSessionQ.kind, 'question');
  assert.equal(cSessionQ.source, 'session');
  assert.equal(cSessionQ.question, 'Which rollout window should we use?\nLine two of the question.');
  assert.deepEqual(cSessionQ.options, ['tonight', 'tomorrow']);
  assert.equal(cSessionQ.recommend, 'tomorrow');

  const cSessionTodo = byItem(sTodo.id);
  assert.equal(cSessionTodo.kind, 'todo');
  assert.equal(cSessionTodo.title, 'Manual staging check');
  assert.equal(cSessionTodo.link, 'https://example.org/pr/42');

  const cTaskQ = byItem(tUserQ.id);
  assert.equal(cTaskQ.kind, 'question');
  assert.equal(cTaskQ.source, 'task');
  assert.equal(cTaskQ.task, 'asker');
  assert.deepEqual(cTaskQ.options, ['lru', 'lfu']);
  assert.equal(cTaskQ.recommend, 'lru');
  const askerRow = sec1.tasks.find((x) => x.id === 'asker');
  assert.equal(cTaskQ.targetKey, `${sec1.id}/${askerRow.key}`);

  const cTaskTodo = byItem(tTodo.id);
  assert.equal(cTaskTodo.kind, 'todo');
  assert.equal(cTaskTodo.task, 'asker');
  assert.equal(cTaskTodo.title, 'Check migration');

  const cLimit = allOpen.find((c) => c.kind === 'usage-limit' && c.task === 'limited');
  assert.ok(cLimit);
  assert.match(cLimit.question, /Usage limit reached/);

  const cDecision = allOpen.find((c) => c.kind === 'needs-decision' && c.task === 'decider');
  assert.ok(cDecision);
  assert.equal(cDecision.question, 'Keep legacy endpoint?');
  assert.deepEqual(cDecision.options, ['keep', 'remove']);
  assert.equal(cDecision.recommend, 'keep');

  const cPassed = byItem(passedQ.id);
  assert.equal(cPassed.kind, 'question');
  assert.equal(cPassed.task, 'passer');

  // Agent-owned questions stay in attention (to === 'agent'), NOT in inbox.
  assert.ok(!allOpen.some((c) => c.question === 'Should I split helper.mjs?' || c.question === 'Which helper should I import?'));
  assert.ok(sec1.attention.some((a) => a.id === 'agent-asker' && a.kind === 'question' && a.to === 'agent'));

  // Routine completion is in digest, NOT in inbox.
  assert.ok(!allOpen.some((c) => c.task === 'routine'));
  const d1 = sec1.digest.find((d) => d.runId === run.id);
  assert.ok(d1);
  assert.equal(d1.count, 1);
  assert.equal(d1.tasks[0].id, 'routine');
});

test('answering cards in place reaches a delegated agent inbox and wakes a session wait, and checks send key', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('answer-flow');
  f.launchingSession(run, null, 'terminal');

  const sQ = await f.json(['ask', '--user', '--run', run.id, 'Approve release candidate?', '--options', 'approve|hold', '--recommend', 'approve']);
  const sTodo = await f.json(['ask', '--user', '--run', run.id, 'Check the preview URL', '--title', 'Preview check']);
  const asker = await f.start(run, 'asker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(asker);
  const tQ = await f.json(['ask', 'Which port?', '--options', '8080|9090', '--recommend', '8080', '--user'], { env: asTask(run, 'asker') });

  const dash = await f.dashboard();
  const token = tokenOf(f);

  // Send key and Origin checks match /api/send.
  const noKey = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `q:${run.id}:session:${sQ.id}`, answer: 'approve' });
  assert.equal(noKey.status, 403);
  assert.equal(noKey.body.key, 'rejected');

  const badOrigin = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `q:${run.id}:session:${sQ.id}`, answer: 'approve' }, { token, origin: 'http://evil.example' });
  assert.equal(badOrigin.status, 403);

  // 1. Answer delegated agent's question by option -> reaches agent's inbox and closes the open card.
  const resAgent = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `q:${run.id}:asker:${tQ.id}`, answer: '8080' }, { token });
  assert.equal(resAgent.status, 200);
  const inbox = await f.json(['inbox', run.id, 'asker']);
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].text, '8080');
  assert.equal(inbox.messages[0].from, 'user');

  // 2. Answer session question by text -> wakes `wait` on the run (exit 6) in full with the item id.
  const waitP = f.command(['wait', run.id, '--timeout', '15s'], { code: 6 });
  const fullAnswer = 'Yes, ship after the smoke tests finish on both regions.';
  const resSess = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `q:${run.id}:session:${sQ.id}`, answer: fullAnswer }, { token });
  assert.equal(resSess.status, 200);
  const waited = await waitP;
  assert.ok(waited.stdout.includes(sQ.id), `wait output should include item id ${sQ.id}:\n${waited.stdout}`);
  assert.ok(waited.stdout.includes(fullAnswer), `wait output should include full answer:\n${waited.stdout}`);

  // 3. Mark session to-do done -> wakes `wait` (exit 6) and moves card to inboxAnswered.
  const waitDone = f.command(['wait', run.id, '--timeout', '15s', '--json'], { code: 6 });
  const resTodo = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `q:${run.id}:session:${sTodo.id}`, done: true }, { token });
  assert.equal(resTodo.status, 200);
  const waitedDone = JSON.parse((await waitDone).stdout);
  assert.equal(waitedDone.inboxAnswers.length, 1);
  assert.equal(waitedDone.inboxAnswers[0].item, sTodo.id);
  assert.equal(waitedDone.inboxAnswers[0].text, 'Done');

  // All 3 answered cards left `inbox` and appear in `inboxAnswered`.
  const sec = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === run.id));
    return found && found.inbox.length === 0 && found.inboxAnswered.length === 3 ? found : null;
  }, 'answered cards did not move from inbox to inboxAnswered');
  assert.equal(sec.inbox.length, 0);
  assert.ok(sec.inboxAnswered.some((c) => c.itemId === tQ.id && c.answer === '8080'));
  assert.ok(sec.inboxAnswered.some((c) => c.itemId === sQ.id && c.answer === fullAnswer));
  assert.ok(sec.inboxAnswered.some((c) => c.itemId === sTodo.id && c.answer === 'Done'));

  // 4. Answering a handed-back decision and a usage-limit card resolves/handles them and wakes wait.
  await f.start(run, 'decider', {
    config: { finalMessage: 'NEEDS DECISION: Drop old v1 route?\n```orch-result\n{"outcome":"partial","changed":[],"checks":[],"decisions":[{"question":"Drop old v1 route?","options":["drop","keep"],"recommendation":"keep"}],"unresolved":[]}\n```' },
    flags: ['--read-only'],
  });
  await f.finished(run, 'decider');
  await f.start(run, 'limited', { config: { status: 'failed', error: 'Usage limit reached' }, flags: ['--read-only'] });
  await f.finished(run, 'limited');

  await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === run.id));
    return found?.inbox.some((c) => c.kind === 'needs-decision') && found?.inbox.some((c) => c.kind === 'usage-limit') ? found : null;
  }, 'decision and usage-limit cards did not appear');

  const resDec = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `d:${run.id}:decider:1:0`, answer: 'keep' }, { token });
  assert.equal(resDec.status, 200);
  const resLim = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: `l:${run.id}:limited:1`, answer: 'Switch to codex' }, { token });
  assert.equal(resLim.status, 200);
  // Close both finished tasks so wait sees the session messages cleanly (exit 6).
  await f.command(['close', run.id, 'decider', 'limited']);
  const waitBoth = JSON.parse((await f.command(['wait', run.id, '--timeout', '15s', '--json'], { code: 6 })).stdout);
  assert.ok(waitBoth.inboxAnswers.some((m) => m.item === `d:${run.id}:decider:1:0` && m.text === 'keep'));
  assert.ok(waitBoth.inboxAnswers.some((m) => m.item === `l:${run.id}:limited:1` && m.text === 'Switch to codex'));

  const afterAll = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === run.id));
    return found && found.inbox.length === 0 && found.inboxAnswered.length === 5 ? found : null;
  }, 'decision and usage-limit cards did not move to inboxAnswered');
  assert.ok(afterAll.inboxAnswered.some((c) => c.kind === 'needs-decision' && c.answer === 'keep'));
  assert.ok(afterAll.inboxAnswered.some((c) => c.kind === 'usage-limit' && c.answer === 'Switch to codex'));
});

test('CLI withdraw and mark done work for session and delegated agent items', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('withdraw-done');
  f.launchingSession(run, null, 'terminal');

  const q1 = await f.json(['ask', '--user', '--run', run.id, 'Need a decision?']);
  const todo1 = await f.json(['ask', '--user', '--run', run.id, 'Do thing X', '--title', 'Thing X']);

  await f.json(['ask', '--run', run.id, '--withdraw', q1.id, '--note', 'no longer needed']);
  await f.json(['ask', '--run', run.id, '--done', todo1.id, '--note', 'checked by CLI']);

  // Refuses withdrawing an already withdrawn item or marking a question done.
  await f.command(['ask', '--run', run.id, '--withdraw', q1.id], { code: 1 });
  const q2 = await f.json(['ask', '--user', '--run', run.id, 'Still a question?', '--options', 'a|b']);
  await f.command(['ask', '--run', run.id, '--done', q2.id], { code: 2 });

  const listed = await f.json(['questions', run.id, '--all']);
  assert.equal(listed.counts.open, 1);
  assert.equal(listed.counts.answered, 1);
  assert.equal(listed.counts.withdrawn, 1);
  assert.equal(listed.questions.find((x) => x.id === q1.id).state, 'withdrawn');
  assert.equal(listed.questions.find((x) => x.id === todo1.id).state, 'answered');

  // Delegated agent can also withdraw its own question and mark its own to-do done.
  const worker = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(worker);
  const wQ = await f.json(['ask', 'Never mind?', '--user'], { env: asTask(run, 'worker') });
  const wTodo = await f.json(['ask', 'Confirm link', '--todo', '--title', 'Confirm'], { env: asTask(run, 'worker') });
  await f.json(['ask', '--withdraw', wQ.id], { env: asTask(run, 'worker') });
  await f.json(['ask', '--done', wTodo.id], { env: asTask(run, 'worker') });

  const dash = await f.dashboard();
  const sec = await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.find((s) => s.runs.some((r) => r.id === run.id));
  }, 'run did not appear on board');
  // Only q2 remains open in inbox; withdrawn items do not appear in inbox or inboxAnswered.
  assert.deepEqual(sec.inbox.map((c) => c.itemId), [q2.id]);
  assert.ok(!sec.inboxAnswered.some((c) => c.itemId === q1.id || c.itemId === wQ.id));
  assert.ok(sec.inboxAnswered.some((c) => c.itemId === todo1.id && c.answer === 'checked by CLI'));
  assert.ok(sec.inboxAnswered.some((c) => c.itemId === wTodo.id && c.answer === 'Done'));
});

test('one notification per inbox item, never repeated, and none for routine completions', async (t) => {
  const f = await fixture(t);
  Object.assign(f.env, { AGENT_ORCH_NOTIFY: 'off', AGENT_ORCH_ESCALATE_AFTER: '1h', AGENT_ORCH_DECISION_ESCALATE_AFTER: '150ms' });
  const output = path.join(f.root, 'notices.jsonl');
  const script = path.join(f.root, 'notify.mjs');
  fs.writeFileSync(script, "import fs from 'node:fs';\nlet text=''; for await (const chunk of process.stdin) text+=chunk;\nfs.appendFileSync(process.argv[2], text);\n");
  writeJson(path.join(f.state, 'notify.json'), { command: [process.execPath, script, output] });
  const messages = () => (fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

  const run = await f.newRun('notify-inbox');
  const sessEnv = f.launchingSession(run, 'notifses-0001', 'claude');
  waitedNow(run);

  await f.json(['ask', '--user', '--run', run.id, 'Choose deploy track', '--options', 'canary|full'], { env: sessEnv });
  await f.json(['ask', '--user', '--run', run.id, 'Verify billing page', '--title', 'Billing check'], { env: sessEnv });
  // Routine completion awaiting orchestrator's review: must raise NO user notification.
  await f.start(run, 'routine', { config: { finalMessage: 'Done.' }, flags: ['--read-only'], env: sessEnv });
  await f.finished(run, 'routine');

  await f.dashboard();
  await eventually(() => messages().length === 2, 'session inbox items did not notify once', 20_000);
  const kinds = messages().map((m) => m.kind).sort();
  assert.deepEqual(kinds, ['question', 'todo']);
  assert.ok(!messages().some((m) => m.task === 'routine'), 'routine completion must not notify');

  // Stop and restart dashboard: same items must NOT notify a second time.
  await f.command(['dashboard', '--stop']);
  await f.dashboard();
  // Trigger a fresh board read and add a third item to synchronize without sleeps.
  await f.json(['ask', '--user', '--run', run.id, 'Third item for handshake', '--title', 'Handshake'], { env: sessEnv });
  await eventually(() => messages().length === 3, 'third item did not notify', 20_000);
  assert.equal(messages().filter((m) => m.reason.includes('Choose deploy track')).length, 1);
  assert.equal(messages().filter((m) => m.reason.includes('Verify billing page')).length, 1);
});

// ---- fake-DOM UI tests for the real dashboard/app.js ------------------------------------------
class Text {
  constructor(data) { this.nodeType = 3; this.data = String(data); this.parentNode = null; }
  get textContent() { return this.data; }
}
function matchesCompound(el, part) {
  const m = /^([\w-]*)((?:[.#][\w-]+|\[[^\]]+\])*)$/.exec(part);
  assert.ok(m, `unsupported selector ${part}`);
  if (m[1] && el.localName !== m[1]) return false;
  for (const [, kind, name, attr, , value] of m[2].matchAll(/([.#])([\w-]+)|\[([\w-]+)(?:=(["']?)([^\]"']*)\4)?\]/g)) {
    if (kind === '.' && !el.classes().includes(name)) return false;
    if (kind === '#' && el.attrs.id !== name) return false;
    if (attr && (!(attr in el.attrs) || (value !== undefined && el.attrs[attr] !== value))) return false;
  }
  return true;
}
function matchesSelector(el, selector) {
  return selector.split(',').some((alt) => {
    const parts = alt.trim().split(/\s+/);
    if (!matchesCompound(el, parts.pop())) return false;
    let node = el;
    for (let i = parts.length - 1; i >= 0; i--) {
      node = node.parentNode;
      while (node && !(node.nodeType === 1 && matchesCompound(node, parts[i]))) node = node.parentNode;
      if (!node) return false;
    }
    return true;
  });
}
class El {
  constructor(tag, document) {
    Object.assign(this, {
      nodeType: 1, localName: tag, tagName: tag.toUpperCase(), attrs: {}, dataset: {}, children: [], parentNode: null,
      listeners: {}, document, hidden: false, disabled: false, checked: false, value: '', className: '', title: '',
      scrollTop: 0, scrollHeight: 0, clientHeight: 0, offsetHeight: 0, style: { setProperty() {}, removeProperty() {} },
    });
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.classes(), ...names])].join(' '); },
      remove: (...names) => { this.className = this.classes().filter((c) => !names.includes(c)).join(' '); },
      contains: (name) => this.classes().includes(name),
    };
  }
  classes() { return this.className.split(/\s+/).filter(Boolean); }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.replaceChildren(...(String(v) === '' ? [] : [String(v)])); }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'class') this.className = String(value);
    else if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(value);
    else if (name === 'hidden') this.hidden = true;
    else if (name === 'checked') this.checked = true;
    else if (name === 'title') this.title = String(value);
  }
  append(...kids) { for (const k of kids) { const n = k && typeof k === 'object' ? k : new Text(k); n.parentNode = this; this.children.push(n); } }
  replaceChildren(...kids) { for (const c of this.children) c.parentNode = null; this.children = []; this.append(...kids); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, event = {}) { return Promise.all((this.listeners[type] || []).map((fn) => fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event }))); }
  click() { return this.dispatch('click'); }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  matches(s) { return matchesSelector(this, s); }
  closest(s) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(s)) return n; return null; }
  querySelectorAll(s) { return this.children.flatMap((c) => (c.nodeType === 1 ? [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)] : [])); }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  focus() { this.document.activeElement = this; }
  blur() { if (this.document.activeElement === this) this.document.activeElement = null; }
  getBoundingClientRect() { return { top: 0 }; }
  getAnimations() { return []; }
  animate() {}
  scrollTo() {}
  scrollIntoView() {}
}
function parseMarkup(source) {
  const document = { activeElement: null, listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } };
  const root = new El('html', document), open = [root], ids = new Map(), voids = new Set(['meta', 'link', 'input', 'br', 'img', 'hr', 'path']);
  for (const m of source.matchAll(/<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/gi)) {
    const [, closing, tag, attrs = '', text] = m;
    if (text !== undefined) { open.at(-1).append(text); continue; }
    if (!tag) continue;
    const name = tag.toLowerCase();
    if (closing) { while (open.length > 1 && open.pop().localName !== name); continue; }
    const el = new El(name, document);
    for (const a of attrs.matchAll(/([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) el.setAttribute(a[1], a[2] ?? a[3] ?? a[4] ?? '');
    if (el.attrs.id) ids.set(el.attrs.id, el);
    open.at(-1).append(el);
    if (!voids.has(name) && !attrs.trimEnd().endsWith('/')) open.push(el);
  }
  Object.assign(document, {
    documentElement: root,
    getElementById: (id) => ids.get(id) || null,
    querySelector: (s) => root.querySelector(s),
    querySelectorAll: (s) => root.querySelectorAll(s),
    createElement: (tag) => new El(tag, document),
    createElementNS: (_ns, tag) => new El(tag, document),
    createTextNode: (data) => new Text(data),
  });
  return document;
}

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

test('dashboard UI renders inbox cards oldest-first above digest and lane, answers in place, and expands digest', async () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const store = new Map([['orchSendKey', 'a'.repeat(48)]]);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const answersSent = [];
  const state = [{
    id: 'run-ui',
    goal: 'Release prep',
    createdAt: new Date(now - 600_000).toISOString(),
    running: true,
    activeMs: now,
    runs: [{ id: 'run-ui', goal: 'Release prep', createdAt: new Date(now - 600_000).toISOString(), parent: null }],
    totals: { tokensIn: 10, tokensOut: 20, running: 1, finished: 2, exact: true },
    tasks: [
      { key: 'asker', id: 'asker', run: 'run-ui', agent: 'claude', model: 'm', modelLabel: 'm', mode: 'write', state: 'running', phase: 'running', health: 'ok', attempt: 1, elapsed: '1m', steps: 2, tokensIn: 10, tokensOut: 20, tokensExact: true, depth: 0, closed: false },
      { key: 'done1', id: 'done1', run: 'run-ui', agent: 'codex', model: 'm', modelLabel: 'm', mode: 'write', state: 'completed', phase: 'awaiting-review', health: 'ok', attempt: 1, elapsed: '2m', steps: 4, tokensIn: 0, tokensOut: 0, tokensExact: true, depth: 0, closed: false },
      { key: 'done2', id: 'done2', run: 'run-ui', agent: 'gemini', model: 'm', modelLabel: 'm', mode: 'write', state: 'completed', phase: 'awaiting-review', health: 'ok', attempt: 1, elapsed: '3m', steps: 5, tokensIn: 0, tokensOut: 0, tokensExact: true, depth: 0, closed: false },
    ],
    attention: [
      { key: 'done1', id: 'done1', name: null, runId: 'run-ui', runGoal: 'Release prep', kind: 'awaiting-review', rank: 3, label: 'awaiting review', reason: 'waiting 2m', sinceMs: now - 120_000, to: 'agent', agent: 'orchestrator session 12345678' },
      { key: 'asker', id: 'asker', name: null, runId: 'run-ui', runGoal: 'Release prep', kind: 'stuck', rank: 2.5, label: 'stuck', reason: 'npm test failed 3 times', sinceMs: now - 60_000, to: 'agent', agent: 'orchestrator session 12345678' },
    ],
    inbox: [
      { id: 'q:run-ui:asker:q-new', itemId: 'q-new', kind: 'todo', source: 'task', runId: 'run-ui', runGoal: 'Release prep', task: 'asker', taskName: null, agent: 'claude', attempt: 1, targetKey: 'run-ui/asker', title: 'Smoke test', question: 'Check /health on staging', options: [], recommend: null, link: 'https://example.org/staging', sinceMs: now - 60_000, time: new Date(now - 60_000).toISOString(), passed: [], agentGone: null, state: 'open' },
      { id: 'q:run-ui:asker:q-old', itemId: 'q-old', kind: 'question', source: 'task', runId: 'run-ui', runGoal: 'Release prep', task: 'asker', taskName: null, agent: 'claude', attempt: 1, targetKey: 'run-ui/asker', title: null, question: 'First line of full question\nSecond line stays visible', options: ['opt-a', 'opt-b'], recommend: 'opt-b', link: null, sinceMs: now - 300_000, time: new Date(now - 300_000).toISOString(), passed: [], agentGone: null, state: 'open' },
    ],
    inboxAnswered: [],
    digest: [
      { runId: 'run-ui', runGoal: 'Release prep', count: 2, latestMs: now - 30_000, tasks: [{ key: 'done1', id: 'done1', name: null, agent: 'codex', outcome: 'done', finishedMs: now - 30_000 }, { key: 'done2', id: 'done2', name: null, agent: 'gemini', outcome: 'done', finishedMs: now - 40_000 }] },
    ],
  }];

  const document = parseMarkup(indexMarkup);
  const fetchFn = async (url, init = {}) => {
    const target = String(url);
    if (target === 'api/state') {
      return { ok: true, status: 200, headers: { get: (k) => (k === 'x-orch-server' ? 's1' : k === 'x-orch-heavy' ? '{"running":0,"waiting":0}' : null) }, text: async () => JSON.stringify(state) };
    }
    if (target === 'api/inbox/answer') {
      const payload = JSON.parse(init.body);
      answersSent.push({ payload, token: init.headers['x-orch-token'] });
      const idx = state[0].inbox.findIndex((c) => c.id === payload.id);
      const [card] = state[0].inbox.splice(idx, 1);
      state[0].inboxAnswered.unshift({ ...card, state: 'answered', answeredAt: new Date(now).toISOString(), answer: payload.answer || 'Done', answeredVia: 'dashboard' });
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id: payload.id, answeredAt: new Date(now).toISOString(), answer: payload.answer || 'Done' }) };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ events: [] }) };
  };

  class FakeEventSource { constructor(url) { this.url = url; } addEventListener() {} close() {} }
  const ctx = {
    document, fetch: fetchFn, localStorage: storage, sessionStorage: storage, EventSource: FakeEventSource,
    ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    URL, AbortSignal: {}, setInterval: () => 0, setTimeout: () => 0, clearTimeout() {},
    addEventListener() {}, matchMedia: () => ({ matches: true }),
    getSelection: () => ({ isCollapsed: true, anchorNode: null }),
    history: { replaceState() {} }, location: { hash: '', pathname: '/', search: '', reload() {} },
    innerWidth: 1200, window: { focus() {} }, Date,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(appScript, ctx);
  await flush();

  const runs = document.getElementById('runs');
  // 1. Order: Inbox (#inbox) -> Digest, Attention lane, Run section (#board).
  assert.deepEqual(runs.children.map((c) => c.attrs.id), ['inbox', 'board']);
  assert.deepEqual(runs.querySelectorAll('section.inbox, section.digest, .lane, .run').map((c) => c.className), ['inbox', 'digest', 'lane', 'run']);

  // 2. Header count matches open inbox cards (2).
  assert.equal(document.getElementById('need').hidden, false);
  assert.equal(document.getElementById('need').textContent, '2 need attention');

  // 3. Open cards sort oldest first; whole question visible; recommendation marked; exactly one context link per card.
  const cards = runs.querySelectorAll('.inbox-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].dataset.inboxId, 'q:run-ui:asker:q-old');
  assert.equal(cards[1].dataset.inboxId, 'q:run-ui:asker:q-new');
  assert.equal(cards[0].querySelector('.ic-q').textContent, 'First line of full question\nSecond line stays visible');
  assert.equal(cards[0].querySelectorAll('.ic-ctx').length, 1);
  assert.equal(cards[1].querySelectorAll('.ic-ctx').length, 1);
  const recBtn = cards[0].querySelector('.ic-opt.rec');
  assert.ok(recBtn);
  assert.equal(recBtn.dataset.option, 'opt-b');
  assert.match(recBtn.textContent, /recommended/);

  // 4. Attention lane keeps agent's stuck item, drops digest's awaiting-review item.
  const laneRows = runs.querySelectorAll('.lane .attn');
  assert.equal(laneRows.length, 1);
  assert.match(laneRows[0].textContent, /stuck/);

  // 5. Digest starts collapsed ("2 finished since you looked") and expands to task links on click.
  const digestToggle = runs.querySelector('.digest-toggle');
  assert.match(digestToggle.textContent, /2 finished since you looked/);
  assert.equal(runs.querySelectorAll('.digest-link').length, 0);
  await digestToggle.click();
  assert.equal(runs.querySelectorAll('.digest-link').length, 2);

  // 6. Click recommended option on first card -> posts to /api/inbox/answer, moves card to collapsed Answered list.
  await recBtn.click();
  await flush();
  assert.equal(answersSent.length, 1);
  assert.equal(answersSent[0].token, 'a'.repeat(48));
  assert.equal(answersSent[0].payload.answer, 'opt-b');
  assert.equal(runs.querySelectorAll('.inbox-card').length, 1);
  assert.equal(document.getElementById('need').textContent, '1 needs attention');

  // 7. Submit free-text reply on a card, and click Done on a to-do card.
  state[0].inbox.push({
    id: 'q:run-ui:session:q-text', itemId: 'q-text', kind: 'question', source: 'session', runId: 'run-ui', runGoal: 'Release prep',
    task: null, taskName: null, agent: 'codex', attempt: null, targetKey: 'run-ui/asker', title: null,
    question: 'Any extra notes before shipping?', options: [], recommend: null, link: null,
    sinceMs: now - 10_000, time: new Date(now - 10_000).toISOString(), passed: [], agentGone: null, state: 'open',
  });
  const doneBtn = runs.querySelector('.ic-done');
  assert.ok(doneBtn);
  await doneBtn.click();
  await flush();
  assert.equal(answersSent.length, 2);
  assert.equal(answersSent[1].payload.done, true);

  // Now type in the remaining card's reply box and submit it.
  const textCard = runs.querySelector('.inbox-card[data-inbox-id="q:run-ui:session:q-text"]');
  assert.ok(textCard);
  const input = textCard.querySelector('.ic-input');
  input.value = 'Looks good, ship it.';
  await input.dispatch('input');
  await textCard.querySelector('.ic-reply').dispatch('submit');
  await flush();
  assert.equal(answersSent.length, 3);
  assert.equal(answersSent[2].payload.id, 'q:run-ui:session:q-text');
  assert.equal(answersSent[2].payload.answer, 'Looks good, ship it.');

  assert.equal(runs.querySelectorAll('.inbox-card').length, 0);
  assert.equal(document.getElementById('need').hidden, true);
  const ansToggle = runs.querySelector('.ic-ans-toggle');
  assert.match(ansToggle.textContent, /Answered \(3\)/);
  assert.equal(runs.querySelectorAll('.ic-ans-row').length, 0);
  await ansToggle.click();
  const ansRows = runs.querySelectorAll('.ic-ans-row');
  assert.equal(ansRows.length, 3);
  assert.ok(ansRows.some((r) => r.textContent.includes('opt-b')));
  assert.ok(ansRows.some((r) => r.textContent.includes('Done')));
  assert.ok(ansRows.some((r) => r.textContent.includes('Looks good, ship it.')));
});

test('inbox UI: single no-key notice, disabled control styling, named inputs, and polls preserve typing', async () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const store = new Map(); // no send key initially
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const timers = [];
  const state = [{
    id: 'run-poll',
    goal: 'Poll preservation',
    createdAt: new Date(now - 600_000).toISOString(),
    running: true,
    activeMs: now,
    runs: [{ id: 'run-poll', goal: 'Poll preservation', createdAt: new Date(now - 600_000).toISOString(), parent: null }],
    totals: { tokensIn: 10, tokensOut: 20, running: 1, finished: 0, exact: true },
    tasks: [
      { key: 'worker', id: 'worker', run: 'run-poll', agent: 'claude', model: 'm', modelLabel: 'm', mode: 'write', state: 'running', phase: 'running', health: 'ok', attempt: 1, elapsed: '1m', steps: 2, tokensIn: 10, tokensOut: 20, tokensExact: true, depth: 0, closed: false, now: 'running step 2' },
    ],
    attention: [],
    inbox: [
      { id: 'q:run-poll:worker:q1', itemId: 'q1', kind: 'question', source: 'task', runId: 'run-poll', runGoal: 'Poll preservation', task: 'worker', taskName: null, agent: 'claude', attempt: 1, targetKey: 'run-poll/worker', title: null, question: 'Pick an option', options: ['alpha', 'beta'], recommend: 'beta', link: null, sinceMs: now - 120_000, time: new Date(now - 120_000).toISOString(), passed: [], agentGone: null, state: 'open' },
      { id: 'q:run-poll:worker:q2', itemId: 'q2', kind: 'todo', source: 'task', runId: 'run-poll', runGoal: 'Poll preservation', task: 'worker', taskName: null, agent: 'claude', attempt: 1, targetKey: 'run-poll/worker', title: 'Manual check', question: 'Check the preview', options: [], recommend: null, link: null, sinceMs: now - 60_000, time: new Date(now - 60_000).toISOString(), passed: [], agentGone: null, state: 'open' },
    ],
    inboxAnswered: [],
    digest: [
      { runId: 'run-poll', runGoal: 'Poll preservation', count: 1, latestMs: now - 30_000, tasks: [{ key: 'worker', id: 'worker', name: null, agent: 'claude', outcome: 'done', finishedMs: now - 30_000 }] },
    ],
  }];

  const document = parseMarkup(indexMarkup);
  const fetchFn = async (url) => {
    if (String(url) === 'api/state') {
      return { ok: true, status: 200, headers: { get: (k) => (k === 'x-orch-server' ? 's1' : k === 'x-orch-heavy' ? '{"running":0,"waiting":0}' : null) }, text: async () => JSON.stringify(state) };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ events: [] }) };
  };

  class FakeEventSource { constructor(url) { this.url = url; } addEventListener() {} close() {} }
  const ctx = vm.createContext({
    document, fetch: fetchFn, localStorage: storage, sessionStorage: storage, EventSource: FakeEventSource,
    ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    URL, AbortSignal: {}, setInterval: () => 0, setTimeout: (fn, ms) => { if (ms === 0) timers.push(fn); return 0; }, clearTimeout() {},
    addEventListener() {}, matchMedia: () => ({ matches: true }),
    getSelection: () => ({ isCollapsed: true, anchorNode: null }),
    history: { replaceState() {} }, location: { hash: '', pathname: '/', search: '', reload() {} },
    innerWidth: 1200, window: { focus() {} }, Date,
  });
  ctx.globalThis = ctx;
  vm.runInContext(appScript, ctx);
  await flush();

  const inbox = document.getElementById('inbox');
  const board = document.getElementById('board');
  const cards = inbox.querySelectorAll('.inbox-card');
  assert.equal(cards.length, 2);

  // 1. No-key notice appears once at the top of the Inbox section, never under individual cards.
  const topNotes = inbox.querySelectorAll('.inbox-note');
  assert.equal(topNotes.length, 1);
  assert.match(topNotes[0].textContent, /no key for sending/i);
  assert.equal(inbox.querySelectorAll('.inbox-card .ic-status').length, 0);

  // 2. Option buttons, Done and Send are disabled, and CSS strips accent styling/hover when disabled.
  for (const btn of inbox.querySelectorAll('.ic-opt, .ic-done, .ic-send')) {
    assert.equal(btn.disabled, true);
  }
  assert.match(appStyles, /\.ic-opt:hover:not\(:disabled\),\.ic-done:hover:not\(:disabled\),\.ic-send:hover:not\(:disabled\)/);
  assert.match(appStyles, /\.ic-opt:disabled,\.ic-opt\.rec:disabled,\.ic-done:disabled,\.ic-send:disabled,\.ic-input:disabled\{[^}]*opacity:\.5;cursor:default;color:var\(--muted\);border-color:var\(--line\);background:var\(--card\)/);
  assert.match(appStyles, /\.ic-opt:disabled \.rec-badge\{[^}]*color:var\(--muted\)/);

  // 3. Every inbox input has a name attribute.
  const inputs = inbox.querySelectorAll('.ic-input');
  assert.equal(inputs.length, 2);
  for (const el of inputs) assert.ok(el.attrs.name && el.attrs.name.length > 0, 'inbox input must have a name attribute');

  // 4. Polls that change the board (not the inbox) do not rebuild inbox cards or steal focus/text.
  const firstCard = cards[0];
  const firstInput = inputs[0];
  firstInput.focus();
  firstInput.value = 'Draft reply in progress';
  await firstInput.dispatch('input');

  state[0].tasks[0].steps = 9;
  state[0].tasks[0].now = 'running step 9';
  await vm.runInContext('refresh()', ctx);
  await flush();

  assert.equal(inbox.querySelectorAll('.inbox-card')[0], firstCard, 'unchanged inbox card node must not be rebuilt');
  assert.equal(inbox.querySelectorAll('.ic-input')[0], firstInput, 'inbox input node must stay intact across board polls');
  assert.equal(document.activeElement, firstInput, 'focus must stay in the inbox reply input');
  assert.equal(firstInput.value, 'Draft reply in progress', 'typed reply text must survive board polls');
  assert.match(board.textContent, /running step 9/, 'board below inbox still updates while typing');

  // Toggling the digest also leaves the inbox cards and focus untouched.
  await board.querySelector('.digest-toggle').click();
  assert.equal(inbox.querySelectorAll('.ic-input')[0], firstInput);
  assert.equal(document.activeElement, firstInput);

  // Even when a new inbox card arrives on a poll while typing, active focus/text is not interrupted
  // until the user leaves the input, after which the deferred card appears with the draft preserved.
  state[0].inbox.push({
    id: 'q:run-poll:worker:q3', itemId: 'q3', kind: 'question', source: 'task', runId: 'run-poll', runGoal: 'Poll preservation',
    task: 'worker', taskName: null, agent: 'claude', attempt: 1, targetKey: 'run-poll/worker', title: null,
    question: 'Third question while typing', options: [], recommend: null, link: null,
    sinceMs: now - 10_000, time: new Date(now - 10_000).toISOString(), passed: [], agentGone: null, state: 'open',
  });
  await vm.runInContext('refresh()', ctx);
  await flush();
  assert.equal(inbox.querySelectorAll('.inbox-card').length, 2, 'inbox holds rebuild while input has focus');
  assert.equal(document.activeElement, firstInput);
  assert.equal(firstInput.value, 'Draft reply in progress');

  // Blur the input and run the focusout catch-up timer: the third card appears and the draft stays.
  firstInput.blur();
  await document.getElementById('runs').dispatch('focusout');
  while (timers.length) timers.shift()();
  await flush();
  assert.equal(inbox.querySelectorAll('.inbox-card').length, 3);
  assert.equal(inbox.querySelector('.ic-input[data-inbox-input="q:run-poll:worker:q1"]').value, 'Draft reply in progress');
});

test('stale card returns 409 once ownership returns to the launching session', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('stale-card');
  const sessEnv = f.launchingSession(run, 'staleses-0001', 'claude');
  // Session is away (last wait well past grace), so its question passes up to the user.
  const staleAt = new Date(Date.now() - 3_600_000).toISOString();
  writeJson(path.join(run.dir, 'main-wait.json'), { pid: process.pid, at: staleAt });
  const meta = readJson(path.join(run.dir, 'run.json'));
  writeJson(path.join(run.dir, 'run.json'), { ...meta, createdAt: staleAt });

  const asker = await f.start(run, 'asker', { config: { hold: true }, flags: ['--read-only'], env: sessEnv });
  await f.ready(asker);
  const q = await f.json(['ask', 'Should I drop the cache?'], { env: asTask(run, 'asker') });

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const cardId = `q:${run.id}:asker:${q.id}`;
  await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.flatMap((s) => s.inbox || []).some((c) => c.id === cardId);
  }, 'passed-up question card did not appear while session was away');

  // Launching session resumes waiting -> ownership returns to the agent.
  waitedNow(run);
  await eventually(async () => {
    const sections = await dash.json('/api/state');
    return !sections.flatMap((s) => s.inbox || []).some((c) => c.id === cardId);
  }, 'question card did not return to the agent after wait resumed');

  // Submitting the stale card must fail with 409 and leave the question open.
  const staleRes = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: cardId, answer: 'yes' }, { token });
  assert.equal(staleRes.status, 409);
  const listed = await f.json(['questions', run.id, 'asker']);
  assert.equal(listed.questions.find((x) => x.id === q.id)?.state, 'open');
  const inbox = await f.json(['inbox', run.id, 'asker']);
  assert.equal(inbox.messages.length, 0);
});

test('usage-limit reply on nested child wakes parent without answering parent open question', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent-limit');
  f.launchingSession(parent, null, 'terminal');
  const lead = await f.start(parent, 'lead', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(lead);
  const leadEnv = asTask(parent, 'lead');
  const parentQ = await f.json(['ask', 'May I remove the old files?', '--user'], { env: leadEnv });

  const child = await f.newRun('child-limit', leadEnv);
  await f.start(child, 'sub', { config: { status: 'failed', error: 'Usage limit reached for this window' }, flags: ['--read-only'], env: leadEnv });
  await f.finished(child, 'sub');

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const limitId = `l:${child.id}:sub:1`;
  await eventually(async () => {
    const sections = await dash.json('/api/state');
    const open = sections.flatMap((s) => s.inbox || []);
    return open.some((c) => c.id === limitId) && open.some((c) => c.itemId === parentQ.id);
  }, 'child usage-limit and parent question cards did not appear');

  const res = await postJson(dash.url, '/api/inbox/answer', { run: child.id, id: limitId, answer: 'Use the other agent' }, { token });
  assert.equal(res.status, 200);

  // Parent received the usage-limit notice, while its unrelated open question remains open.
  const leadInbox = await f.json(['inbox', parent.id, 'lead']);
  assert.ok(leadInbox.messages.some((m) => m.text.includes('Use the other agent')));
  const leadQs = await f.json(['questions', parent.id, 'lead']);
  assert.equal(leadQs.questions.find((x) => x.id === parentQ.id)?.state, 'open');
  const sec = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === parent.id));
    return found && !found.inbox.some((c) => c.id === limitId) ? found : null;
  }, 'usage-limit card did not leave inbox');
  assert.ok(sec.inbox.some((c) => c.itemId === parentQ.id), 'parent open question must remain open in inbox');
});

test('multiple handed-back decisions produce separate cards and resolve only when all are answered', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('multi-decision');
  f.launchingSession(run, null, 'terminal');
  await f.start(run, 'decider', {
    config: {
      finalMessage: 'NEEDS DECISION:\nWhich region?\nWhen to release?\n```orch-result\n{"outcome":"partial","changed":[],"checks":[],"decisions":[{"question":"Which region?","options":["east","west"],"recommendation":"east"},{"question":"When to release?","options":["now","later"],"recommendation":"later"}],"unresolved":[]}\n```',
    },
    flags: ['--read-only'],
  });
  await f.finished(run, 'decider');

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const cards = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.flatMap((s) => s.inbox || []).filter((c) => c.kind === 'needs-decision' && c.task === 'decider');
    return found.length === 2 ? found : null;
  }, 'two separate decision cards did not appear');

  const regionCard = cards.find((c) => c.question === 'Which region?');
  const releaseCard = cards.find((c) => c.question === 'When to release?');
  assert.ok(regionCard && releaseCard);
  assert.notEqual(regionCard.id, releaseCard.id);
  assert.deepEqual(regionCard.options, ['east', 'west']);
  assert.equal(regionCard.recommend, 'east');
  assert.deepEqual(releaseCard.options, ['now', 'later']);
  assert.equal(releaseCard.recommend, 'later');

  // Answering the first decision must leave the second open and keep the task unresolved.
  const r1 = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: regionCard.id, answer: 'east' }, { token });
  assert.equal(r1.status, 200);
  const mid = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === run.id));
    return found && found.inboxAnswered.some((c) => c.id === regionCard.id) ? found : null;
  }, 'first decision did not move to inboxAnswered');
  assert.deepEqual(mid.inbox.map((c) => c.id), [releaseCard.id]);
  const taskMid = readJson(path.join(run.dir, 'tasks', 'decider', 'task.json'));
  assert.equal(taskMid.decisionResolvedAt ?? null, null);

  // Answering the second decision resolves the attempt and leaves zero open cards.
  const r2 = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: releaseCard.id, answer: 'now' }, { token });
  assert.equal(r2.status, 200);
  const after = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === run.id));
    return found && found.inbox.length === 0 && found.inboxAnswered.length === 2 ? found : null;
  }, 'second decision did not complete resolution');
  assert.ok(after.inboxAnswered.some((c) => c.id === regionCard.id && c.answer === 'east'));
  assert.ok(after.inboxAnswered.some((c) => c.id === releaseCard.id && c.answer === 'now'));
  const taskAfter = readJson(path.join(run.dir, 'tasks', 'decider', 'task.json'));
  assert.ok(taskAfter.decisionResolvedAt, 'task should be resolved once all decisions are answered');
});

test('delegated to-do completed after task retry closes the card and rejects duplicate delivery', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('todo-retry');
  f.launchingSession(run, null, 'terminal');

  const w1 = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(w1);
  const todo = await f.json(['ask', 'Verify staging deploy', '--todo', '--title', 'Staging check'], { env: asTask(run, 'worker') });
  f.release(w1);
  await f.finished(run, 'worker');

  // Resume the worker into attempt 2 while the attempt-1 to-do is still open.
  const w2 = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(w2);

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const cardId = `q:${run.id}:worker:${todo.id}`;
  await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.flatMap((s) => s.inbox || []).some((c) => c.id === cardId);
  }, 'attempt-1 to-do did not stay visible in attempt 2');

  const first = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: cardId, done: true }, { token });
  assert.equal(first.status, 200);
  const sec = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const found = sections.find((s) => s.runs.some((r) => r.id === run.id));
    return found && found.inbox.length === 0 && found.inboxAnswered.some((c) => c.id === cardId) ? found : null;
  }, 'to-do card did not close after Done in attempt 2');
  assert.equal(sec.inbox.length, 0);

  // Clicking Done again must fail with 409 and NOT deliver a second copy.
  const second = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: cardId, done: true }, { token });
  assert.equal(second.status, 409);
  const inbox = await f.json(['inbox', run.id, 'worker']);
  assert.equal(inbox.messages.filter((m) => m.text === 'Done').length, 1);
});

test('wait keeps session inbox answers pending until wait exits 6', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('wait-precedence');
  f.launchingSession(run, null, 'terminal');
  await f.start(run, 'limited', { config: { status: 'failed', error: 'Usage limit reached' }, flags: ['--read-only'] });
  await f.finished(run, 'limited');

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const limitId = `l:${run.id}:limited:1`;
  await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.flatMap((s) => s.inbox || []).some((c) => c.id === limitId);
  }, 'usage-limit card did not appear');

  const answered = await postJson(dash.url, '/api/inbox/answer', { run: run.id, id: limitId, answer: 'Use codex instead' }, { token });
  assert.equal(answered.status, 200);

  // First wait must exit 0 for the unread failed result without consuming the session answer.
  const firstWait = JSON.parse((await f.command(['wait', run.id, '--timeout', '5s', '--json'], { code: 0 })).stdout);
  assert.equal(firstWait.inboxAnswers, undefined, 'exit 0 must not consume inboxAnswers');

  // After reading the failed result, the next wait exits 6 and delivers the pending answer.
  await f.command(['result', run.id, 'limited']);
  const secondWait = JSON.parse((await f.command(['wait', run.id, '--timeout', '5s', '--json'], { code: 6 })).stdout);
  assert.equal(secondWait.inboxAnswers.length, 1);
  assert.equal(secondWait.inboxAnswers[0].item, limitId);
  assert.equal(secondWait.inboxAnswers[0].text, 'Use codex instead');
});

// Reported live tasks share the dashboard DOM fixture above.
const now = Date.UTC(2026, 11, 10, 12, 0, 0);
const REPORT = 'Server ready.';
const row = (id, extra) => ({
  key: id, id, run: 'run-reported', agent: 'claude', model: 'm', modelLabel: 'm', mode: 'no-edit', state: 'running', phase: 'running', health: 'ok',
  attempt: 1, elapsed: '5m', steps: 3, tokensIn: 10, tokensOut: 20, tokensExact: true, depth: 0, closed: false, ...extra,
});

async function openBoard(tasks, digest) {
  const state = [{
    id: 'run-reported', goal: 'Serve the build', createdAt: new Date(now - 600_000).toISOString(), running: true, activeMs: now,
    runs: [{ id: 'run-reported', goal: 'Serve the build', createdAt: new Date(now - 600_000).toISOString(), parent: null }],
    totals: { tokensIn: 10, tokensOut: 20, running: 2, finished: 1, exact: true },
    tasks, attention: [], inbox: [], inboxAnswered: [], digest,
  }];
  const document = parseMarkup(indexMarkup);
  const answer = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
  const fetch = async (url) => (url === 'api/state'
    ? { ok: true, status: 200, headers: { get: (k) => (k === 'x-orch-server' ? 's1' : k === 'x-orch-heavy' ? '{"running":0,"waiting":0}' : null) }, text: async () => JSON.stringify(state) }
    : answer({ events: [] }));
  class Silent { observe() {} addEventListener() {} close() {} }
  const ctx = {
    document, fetch, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    EventSource: Silent, ResizeObserver: Silent, MutationObserver: Silent, CSS: { escape: (s) => String(s) }, URL, AbortSignal: {},
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, matchMedia: () => ({ matches: true }),
    getSelection: () => ({ isCollapsed: true, anchorNode: null }), history: { replaceState() {} }, location: { hash: '', pathname: '/', search: '', reload() {} },
    innerWidth: 1200, window: { focus() {} }, Date,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(appScript, ctx);
  await flush();
  return document;
}

const reported = row('server', {
  phase: 'awaiting-review', idle: { since: new Date(now - 60_000).toISOString(), background: 'node server.mjs', steer: 'steer' },
  reported: { turn: 5, read: false, announced: false, message: REPORT, path: '/state/tasks/server/attempt-1/final.txt' }, finalMessage: REPORT,
  report: { outcome: 'done', changed: [], checks: [], decisions: [] },
});
const idle = row('watcher', { idle: { since: new Date(now - 60_000).toISOString(), background: 'node watch.mjs', steer: 'steer' } });
const done = row('done', { state: 'completed', phase: 'awaiting-review', agent: 'codex' });
const entry = (id, agent, outcome, isReported) => ({ key: id, id, name: null, agent, outcome, reported: isReported, finishedMs: now - 30_000 });

test('the digest says a reported task reported and still runs, and a finished one finished', async () => {
  const document = await openBoard([reported, idle, done], [
    { runId: 'run-reported', runGoal: 'Serve the build', count: 2, latestMs: now, tasks: [entry('server', 'claude', 'done', true), entry('done', 'codex', null, false)] },
  ]);
  const toggle = document.querySelector('.digest-toggle');
  assert.match(toggle.textContent, /^▶ 1 finished, 1 reported, still running since you looked · Serve the build$/);
  await toggle.click();
  assert.deepEqual(document.querySelectorAll('.digest-link').map((l) => l.textContent), ['server · claude · done · still running', 'done · codex']);
});

test('the digest keeps its wording when nothing in it reported', async () => {
  // An entry with no `reported` flag, as an older board sent, counts as finished.
  const { reported: _, ...plain } = entry('done', 'codex', 'done', false);
  const document = await openBoard([done], [{ runId: 'run-reported', runGoal: 'Serve the build', count: 1, latestMs: now, tasks: [plain] }]);
  assert.match(document.querySelector('.digest-toggle').textContent, /^▶ 1 finished since you looked/);
});

test('a reported row says so in its state, and an idle one that did not report does not', async () => {
  const document = await openBoard([reported, idle, done], []);
  const states = Object.fromEntries(document.querySelectorAll('tbody.session').map((b) => [b.dataset.key, b.querySelector('td.state').textContent]));
  assert.deepEqual(states, { 'run-reported/server': 'running · idle · reported', 'run-reported/watcher': 'running · idle', 'run-reported/done': 'completed' });
});

test('the details panel of a reported task shows its report and where the final report file is', async () => {
  const document = await openBoard([reported], []);
  const runs = document.getElementById('runs');
  await runs.dispatch('click', { target: runs.querySelector('tbody.session[data-key="run-reported/server"]') });
  await flush();
  const detail = document.getElementById('detail');
  const headings = detail.querySelectorAll('h3').map((h) => h.textContent);
  assert.ok(headings.includes('Reported (its relay still runs)'), headings.join(' | '));
  assert.ok(!headings.includes('Final report'));
  assert.equal(detail.querySelector('.final').textContent, REPORT);
  const fields = Object.fromEntries(detail.querySelectorAll('dt').map((dt, i) => [dt.textContent, detail.querySelectorAll('dd')[i].textContent]));
  assert.equal(fields['final report file'], '/state/tasks/server/attempt-1/final.txt');
});
