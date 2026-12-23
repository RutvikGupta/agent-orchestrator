// `slow`: what cost agents the most time, worst first.
import { formatElapsed, shortText, table } from "../format.mjs";
import { listRuns, loadRun } from "../runs.mjs";
import { slowEntries } from "../slow.mjs";
import { sinceDuration } from "../stats.mjs";
import { die, emit } from "../util.mjs";

export function cmdSlow(args) {
  const limit = Number(args.limit ?? 10);
  if (args._.length > 1 || !Number.isInteger(limit) || limit < 1) die("usage: slow [RUN] [--since DUR] [--limit N] [--json]", 2);
  // A named run is read whole unless --since narrows it.
  const since = args._[0] && args.since === undefined ? 0 : Date.now() - sinceDuration(args.since ?? "24h");
  const { entries, logs } = slowEntries(args._[0] ? [loadRun(args._[0])] : listRuns(), { since });
  const shown = entries.slice(0, limit);
  const notes = Object.entries(logs).filter(([, l]) => l.untimed)
    .map(([agent, l]) => `${agent}: ${l.untimed} of ${l.commands} commands have no times in its log; they are counted, but add no time`);
  const rows = shown.map((e) => ({
    time: formatElapsed(e.ms), kind: e.kind, count: e.count, failed: e.failed || "", longest: formatElapsed(e.longestMs),
    what: shortText(e.what, 70), "worst case": `${e.worst.run} ${e.worst.task}`,
  }));
  const text = [
    rows.length ? table(rows, ["time", "kind", "count", "failed", "longest", "what", "worst case"]) : "nothing in range",
    ...(entries.length > limit ? [`${entries.length - limit} more; --limit N shows them`] : []),
    ...notes,
  ].join("\n");
  emit(args, { since: since ? new Date(since).toISOString() : null, entries: shown, total: entries.length, logs }, text);
}
