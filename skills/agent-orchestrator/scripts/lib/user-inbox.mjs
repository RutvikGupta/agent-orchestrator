// The dashboard's decision inbox: items that need the user (questions with `ask --user` or passed
// up to the user, handed-back decisions reaching the user, usage-limit stops, and session/task
// to-dos), answering them in place, and the per-run digest of routine completions.
//
// Run-level items posted at depth 0 live in `<run>/questions.jsonl` and `<run>/answers.jsonl`,
// using the same append-only format as task questions. Answers that reach the launching session go
// into `<run>/session-inbox.jsonl` (acknowledged in `session-inbox-read.jsonl`), which wakes its
// `wait` on the run with exit 6. Handled handed-back decisions and usage-limit cards are recorded
// in `<run>/inbox-handled.jsonl` so they leave the open inbox and appear in the Answered list.

import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asksDecision } from "./briefs.mjs";
import { SendError, deliverMessage, imageKind } from "./commands/inbox.mjs";
import { TASK_ID } from "./config.mjs";
import { addresseeOf as currentAddresseeOf } from "./dashboard-state.mjs";
import { parentOf, runById } from "./finish-notice.mjs";
import { firstLine } from "./format.mjs";
import { ANSWERS_FILE, QUESTIONS_FILE, answerOf, readInbox, readQuestions } from "./inbox.mjs";
import { DASHBOARD_CALLER, USER_DASHBOARD, guard, recordChange } from "./ownership.mjs";
import { describe, interruptHeld, isParked, loadTask, relayAlive, saveTask, taskDir } from "./runs.mjs";

export const SESSION_INBOX_FILE = "session-inbox.jsonl";
export const SESSION_INBOX_READ_FILE = "session-inbox-read.jsonl";
export const INBOX_HANDLED_FILE = "inbox-handled.jsonl";
export const INBOX_IMAGES_DIR = "inbox-images";
export const MAX_INBOX_IMAGES = 6;
export const MAX_INBOX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_CONTENT_TYPES = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
});
const SAFE_IMAGE_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]*\.(png|jpg|gif|webp)$/;
const MAX_ANSWERED = 50;

function isSafeImageRecord(img) {
  return Boolean(
    img && typeof img === "object"
    && typeof img.kind === "string" && Object.hasOwn(IMAGE_CONTENT_TYPES, img.kind)
    && typeof img.file === "string" && SAFE_IMAGE_FILE.test(img.file)
    && img.file.endsWith(`.${img.kind}`),
  );
}

// Validate image files for `ask --user --image` by content (not extension) and size before anything
// is copied or posted. Returns [{ data, kind, name, bytes }].
export function readInboxImages(filePaths = []) {
  if (!Array.isArray(filePaths) || !filePaths.length) return [];
  if (filePaths.length > MAX_INBOX_IMAGES) {
    throw new SendError(`attach at most ${MAX_INBOX_IMAGES} images`, 400);
  }
  const out = [];
  for (let i = 0; i < filePaths.length; i++) {
    const rawPath = String(filePaths[i] ?? "");
    if (!rawPath.trim()) throw new SendError("--image requires a file path", 400);
    const resolved = path.resolve(rawPath);
    let fd;
    try {
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    } catch (error) {
      throw new SendError(`cannot read --image "${rawPath}": ${error.message}`, 400);
    }
    let data;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new SendError(`--image "${rawPath}" is not a regular file`, 400);
      if (st.size === 0) throw new SendError(`--image "${rawPath}" is empty`, 400);
      if (st.size > MAX_INBOX_IMAGE_BYTES) {
        throw new SendError(`--image "${rawPath}" exceeds ${MAX_INBOX_IMAGE_BYTES / (1024 * 1024)} MB`, 400);
      }
      const buf = Buffer.alloc(st.size + 1);
      let offset = 0;
      while (offset < buf.length) {
        const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
        if (n === 0) break;
        offset += n;
      }
      if (offset === 0) throw new SendError(`--image "${rawPath}" is empty`, 400);
      if (offset > MAX_INBOX_IMAGE_BYTES) {
        throw new SendError(`--image "${rawPath}" exceeds ${MAX_INBOX_IMAGE_BYTES / (1024 * 1024)} MB`, 400);
      }
      data = buf.subarray(0, offset);
    } finally {
      fs.closeSync(fd);
    }
    const kind = imageKind(data);
    if (!kind) {
      throw new SendError(`--image "${rawPath}" must be a PNG, JPEG, WebP or GIF image`, 400);
    }
    const name = path.basename(resolved).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120) || `image-${i + 1}.${kind}`;
    out.push({ data, kind, name, bytes: data.length });
  }
  return out;
}

// Copy validated inbox images into `<run>/inbox-images/` so they survive worktree removal.
// Cleans up any files written if a later write fails.
export function saveInboxImages(runDir, validated) {
  if (!validated?.length) return [];
  const folder = path.join(runDir, INBOX_IMAGES_DIR);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(folder).isDirectory()) {
    throw new SendError("inbox image folder is not a directory", 500);
  }
  const prefix = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(4).toString("hex")}`;
  const saved = [];
  try {
    for (let i = 0; i < validated.length; i++) {
      const img = validated[i];
      const file = `${prefix}-${i + 1}.${img.kind}`;
      fs.writeFileSync(path.join(folder, file), img.data, { mode: 0o600, flag: "wx" });
      saved.push({ file, kind: img.kind, name: img.name, bytes: img.bytes });
    }
  } catch (error) {
    cleanupInboxImages(runDir, saved);
    throw error;
  }
  return saved;
}

export function cleanupInboxImages(runDir, saved) {
  if (!saved?.length) return;
  const folder = path.join(runDir, INBOX_IMAGES_DIR);
  for (const img of saved) {
    if (!isSafeImageRecord(img)) continue;
    try {
      fs.rmSync(path.join(folder, img.file), { force: true });
    } catch {}
  }
}

function inboxImagesView(cardId, runId, rawImages) {
  if (!Array.isArray(rawImages) || !rawImages.length) return [];
  const out = [];
  for (let i = 0; i < rawImages.length; i++) {
    const img = rawImages[i];
    if (!isSafeImageRecord(img)) continue;
    out.push({
      index: i,
      name: typeof img.name === "string" && img.name ? img.name : `image ${i + 1}`,
      type: IMAGE_CONTENT_TYPES[img.kind],
      url: `api/inbox/image?run=${encodeURIComponent(runId)}&id=${encodeURIComponent(cardId)}&index=${i}`,
      ...(Number.isInteger(img.bytes) && img.bytes >= 0 ? { bytes: img.bytes } : {}),
    });
  }
  return out;
}

const IMAGE_INDEX = /^(?:0|[1-9]\d{0,2})$/;

// Read one image recorded on an open or answered inbox item of `run`, looked up strictly by item id
// and index (never by a path from the request). Verifies realpath, refuses symlinks, caps size, and
// confirms the file's content bytes match its recorded image type.
export async function readInboxImage(run, { id, index }) {
  if (typeof id !== "string" || !id) return { status: 400, error: "bad inbox item id" };
  if (typeof index !== "string" || !IMAGE_INDEX.test(index)) return { status: 400, error: "bad image index" };
  const parts = id.split(":");
  if (parts.length !== 4 || parts[0] !== "q") return { status: 404, error: "no image for that inbox item" };
  const [, runId, target, itemId] = parts;
  if (runId !== run.id) return { status: 400, error: "inbox item does not belong to this run" };
  let dir;
  if (target === "session") {
    dir = run.dir;
  } else {
    if (!TASK_ID.test(target)) return { status: 400, error: "bad task id" };
    if (!loadTask(run, target)) return { status: 404, error: `no task ${target} in run ${run.id}` };
    dir = taskDir(run, target);
  }
  const q = readQuestions(dir).find((x) => x.id === itemId);
  if (!q || q.withdrawnAt) return { status: 404, error: "unknown inbox item" };
  const i = Number(index);
  const img = Array.isArray(q.images) ? q.images[i] : null;
  if (!img) return { status: 404, error: "no image at that index" };
  if (!isSafeImageRecord(img)) return { status: 403, error: "invalid image record" };
  const real = (f) => fs.promises.realpath(f).catch(() => null);
  const root = await real(run.dir);
  if (!root) return { status: 404, error: "unknown run" };
  const file = path.join(root, INBOX_IMAGES_DIR, img.file);
  const resolved = await real(file);
  if (!resolved) return { status: 404, error: "image file not found" };
  if (resolved !== file) return { status: 403, error: "not an image of this run" };
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    return error.code === "ELOOP"
      ? { status: 403, error: "not an image of this run" }
      : { status: 404, error: "image file not found" };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { status: 404, error: "image file not found" };
    if (st.size === 0 || st.size > MAX_INBOX_IMAGE_BYTES) return { status: 403, error: "image size out of bounds" };
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset === 0 || offset > MAX_INBOX_IMAGE_BYTES) return { status: 403, error: "image size out of bounds" };
    const data = buf.subarray(0, offset);
    const sniffed = imageKind(data);
    if (!sniffed || sniffed !== img.kind) return { status: 403, error: "image content does not match record" };
    return { status: 200, type: IMAGE_CONTENT_TYPES[sniffed], data };
  } finally {
    await handle.close();
  }
}

function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) out.push(value);
    } catch {}
  }
  return out;
}

// Validate an optional link URL: only http:// or https:// so the dashboard never renders a script URL.
export function validLink(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const text = String(raw).trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    return { error: `--link must be an http:// or https:// URL (got "${text}")` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `--link must use http:// or https:// (got "${url.protocol}")` };
  }
  return { url: url.href };
}

// Append a user answer message for the launching session of `run`, waking its `wait` (exit 6).
export function appendSessionMessage(run, entry) {
  const message = { id: randomUUID().slice(0, 8), time: new Date().toISOString(), from: "user", ...entry };
  fs.appendFileSync(path.join(run.dir, SESSION_INBOX_FILE), `${JSON.stringify(message)}\n`);
  return message;
}

export function unreadSessionMessages(run) {
  const read = new Set(readLines(path.join(run.dir, SESSION_INBOX_READ_FILE)).map((r) => r.id));
  return readLines(path.join(run.dir, SESSION_INBOX_FILE)).filter((m) => typeof m.id === "string" && typeof m.text === "string" && !read.has(m.id));
}

export function markSessionMessagesRead(run, ids) {
  if (!ids.length) return;
  const time = new Date().toISOString();
  fs.appendFileSync(path.join(run.dir, SESSION_INBOX_READ_FILE), ids.map((id) => `${JSON.stringify({ id, time })}\n`).join(""));
}

// Full message text as `wait` prints it, never cut short, with the inbox item's id.
export function sessionMessageText(m) {
  const what = m.item ? `inbox item ${m.item}` : "inbox";
  return `message from the user for ${what} (${m.time}): ${m.text}`;
}

export function readInboxHandled(run) {
  const map = new Map();
  if (!run?.dir) return map;
  for (const h of readLines(path.join(run.dir, INBOX_HANDLED_FILE))) {
    if (typeof h?.id === "string" && !map.has(h.id)) map.set(h.id, h);
  }
  return map;
}

export function appendInboxHandled(run, entry) {
  fs.appendFileSync(path.join(run.dir, INBOX_HANDLED_FILE), `${JSON.stringify(entry)}\n`);
  return entry;
}

// Whether a run has any open session-level inbox items (used by dashboard idle / openWork checks).
export function hasOpenSessionInbox(run) {
  if (!run?.dir || !fs.existsSync(path.join(run.dir, QUESTIONS_FILE))) return false;
  return readQuestions(run.dir).some((q) => !q.answeredAt && !q.withdrawnAt);
}

// Withdraw an open question or to-do posted in `dir` (a task folder or a run folder).
export function withdrawQuestion(dir, id, { note = null } = {}) {
  const questions = readQuestions(dir);
  const q = questions.find((x) => x.id === id);
  if (!q) throw new SendError(`no inbox item ${id}`, 404);
  if (q.withdrawnAt) throw new SendError(`inbox item ${id} is already withdrawn`, 409);
  const messages = readInbox(dir);
  if (answerOf(q, messages)) throw new SendError(`inbox item ${id} is already answered`, 409);
  const withdrawnAt = new Date().toISOString();
  const cleanNote = note && String(note).trim() ? String(note).trim() : null;
  const entry = { question: id, withdrawnAt, ...(cleanNote ? { note: cleanNote } : {}) };
  fs.appendFileSync(path.join(dir, ANSWERS_FILE), `${JSON.stringify(entry)}\n`);
  return { id, withdrawnAt, ...(cleanNote ? { note: cleanNote } : {}) };
}

// Mark an open to-do in `dir` done from the CLI.
export function markTodoDone(dir, id, { note = null } = {}) {
  const questions = readQuestions(dir);
  const q = questions.find((x) => x.id === id);
  if (!q) throw new SendError(`no inbox item ${id}`, 404);
  if (q.kind !== "todo") throw new SendError(`inbox item ${id} is a question, not a to-do; use --withdraw to withdraw it`, 400);
  if (q.withdrawnAt) throw new SendError(`inbox item ${id} is already withdrawn`, 409);
  const messages = readInbox(dir);
  if (answerOf(q, messages)) throw new SendError(`inbox item ${id} is already done`, 409);
  const answeredAt = new Date().toISOString();
  const answer = note && String(note).trim() ? String(note).trim() : "Done";
  const entry = { question: id, answeredAt, answerMessage: null, answer, done: true, via: "cli" };
  fs.appendFileSync(path.join(dir, ANSWERS_FILE), `${JSON.stringify(entry)}\n`);
  return { id, answeredAt, answer, done: true };
}

// Extract the full question, options and recommendation from a needs-decision task row.
// Each handed-back decision of an attempt gets its own index, question, options and recommendation.
function decisionItems(t) {
  const structured = Array.isArray(t.report?.decisions) ? t.report.decisions.filter(asksDecision) : [];
  if (structured.length) {
    return structured.map((d, index) => {
      if (d && typeof d === "object") {
        const question = String(d.question || "").trim() || "Read its final message";
        const options = Array.isArray(d.options) ? d.options.map((o) => String(o).trim()).filter(Boolean) : [];
        const recommend = d.recommendation ? String(d.recommendation).trim() : null;
        return { index, question, options, recommend };
      }
      return { index, question: String(d).trim() || "Read its final message", options: [], recommend: null };
    });
  }
  if (Array.isArray(t.decisions) && t.decisions.length) {
    return t.decisions.map((line, index) => ({
      index,
      question: String(line).trim() || "Read its final message",
      options: [],
      recommend: null,
    }));
  }
  return [{ index: 0, question: String(t.finalMessage || t.attention?.reason || "Read its final message"), options: [], recommend: null }];
}

const agentGoneLine = (to) => (to?.agent && (to.agentState || to.gone) ? `${to.agent} ${to.agentState || `is gone (${to.gone})`}` : null);

// Build a section's open inbox cards (oldest first), answered inbox list (newest answered first),
// and per-run digest of routine completions (finished tasks awaiting their orchestrator's review).
export function buildSectionInbox({ sectionId, secRuns, tasks, records, now, table, liveness, addresseeOf }) {
  const runMap = new Map(secRuns.map((r) => [r.id, r]));
  const open = [];
  const answered = [];
  const handledByRun = new Map();
  const mainRow = tasks.find((t) => t.main) || null;

  // 1. Run-level session items (<run>/questions.jsonl) and handled decision/limit items.
  for (const run of secRuns) {
    if (!run?.dir) continue;
    const handled = readInboxHandled(run);
    handledByRun.set(run.id, handled);
    const fallback = mainRow || tasks.find((t) => t.run === run.id && !t.native) || null;
    const targetKey = fallback ? `${sectionId}/${fallback.key}` : null;
    const agent = run.orchestrator?.agent || "session";
    if (fs.existsSync(path.join(run.dir, QUESTIONS_FILE))) {
      for (const q of readQuestions(run.dir)) {
        if (q.withdrawnAt) continue;
        const cardId = `q:${run.id}:session:${q.id}`;
        const images = inboxImagesView(cardId, run.id, q.images);
        const base = {
          id: cardId,
          itemId: q.id,
          kind: q.kind === "todo" ? "todo" : "question",
          source: "session",
          runId: run.id,
          runGoal: run.goal || null,
          task: null,
          taskName: null,
          agent,
          attempt: null,
          targetKey,
          title: q.title || null,
          question: q.question,
          options: Array.isArray(q.options) ? q.options : [],
          recommend: q.recommend || null,
          link: q.link || null,
          ...(images.length ? { images } : {}),
          sinceMs: Date.parse(q.time) || 0,
          time: q.time,
          passed: [],
          agentGone: null,
        };
        if (q.answeredAt) {
          answered.push({
            ...base,
            state: "answered",
            answeredAt: q.answeredAt,
            answer: q.answerText ?? (q.done ? "Done" : ""),
            answeredVia: q.answeredVia || null,
          });
        } else {
          open.push({ ...base, state: "open" });
        }
      }
    }
    for (const h of handled.values()) {
      const taskRow = tasks.find((t) => t.run === run.id && t.id === h.task && !t.native) || null;
      answered.push({
        id: h.id,
        itemId: h.itemId || h.id,
        kind: h.kind,
        source: "task",
        runId: run.id,
        runGoal: run.goal || null,
        task: h.task || null,
        taskName: taskRow?.name || null,
        agent: h.agent || taskRow?.agent || "agent",
        attempt: h.attempt ?? null,
        targetKey: taskRow ? `${sectionId}/${taskRow.key}` : targetKey,
        title: h.title || null,
        question: h.question || "",
        options: Array.isArray(h.options) ? h.options : [],
        recommend: h.recommend || null,
        link: null,
        sinceMs: Date.parse(h.since || h.answeredAt) || 0,
        time: h.since || h.answeredAt || null,
        passed: [],
        agentGone: null,
        state: "answered",
        answeredAt: h.answeredAt,
        answer: h.answer || "",
        answeredVia: h.via || "dashboard",
      });
    }
  }

  // 2. Task-level items: questions/to-dos, handed-back decisions reaching user, usage-limit stops.
  const digestByRun = new Map();
  for (const t of tasks) {
    if (t.main || t.native || t.external || t.taskAgent) continue;
    const run = runMap.get(t.run);
    const targetKey = `${sectionId}/${t.key}`;
    const record = records?.get(`${t.run}/${t.id}`) || null;

    if (run?.dir) {
      const dir = path.join(run.dir, "tasks", t.id);
      if (fs.existsSync(path.join(dir, QUESTIONS_FILE))) {
        const questions = readQuestions(dir);
        const messages = questions.length ? readInbox(dir) : [];
        for (const q of questions) {
          if (q.withdrawnAt) continue;
          const isTodo = q.kind === "todo";
          const ans = answerOf(q, messages);
          const msg = ans?.message ? messages.find((m) => m.id === ans.message) : null;
          const cardId = `q:${t.run}:${t.id}:${q.id}`;
          const images = inboxImagesView(cardId, t.run, q.images);
          const base = {
            id: cardId,
            itemId: q.id,
            kind: isTodo ? "todo" : "question",
            source: "task",
            runId: t.run,
            runGoal: run.goal || null,
            task: t.id,
            taskName: t.name || null,
            agent: t.agent,
            attempt: q.attempt ?? t.attempt ?? null,
            targetKey,
            title: q.title || null,
            question: q.question,
            options: Array.isArray(q.options) ? q.options : [],
            recommend: q.recommend || null,
            link: q.link || null,
            ...(images.length ? { images } : {}),
            sinceMs: Date.parse(q.time) || 0,
            time: q.time,
          };
          if (ans) {
            const forUser = q.to === "user" || q.answeredVia === "dashboard" || q.answeredVia === "cli" || msg?.from === "user";
            if (forUser) {
              answered.push({
                ...base,
                passed: [],
                agentGone: null,
                state: "answered",
                answeredAt: ans.at,
                answer: q.answerText ?? (msg ? String(msg.body ?? msg.text) : q.done ? "Done" : ""),
                answeredVia: q.answeredVia || (msg ? (msg.from === "user" ? "dashboard" : "send") : null),
              });
            }
            continue;
          }
          if (!isTodo && (t.state !== "running" || q.attempt !== t.attempt || Boolean(record?.closedAt))) continue;
          const to = q.to === "user"
            ? { to: "user", passed: [], agent: null, agentState: null, gone: null }
            : addresseeOf(run, record, { ...t, question: { to: q.to } }, { kind: "question", label: "question", reason: q.question }, now, table, liveness);
          if (to.to !== "user") continue;
          open.push({
            ...base,
            passed: to.passed || [],
            agentGone: agentGoneLine(to),
            state: "open",
          });
        }
      }
    }

    if (t.attention?.kind === "needs-decision" && t.attention?.to === "user") {
      const handled = handledByRun.get(t.run);
      const sinceMs = t.attention.sinceMs || t.lastActiveMs || 0;
      const attempt = t.attempt || 1;
      for (const d of decisionItems(t)) {
        const cardId = `d:${t.run}:${t.id}:${attempt}:${d.index}`;
        if (handled?.has(cardId)) continue;
        open.push({
          id: cardId,
          itemId: `${t.id}:${attempt}:${d.index}`,
          kind: "needs-decision",
          source: "task",
          runId: t.run,
          runGoal: run?.goal || null,
          task: t.id,
          taskName: t.name || null,
          agent: t.agent,
          attempt,
          targetKey,
          title: null,
          question: d.question,
          options: d.options,
          recommend: d.recommend,
          link: null,
          sinceMs,
          time: sinceMs ? new Date(sinceMs).toISOString() : null,
          passed: t.attention.passed || [],
          agentGone: agentGoneLine(t.attention),
          state: "open",
        });
      }
    }

    if (t.attention?.label === "usage limit") {
      const cardId = `l:${t.run}:${t.id}:${t.attempt || 1}`;
      const handled = handledByRun.get(t.run);
      if (!handled?.has(cardId)) {
        const sinceMs = t.attention.sinceMs || t.lastActiveMs || 0;
        open.push({
          id: cardId,
          itemId: `${t.id}:${t.attempt || 1}`,
          kind: "usage-limit",
          source: "task",
          runId: t.run,
          runGoal: run?.goal || null,
          task: t.id,
          taskName: t.name || null,
          agent: t.agent,
          attempt: t.attempt || 1,
          targetKey,
          title: `${t.agent} hit its usage limit`,
          question: String(t.attention.reason || t.finalMessage || `${t.agent} hit its usage limit`),
          options: [],
          recommend: null,
          link: null,
          sinceMs,
          time: sinceMs ? new Date(sinceMs).toISOString() : null,
          passed: [],
          agentGone: null,
          state: "open",
        });
      }
    }

    // 3. Routine completions: finished tasks awaiting their orchestrator's review, and tasks that
    // reported on a live relay (`reported`) and wait for it. The lane may show such a task under
    // another kind, such as `unreachable`, which does not make its report any less waiting.
    const waitsOnReview = t.attention?.kind === "awaiting-review" || (t.reported && t.phase === "awaiting-review");
    if (waitsOnReview && t.attention?.to === "agent") {
      const entry = digestByRun.get(t.run) || {
        runId: t.run,
        runGoal: run?.goal || null,
        count: 0,
        latestMs: 0,
        tasks: [],
      };
      const finishedMs = t.lastActiveMs || 0;
      entry.tasks.push({
        key: t.key,
        id: t.id,
        name: t.name || null,
        agent: t.agent,
        outcome: t.report?.outcome || null,
        reported: Boolean(t.reported),
        finishedMs,
      });
      entry.count = entry.tasks.length;
      entry.latestMs = Math.max(entry.latestMs, finishedMs);
      digestByRun.set(t.run, entry);
    }
  }

  open.sort((a, b) => a.sinceMs - b.sinceMs || String(a.id).localeCompare(String(b.id)));
  answered.sort((a, b) => (Date.parse(b.answeredAt) || 0) - (Date.parse(a.answeredAt) || 0));
  const digest = [...digestByRun.values()].sort((a, b) => b.latestMs - a.latestMs);
  for (const d of digest) d.tasks.sort((a, b) => b.finishedMs - a.finishedMs);

  return { inbox: open, inboxAnswered: answered.slice(0, MAX_ANSWERED), digest };
}

// Answer an inbox card from the dashboard (POST /api/inbox/answer).
export function answerInboxItem(run, { id, answer = "", done = false, caller = DASHBOARD_CALLER, addresseeOf = currentAddresseeOf }) {
  if (typeof id !== "string" || !id) throw new SendError("missing inbox item id", 400);
  const parts = id.split(":");
  if (parts.length !== 4 && !(parts.length === 5 && parts[0] === "d")) throw new SendError("bad inbox item id", 400);
  const [prefix, runId, target, rest, extra] = parts;
  if (runId !== run.id) throw new SendError("inbox item does not belong to this run", 400);
  const rawAnswer = typeof answer === "string" ? answer.trim() : "";

  // Session-posted question or to-do.
  if (prefix === "q" && target === "session") {
    const q = readQuestions(run.dir).find((x) => x.id === rest);
    if (!q) throw new SendError(`unknown inbox item ${rest}`, 404);
    if (q.withdrawnAt) throw new SendError(`inbox item ${rest} was withdrawn`, 409);
    if (q.answeredAt) throw new SendError(`inbox item ${rest} is already answered`, 409);
    const isTodo = q.kind === "todo";
    const text = rawAnswer || (done && isTodo ? "Done" : "");
    if (!text) throw new SendError("the answer is empty", 400);
    const msg = appendSessionMessage(run, {
      item: q.id,
      kind: "inbox-answer",
      title: q.title || null,
      text,
      ...(isTodo ? { done: true } : {}),
    });
    const entry = {
      question: q.id,
      answeredAt: msg.time,
      answerMessage: msg.id,
      answer: text,
      via: "dashboard",
      ...(isTodo ? { done: true } : {}),
    };
    fs.appendFileSync(path.join(run.dir, ANSWERS_FILE), `${JSON.stringify(entry)}\n`);
    return { id, itemId: q.id, answeredAt: msg.time, answer: text, message: msg.id };
  }

  // Task-posted question or to-do.
  if (prefix === "q") {
    if (!TASK_ID.test(target)) throw new SendError("bad task id", 400);
    const task = loadTask(run, target);
    if (!task) throw new SendError(`no task ${target} in run ${run.id}`, 404);
    const dir = taskDir(run, target);
    const q = readQuestions(dir).find((x) => x.id === rest);
    if (!q) throw new SendError(`unknown inbox item ${rest}`, 404);
    if (q.withdrawnAt) throw new SendError(`inbox item ${rest} was withdrawn`, 409);
    if (answerOf(q, readInbox(dir))) throw new SendError(`inbox item ${rest} is already answered`, 409);
    const isTodo = q.kind === "todo";
    if (!isTodo) {
      if (task.closedAt || (Number.isInteger(q.attempt) && q.attempt !== (task.attempt || 1))) {
        throw new SendError(`inbox item ${rest} is no longer open on the current attempt`, 409);
      }
      if (q.to !== "user") {
        const to = addresseeOf(run, task, { question: { to: q.to } }, { kind: "question", label: "question", reason: q.question });
        if (to.to !== "user") throw new SendError(`inbox item ${rest} now belongs to ${to.agent || "an agent"}`, 409);
      }
    }
    const text = rawAnswer || (done && isTodo ? "Done" : "");
    if (!text) throw new SendError("the answer is empty", 400);
    const alive = relayAlive(task.pid, task.startedAt, task.outDir);
    const parked = !alive && isParked(run, task);
    const resuming = !alive && !parked && Boolean(task.pid) && Boolean(interruptHeld(task));
    if (alive || parked || resuming) {
      const sent = deliverMessage(run, target, text, {
        from: "user",
        wakeIdle: true,
        caller,
        forQuestion: q.id,
      });
      // Persist completion against the original item id even if the task changed attempts.
      if (!readQuestions(dir).find((x) => x.id === q.id)?.answeredAt) {
        const entry = {
          question: q.id,
          answeredAt: sent.message.time,
          answerMessage: sent.message.id,
          answer: text,
          via: "dashboard",
          ...(isTodo ? { done: true } : {}),
        };
        fs.appendFileSync(path.join(dir, ANSWERS_FILE), `${JSON.stringify(entry)}\n`);
      }
      return {
        id,
        itemId: q.id,
        answeredAt: sent.message.time,
        answer: text,
        message: sent.message.id,
        delivery: sent.delivery,
        reaches: sent.reaches,
        steer: sent.steer,
      };
    }
    if (!isTodo) throw new SendError(`task ${target} is not running`, 409);
    const answeredAt = new Date().toISOString();
    const entry = { question: q.id, answeredAt, answerMessage: null, answer: text, done: true, via: "dashboard" };
    fs.appendFileSync(path.join(dir, ANSWERS_FILE), `${JSON.stringify(entry)}\n`);
    return { id, itemId: q.id, answeredAt, answer: text, done: true };
  }

  // Handed-back decision reaching the user.
  if (prefix === "d") {
    if (!TASK_ID.test(target) || !/^[1-9]\d*$/.test(rest) || (extra !== undefined && !/^\d+$/.test(extra))) {
      throw new SendError("bad decision item id", 400);
    }
    const attempt = Number(rest);
    const task = loadTask(run, target);
    if (!task) throw new SendError(`no task ${target} in run ${run.id}`, 404);
    if (!rawAnswer) throw new SendError("the answer is empty", 400);
    const row = describe(run, task);
    if (row.state !== "needs-decision" || row.attempt !== attempt) {
      throw new SendError(`task ${target} has no open decision on attempt ${attempt}`, 409);
    }
    const to = addresseeOf(run, task, row, { kind: "needs-decision", label: "needs decision", reason: "" });
    if (to.to !== "user") throw new SendError(`decision ${id} now belongs to ${to.agent || "an agent"}`, 409);
    const items = decisionItems(row);
    if (extra === undefined && items.length > 1) {
      throw new SendError(`decision ${id} has multiple open questions; specify the decision index`, 400);
    }
    const index = extra === undefined ? 0 : Number(extra);
    const item = items[index];
    if (!item) throw new SendError(`unknown decision ${id}`, 404);
    const cardId = `d:${run.id}:${target}:${attempt}:${index}`;
    const handled = readInboxHandled(run);
    if (handled.has(cardId)) throw new SendError(`decision ${cardId} is already answered`, 409);
    const answeredAt = new Date().toISOString();
    const allDone = items.every((d) => d.index === index || handled.has(`d:${run.id}:${target}:${attempt}:${d.index}`));
    if (allDone) {
      const g = guard(run, `resolve task ${target} of run ${run.id}`, { caller });
      const combined = items.map((d) => (d.index === index ? rawAnswer : handled.get(`d:${run.id}:${target}:${attempt}:${d.index}`)?.answer || "")).filter(Boolean).join("; ");
      const note = firstLine(combined || rawAnswer, 200) || "Answered on dashboard";
      saveTask(run, {
        ...task,
        decisionResolvedAt: answeredAt,
        decisionResolvedAttempt: attempt,
        decisionNote: note,
        resolvedBy: USER_DASHBOARD,
      });
      recordChange(run, g, { task: target, attempt, action: "marked resolved" });
    }
    const msg = appendSessionMessage(run, {
      item: cardId,
      task: target,
      kind: "inbox-answer",
      question: item.question,
      text: rawAnswer,
    });
    appendInboxHandled(run, {
      id: cardId,
      itemId: `${target}:${attempt}:${index}`,
      kind: "needs-decision",
      task: target,
      agent: task.agent,
      attempt,
      question: item.question,
      options: item.options,
      recommend: item.recommend,
      since: row.lastActiveMs ? new Date(row.lastActiveMs).toISOString() : answeredAt,
      answeredAt,
      answer: rawAnswer,
      via: "dashboard",
      message: msg.id,
    });
    return { id: cardId, itemId: `${target}:${attempt}:${index}`, answeredAt, answer: rawAnswer, message: msg.id, resolved: allDone };
  }

  // Usage-limit item.
  if (prefix === "l") {
    if (!TASK_ID.test(target) || !/^[1-9]\d*$/.test(rest)) throw new SendError("bad usage-limit item id", 400);
    const attempt = Number(rest);
    const task = loadTask(run, target);
    if (!task) throw new SendError(`no task ${target} in run ${run.id}`, 404);
    const handled = readInboxHandled(run);
    if (handled.has(id)) throw new SendError(`inbox item ${id} is already answered`, 409);
    const text = rawAnswer || (done ? "Acknowledged" : "");
    if (!text) throw new SendError("the answer is empty", 400);
    const row = describe(run, task);
    if (row.attempt !== attempt || !row.limitHit) {
      throw new SendError(`task ${target} has no open usage-limit stop on attempt ${attempt}`, 409);
    }
    const answeredAt = new Date().toISOString();
    let msgId = null;
    const parent = parentOf(run, task);
    if (parent) {
      const parentRun = runById(parent.run);
      if (parentRun) {
        try {
          const sent = deliverMessage(parentRun, parent.task, `User response on usage limit for ${run.id}/${target}: ${text}`, {
            from: "user",
            kind: "usage-limit",
            about: { run: run.id, task: target, attempt, item: id },
            wakeIdle: true,
            caller,
          });
          msgId = sent.message.id;
        } catch {}
      }
    }
    if (!msgId) {
      const msg = appendSessionMessage(run, {
        item: id,
        task: target,
        kind: "inbox-answer",
        text,
      });
      msgId = msg.id;
    }
    appendInboxHandled(run, {
      id,
      itemId: `${target}:${attempt}`,
      kind: "usage-limit",
      task: target,
      agent: task.agent,
      attempt,
      title: `${task.agent} hit its usage limit`,
      question: String(row.result?.error || row.finalMessage || `${task.agent} hit its usage limit`),
      since: row.lastActiveMs ? new Date(row.lastActiveMs).toISOString() : answeredAt,
      answeredAt,
      answer: text,
      via: "dashboard",
      message: msgId,
    });
    return { id, itemId: `${target}:${attempt}`, answeredAt, answer: text, message: msgId };
  }

  throw new SendError("unknown inbox item kind", 400);
}
