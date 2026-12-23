import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { eventually, fixture, jsonl } from './helpers.mjs';

const dashboardDir = new URL('../scripts/dashboard/', import.meta.url);
const appScript = fs.readFileSync(new URL('app.js', dashboardDir), 'utf8');
const indexMarkup = fs.readFileSync(new URL('index.html', dashboardDir), 'utf8');

const asTask = (run, task) => ({ AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: task, AGENT_ORCH_DEPTH: '1' });

function tokenOf(f) {
  return fs.readFileSync(path.join(f.state, 'dashboard-token'), 'utf8').trim();
}

// Minimal valid magic-byte payloads (each >= 12 bytes, matching imageKind()).
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0xff, 0xd9]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP', 'latin1'), Buffer.from('VP8 ', 'latin1'), Buffer.alloc(8)]);

function writeTmp(dir, name, data) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

function rawRequest(urlStr, { method = 'GET', headers = {} } = {}) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('ask --user --image copies images into the run folder and /api/state lists them', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('inbox-img-store');
  f.launchingSession(run, null, 'terminal');

  const src1 = writeTmp(f.root, 'before.png', PNG_BYTES);
  const src2 = writeTmp(f.root, 'after.jpg', JPEG_BYTES);

  const posted = await f.json([
    'ask', '--user', '--run', run.id,
    'Compare the updated layout',
    '--image', src1,
    '--image', src2,
  ]);
  assert.equal(posted.images.length, 2);
  assert.equal(posted.images[0].kind, 'png');
  assert.equal(posted.images[0].name, 'before.png');
  assert.equal(posted.images[0].bytes, PNG_BYTES.length);
  assert.equal(posted.images[1].kind, 'jpg');
  assert.equal(posted.images[1].name, 'after.jpg');
  assert.equal(posted.images[1].bytes, JPEG_BYTES.length);

  // Copied into the run's folder, so deleting the source files leaves them intact.
  fs.rmSync(src1);
  fs.rmSync(src2);
  for (const img of posted.images) {
    const stored = path.join(run.dir, 'inbox-images', img.file);
    assert.ok(fs.existsSync(stored), `expected stored image at ${stored}`);
    assert.ok(!img.file.includes('/') && !img.file.includes('..'));
  }

  const dash = await f.dashboard();
  const card = await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.flatMap((s) => s.inbox || []).find((c) => c.itemId === posted.id) || null;
  }, 'inbox card with images did not appear in /api/state');

  assert.equal(card.images.length, 2);
  assert.deepEqual(card.images.map((i) => ({ index: i.index, name: i.name, type: i.type, bytes: i.bytes })), [
    { index: 0, name: 'before.png', type: 'image/png', bytes: PNG_BYTES.length },
    { index: 1, name: 'after.jpg', type: 'image/jpeg', bytes: JPEG_BYTES.length },
  ]);
  for (let i = 0; i < 2; i++) {
    const u = new URL(card.images[i].url, dash.url);
    assert.equal(u.pathname, '/api/inbox/image');
    assert.equal(u.searchParams.get('run'), run.id);
    assert.equal(u.searchParams.get('id'), card.id);
    assert.equal(u.searchParams.get('index'), String(i));
  }
});

test('ask --user --image validates content, count, size, and flags before posting anything', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('inbox-img-validate');
  f.launchingSession(run, null, 'terminal');

  const goodPng = writeTmp(f.root, 'good.png', PNG_BYTES);
  const disguisedPng = writeTmp(f.root, 'png-as-txt.txt', PNG_BYTES);
  const fakePng = writeTmp(f.root, 'fake.png', Buffer.from('definitely not a real PNG image!'));
  const emptyFile = writeTmp(f.root, 'empty.png', Buffer.alloc(0));
  const oversized = writeTmp(f.root, 'huge.png', Buffer.concat([PNG_BYTES, Buffer.alloc(10 * 1024 * 1024)]));
  const dirPath = path.join(f.root, 'folder.png');
  fs.mkdirSync(dirPath);

  // Fake PNG refuses before copying goodPng or posting anything.
  const badContent = await f.command(['ask', '--user', '--run', run.id, 'Bad content', '--image', goodPng, '--image', fakePng], { code: 2 });
  assert.match(badContent.stderr, /PNG, JPEG, WebP or GIF/);
  assert.equal(fs.existsSync(path.join(run.dir, 'questions.jsonl')), false);
  assert.equal(fs.existsSync(path.join(run.dir, 'inbox-images')), false);

  // Empty file and directory refuse.
  await f.command(['ask', '--user', '--run', run.id, 'Empty file', '--image', emptyFile], { code: 2 });
  await f.command(['ask', '--user', '--run', run.id, 'Dir file', '--image', dirPath], { code: 2 });

  // Oversized (> 10 MB) refuses before copying goodPng or posting anything.
  const tooBig = await f.command(['ask', '--user', '--run', run.id, 'Too big', '--image', goodPng, '--image', oversized], { code: 2 });
  assert.match(tooBig.stderr, /10 MB/);
  assert.equal(fs.existsSync(path.join(run.dir, 'questions.jsonl')), false);
  assert.equal(fs.existsSync(path.join(run.dir, 'inbox-images')), false);

  // More than 6 images refuses.
  const tooMany = await f.command([
    'ask', '--user', '--run', run.id, 'Too many',
    '--image', goodPng, '--image', goodPng, '--image', goodPng,
    '--image', goodPng, '--image', goodPng, '--image', goodPng, '--image', goodPng,
  ], { code: 2 });
  assert.match(tooMany.stderr, /at most 6/);
  assert.equal(fs.existsSync(path.join(run.dir, 'questions.jsonl')), false);

  // Exactly 6 images succeeds, and content-sniffed PNG named .txt is accepted as png.
  const six = await f.json([
    'ask', '--user', '--run', run.id, 'Six images',
    '--image', disguisedPng, '--image', goodPng, '--image', goodPng,
    '--image', goodPng, '--image', goodPng, '--image', goodPng,
  ]);
  assert.equal(six.images.length, 6);
  assert.equal(six.images[0].kind, 'png');
  assert.match(six.images[0].file, /\.png$/);

  // --image with --withdraw refuses.
  await f.command(['ask', '--run', run.id, '--withdraw', six.id, '--image', goodPng], { code: 2 });

  // Delegated task without --user or --todo refuses --image.
  const worker = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(worker);
  const noUser = await f.command(['ask', 'Need parent', '--image', goodPng], { code: 2, env: asTask(run, 'worker') });
  assert.match(noUser.stderr, /--user/);
});

test('/api/inbox/image serves recorded PNG/JPEG/GIF/WebP with nosniff, enforces host/safety checks, and survives answering', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('inbox-img-serve');
  f.launchingSession(run, null, 'terminal');

  const png = writeTmp(f.root, 'a.png', PNG_BYTES);
  const jpg = writeTmp(f.root, 'b.jpg', JPEG_BYTES);
  const gif = writeTmp(f.root, 'c.gif', GIF_BYTES);
  const webp = writeTmp(f.root, 'd.webp', WEBP_BYTES);

  const posted = await f.json([
    'ask', '--user', '--run', run.id, 'Approve these four renders?',
    '--image', png, '--image', jpg, '--image', gif, '--image', webp,
  ]);
  const oldItem = await f.json(['ask', '--user', '--run', run.id, 'Legacy question without images']);

  // Also post from a delegated task.
  const worker = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(worker);
  const taskItem = await f.json(['ask', 'Task screenshot', '--user', '--image', png], { env: asTask(run, 'worker') });

  // Remove source files so serving proves it reads from the run folder copy.
  for (const file of [png, jpg, gif, webp]) fs.rmSync(file);

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const cards = await eventually(async () => {
    const sections = await dash.json('/api/state');
    const open = sections.flatMap((s) => s.inbox || []);
    return open.some((c) => c.itemId === posted.id)
      && open.some((c) => c.itemId === oldItem.id)
      && open.some((c) => c.itemId === taskItem.id) ? open : null;
  }, 'inbox items did not appear');

  const fourCard = cards.find((c) => c.itemId === posted.id);
  const plainCard = cards.find((c) => c.itemId === oldItem.id);
  const taskCard = cards.find((c) => c.itemId === taskItem.id);

  // Old item has no images field.
  assert.equal('images' in plainCard, false);

  // All 4 image formats serve exact bytes with right content-type and nosniff.
  const expected = [
    ['image/png', PNG_BYTES],
    ['image/jpeg', JPEG_BYTES],
    ['image/gif', GIF_BYTES],
    ['image/webp', WEBP_BYTES],
  ];
  for (let i = 0; i < expected.length; i++) {
    const [type, bytes] = expected[i];
    const extraPath = new URL(fourCard.images[i].url, dash.url);
    extraPath.searchParams.set('path', '/etc/passwd');
    const res = await dash.get(extraPath.pathname + extraPath.search);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  }

  // HEAD works and returns empty body with headers.
  const headRes = await rawRequest(new URL(fourCard.images[0].url, dash.url).href, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-type'], 'image/png');
  assert.equal(headRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(headRes.body.length, 0);

  // Delegated task image serves too.
  const taskRes = await dash.get(taskCard.images[0].url);
  assert.equal(taskRes.status, 200);
  assert.equal(taskRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await taskRes.arrayBuffer()), PNG_BYTES);

  // Host check, method check, bad index, out-of-range index, unknown id.
  const badHost = await rawRequest(new URL(fourCard.images[0].url, dash.url).href, { headers: { host: 'evil.example:9999' } });
  assert.equal(badHost.status, 403);
  const badMethod = await rawRequest(new URL(fourCard.images[0].url, dash.url).href, { method: 'POST' });
  assert.equal(badMethod.status, 405);
  assert.equal((await dash.get(`/api/inbox/image?run=${run.id}&id=${encodeURIComponent(fourCard.id)}&index=-1`)).status, 400);
  assert.equal((await dash.get(`/api/inbox/image?run=${run.id}&id=${encodeURIComponent(fourCard.id)}&index=9`)).status, 404);
  assert.equal((await dash.get(`/api/inbox/image?run=${run.id}&id=${encodeURIComponent(`q:${run.id}:session:missing`)}&index=0`)).status, 404);

  // Tampered question record pointing outside inbox-images/ is refused (403).
  jsonl(path.join(run.dir, 'questions.jsonl'), [
    ...fs.readFileSync(path.join(run.dir, 'questions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    {
      id: 'tamper01',
      time: new Date().toISOString(),
      attempt: null,
      question: 'tampered',
      options: [],
      recommend: null,
      to: 'user',
      answerFrom: 'user',
      source: 'session',
      images: [
        { file: '../run.json', kind: 'png', name: 'escape.png', bytes: 10 },
        { file: 'linked.png', kind: 'png', name: 'linked.png', bytes: PNG_BYTES.length },
        { file: 'mismatch.png', kind: 'png', name: 'mismatch.png', bytes: JPEG_BYTES.length },
      ],
    },
  ]);
  const outsideTarget = writeTmp(f.root, 'outside.png', PNG_BYTES);
  fs.symlinkSync(outsideTarget, path.join(run.dir, 'inbox-images', 'linked.png'));
  writeTmp(path.join(run.dir, 'inbox-images'), 'mismatch.png', JPEG_BYTES);

  assert.equal((await dash.get(`/api/inbox/image?run=${run.id}&id=${encodeURIComponent(`q:${run.id}:session:tamper01`)}&index=0`)).status, 403);
  assert.equal((await dash.get(`/api/inbox/image?run=${run.id}&id=${encodeURIComponent(`q:${run.id}:session:tamper01`)}&index=1`)).status, 403);
  assert.equal((await dash.get(`/api/inbox/image?run=${run.id}&id=${encodeURIComponent(`q:${run.id}:session:tamper01`)}&index=2`)).status, 403);

  // Answering the card moves it to inboxAnswered with its images intact and still served.
  const ansRes = await fetch(new URL('/api/inbox/answer', dash.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(dash.url).origin, 'x-orch-token': token },
    body: JSON.stringify({ run: run.id, id: fourCard.id, answer: 'Approve' }),
  });
  assert.equal(ansRes.status, 200);
  const answeredCard = await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.flatMap((s) => s.inboxAnswered || []).find((c) => c.itemId === posted.id) || null;
  }, 'answered card did not move to inboxAnswered');
  assert.equal(answeredCard.answer, 'Approve');
  assert.equal(answeredCard.images.length, 4);
  const afterAns = await dash.get(answeredCard.images[0].url);
  assert.equal(afterAns.status, 200);
  assert.deepEqual(Buffer.from(await afterAns.arrayBuffer()), PNG_BYTES);
});

// ---- fake-DOM UI tests for thumbnails, lightbox, Approve/Reject, and answered images -----------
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
  const document = {
    activeElement: null,
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    dispatch(type, event = {}) { return Promise.all((this.listeners[type] || []).map((fn) => fn({ target: document, currentTarget: document, preventDefault() {}, stopPropagation() {}, ...event }))); },
  };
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

test('dashboard UI shows Approve/Reject on optionless questions, keeps Done on to-dos, renders thumbnails and accessible lightbox, and keeps images on answered cards', async () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const store = new Map([['orchSendKey', 'a'.repeat(48)]]);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const answersSent = [];
  const imgs = [
    { index: 0, name: 'before.png', type: 'image/png', url: 'api/inbox/image?run=run-img&id=q%3Arun-img%3Asession%3Aq1&index=0', bytes: 68 },
    { index: 1, name: 'after.png', type: 'image/png', url: 'api/inbox/image?run=run-img&id=q%3Arun-img%3Asession%3Aq1&index=1', bytes: 68 },
  ];
  const state = [{
    id: 'run-img',
    goal: 'Inbox image UI',
    createdAt: new Date(now - 600_000).toISOString(),
    running: true,
    activeMs: now,
    runs: [{ id: 'run-img', goal: 'Inbox image UI', createdAt: new Date(now - 600_000).toISOString(), parent: null }],
    totals: { tokensIn: 0, tokensOut: 0, running: 1, finished: 0, exact: true },
    tasks: [
      { key: 'worker', id: 'worker', run: 'run-img', agent: 'claude', model: 'm', modelLabel: 'm', mode: 'write', state: 'running', phase: 'running', health: 'ok', attempt: 1, elapsed: '1m', steps: 1, tokensIn: 0, tokensOut: 0, tokensExact: true, depth: 0, closed: false },
    ],
    attention: [],
    inbox: [
      { id: 'q:run-img:session:q1', itemId: 'q1', kind: 'question', source: 'session', runId: 'run-img', runGoal: 'Inbox image UI', task: null, taskName: null, agent: 'claude', attempt: null, targetKey: 'run-img/worker', title: null, question: 'Approve the updated layout?', options: [], recommend: null, link: null, images: imgs, sinceMs: now - 120_000, time: new Date(now - 120_000).toISOString(), passed: [], agentGone: null, state: 'open' },
      { id: 'q:run-img:session:q2', itemId: 'q2', kind: 'question', source: 'session', runId: 'run-img', runGoal: 'Inbox image UI', task: null, taskName: null, agent: 'claude', attempt: null, targetKey: 'run-img/worker', title: null, question: 'Pick theme', options: ['light', 'dark'], recommend: 'dark', link: null, sinceMs: now - 90_000, time: new Date(now - 90_000).toISOString(), passed: [], agentGone: null, state: 'open' },
      { id: 'q:run-img:session:t1', itemId: 't1', kind: 'todo', source: 'session', runId: 'run-img', runGoal: 'Inbox image UI', task: null, taskName: null, agent: 'claude', attempt: null, targetKey: 'run-img/worker', title: 'Manual check', question: 'Confirm deploy', options: [], recommend: null, link: null, sinceMs: now - 60_000, time: new Date(now - 60_000).toISOString(), passed: [], agentGone: null, state: 'open' },
    ],
    inboxAnswered: [],
    digest: [],
  }];

  const document = parseMarkup(indexMarkup);
  const fetchFn = async (url, init = {}) => {
    const target = String(url);
    if (target === 'api/state') {
      return { ok: true, status: 200, headers: { get: (k) => (k === 'x-orch-server' ? 's1' : k === 'x-orch-heavy' ? '{"running":0,"waiting":0}' : null) }, text: async () => JSON.stringify(state) };
    }
    if (target === 'api/inbox/answer') {
      const payload = JSON.parse(init.body);
      answersSent.push(payload);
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

  const inbox = document.getElementById('inbox');
  const q1 = inbox.querySelector('.inbox-card[data-inbox-id="q:run-img:session:q1"]');
  const q2 = inbox.querySelector('.inbox-card[data-inbox-id="q:run-img:session:q2"]');
  const t1 = inbox.querySelector('.inbox-card[data-inbox-id="q:run-img:session:t1"]');

  // Optionless question shows Approve and Reject.
  assert.equal(q1.querySelector('.ic-approve')?.textContent, 'Approve');
  assert.equal(q1.querySelector('.ic-reject')?.textContent, 'Reject');
  assert.equal(q1.querySelector('.ic-done'), null);

  // Question with options keeps options only (no Approve/Reject).
  assert.equal(q2.querySelectorAll('.ic-opt').length, 2);
  assert.equal(q2.querySelector('.ic-approve'), null);
  assert.equal(q2.querySelector('.ic-reject'), null);
  assert.equal(q2.querySelector('.ic-images'), null);

  // To-do keeps Done (no Approve/Reject).
  assert.equal(t1.querySelector('.ic-done')?.textContent, 'Done');
  assert.equal(t1.querySelector('.ic-approve'), null);
  assert.equal(t1.querySelector('.ic-reject'), null);

  // Card with two images renders two accessible thumbnails.
  const thumbs = q1.querySelectorAll('.ic-thumb');
  assert.equal(thumbs.length, 2);
  assert.equal(thumbs[0].attrs['aria-label'], 'View full size: before.png');
  assert.equal(thumbs[0].querySelector('img').attrs.alt, 'before.png');
  assert.equal(thumbs[1].attrs['aria-label'], 'View full size: after.png');

  // Open details panel so we can verify Escape closes only the lightbox, not details.
  const row = document.getElementById('runs').querySelector('tbody.session[data-key="run-img/worker"]');
  await document.getElementById('runs').dispatch('click', { target: row });
  await flush();
  assert.equal(document.querySelector('main').classList.contains('no-detail'), false);

  // Click first thumbnail -> lightbox opens, focus moves to close button.
  const lb = document.getElementById('lightbox');
  await thumbs[0].click();
  assert.equal(lb.hidden, false);
  assert.equal(lb.attrs.role, 'dialog');
  assert.equal(lb.attrs['aria-modal'], 'true');
  assert.equal(lb.attrs['aria-label'], 'Image preview: before.png (1 of 2)');
  assert.equal(lb.querySelector('.lb-img').attrs.src, imgs[0].url);
  assert.ok(document.activeElement === lb.querySelector('.lb-close'), 'lightbox should focus close button on open');

  // Keyboard ArrowRight steps to image 2; Tab wraps focus from last to first button.
  await document.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(lb.attrs['aria-label'], 'Image preview: after.png (2 of 2)');
  assert.equal(lb.querySelector('.lb-img').attrs.src, imgs[1].url);
  const nextBtn = lb.querySelector('.lb-next');
  nextBtn.focus();
  await document.dispatch('keydown', { key: 'Tab', shiftKey: false });
  assert.ok(document.activeElement === lb.querySelector('.lb-close'), 'Tab on last lightbox button should wrap to close button');

  // Escape closes lightbox without closing details panel, restoring focus to thumbnail.
  await document.dispatch('keydown', { key: 'Escape' });
  assert.equal(lb.hidden, true);
  assert.equal(document.querySelector('main').classList.contains('no-detail'), false);
  assert.ok(document.activeElement === thumbs[0], 'closing lightbox should restore focus to opening thumbnail');

  // Clicking backdrop closes lightbox too.
  await thumbs[1].click();
  assert.equal(lb.hidden, false);
  await lb.dispatch('click', { target: lb });
  assert.equal(lb.hidden, true);
  assert.ok(document.activeElement === thumbs[1], 'backdrop close should restore focus to opening thumbnail');

  // Clicking Approve sends text "Approve" through /api/inbox/answer, and answered card keeps its images.
  await q1.querySelector('.ic-approve').click();
  await flush();
  assert.equal(answersSent.length, 1);
  assert.deepEqual(answersSent[0], { run: 'run-img', id: 'q:run-img:session:q1', answer: 'Approve', done: false });

  await inbox.querySelector('.ic-ans-toggle').click();
  const ansRow = inbox.querySelector('.ic-ans-row[data-inbox-id="q:run-img:session:q1"]');
  assert.ok(ansRow);
  assert.equal(ansRow.querySelectorAll('.ic-thumb').length, 2);
});

test('answering two open questions out of order identifies each question in the agent inbox text while keeping answer text bare', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('two-questions');
  f.launchingSession(run, null, 'terminal');

  const worker = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(worker);
  const qA = await f.json(['ask', 'Publish A?', '--user'], { env: asTask(run, 'worker') });
  const qB = await f.json(['ask', 'Publish B?', '--user'], { env: asTask(run, 'worker') });

  const dash = await f.dashboard();
  const token = tokenOf(f);
  const headers = { 'content-type': 'application/json', origin: new URL(dash.url).origin, 'x-orch-token': token };

  // Approve B first, then reject A.
  const resB = await fetch(new URL('/api/inbox/answer', dash.url), {
    method: 'POST', headers, body: JSON.stringify({ run: run.id, id: `q:${run.id}:worker:${qB.id}`, answer: 'Approve' }),
  });
  assert.equal(resB.status, 200);
  const resA = await fetch(new URL('/api/inbox/answer', dash.url), {
    method: 'POST', headers, body: JSON.stringify({ run: run.id, id: `q:${run.id}:worker:${qA.id}`, answer: 'Reject' }),
  });
  assert.equal(resA.status, 200);

  // Answer text itself remains unchanged on the stored message records.
  const inboxJson = await f.json(['inbox', run.id, 'worker', '--all']);
  assert.equal(inboxJson.messages.length, 2);
  assert.equal(inboxJson.messages[0].forQuestion, qB.id);
  assert.equal(inboxJson.messages[0].text, 'Approve');
  assert.equal(inboxJson.messages[1].forQuestion, qA.id);
  assert.equal(inboxJson.messages[1].text, 'Reject');

  // Plain-text inbox output names the answered question id on each sender line in delivery order.
  const inboxText = (await f.command(['inbox', run.id, 'worker', '--all'])).stdout.trimEnd();
  const blocks = inboxText.split('\n\n').slice(1);
  assert.equal(blocks.length, 2);
  const [header0, body0] = blocks[0].split('\n');
  const [header1, body1] = blocks[1].split('\n');
  assert.ok(header0.includes(`(for question ${qB.id})`), header0);
  assert.equal(body0, 'Approve');
  assert.ok(header1.includes(`(for question ${qA.id})`), header1);
  assert.equal(body1, 'Reject');
});
