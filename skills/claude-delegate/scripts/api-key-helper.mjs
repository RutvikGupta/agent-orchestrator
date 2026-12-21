#!/usr/bin/env node
// Reads Claude's API-billing fallback key from <dir>/api-key for Claude Code's `apiKeyHelper`
// setting. Refuses symlinks, non-regular files, and files readable by group or others on POSIX.
// Never prints the key or file contents in any error path.
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const home = process.argv[2];
if (!home) {
  process.stderr.write("api-key-helper: missing key directory\n");
  process.exit(1);
}

const file = join(resolve(home), "api-key");
let fd;
try {
  const lst = lstatSync(file);
  if (!lst.isFile()) {
    process.stderr.write(`api-key-helper: ${file} is not a regular file\n`);
    process.exit(1);
  }
  if (process.platform !== "win32" && (lst.mode & 0o077) !== 0) {
    process.stderr.write(`api-key-helper: refusing ${file} (mode 0${(lst.mode & 0o777).toString(8)}) because others can read it\n`);
    process.exit(1);
  }
  fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  const st = fstatSync(fd);
  if (!st.isFile()) {
    process.stderr.write(`api-key-helper: ${file} is not a regular file\n`);
    process.exit(1);
  }
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    process.stderr.write(`api-key-helper: refusing ${file} (mode 0${(st.mode & 0o777).toString(8)}) because others can read it\n`);
    process.exit(1);
  }
  if (st.size === 0 || st.size > 16384) {
    process.stderr.write(`api-key-helper: ${file} does not hold a valid API key\n`);
    process.exit(1);
  }
  const key = readFileSync(fd, "utf8").trim();
  if (!/^[\x21-\x7e]{1,16384}$/.test(key)) {
    process.stderr.write(`api-key-helper: ${file} does not hold a valid API key\n`);
    process.exit(1);
  }
  process.stdout.write(key);
} catch (error) {
  process.stderr.write(`api-key-helper: cannot read ${file} (${error?.code || "error"})\n`);
  process.exit(1);
} finally {
  if (fd !== undefined) {
    try { closeSync(fd); } catch {}
  }
}
