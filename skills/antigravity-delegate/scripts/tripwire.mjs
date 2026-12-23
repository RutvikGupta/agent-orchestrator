import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_GIT_OUTPUT = 16 * 1024 * 1024;
const MAX_HASH_BYTES = 128 * 1024 * 1024;
const MAX_HASH_MS = 5000;
// Sidecars that tools rewrite just by reading code. Skipped only when gitignored.
const IGNORED_CACHE_PATH =
  /(^|\/)(?:(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|node_modules\/\.cache)(?:\/|$)|\.DS_Store$|\.spannercg\/[^/]+\.(?:db|sqlite3?)-(?:wal|shm)$)/;

function gitFields(root, args) {
  const result = spawnSync("git", args, { cwd: root, timeout: 5000, maxBuffer: MAX_GIT_OUTPUT });
  if (result.status !== 0) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout).split("\0").slice(0, -1);
  } catch {
    return null;
  }
}

function dirtyEntries(root, excludes) {
  const fields = gitFields(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all",
    "--ignored=traditional", "--", ...excludes]);
  if (fields === null) return null;
  const entries = [];
  const paths = new Map();
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== " ") return null;
    const status = field.slice(0, 2), file = field.slice(3);
    if (status === "!!" && IGNORED_CACHE_PATH.test(file)) continue;
    entries.push(field);
    paths.set(file, status);
    if (/[RC]/.test(status)) {
      // Porcelain -z emits destination then source for a rename or copy.
      const origin = fields[++i];
      if (!origin) return null;
      entries.push(origin);
      paths.set(origin, field);
    }
  }
  return { entries, paths };
}

function indexFingerprints(root, paths) {
  if (paths.size === 0) return new Map();
  const fields = gitFields(root, ["ls-files", "--stage", "-z"]);
  if (fields === null) return null;
  const index = new Map();
  for (const field of fields) {
    const separator = field.indexOf("\t");
    if (separator < 0) return null;
    const file = field.slice(separator + 1);
    if (!paths.has(file)) continue;
    const entry = field.slice(0, separator);
    index.set(file, (index.get(file) || "") + entry + "\n");
  }
  return index;
}

function fingerprint(file, budget) {
  if (Date.now() >= budget.deadline) return null;
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return `symlink:${fs.readlinkSync(file, { encoding: "buffer" }).toString("hex")}`;
    // Git may report a nested repository as a single directory.
    if (!stat.isFile() || stat.size > budget.bytes) return null;
    const mode = fs.constants;
    fd = fs.openSync(file, mode.O_RDONLY | mode.O_NOFOLLOW | mode.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) return null;
    const hash = createHash("sha256");
    const buffer = budget.buffer;
    let read;
    do {
      if (Date.now() >= budget.deadline) return null;
      read = fs.readSync(fd, buffer, 0, buffer.length, null);
      budget.bytes -= read;
      if (budget.bytes < 0) return null;
      hash.update(buffer.subarray(0, read));
    } while (read > 0);
    const after = fs.fstatSync(fd);
    if (opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) return null;
    return `file:${opened.mode & 0o7777}:${hash.digest("hex")}`;
  } catch (error) {
    return error.code === "ENOENT" ? "absent" : null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function gitHeadTree(root) {
  const tree = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD^{tree}"], { cwd: root, encoding: "utf8", timeout: 5000 });
  if (tree.status === 0 && tree.stdout.trim()) return `tree:${tree.stdout.trim()}`;
  const sym = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5000 });
  const head = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5000 });
  if (sym.status === 0 && head.status === 1 && !String(head.stderr || "").trim()) return "unborn";
  return null;
}

export function snapshotReadOnly(root, excludes) {
  if (!root) return null;
  const headTree = gitHeadTree(root);
  const dirty = dirtyEntries(root, excludes);
  if (!dirty) return null;
  const index = indexFingerprints(root, dirty.paths);
  const budget = { deadline: Date.now() + MAX_HASH_MS, bytes: MAX_HASH_BYTES, buffer: Buffer.allocUnsafe(64 * 1024) };
  const files = new Map([...dirty.paths.keys()].map((file) => [file, fingerprint(path.join(root, file), budget)]));
  return { headTree, entries: dirty.entries, statuses: dirty.paths, index, files };
}

export function readOnlyVerdict(before, after, originalStatus, currentStatus) {
  // A proven change wins even when one of the other checks has incomplete coverage.
  if (originalStatus && currentStatus && JSON.stringify(originalStatus) !== JSON.stringify(currentStatus)) return true;
  if (!before || !after) return null;
  if (before.headTree !== null && after.headTree !== null && before.headTree !== after.headTree) return true;
  if (JSON.stringify(before.entries) !== JSON.stringify(after.entries)) return true;
  let complete = Boolean(originalStatus && currentStatus && before.headTree !== null && after.headTree !== null && before.index && after.index);
  for (const [file, original] of before.files) {
    const current = after.files.get(file);
    if (original === null || current === null) complete = false;
    else if (original !== current) return true;
    if (before.index && after.index && before.index.get(file) !== after.index.get(file)) return true;
  }
  return complete ? false : null;
}

// Diagnose the same snapshots that tripped the check. A later git status can
// miss a short-lived output, and porcelain alone misses edits to dirty files.
export function changedPaths(root, before, after, originalStatus, currentStatus) {
  const paths = new Set();
  if (before && after) {
    for (const file of new Set([...before.files.keys(), ...after.files.keys()])) {
      const original = before.files.get(file), current = after.files.get(file);
      if (before.statuses.get(file) !== after.statuses.get(file) ||
          (original != null && current != null && original !== current) ||
          (before.index && after.index && before.index.get(file) !== after.index.get(file))) paths.add(file);
    }
    if (before.headTree && after.headTree && before.headTree !== after.headTree) {
      const trees = [before.headTree, after.headTree].filter((t) => t !== "unborn").map((t) => t.slice(5));
      const args = trees.length === 2 ? ["diff", "--name-only", "--no-renames", "-z", ...trees]
        : ["ls-tree", "-r", "--name-only", "-z", ...trees];
      for (const file of gitFields(root, args) || []) paths.add(file);
    }
  }
  if (!paths.size && originalStatus && currentStatus) {
    const old = new Set(originalStatus), now = new Set(currentStatus);
    for (const line of old) if (!now.has(line)) paths.add(line.slice(3));
    for (const line of now) if (!old.has(line)) paths.add(line.slice(3));
  }
  return [...paths].sort();
}
