// `heads-up`: see what other sessions changed in a shared place (a server, a deployed service, a
// shared `main` branch, a settings file) just before you change it, and record your own change.
//
// One store (`heads-up.jsonl` in STATE_ROOT), one command, no locks on places, no messages, no
// waking. Each line is `{ id, time, place, by, text }`, pruned to 7 days on write under
// `withFileLock`. Own lines (the same session and its tasks) are never shown as someone else's;
// a caller without a session id (a plain terminal) sees everything.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "../command-group.mjs";
import { STATE_ROOT } from "../config.mjs";
import { callerTask, runById } from "../finish-notice.mjs";
import { agoText, shortText } from "../format.mjs";
import { callerIdentity, launcherLabel, sameLauncher } from "../ownership.mjs";
import { die, emit } from "../util.mjs";

export const HEADS_UP_FILE = "heads-up.jsonl";
export const HEADS_UP_MAX_CHARS = 300;
export const HEADS_UP_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const OTHER_PLACES_AGE_MS = 24 * 3600 * 1000;
export const MAX_SHOWN = 5;

const LINE_BREAK = /[\r\n\u2028\u2029]/;
const GUIDANCE = "Check what they changed (compare the live files or fetch) before you change anything, keep their change, and tell the user if the two clash.";

export const headsUpPath = (root = STATE_ROOT) => path.join(root, HEADS_UP_FILE);

// Strip ANSI escape sequences and control characters so text from other sessions is safe to print.
export function cleanText(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, "")
    .trim();
}

// Lower-cased word parts (split on anything that is not a letter or digit).
export function placeParts(place) {
  return String(place || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

// Two names are the same place when the parts of one start with all the parts of the other, so
// `web-1`, `Web 1/review-bot` and `web-1/review-bot` match, and `web-10` does not match `web-1`.
export function samePlace(a, b) {
  const pa = placeParts(a);
  const pb = placeParts(b);
  if (!pa.length || !pb.length) return false;
  const [short, long] = pa.length <= pb.length ? [pa, pb] : [pb, pa];
  return short.every((part, i) => long[i] === part);
}

// Extract `owner/repo` from a git remote URL without ever returning or exposing the URL or any
// embedded credentials/tokens; returns null when the URL does not carry a host + owner/repo path.
export function ownerRepoFromUrl(rawUrl) {
  const url = String(rawUrl || "").trim();
  if (!url) return null;
  let pathname = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    if (/^file:\/\//i.test(url)) return null;
    try {
      pathname = new URL(url).pathname;
    } catch {
      return null;
    }
  } else {
    const scp = /^[^/\s:@]+(?:@[^/\s:]+)?:(\S.*)$/.exec(url);
    if (scp) pathname = scp[1];
  }
  if (!pathname) return null;
  const cleaned = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[segments.length - 2];
  const repo = segments[segments.length - 1];
  if (!owner || !repo || /[@:\s]/.test(owner) || /[@:\s]/.test(repo)) return null;
  return `${owner}/${repo}`;
}

// When `place` is an existing folder inside a git repository (such as `.`), resolve it to
// `owner/repo` from `origin` or the repository folder's basename without one. Never returns a URL.
export function resolvePlace(place) {
  const trimmed = String(place || "").trim();
  if (!trimmed) return "";
  let isDir = false;
  try {
    isDir = fs.statSync(trimmed).isDirectory();
  } catch {}
  if (!isDir) return trimmed;
  const top = spawnSync("git", ["-C", trimmed, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (top.status !== 0 || !top.stdout?.trim()) return trimmed;
  const topDir = top.stdout.trim();
  const remote = spawnSync("git", ["-C", topDir, "remote", "get-url", "origin"], {
    encoding: "utf8",
    timeout: 5000,
  });
  const ownerRepo = remote.status === 0 ? ownerRepoFromUrl(remote.stdout) : null;
  return ownerRepo || path.basename(topDir);
}

// Walk up a run's orchestrator chain to find its launching main session, if any (no `ps`).
function topSession(runId) {
  let id = runId;
  const seen = new Set();
  for (let hops = 0; id && hops < 20 && !seen.has(id); hops++) {
    seen.add(id);
    const run = runById(id);
    const o = run?.orchestrator;
    if (!o) return null;
    if (o.agent !== "delegated-agent") return o.sessionId ? { agent: o.agent, sessionId: o.sessionId } : null;
    id = o.parentRun;
  }
  return null;
}

function hasSessionEnv(env = process.env) {
  return Boolean(
    env.AGENT_ORCH_DEPTH ||
    (env.AGENT_ORCH_RUN && env.AGENT_ORCH_TASK) ||
    env.CLAUDE_CODE_SESSION_ID ||
    env.CODEX_THREAD_ID ||
    env.CODEX_SESSION_ID ||
    env.ANTIGRAVITY_CONVERSATION_ID,
  );
}

// What `by` records for the caller: `{ agent, sessionId }` for a main session, plus `run` and `task`
// for a delegated agent (inheriting its launching session's `agent` and `sessionId` when known).
function callerBy() {
  const task = callerTask();
  if (task) {
    const top = topSession(task.run);
    return {
      agent: top?.agent || "delegated-agent",
      sessionId: top?.sessionId || null,
      run: task.run,
      task: task.task,
    };
  }
  const caller = callerIdentity();
  if (caller.kind === "session") {
    return { agent: caller.record.agent, sessionId: caller.record.sessionId };
  }
  if (caller.kind === "user") {
    return { agent: "terminal", sessionId: null };
  }
  return { agent: caller.record?.agent || "unknown", sessionId: null };
}

// Whether `entry` belongs to `me` (the same session, or a task of the same session). A caller
// without a session id (a plain terminal) sees everything.
function isOwn(entry, me) {
  if (!me || (!me.sessionId && !me.run)) return false;
  const by = entry?.by;
  if (!by) return false;
  if (me.sessionId) {
    const entrySession = by.sessionId ? by : by.run ? topSession(by.run) : null;
    return Boolean(entrySession?.sessionId && sameLauncher(entrySession, me));
  }
  return Boolean(by.run && by.run === me.run && by.task === me.task);
}

// Read entries from `file`, skipping blank and torn lines. Returns `{ entries, hadInvalid }`.
// Throws on read errors other than ENOENT.
function readStore(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { entries: [], hadInvalid: false };
    throw error;
  }
  const entries = [];
  // A last line without its line break would swallow the next one that is appended.
  let hadInvalid = text !== "" && !text.endsWith("\n");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (
        e &&
        typeof e.id === "string" &&
        typeof e.time === "string" &&
        Number.isFinite(Date.parse(e.time)) &&
        typeof e.place === "string" &&
        typeof e.text === "string"
      ) {
        entries.push(e);
      } else {
        hadInvalid = true;
      }
    } catch {
      hadInvalid = true;
    }
  }
  return { entries, hadInvalid };
}

function writeStoreAtomic(file, entries) {
  if (fs.existsSync(file)) fs.accessSync(file, fs.constants.W_OK);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function authorLabel(by) {
  if (!by?.agent) return launcherLabel(null);
  if (by.sessionId) {
    const shortId = cleanText(String(by.sessionId).slice(0, 8));
    const base = launcherLabel({ agent: cleanText(by.agent), sessionId: shortId });
    return by.run && by.task ? `${base} (${cleanText(by.task)})` : base;
  }
  return cleanText(launcherLabel(by));
}

function formatLine(entry, now, showPlace) {
  const age = agoText(now - Date.parse(entry.time));
  const who = authorLabel(entry.by);
  const text = cleanText(entry.text);
  const place = showPlace ? ` [${cleanText(entry.place)}]` : "";
  return `  ${age} ago · ${who}${place}: ${text}`;
}

export function cmdHeadsUp(args) {
  if (args._.length >= 1 && LINE_BREAK.test(args._[0])) {
    die("the place must be one line with no line breaks", 2);
  }
  const recording = args._.length >= 2;
  const rawPlace = args._[0] !== undefined ? args._[0].trim() : null;
  if (args._.length >= 1 && !rawPlace) {
    die('the place is empty: give a short name or folder, as heads-up PLACE ["<what>"]', 2);
  }
  // A URL can hold a password or token, and every session reads the store.
  if (rawPlace && /:\/\/|^[^\s/]+@[^\s/]+:/.test(rawPlace)) {
    die("the place is a URL: give a short name such as web-1/review-bot, or a folder of the repository", 2);
  }

  let text = null;
  if (recording) {
    const rawText = args._.slice(1).join(" ");
    text = rawText.trim();
    if (!text) die('the note is empty: give one line, as heads-up PLACE "<what>"', 2);
    if (LINE_BREAK.test(rawText)) die("a heads-up is one line: put the change in a single sentence with no line breaks", 2);
    if (text.length > HEADS_UP_MAX_CHARS) {
      die(`the note has ${text.length} characters, and at most ${HEADS_UP_MAX_CHARS} are allowed: shorten it`, 2);
    }
  }

  const place = rawPlace ? resolvePlace(rawPlace) : null;
  const file = headsUpPath();
  const now = Date.now();
  const cutoff = now - HEADS_UP_MAX_AGE_MS;

  let entries = [];
  let recorded = null;
  let me = null;

  if (recording) {
    me = callerBy();
    const entry = {
      id: randomUUID().slice(0, 8),
      time: new Date(now).toISOString(),
      place,
      by: me,
      text,
    };
    let locked;
    try {
      locked = withFileLock(file, () => {
        const { entries: existing, hadInvalid } = readStore(file);
        const fresh = existing.filter((e) => Date.parse(e.time) >= cutoff);
        const pruned = fresh.length !== existing.length || hadInvalid;
        if (pruned) {
          writeStoreAtomic(file, [...fresh, entry]);
        } else {
          fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
        }
        entries = fresh;
      });
    } catch (error) {
      die(`not recorded: could not write heads-up store (${shortText(error.message, 200)})`, 1);
    }
    if (!locked) die("not recorded: another session is writing heads-up right now; run the same command again", 1);
    recorded = entry;
  } else {
    try {
      const { entries: existing } = readStore(file);
      entries = existing.filter((e) => Date.parse(e.time) >= cutoff);
    } catch (error) {
      die(`could not read heads-up store (${shortText(error.message, 200)})`, 1);
    }
    if (entries.length && hasSessionEnv()) me = callerBy();
  }

  const others = entries
    .filter((e) => !isOwn(e, me))
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));

  const hits = (place ? others.filter((e) => samePlace(e.place, place)) : others).slice(0, MAX_SHOWN);

  const otherCutoff = now - OTHER_PLACES_AGE_MS;
  const otherPlaces = [];
  for (const e of others) {
    if (Date.parse(e.time) < otherCutoff) continue;
    if (place ? samePlace(e.place, place) : hits.some((h) => samePlace(h.place, e.place))) continue;
    if (otherPlaces.some((p) => samePlace(p.place, e.place))) continue;
    otherPlaces.push({ place: cleanText(e.place), time: e.time, age: agoText(now - Date.parse(e.time)) });
    if (otherPlaces.length >= MAX_SHOWN) break;
  }

  const lines = recorded ? [`recorded your change to ${cleanText(place)}: ${cleanText(text)}`] : [];
  if (hits.length) {
    lines.push(place ? `other sessions changed ${cleanText(place)} in the last 7 days:` : "other sessions recorded changes in the last 7 days:");
    for (const h of hits) {
      const showPlace = !place || cleanText(h.place) !== cleanText(place);
      lines.push(formatLine(h, now, showPlace));
    }
    lines.push(GUIDANCE);
  } else {
    lines.push("no other session recorded a change there");
  }
  if (otherPlaces.length) {
    lines.push(`other places changed in the last 24h: ${otherPlaces.map((p) => `${p.place} (${p.age} ago)`).join(", ")}`);
  }

  const payload = {
    place: place ? cleanText(place) : null,
    ...(recorded ? { recorded } : {}),
    matches: hits.map((h) => ({
      ...h,
      place: cleanText(h.place),
      text: cleanText(h.text),
      age: agoText(now - Date.parse(h.time)),
    })),
    otherPlaces,
  };
  emit(args, payload, lines.join("\n"));
}
