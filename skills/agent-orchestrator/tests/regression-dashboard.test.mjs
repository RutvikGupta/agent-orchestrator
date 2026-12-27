import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../scripts/dashboard/app.js', import.meta.url), 'utf8');
function snippet(from, until) {
  const start = app.indexOf(from), end = app.indexOf(until, start);
  assert.ok(start >= 0 && end > start, `dashboard script must contain ${from}`);
  return app.slice(start, end);
}

// Execute the actual served handlers with controlled browser interfaces. The separate audit
// also exercises these interactions in Chromium; this net needs only Node, like the suite.
test('dashboard close and Escape clear selection and return the table to full width', () => {
  let refreshes = 0;
  const events = {}, classes = new Set();
  const context = vm.createContext({
    sel: 'section/task', lastDetail: 'old', lastState: 'old', lightbox: null, refresh: () => refreshes++,
    document: { querySelector: () => ({ classList: { add: (value) => classes.add(value) } }),
      addEventListener: (event, callback) => { events[event] = callback; } },
  });
  vm.runInContext(snippet('function closeDetail()', 'document.getElementById("runs")'), context);
  events.keydown({ key: 'Enter' });
  assert.equal(context.sel, 'section/task');
  events.keydown({ key: 'Escape' });
  assert.equal(context.sel, null);
  assert.equal(context.lastDetail, '');
  assert.equal(context.lastState, '');
  assert.ok(classes.has('no-detail'));
  assert.equal(refreshes, 1);
  context.sel = 'section/another';
  context.closeDetail();
  assert.equal(context.sel, null);
  assert.equal(refreshes, 2);
});

test('dashboard jump buttons move to the ends and update their visibility', () => {
  const events = {};
  const panel = { scrollTop: 300, scrollHeight: 1000, clientHeight: 200,
    addEventListener: (name, callback) => { events[name] = callback; } };
  const up = {}, down = {};
  class Observer { constructor(callback) { this.callback = callback; } observe() { this.callback(); } }
  const context = vm.createContext({ document: { getElementById: (id) => ({ detail: panel, 'jump-top': up, 'jump-bottom': down })[id] },
    ResizeObserver: Observer, MutationObserver: Observer });
  vm.runInContext(snippet('const atBottom=', 'async function detail()'), context);
  vm.runInContext(snippet('// Jump to the top', '// Drag the divider'), context);
  assert.equal(up.hidden, false);
  assert.equal(down.hidden, false);
  up.onclick(); events.scroll();
  assert.equal(panel.scrollTop, 0);
  assert.equal(up.hidden, true);
  down.onclick(); events.scroll();
  assert.equal(panel.scrollTop, 1000);
  assert.equal(down.hidden, true);
});

test('text selection and pointer holds survive refresh until the reader releases them', async () => {
  const callbacks = {};
  const panel = { contains: (node) => node === 'selected' };
  let selection = { isCollapsed: false, anchorNode: 'selected' };
  let refreshed = 0, detailed = 0;
  const context = vm.createContext({
    document: { addEventListener: (name, cb) => { callbacks[name] = cb; }, getElementById: () => panel },
    getSelection: () => selection, setTimeout: (fn) => fn(),
    refresh: async () => { refreshed++; }, detail: () => { detailed++; }, lastState: 'before', lastDetail: 'before',
  });
  vm.runInContext(snippet('let pressed=null,behind=false;', 'async function refresh()'), context);
  assert.equal(vm.runInContext('holding(document.getElementById("runs"))', context), true);
  vm.runInContext('behind=true;catchUp()', context);
  assert.equal(refreshed, 0);
  selection = { isCollapsed: true };
  callbacks.selectionchange();
  await Promise.resolve();
  assert.equal(refreshed, 1);
  assert.equal(detailed, 1);
  callbacks.pointerdown({ target: 'selected' });
  vm.runInContext('behind=true;catchUp()', context);
  assert.equal(refreshed, 1);
  callbacks.pointerup();
  await Promise.resolve();
  assert.equal(refreshed, 2);
});

test('a new dashboard server reloads the browser and SSE change calls the refresh handler', async () => {
  let reloaded = 0, kept = 0;
  const listeners = {};
  const context = vm.createContext({
    server: 'old-server', fetch: async () => ({ headers: { get: () => 'new-server' } }),
    location: { reload: () => reloaded++ }, keepState: () => kept++, document: { getElementById: () => null },
  });
  vm.runInContext(snippet('async function refresh()', '// The agent\'s structured report'), context);
  await context.refresh();
  assert.equal(reloaded, 1);
  assert.equal(kept, 1, 'the tab keeps its chosen row and drafts across the reload');
  const soon = () => {};
  vm.runInNewContext(snippet('const presenceUrl=', 'function showEscalation('), {
    soon, sendKey: () => null, EventSource: class {
      constructor(url) { assert.equal(url, 'api/presence'); }
      addEventListener(name, fn) { listeners[name] = fn; }
    },
  });
  assert.equal(listeners.change, soon);
});

test('a panel rebuild keeps where the reader scrolled inside the Brief and the final report', () => {
  const box = (sk, scrollTop = 0) => ({ dataset: { sk }, scrollTop });
  let shown = [box('brief:2', 300), box('final', 50), box('other')];
  const panel = { querySelectorAll: (sel) => { assert.equal(sel, '[data-sk]'); return shown; } };
  const context = vm.createContext({ Map });
  vm.runInContext(snippet('function innerScroll(', '// The latest log fetched'), context);
  const saved = context.innerScroll(panel, true);
  // The rebuild puts new boxes in place, scrolled to the top; the closed box is gone.
  shown = [box('brief:2'), box('final')];
  context.restoreInner(panel, saved);
  assert.deepEqual(shown.map((b) => b.scrollTop), [300, 50]);
  // Another row, or another attempt's Brief, starts at the top.
  shown = [box('brief:3'), box('final')];
  context.restoreInner(panel, context.innerScroll(panel, false));
  assert.deepEqual(shown.map((b) => b.scrollTop), [0, 0]);
});

test('a tab reopens its presence stream as keyed once it gets the send key, and only then', () => {
  const opened = [], closed = [];
  let key = null;
  class EventSource {
    constructor(url) { this.url = url; opened.push(url); }
    addEventListener() {}
    close() { closed.push(this.url); }
  }
  const context = vm.createContext({ soon() {}, showEscalation() {}, sendKey: () => key, EventSource });
  vm.runInContext(snippet('const presenceUrl=', 'function showEscalation('), context);
  assert.deepEqual(opened, ['api/presence']);
  context.rekey();
  assert.deepEqual(opened, ['api/presence'], 'no key yet: the stream stays as it is');
  key = 'a'.repeat(48);
  context.rekey();
  assert.deepEqual([opened, closed], [['api/presence', 'api/presence?keyed=1'], ['api/presence']]);
  context.rekey();
  assert.equal(opened.length, 2, 'a keyed stream is not reopened');
});

test('clicking a parent caret closes and reopens its native children without selecting a row', () => {
  const events = {}, manual = new Map();
  let refreshes = 0, selections = 0;
  const context = vm.createContext({
    manual, live: new Map([['section/main', true]]), lastState: 'old',
    isOpen: (key) => manual.get(key)?.open ?? true,
    refresh: () => refreshes++, getSelection: () => ({ isCollapsed: true }), choose: () => selections++,
    document: { getElementById: () => ({ addEventListener: (name, fn) => { events[name] = fn; } }) },
  });
  vm.runInContext(snippet('document.getElementById("runs").addEventListener("click"', '// Ask once'), context);
  const event = { target: { closest: (selector) => selector.startsWith('.caret') ? { dataset: { key: 'section/main' } } : null } };
  events.click(event);
  assert.equal(manual.get('section/main').open, false);
  events.click(event);
  assert.equal(manual.get('section/main').open, true);
  assert.equal(refreshes, 2);
  assert.equal(selections, 0);
});

test('clicking anywhere on a row with sub-agents opens it, and clicking the chosen row again closes it', () => {
  const events = {}, manual = new Map();
  const context = vm.createContext({
    manual, live: new Map(), lastState: 'old', sel: null,
    isOpen: (key) => manual.get(key)?.open ?? false,
    refresh: () => {}, getSelection: () => ({ isCollapsed: true }),
    document: { getElementById: () => ({ addEventListener: (name, fn) => { events[name] = fn; } }) },
  });
  context.choose = (row) => { context.sel = row?.dataset.key ?? context.sel; };
  vm.runInContext(snippet('function toggleRow(', '// Ask once'), context);
  const row = (key, kids) => ({ dataset: { key }, querySelector: () => (kids ? {} : null) });
  const click = (target) => events.click({ target: { closest: (selector) => (selector === 'tbody.session' ? target : null) } });
  const parent = row('section/main', true);
  click(parent);
  assert.equal(context.sel, 'section/main');
  assert.equal(manual.get('section/main').open, true);
  click(parent);
  assert.equal(manual.get('section/main').open, false);
  click(parent);
  assert.equal(manual.get('section/main').open, true);
  // Choosing another row first, then the parent, opens it again instead of closing it.
  click(parent);
  click(row('section/leaf', false));
  assert.equal(context.sel, 'section/leaf');
  assert.equal(manual.has('section/leaf'), false);
  click(parent);
  assert.equal(manual.get('section/main').open, true);
  events.keydown({ key: 'Enter', target: { closest: (selector) => (selector === 'tbody.session' ? parent : null) } });
  assert.equal(manual.get('section/main').open, false);
});

test('selecting a row opens its detail panel and schedules its live log', async () => {
  let refreshed = 0, detailed = 0;
  const classes = new Set(['no-detail']);
  let composed = 0;
  const marked = [];
  const context = vm.createContext({ sel: null, lastState: 'previous', compose: () => { composed++; },
    document: {
      querySelector: () => ({ classList: { remove: (name) => classes.delete(name) } }),
      querySelectorAll: () => [{ classList: { remove: () => marked.push('unmarked old row') } }],
    },
    refresh: async () => { refreshed++; }, detail: () => { detailed++; },
  });
  vm.runInContext(snippet('function choose(el)', '// Choose a session'), context);
  context.choose(null);
  assert.equal(refreshed, 0);
  context.choose({ dataset: { key: 'section/native-child' }, classList: { add: () => marked.push('marked new row') } });
  assert.deepEqual(marked, ['unmarked old row', 'marked new row'], 'the row is marked at once, before any refresh');
  assert.equal(detailed, 1, 'the details panel paints at once, before the board refreshes');
  await Promise.resolve();
  assert.equal(context.sel, 'section/native-child');
  assert.equal(composed, 1, 'the message box follows the new selection at once');
  assert.equal(classes.has('no-detail'), false);
  assert.equal(refreshed, 1);
  assert.equal(detailed, 1);
});

test('details fetch transcript logs for main and native rows and attempt logs for launched tasks', async () => {
  const fetched = [];
  const long = 'A long prompt. '.repeat(30);
  const prompts = [];
  const promptList = () => panel.children?.find((node) => node.attrs['data-sk'] === 'prompts');
  const panel = {
    scrollTop: 0, scrollHeight: 1000, clientHeight: 200, dataset: {},
    querySelectorAll: () => promptList() ? [promptList()] : [],
    replaceChildren(...children) {
      this.children = children;
      const list = promptList();
      if (list) Object.assign(list, { dataset: { sk: 'prompts' }, scrollTop: 20, clientHeight: 40, scrollHeight: 120 + 20 * list.children.length });
    },
  };
  const context = vm.createContext({
    sel: null, state: [], lastDetail: '', holding: () => false,
    document: { getElementById: () => panel },
    fetch: async (url) => { fetched.push(url); return { json: async () => ({ events: [{ kind: 'says', text: 'Live fixture output.' }], prompts: [...prompts] }) }; },
    $: (tag, attrs, ...children) => ({ tag, attrs, children }), fmt: String, cls: String, startedIn: () => null, reportView: () => [], closeDetail() {},
  });
  vm.runInContext(snippet('const atBottom=', '// The message box for the chosen agent.'), context);
  vm.runInContext('const taskAt = key => state[0].tasks.find(t => key === "section/" + t.key)', context);
  for (const [kind, flags, expected] of [
    ['main', { main: true, outDir: '/main transcript.jsonl' }, 'api/transcript?file=%2Fmain%20transcript.jsonl'],
    ['native', { native: true, outDir: '/child.jsonl' }, 'api/transcript?file=%2Fchild.jsonl'],
    ['task', { run: 'actual-run' }, 'api/events?run=actual-run&task=task'],
  ]) {
    context.sel = `section/${kind}`;
    context.state = [{ id: 'section', tasks: [{ key: kind, id: kind, agent: 'claude', state: 'running', ...flags }] }];
    await context.detail();
    assert.equal(fetched.at(-1), expected);
    assert.match(JSON.stringify(panel.children), /Live fixture output/);
    assert.equal(panel.dataset.sel, `section/${kind}`);
    assert.equal(panel.scrollTop, panel.scrollHeight);
    if (kind === 'main') {
      assert.doesNotMatch(JSON.stringify(panel.children), /Your messages/, 'empty history has no heading');
      prompts.push({ text: 'Earlier prompt' }, { text: long });
      await context.detail();
      assert.match(JSON.stringify(panel.children), /Your messages \(2\)/);
      const list = promptList();
      assert.match(JSON.stringify(list.children[0]), /Earlier prompt/);
      assert.match(list.children[1].attrs.class, /\bshut\b/);
      assert.equal(list.scrollTop, list.scrollHeight, 'first prompt paint opens at the newest message');
      list.children[1].children[0].children[0].attrs.onclick();
      assert.doesNotMatch(promptList().children[1].attrs.class, /\bshut\b/);
      promptList().scrollTop = promptList().scrollHeight - promptList().clientHeight;
      prompts.push({ text: 'Later prompt' });
      await context.detail();
      assert.match(JSON.stringify(panel.children), /Your messages \(3\)/);
      assert.match(JSON.stringify(promptList().children.at(-1)), /Later prompt/);
      assert.equal(promptList().scrollTop, promptList().scrollHeight, 'appends keep a reader at the bottom');

      promptList().scrollTop = 0;
      prompts.shift(); // the server drops the oldest prompt at its cap
      prompts.push({ text: 'Newest prompt' });
      await context.detail();
      assert.equal(promptList().scrollTop, 0, 'a reader at the top stays there');
      assert.doesNotMatch(promptList().children[0].attrs.class, /\bshut\b/, 'an eviction keeps the fold choice on the same prompt');
      assert.match(JSON.stringify(promptList().children[0]), /A long prompt/);
    } else {
      assert.doesNotMatch(JSON.stringify(panel.children), /Your messages/);
    }
  }
});

// Clicking another row while the panel still fetches the previous row's log must show the new
// row: the earlier fetch, finishing last, used to repaint the panel with the old row's details.
function detailContext(shown) {
  const calls = { pending: [], painted: [], release: () => { for (const release of calls.pending.splice(0)) release(); } };
  const context = vm.createContext({
    sel: 'run/a', lastDetail: '', encodeURIComponent,
    state: [{ id: 'run', tasks: [{ key: 'a', run: 'run', id: 'a' }, { key: 'b', run: 'run', id: 'b' }] }],
    fetch: () => new Promise((resolve) => { calls.pending.push(() => resolve({ json: async () => ({ events: [{ kind: 'says', text: 'fresh' }] }) })); }),
    document: { getElementById: () => ({ dataset: { sel: shown } }) },
    taskAt: (key) => ({ key: key.split('/')[1], run: 'run', id: key.split('/')[1] }),
  });
  vm.runInContext(snippet('// The latest log fetched for each recently shown row', '// The message box for the chosen agent.'), context);
  context.paint = (key, t, ext, ev) => calls.painted.push([key, ev === null ? 'loading' : ev.map((e) => e.text).join()]);
  return { context, calls };
}

test('a log fetch for a row chosen earlier does not repaint the details panel', async () => {
  const { context, calls } = detailContext('run/a');
  const pending = context.detail();
  context.sel = 'run/b';
  calls.release();
  await pending;
  assert.deepEqual(calls.painted, []);
});

// Switching rows used to wait for the whole board and the row's log before anything changed.
test('a newly chosen row paints at once, then again with its fresh log', async () => {
  const { context, calls } = detailContext('run/a');
  context.sel = 'run/b';
  const pending = context.detail();
  assert.deepEqual(calls.painted, [['run/b', 'loading']], 'painted before its log arrived');
  calls.release();
  await pending;
  assert.deepEqual(calls.painted, [['run/b', 'loading'], ['run/b', 'fresh']]);
  // Coming back to it shows the log it last had while the new one loads.
  context.sel = 'run/a';
  const back = context.detail();
  context.sel = 'run/b';
  context.document.getElementById = () => ({ dataset: { sel: 'run/a' } });
  const again = context.detail();
  assert.deepEqual(calls.painted.at(-1), ['run/b', 'fresh']);
  calls.release();
  await Promise.all([back, again]);
});

// Hovering a row loads its log, so choosing it right after paints the log at once, with no
// second load.
test('a row hovered before it is chosen paints its log at once', async () => {
  const { context, calls } = detailContext('run/a');
  context.preload('run/b');
  context.preload('run/b');
  assert.equal(calls.pending.length, 1, 'one load per row at a time');
  calls.release();
  await new Promise((resolve) => setImmediate(resolve));
  context.sel = 'run/b';
  const chosen = context.detail();
  assert.deepEqual(calls.painted, [['run/b', 'fresh']], 'the hovered log paints the moment the row is chosen');
  calls.release();
  await chosen;
});

// Replies show links by what they point at, not as a wall of URL-encoded text.
test('reply links show a short label', () => {
  const context = vm.createContext({ URL });
  vm.runInContext(snippet('function linkLabel(url)', 'function inline(text)'), context);
  assert.equal(context.linkLabel('https://10.0.0.5:8080/dags/CI_SMOKE__example_v1/grid?dag_run_id=manual__2026-11-03T18%3A39%3A02.984980%2B00%3A00'),
    'CI_SMOKE__example_v1 · manual__2026-11-03T18:39:02.984980');
  assert.equal(context.linkLabel('https://github.com/example-org/example-repo/pull/123'), 'example-repo#123');
  assert.equal(context.linkLabel('https://github.com/example-org/example-repo/pull/123#discussion_r123'), 'example-repo#123 (comment)');
  assert.equal(context.linkLabel('https://example.com/a/very/long/path/that/goes/on/and/on/file.txt'), 'example.com/…/file.txt');
});

// A small DOM, enough for the page's own refresh(), section drawing and click handler to
// run under Node: elements with attributes, classes, data-*, focus, and simple selectors (tags,
// classes, [attr="value"], descendants, lists).
function fakeDom() {
  const doc = { activeElement: null, focusCalls: [] };
  const parse = (selector) => selector.split(',').map((part) => part.trim().split(/\s+/).map((compound) => {
    const c = { tag: null, classes: [], attrs: [] };
    const re = /([a-z][a-z0-9]*)|\.([\w-]+)|\[([\w-]+)(?:="((?:[^"\\]|\\.)*)")?\]/gy;
    let m, at = 0;
    while (at < compound.length && (m = re.exec(compound))) {
      if (m[1]) c.tag = m[1]; else if (m[2]) c.classes.push(m[2]); else c.attrs.push([m[3], m[4]?.replace(/\\(.)/g, '$1')]);
      at = re.lastIndex;
    }
    if (at !== compound.length) throw new Error(`fake DOM cannot parse ${selector}`);
    return c;
  }));
  const one = (el, c) => el.nodeType === 1 && (!c.tag || el.localName === c.tag) && c.classes.every((k) => el.classList.contains(k))
    && c.attrs.every(([k, v]) => el.attributes.has(k) && (v === undefined || el.attributes.get(k) === v));
  const chain = (el, cs) => one(el, cs.at(-1)) && (cs.length === 1 || [...ancestors(el)].some((a) => chain(a, cs.slice(0, -1))));
  function* ancestors(el) { for (let p = el.parentNode; p; p = p.parentNode) yield p; }
  class Text { constructor(t) { this.nodeType = 3; this.data = String(t); this.parentNode = null; } get textContent() { return this.data; } }
  class El {
    constructor(tag) { this.nodeType = 1; this.localName = tag; this.attributes = new Map(); this.childNodes = []; this.parentNode = null; this.listeners = {}; this.scrollLeft = 0; }
    get className() { return this.attributes.get('class') || ''; }
    set className(v) { this.attributes.set('class', String(v)); }
    get classList() {
      const list = () => this.className.split(/\s+/).filter(Boolean);
      return { contains: (c) => list().includes(c), add: (c) => { if (!list().includes(c)) this.className = [...list(), c].join(' '); },
        remove: (c) => { this.className = list().filter((x) => x !== c).join(' '); } };
    }
    get dataset() { return Object.fromEntries([...this.attributes].filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5), v])); }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.replaceChildren(new Text(v)); }
    append(...kids) { for (const k of kids) { const n = typeof k === 'string' ? new Text(k) : k; n.parentNode?.childNodes.splice(n.parentNode.childNodes.indexOf(n), 1); n.parentNode = this; this.childNodes.push(n); } }
    replaceChildren(...kids) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...kids); }
    replaceWith(n) { const p = this.parentNode; p.childNodes[p.childNodes.indexOf(this)] = n; n.parentNode = p; this.parentNode = null; }
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
    *descendants() { for (const c of this.childNodes) if (c.nodeType === 1) { yield c; yield* c.descendants(); } }
    querySelectorAll(selector) { const cs = parse(selector); return [...this.descendants()].filter((e) => cs.some((c) => chain(e, c))); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    matches(selector) { return parse(selector).some((c) => chain(this, c)); }
    closest(selector) { for (let x = this; x?.nodeType === 1; x = x.parentNode) if (x.matches(selector)) return x; return null; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    focus(options) { doc.focusCalls.push(JSON.parse(JSON.stringify(options ?? null))); doc.activeElement = this; }
    getBoundingClientRect() { return { top: 0 }; }
    getAnimations() { return []; }
  }
  const byId = Object.fromEntries(['runs', 'detail', 'stamp', 'need', 'grand'].map((id) => [id, new El(id === 'runs' || id === 'detail' ? 'section' : 'span')]));
  const listeners = {};
  Object.assign(doc, {
    addEventListener: (name, fn) => { (listeners[name] ||= []).push(fn); },
    fire: (name, event = {}) => { for (const fn of listeners[name] || []) fn(event); },
    createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), createTextNode: (t) => new Text(t),
    getElementById: (id) => byId[id] || null, querySelectorAll: (s) => byId.runs.querySelectorAll(s),
  });
  return doc;
}

// The page's board, drawn by its own code into the fake DOM from a state the test changes.
// With `realHold`, the page's own press and selection hold runs too, with its timers run by the test.
function boardPage({ realHold = false } = {}) {
  const doc = fakeDom(), stored = {};
  const page = { doc, root: doc.getElementById('runs'), board: [], fetches: 0, held: false, timers: [], picked: [] };
  const context = vm.createContext({
    document: doc, sessionStorage: { getItem: (k) => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; } }, stored,
    matchMedia: () => ({ matches: true }), CSS: { escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`) },
    fetch: async () => { page.fetches++; return { headers: { get: () => null }, text: async () => JSON.stringify(page.board) }; },
    getSelection: () => ({ isCollapsed: !page.held, anchorNode: page.held ? page.root : null }), tick() {}, compose() {}, preload() {}, detail() {},
    pick: (row) => page.picked.push(row), setTimeout: (fn) => page.timers.push(fn),
    ...(realHold ? {} : { holding: () => page.held }),
  });
  if (realHold) vm.runInContext(snippet('let pressed=null,behind=false;', 'async function refresh()'), context);
  vm.runInContext(app.slice(0, app.indexOf('// Choosing a row')), context);
  vm.runInContext(snippet('async function refresh()', "// The agent's structured report"), context);
  vm.runInContext(snippet('document.getElementById("runs").addEventListener("click"', '// Ask once'), context);
  page.refresh = () => context.refresh();
  page.run = (code) => vm.runInContext(code, context);
  page.find = (selector, key, value) => page.root.querySelectorAll(selector).find((e) => e.dataset[key] === value) || null;
  page.click = (target) => page.root.listeners.click[0]({ target });
  page.stored = stored;
  return page;
}
const taskRow = (id, extra = {}) => ({ key: `r~${id}`, id, depth: 0, parentKey: null, state: 'running', agent: 'claude', modelLabel: 'opus', mode: 'write',
  attempt: 1, elapsed: '1m', steps: 3, tokensIn: 10, tokensOut: 5, tokensExact: true, now: 'working', ...extra });
const boardSection = (id) => ({
  id, goal: `Goal ${id}`, createdAt: '2026-11-05T10:00:00Z', attention: [], totals: { running: 1, finished: 1, tokensIn: 20, tokensOut: 10, exact: true },
  tasks: [taskRow('a', { state: 'completed' }), taskRow('b')],
  runs: [{ id: 'r', goal: 'Run r', parent: null }],
});

test('a redraw keeps focus on the same tree row or toggle, and never takes it from outside the board', async () => {
  const page = boardPage(), { doc, root } = page;
  page.board = [boardSection('s1'), boardSection('s2')];
  page.board[0].tasks.push(taskRow('old', { state: 'completed', older: true })); // folded away: the section's toggle shows
  await page.refresh();
  // Each redraw replaces the focused element; its replacement gets the focus, without scrolling.
  const keeps = async (selector, key, value) => {
    const old = page.find(selector, key, value);
    assert.ok(old, `${selector} ${value} is drawn`);
    old.focus();
    doc.focusCalls.length = 0;
    page.board[1].tasks[1].now = `still working ${Math.random()}`; // any change redraws the whole board
    await page.refresh();
    const now = doc.activeElement;
    assert.notEqual(now, old, 'the board was rebuilt');
    assert.ok(root.contains(now) && now.matches(selector) && now.dataset[key] === value, `focus is back on ${selector} ${value}`);
    assert.deepEqual(doc.focusCalls, [{ preventScroll: true }]);
    assert.equal(page.run('refocusing'), false);
  };
  await keeps('tbody.session', 'key', 's1/r~a');
  await keeps('.older', 'run', 's1');
  // Focus outside the board, such as in the message box, stays where it is.
  const box = doc.createElement('textarea');
  box.focus();
  doc.focusCalls.length = 0;
  page.board[1].tasks[1].now = 'outside';
  await page.refresh();
  assert.equal(doc.activeElement, box);
  assert.deepEqual(doc.focusCalls, []);
});

test('the older toggle redraws its own section at once, even with text selected on the board', async () => {
  const page = boardPage(), { doc, root } = page;
  page.board = [boardSection('s1'), boardSection('s2')];
  page.board[0].tasks.push(taskRow('old', { state: 'completed', older: true }));
  await page.refresh();
  const other = page.find('.run', 'run', 's2');
  assert.equal(page.find('tbody.session', 'key', 's1/r~old'), null, 'the older row is folded away');
  page.held = true; // text is selected in the board: refresh() holds every redraw back
  const fetches = page.fetches;
  const button = page.find('.older', 'run', 's1');
  assert.equal(button.textContent, 'show 1 older');
  button.focus();
  page.click(button);
  assert.ok(page.find('tbody.session', 'key', 's1/r~old'), 's1 lists its older row at once');
  assert.equal(page.find('.run', 'run', 's2'), other, 'the other section, and the selection in it, are left alone');
  assert.equal(page.fetches, fetches, 'drawn from the board already loaded');
  assert.ok(doc.activeElement.matches('.older[data-run="s1"]') && root.contains(doc.activeElement), 'the toggle keeps the focus');
  assert.equal(doc.activeElement.textContent, 'hide older');
  page.click(page.find('.older', 'run', 's1'));
  assert.equal(page.find('tbody.session', 'key', 's1/r~old'), null, 's1 folds it away again');
  // Other updates still wait for the selection to clear.
  page.board[1].goal = 'Changed';
  await page.refresh();
  assert.equal(page.find('.run', 'run', 's2'), other);
});

test('a press holds the board until it ends, so the click lands on the element pressed; one redraw then catches up', async () => {
  const page = boardPage({ realHold: true }), { doc, root } = page;
  page.board = [boardSection('s1'), boardSection('s2')];
  await page.refresh();
  const settle = async () => { while (page.timers.length) page.timers.shift()(); await new Promise((resolve) => setImmediate(resolve)); };
  for (const [selector, key, value, end] of [['tbody.session', 'key', 's1/r~b', 'pointerup'], ['tbody.session', 'key', 's2/r~a', 'pointerup'], ['tbody.session', 'key', 's1/r~a', 'pointercancel']]) {
    const pressed = page.find(selector, key, value), fetches = page.fetches;
    doc.fire('pointerdown', { target: pressed });
    page.board[1].tasks[1].now = `busy during ${value} ${end}`;
    await page.refresh(); // a poll lands while the pointer is down
    assert.equal(page.fetches, fetches + 1);
    assert.ok(root.contains(pressed), `${value} is still on the board while pressed`);
    doc.fire(end, {});
    if (end === 'pointerup') page.click(pressed); // the browser's click follows the release, before any timer
    assert.ok(root.contains(pressed), 'the click is handled before the board catches up');
    await settle();
    assert.equal(page.fetches, fetches + 2, 'one redraw catches up');
    assert.ok(!root.contains(pressed) && page.find(selector, key, value), 'the board is redrawn after the release');
  }
  assert.deepEqual(page.picked.map((row) => row.dataset.key), ['s1/r~b', 's2/r~a'], 'each pressed tree row is chosen; a cancelled press chooses none');
  // Without a press, a poll redraws at once.
  page.board[1].tasks[1].now = 'no press';
  const before = page.find('tbody.session', 'key', 's2/r~a');
  await page.refresh();
  assert.ok(!root.contains(before));
});

test('a row opens by itself only for a running agent or a main session with a running row under it', () => {
  const app = fs.readFileSync(new URL('../scripts/dashboard/app.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(`${app.slice(app.indexOf('const autoOpen='), app.indexOf('const isOpen='))};this.autoOpen=autoOpen;`, context);
  const open = (tasks) => [...context.autoOpen(tasks)].sort();
  const row = (key, state, parentKey = null, extra = {}) => ({ key, state, parentKey, ...extra });
  // A running agent over a running sub-agent opens; so does a main session, running or idle.
  assert.deepEqual(open([row('main', 'idle', null, { main: true }), row('lead', 'running', 'main'), row('child', 'running', 'lead')]), ['lead', 'main']);
  // A finished agent stays closed, though a sub-agent under it still runs, and so does its own parent's view of it.
  assert.deepEqual(open([row('main', 'running', null, { main: true }), row('done', 'completed', 'main'), row('late', 'running', 'done')]), ['main']);
  assert.deepEqual(open([row('done', 'completed'), row('late', 'running', 'done')]), []);
  for (const state of ['closed', 'failed', 'stopped', 'parked', 'needs-decision']) assert.deepEqual(open([row('p', state), row('c', 'running', 'p')]), [], state);
  // Nothing runs below: nothing opens.
  assert.deepEqual(open([row('lead', 'running'), row('child', 'completed', 'lead')]), []);
  // The count a closed row shows names the hidden rows that still run.
  assert.ok(app.includes('" hidden"+(busy.get(t.key)?" · "+busy.get(t.key)+" running":"")'));
});

test('tree lines: one per parent, to the bottom of its last child, in the colour of the row beside it', () => {
  const context = vm.createContext({});
  vm.runInContext(`const IND=18;${snippet('function treeGuides(', '// A row with sub-agents opens while')};this.treeGuides=treeGuides;this.guideLayers=guideLayers;`, context);
  // main > a > (a1, a2), main > b > b1, in the order the board lists them, with each row's status.
  const rows = [['main', 0, 'd-run'], ['a', 1, 'd-run'], ['a1', 2, 'd-ok'], ['a2', 2, 'd-bad'], ['b', 1, 'd-ok'], ['b1', 2, '']].map(([key, depth, tone]) => ({ key, depth, tone }));
  const guides = context.treeGuides(rows);
  const of = (key) => {
    const g = guides.get(key), depth = rows.find((r) => r.key === key).depth;
    return { last: g.last, kids: g.kids, cont: Array.from({ length: Math.max(0, depth - 1) }, (_, i) => Boolean(g.cont[i + 1])), tone: Array.from(g.tone) };
  };
  assert.deepEqual(of('main'), { last: false, kids: true, cont: [], tone: ['d-run'] });
  assert.deepEqual(of('a'), { last: false, kids: true, cont: [], tone: ['d-run', 'd-run'] }, 'b follows a');
  assert.deepEqual(of('a1'), { last: false, kids: false, cont: [true], tone: ['d-run', 'd-run', 'd-ok'] }, "a's line runs on to b");
  assert.deepEqual(of('a2'), { last: true, kids: false, cont: [true], tone: ['d-run', 'd-run', 'd-bad'] });
  assert.deepEqual(of('b'), { last: true, kids: true, cont: [], tone: ['d-run', 'd-ok'] });
  assert.deepEqual(of('b1'), { last: true, kids: false, cont: [false], tone: ['d-run', 'd-ok', ''] }, 'nothing follows b, so its parent line has ended');

  const layers = (key, second) => context.guideLayers(rows.find((r) => r.key === key).depth, guides.get(key), second);
  const line = (colour) => `linear-gradient(var(--${colour}),var(--${colour}))`;
  // a2, the last child, failed: beside it the main session's line runs through in the colour of a,
  // the running row a2 sits under, and a2's own line is red and runs to the bottom of its row.
  assert.equal(layers('a2', false), `;--gi:${line('run')},${line('bad')};--gs:2px 100%,2px 100%;--gp:12px 0,30px 0`);
  assert.equal(layers('a2', true), `;--gi:${line('run')},${line('bad')};--gs:2px 100%,2px 100%;--gp:12px 0,30px 0`, 'and on its second line too');
  // a1, done, with a sibling below: its own line is green and runs the whole height of both lines.
  assert.equal(layers('a1', false), `;--gi:${line('run')},${line('ok')};--gs:2px 100%,2px 100%;--gp:12px 0,30px 0`);
  assert.equal(layers('a1', true), `;--gi:${line('run')},${line('ok')};--gs:2px 100%,2px 100%;--gp:12px 0,30px 0`);
  // An open parent: the line that starts under its arrow has the parent's own colour.
  assert.equal(layers('a', false), `;--gi:${line('run')},${line('run')};--gs:2px 100%,2px 30%;--gp:12px 0,30px 100%`);
  assert.equal(layers('main', false), `;--gi:${line('run')};--gs:2px 30%;--gp:12px 100%`);
  // A row with no status colour (idle, closed, parked) keeps the plain line.
  assert.equal(layers('b1', false), `;--gi:${line('guide')};--gs:2px 100%;--gp:30px 0`);
  assert.equal(layers('b1', true), `;--gi:${line('guide')};--gs:2px 100%;--gp:30px 0`, "the main session's line ended with b, so only b's line is beside b1");
  assert.doesNotMatch(rows.map((r) => layers(r.key, false) + layers(r.key, true)).join(' '), /px 1px/, 'no horizontal lines');
  assert.equal(context.guideLayers(1, undefined, false), '');
});

test('a section heading shows a short title, cut at a word, and keeps a short one whole', () => {
  const context = vm.createContext({});
  vm.runInContext(`${snippet('const TITLE_MAX=', '\n')};this.shortTitle=shortTitle;`, context);
  const long = 'Design the output stage in the design doc, cut subtasks on the onboarding board, and give the work breakdown before any implementation (example-org/example-repo#12)';
  const short = context.shortTitle(long);
  assert.equal(short, 'Design the output stage in the design doc, cut subtasks on…');
  assert.ok(short.length <= 61 && long.startsWith(short.slice(0, -1)));
  assert.equal(context.shortTitle('Fix the parser'), 'Fix the parser');
  assert.equal(context.shortTitle('x'.repeat(60)), 'x'.repeat(60), 'a title at the limit is whole');
  assert.equal(context.shortTitle('y'.repeat(80)), `${'y'.repeat(60)}…`, 'one long word is cut at the limit');
});

test('elapsed time shows seconds only under a minute, and only a running row counts up', () => {
  const context = vm.createContext({});
  vm.runInContext(`${snippet('function elapsedText(', '// A section\'s heading shows')};this.elapsedText=elapsedText;this.shortElapsed=shortElapsed;this.ticking=ticking;`, context);
  const { elapsedText, shortElapsed, ticking } = context;
  assert.deepEqual([0, 59_000, 60_000, 61_000, 3_599_000].map(elapsedText), ['0s', '59s', '1m', '1m', '59m']);
  assert.deepEqual([3_600_000, 3_900_000, 86_400_000 * 18 + 3_600_000 * 5].map(elapsedText), ['1h00m', '1h05m', '18d5h']);
  // What the board sends for a row that is not counted here: its seconds are dropped past a minute.
  assert.deepEqual(['45s', '27m18s', '1h05m', '18d0h', '-'].map(shortElapsed), ['45s', '27m', '1h05m', '18d0h', '-']);
  const at = '2026-01-01T00:00:00.000Z';
  assert.equal(ticking({ state: 'running', startedAt: at }), true);
  assert.equal(ticking({ state: 'running', phase: 'parked', startedAt: at }), false, 'a parked task does not count up');
  assert.equal(ticking({ state: 'completed', startedAt: at }), false);
  assert.equal(ticking({ state: 'running' }), false, 'no start time, nothing to count from');
});

// A parked agent waits on a wake condition: it is neither working nor finished, so it has its own
// colour rather than the idle grey, in its state text, its dot and the tree line beside it.
test('a parked row has its own colour in the state text, the dot and the tree line', () => {
  const css = fs.readFileSync(new URL('../scripts/dashboard/app.css', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(`${snippet('const outcome=', 'const exitedLabel=')}${snippet('const cls=', '\n')};${snippet('const reviewing=', '\n')};${snippet('const dotClass=', '\n')};${snippet('const TONES=', '\n')};this.outcome=outcome;this.cls=cls;this.dotClass=dotClass;this.TONES=TONES;`, context);
  const parked = { state: 'running', phase: 'parked' };
  assert.equal(context.outcome(parked), 'parked');
  assert.equal(context.cls('parked'), 's-parked');
  assert.equal(context.dotClass(parked), 'd-park');
  assert.equal(context.TONES['d-park'], 'var(--park)');
  assert.notEqual(context.cls('idle'), 's-parked');
  assert.equal(context.dotClass({ state: 'idle' }), '');
  // Both themes define the colour, and it differs from the idle grey.
  const park = [...css.matchAll(/--park:(#[0-9a-f]{6})/g)].map((m) => m[1]), idle = [...css.matchAll(/--idle:(#[0-9a-f]{6})/g)].map((m) => m[1]);
  assert.equal(park.length, 2, 'light and dark themes define --park');
  park.forEach((colour, i) => assert.notEqual(colour, idle[i]));
  for (const rule of ['.s-parked{color:var(--park)}', '.dot.d-park{background:var(--park)}', '.caret.d-park{color:var(--park)}']) assert.ok(css.includes(rule), rule);
});

// A finished task whose result waits on review is the orchestrator's to act on: its row is tinted
// purple and its dot pulses purple, as a running row's dot pulses, until it is accepted.
test('a row awaiting review is tinted purple and its dot pulses', () => {
  const css = fs.readFileSync(new URL('../scripts/dashboard/app.css', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(`${snippet('const outcome=', 'const exitedLabel=')}${snippet('const reviewing=', '\n')};${snippet('const dotClass=', '\n')};this.reviewing=reviewing;this.dotClass=dotClass;`, context);
  const waiting = { state: 'completed', phase: 'awaiting-review', attention: { kind: 'awaiting-review' } };
  assert.equal(context.dotClass(waiting), 'd-review');
  // Accepted, or any completed task the board does not list for review: green as before.
  assert.equal(context.dotClass({ state: 'completed', phase: 'accepted', attention: null }), 'd-ok');
  assert.equal(context.dotClass({ state: 'needs-decision', attention: { kind: 'needs-decision' } }), 'd-ask');
  assert.ok(app.includes('(reviewing(t)?" reviewing":"")'), 'the row carries the reviewing class');
  assert.ok(app.includes('querySelectorAll(".dot.d-run,.dot.d-review,.g-work")'), 'review dots pulse in step with running ones');
  assert.match(css, /\.dot\.d-review\{background:var\(--ask\);animation:pulse /);
  assert.match(css, /tbody\.session\.reviewing\{background:color-mix\(in srgb,var\(--ask\)/);
});
