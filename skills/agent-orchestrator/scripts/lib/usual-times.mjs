// How long tasks usually take on this machine: the median per kind and tier over the finished tasks of
// the last 30 days, for the dashboard's progress bars. It reads each task's task.json and result.json
// files, never its event log, and stores nothing. The dashboard's worker scans in the background, so
// only its first board waits for one, for at most 3 seconds; then the fixed times below stand in.
import fs from "node:fs";
import path from "node:path";
import { COMMAND_AGENT } from "./policy.mjs";
import { RUNS_DIR } from "./config.mjs";
import { parkedSignal } from "./runs.mjs";
import { EVIDENCE_DAYS, EVIDENCE_MIN_TASKS } from "./stats.mjs";

const MINUTE = 60_000, REFRESH_MS = 60 * MINUTE;
const FIXED = { write: 10 * MINUTE, "read-only": 4 * MINUTE, review: 5 * MINUTE, command: MINUTE };

// A task record's or a plan entry's kind.
export function kindOf(task) {
  if (task.agent === COMMAND_AGENT) return "command";
  if (task.reviews?.task || (task.plan?.type ?? task.type) === "review") return "review";
  return task.readOnly || task.noEdit ? "read-only" : "write";
}

// How long a finished task's agents worked, over its attempts, so that waits between them do not
// count. A write task's time ends where its first complete result did: review and rework come after.
// Null for a task that did not finish its work, and for one that has no end of its own.
export function workedMs(task, results) {
  if (task.coordinator || task.persistent) return null;
  const kind = kindOf(task), last = results.at(-1);
  if (!last || last.status === "aborted") return null;
  let ms = 0;
  for (const r of results) {
    ms += Math.max(0, Date.parse(r?.finishedAt) - Date.parse(r?.startedAt)) || 0;
    const complete = r?.status === "completed" && !parkedSignal(r.finalMessage);
    if (complete && kind === "write") return ms || null;
    if (r === last && (complete || kind === "command")) return ms || null;
  }
  return null;
}

// The medians of `items` ({ kind, tier, ms }): by "kind/tier", and by kind over all its tiers.
export function usualTimes(items) {
  const lists = new Map();
  for (const { kind, tier, ms } of items) for (const key of [kind, `${kind}/${tier}`]) {
    if (!lists.has(key)) lists.set(key, []);
    lists.get(key).push(ms);
  }
  const times = new Map();
  for (const [key, list] of lists) {
    if (key.includes("/") && list.length < EVIDENCE_MIN_TASKS) continue;
    const sorted = list.sort((a, b) => a - b), middle = sorted.length >> 1;
    times.set(key, sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
  }
  return times;
}

const readJson = async (file) => { try { return JSON.parse(await fs.promises.readFile(file, "utf8")); } catch { return null; } };
const names = async (dir) => { try { return await fs.promises.readdir(dir); } catch { return []; } };

async function scan() {
  const cutoff = Date.now() - EVIDENCE_DAYS * 86400000, items = [];
  for (const run of await names(RUNS_DIR)) {
    for (const id of await names(path.join(RUNS_DIR, run, "tasks"))) {
      const dir = path.join(RUNS_DIR, run, "tasks", id), task = await readJson(path.join(dir, "task.json"));
      if (!task?.attempt) continue;
      const results = [];
      for (let n = 1; n <= task.attempt; n++) results.push(await readJson(path.join(dir, `attempt-${n}`, "result.json")));
      const ms = Date.parse(results.at(-1)?.finishedAt) >= cutoff ? workedMs(task, results) : null;
      if (ms) items.push({ kind: kindOf(task), tier: task.attemptTiers?.[1] || task.tier || "-", ms });
    }
  }
  return usualTimes(items);
}

let times = null;
// Resolves once the first scan has ended.
export function readUsualTimesInBackground() {
  const read = () => scan().then((found) => { times = found; }, () => {}).finally(() => setTimeout(read, REFRESH_MS).unref());
  return read();
}

// The usual time of the task `key`. A task keeps its first measured one while this process runs, so
// that an hourly refresh never moves its bar back.
const kept = new Map();
export function usualTime(key, kind, tier) {
  const id = `${key} ${kind}/${tier}`;
  if (kept.has(id)) return kept.get(id);
  const ms = Math.round(times?.get(`${kind}/${tier}`) ?? times?.get(kind) ?? FIXED[kind]);
  if (times) kept.set(id, ms);
  return ms;
}
