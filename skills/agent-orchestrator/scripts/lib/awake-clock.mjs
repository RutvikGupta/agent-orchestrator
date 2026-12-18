// A clock for timing work and pacing it: the milliseconds that passed while this process could
// run. It leaves out the time the machine slept or the process was stopped, and a wall clock that
// was set backward. Measured on the wall clock, a build that was in flight when a laptop went to
// sleep seems to have taken as long as the sleep, and anything paced by that time then waits as long
// again.
//
// The wall clock gives the steps. A monotonic clock that keeps counting through sleep finds the
// gaps: it is read at least once a second while the process runs, so a longer step between two
// reads means the process did not run in between, and the wall-clock step beside it is not counted.
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

export function awakeClock({ wall = () => Date.now(), monotonic = () => performance.now(), gapMs = 5000, beatMs = 1000 } = {}) {
  // Both clocks at one instant. The process can be stopped between two reads; the monotonic clock,
  // read before and after the wall clock, shows when it was, and the reads are taken again.
  const both = () => {
    for (let tries = 0; ; tries++) {
      const before = monotonic(), w = wall(), after = monotonic();
      if (after - before <= gapMs || tries >= 3) return { w, m: after };
    }
  };
  let last = both(), awake = 0;
  const now = () => {
    const next = both(), step = next.w - last.w, ran = next.m - last.m <= gapMs;
    last = next;
    if (ran && step > 0) awake += step;
    return awake;
  };
  // Without this, the only reads would be the caller's, and two of them minutes apart would look
  // like a sleep.
  const beat = setInterval(function awakeBeat() { now(); }, beatMs);
  beat.unref?.();
  return { now, stop: () => clearInterval(beat) };
}

// Parse macOS `sysctl -n kern.sleeptime` / `kern.waketime`: "{ sec = 1797550627, usec = 394494 } ...".
export function parseSysctlTimeval(text) {
  const m = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(String(text || ""));
  if (!m) return null;
  const sec = Number(m[1]), usec = Number(m[2]);
  return sec > 0 ? sec * 1000 + Math.floor(usec / 1000) : null;
}

// On macOS, the latest machine sleep interval { sleepMs, wakeMs } from sysctl, cached briefly so
// one status/wait poll runs sysctl at most once (and never when no unread message is measured).
const SLEEP_CACHE_MS = 5000;
let sleepCache = { at: 0, value: null };
export function lastSleepWindow(now = Date.now(), { platform = process.platform, read = null } = {}) {
  if (platform !== "darwin") return null;
  if (!read && now - sleepCache.at < SLEEP_CACHE_MS) return sleepCache.value;
  let sleepMs = null, wakeMs = null;
  if (read) {
    sleepMs = parseSysctlTimeval(read("kern.sleeptime"));
    wakeMs = parseSysctlTimeval(read("kern.waketime"));
  } else {
    const options = { encoding: "utf8", timeout: 2000 };
    let r = spawnSync("sysctl", ["-n", "kern.sleeptime", "kern.waketime"], options);
    if (r.error?.code === "ENOENT") r = spawnSync("/usr/sbin/sysctl", ["-n", "kern.sleeptime", "kern.waketime"], options);
    if (r.status === 0) {
      const [first, second] = String(r.stdout || "").split("\n");
      sleepMs = parseSysctlTimeval(first);
      wakeMs = parseSysctlTimeval(second);
    }
  }
  const value = sleepMs && wakeMs && wakeMs > sleepMs ? { sleepMs, wakeMs } : null;
  if (!read) sleepCache = { at: now, value };
  return value;
}

// Milliseconds elapsed between `sinceMs` and `nowMs`, excluding any detected machine sleep overlap.
// One-shot CLI commands have no persistent heartbeat like awakeClock(), so on macOS this subtracts
// the latest sleep window from kern.sleeptime/kern.waketime when it overlaps [sinceMs, nowMs];
// multiple sleeps or non-macOS hosts fall back to wall-clock elapsed time.
export function awakeSinceMs(sinceMs, nowMs = Date.now(), sleepWindow = lastSleepWindow(nowMs)) {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs)) return 0;
  const wall = Math.max(0, nowMs - sinceMs);
  if (!sleepWindow || !(sleepWindow.wakeMs > sleepWindow.sleepMs)) return wall;
  const overlap = Math.max(0, Math.min(nowMs, sleepWindow.wakeMs) - Math.max(sinceMs, sleepWindow.sleepMs));
  return Math.max(0, wall - overlap);
}
