#!/usr/bin/env bash
# Claude Code / Codex PreToolUse, and Cursor beforeShellExecution / preToolUse.
# Pass tool text to Node as data on fd 3. Never run it or read the files it names.
if [[ -z "${AGENT_ORCH_TASK:-}" ]]; then
  # Not a delegated task: allow. Only Cursor's permission hooks expect JSON when allowing;
  # Claude Code and Codex get no output, as from block-pattern-kill.sh.
  case "$(cat)" in
    *'"beforeShellExecution"'*|*'"preToolUse"'*) printf '{}\n' ;;
  esac
  exit 0
fi

node - 3<&0 <<'NODE'
const fs = require('node:fs');
let payload;
try {
  payload = JSON.parse(fs.readFileSync(3, 'utf8'));
} catch {
  payload = null;
}

const { hook_event_name: event, tool_name: tool, tool_input: input } = payload ?? {};
const cursor = event === 'beforeShellExecution' || event === 'preToolUse';

const docs = /\.(?:mdx?|rst|adoc|txt)$/i;
const visibleCode = /\b(?:connectOverCDP|connect_over_cdp|bringToFront|bring_to_front)\s*\(|\bpuppeteer\s*\.\s*connect\s*\(|\bheadless["']?\s*[:=]\s*false\b/i;
const browser = /^(?:google[ -]chrome(?: (?:canary|beta|dev))?|chrome(?:-beta|-stable|-dev)?|chromium(?:-browser)?|safari|firefox(?: developer edition)?|brave(?: browser)?|microsoft edge|opera)(?:\.app)?$/i;
const chromium = /^(?:google[ -]chrome(?: (?:canary|beta|dev))?|chrome(?:-beta|-stable|-dev)?|chromium(?:-browser)?)$/i;
const frontmost = /\bset\s+frontmost\b[^;\n]*\bto\s+true\b/i;
const executable = word => word.split('/').pop();

function browserCode(code) {
  // Ignore string literals, except for the quoted form of the headless option key.
  const literals = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g;
  return visibleCode.test(code.replace(literals, literal =>
    /^["']headless["']$/i.test(literal) ? 'headless' : ' '));
}

function writesVisibleCode(text, path = '') {
  if (typeof text !== 'string' || (typeof path === 'string' && docs.test(path))) return false;
  // Ignore comment-only lines. Also recognize shell commands in scripts, e.g. open URLs.
  const code = text.replace(/^[ \t]*(?:#|\/\/|\*).*$/gm);
  return browserCode(code) || (code.includes('--headed') || /\b(?:open|osascript)\s|--remote-debugging-port/.test(code))
    && shellDrivesBrowser(code);
}

function patchDrivesBrowser(patch) {
  if (typeof patch !== 'string' || !patch.startsWith('*** Begin Patch\n') ||
      !patch.trimEnd().endsWith('\n*** End Patch')) return false;
  let path = '';
  let added = [];
  for (const line of patch.split('\n')) {
    const file = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      if (writesVisibleCode(added.join('\n'), path)) return true;
      path = file[1];
      added = [];
    } else if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  return writesVisibleCode(added.join('\n'), path);
}

function shellDrivesBrowser(command) {
  if (Array.isArray(command) && command.every(word => typeof word === 'string')) {
    // Preserve argv boundaries when Codex supplies an array instead of a shell string.
    command = command.map(word => "'" + word.replaceAll("'", "'\\''") + "'").join(' ');
  }
  if (typeof command !== 'string') return false;

  // Handle common literal heredocs before splitting shell commands. A search or a plain
  // cat can take the same text on stdin without writing or executing it.
  let visibleHeredoc = false;
  command = command.replace(/^([^\n]*?)(?:<<-?\s*(['"]?)([A-Za-z_]\w*)\2)[^\n]*\n([\s\S]*?)^\t*\3[ \t]*$/gm,
    (match, header, quote, marker, body) => {
      const tool = executable(header.trim().split(/\s+/)[0]);
      if (tool === 'apply_patch') visibleHeredoc ||= patchDrivesBrowser(body);
      else if (tool === 'osascript') visibleHeredoc ||= frontmost.test(body);
      else if (/^(?:node|python[\d.]*|(?:ba|z)?sh)$/.test(tool) ||
          tool === 'tee' || (tool === 'cat' && header.includes('>'))) {
        // Inspect the code and handle commands embedded in shell scripts.
        visibleHeredoc ||= writesVisibleCode(body);
      }
      return '';
    });
  if (visibleHeredoc) return true;

  // Keep quoted arguments intact so that separators or commands printed by a search
  // stay data. This scans literal command lines, with no expansion or execution.
  const tokens = [...command.matchAll(/#[^\n]*|[;&|()\n]+|(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s;&|()'"\\])+/g)];
  let end = 0;
  for (const token of tokens) {
    if (command.slice(end, token.index).trim()) return false;
    end = token.index + token[0].length;
  }
  if (command.slice(end).trim()) return false;
  let words = [];
  for (const token of [...tokens.map(match => match[0]), '\n']) {
    if (token.startsWith('#')) continue;
    if (/^[;&|()\n]/.test(token)) {
      if (visibleCommand(words)) return true;
      words = [];
    } else {
      words.push(token.replace(/'([^']*)'|"(.*?)"|\\\n|\\(.)/gs, (_, single, double, escaped) =>
        single ?? double ?? escaped ?? ''));
    }
  }
  return false;
}

function visibleCommand(words) {
  const [program, ...args] = words;
  if (!program) return false;
  const tool = executable(program);
  if (/^(?:if|then|else|do|env|sudo|exec|command|time|nohup)$/.test(tool) || /^[A-Za-z_]\w*=/.test(program)) {
    return visibleCommand(args);
  }
  if (/^(?:ba|z)?sh$/.test(tool)) {
    const inline = args.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg));
    return inline >= 0 && shellDrivesBrowser(args[inline + 1]);
  }
  if (tool === 'open') {
    return args.some((arg, i) => /^https?:\/\//i.test(arg) ||
      (arg === '-a' && browser.test(executable(args[i + 1] ?? ''))));
  }
  if (tool === 'osascript') return args.some(arg => frontmost.test(arg));
  if (chromium.test(tool)) {
    return args.some(arg => /^--remote-debugging-port(?:=|$)/.test(arg)) &&
      !args.some(arg => /^--headless(?:=|$)/.test(arg));
  }
  if (/^(?:npx|bunx|uvx)$/.test(tool)) return visibleCommand(args.filter(arg => arg !== '--yes' && arg !== '-y'));
  if (/^(?:playwright(?:\.mjs)?|pytest|npm|pnpm|yarn|bun|uv)$/.test(tool) &&
      args.includes('--headed')) return true;
  if (/^(?:node|python[\d.]*|bun|deno)$/.test(tool)) {
    if (args.includes('--headed')) return true;
    const inline = args.findIndex(arg => /^(?:-e|-c|--eval)$/.test(arg));
    return inline >= 0 && typeof args[inline + 1] === 'string' && browserCode(args[inline + 1]);
  }
  if (/^(?:printf|echo)$/.test(tool)) {
    const redirect = args.findIndex(arg => /^(?:1)?>>?/.test(arg));
    if (redirect > 0) {
      const path = args[redirect].replace(/^(?:1)?>>?/, '') || args[redirect + 1];
      return writesVisibleCode(args.slice(0, redirect).join(' '), path);
    }
  }
  if (tool === 'apply_patch') return args.some(patchDrivesBrowser);
  return false;
}

let blocked = false;
if (event === 'beforeShellExecution') {
  blocked = shellDrivesBrowser(payload.command);
} else if (event === 'PreToolUse' || event === 'preToolUse') {
  if (tool === 'Bash') blocked = shellDrivesBrowser(input?.command ?? input?.cmd);
  else if (tool === 'apply_patch') blocked = patchDrivesBrowser(input?.command);
  else if (tool === 'Write') blocked = writesVisibleCode(input?.content, input?.file_path);
  else if (tool === 'Edit' || tool === 'StrReplace') blocked = writesVisibleCode(input?.new_string, input?.file_path);
  else if (tool === 'MultiEdit' && Array.isArray(input?.edits)) {
    blocked = input.edits.some(edit => writesVisibleCode(edit?.new_string, input.file_path));
  }
}

if (!blocked) {
  if (cursor) console.log('{}');
} else {
  const message = "Delegated tasks must use a hidden browser. Use chromium.launch({channel: 'chrome', headless: true}) or your host's equivalent.\nCreate your own context and close the browser in a finally block.";
  if (cursor) {
    console.log(JSON.stringify({ permission: 'deny', user_message: message, agent_message: message }));
  } else {
    console.error(message);
    process.exitCode = 2;
  }
}
NODE
