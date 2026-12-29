#!/usr/bin/env bash
# Claude Code / Codex PreToolUse, and legacy beforeShellExecution / preToolUse.
IFS= read -r -d '' input || :
legacy_event='"hook_event_name"[[:space:]]*:[[:space:]]*"(beforeShellExecution|preToolUse)"'
allow() {
  shopt -u nocasematch
  if [[ $input =~ $legacy_event ]]; then printf '{}\n'; fi
  exit 0
}
[[ -n "${AGENT_ORCH_TASK:-}" ]] && command -v node >/dev/null 2>&1 || allow

# Fast path: only start Node when the input can match a visible-browser trigger.
# Superset derived from visibleCode, frontmost, visibleCommand, and writesVisibleCode below.
# \u, non-ASCII bytes, and \\\n (line continuation) go straight to Node.
# Short quoted/escaped inputs are normalized in bash; larger ones go straight to Node to stay fast on bash 3.2.
visible_re='connectovercdp|connect_over_cdp|bringtofront|bring_to_front|puppeteer|headless|frontmost|open|remote-debugging-port|--headed'
LC_ALL=C
if (( ${#input} <= 2000 )); then
  shopt -s nocasematch
  case "$input" in
    *'\u'*|*'\\\n'*|*[![:ascii:]]*) ;;
    *)
      if ! [[ $input =~ $visible_re ]]; then
        case "$input" in
          *"'"*|*'\"'*|*'\\'*)
            norm=${input//[\'\"\\]/}
            [[ $norm =~ $visible_re ]] || allow
            ;;
          *) allow ;;
        esac
      fi
      ;;
  esac
  shopt -u nocasematch
fi

# Pass tool text as data on fd 3.
check() {
  node - 3<<< "$input" 2>/dev/null <<'NODE'
const fs = require('node:fs');
let payload;
try {
  payload = JSON.parse(fs.readFileSync(3, 'utf8'));
} catch {
  payload = null;
}

const { hook_event_name: event, tool_name: tool, tool_input: input } = payload ?? {};
const legacyEvent = event === 'beforeShellExecution' || event === 'preToolUse';

const docs = /\.(?:mdx?|rst|adoc|txt)$/i;
const visibleCode = /\b(?:connectOverCDP|connect_over_cdp|bringToFront|bring_to_front)\s*\(|\bpuppeteer\s*\.\s*connect\s*\(|\bheadless["']?\s*[:=]\s*false\b/i;
const browser = /^(?:google[ -]chrome(?: (?:canary|beta|dev))?|chrome(?:-beta|-stable|-dev)?|chromium(?:-browser)?|safari|firefox(?: developer edition)?|brave(?: browser)?|microsoft edge|opera)(?:\.app)?$/i;
const chromium = /^(?:google[ -]chrome(?: (?:canary|beta|dev))?|chrome(?:-beta|-stable|-dev)?|chromium(?:-browser)?)$/i;
const frontmost = /\bset\s+frontmost\b[^;\n]*\bto\s+true\b/i;
const executable = word => word.split('/').pop();

function browserCode(code) {
  // Consume whole strings and comments in source order. Keep a quoted option key.
  const ignored = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*/g;
  return visibleCode.test(code.replace(ignored, part =>
    /^["']headless["']$/i.test(part) ? 'headless' : ' '));
}

function writesVisibleCode(text, path = '') {
  if (typeof text !== 'string' || (typeof path === 'string' && docs.test(path))) return false;
  // Ignore comment-only lines. Also recognize shell commands in scripts, e.g. open URLs.
  const code = text.replace(/^[ \t]*(?:#|\/\/|\*).*$/gm, '');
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
  command = command.replace(/^([^\n]*?)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\2([^\n]*)\n([\s\S]*?)^\t*\3[ \t]*$/gm,
    (match, before, quote, marker, after, body) => {
      // Use a sentinel to find the command that owns the heredoc within a chain.
      const words = shellCommands(before + ' \0 ' + after).find(parts => parts.includes('\0'));
      if (!words) return match;
      visibleHeredoc ||= heredocDrivesBrowser(words.filter(word => word !== '\0'), body);
      return before + ' ' + after;
    });
  return visibleHeredoc || shellCommands(command).some(visibleCommand);
}

function shellWord(token) {
  return token.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\\n|\\(.)/gs,
    (_, single, double, escaped) => single ?? double?.replace(/\\([$"`\\\n])/g,
      (match, char) => char === '\n' ? '' : char) ?? escaped ?? '');
}

function shellCommands(command) {
  // Keep quoted arguments intact so that separators or commands printed by a search
  // stay data. This scans literal command lines, with no expansion or execution.
  const tokens = [...command.matchAll(/#[^\n]*|\d*(?:>>?|<)&(?:\d+|-)|\d*>>?|[;&|()\n]+|(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s;&|()'"\\>])+/g)];
  let end = 0;
  for (const token of tokens) {
    if (command.slice(end, token.index).trim()) return [];
    end = token.index + token[0].length;
  }
  if (command.slice(end).trim()) return [];
  const commands = [];
  let words = [];
  for (const token of [...tokens.map(match => match[0]), '\n']) {
    if (token.startsWith('#')) continue;
    if (/^[;&|()\n]/.test(token)) {
      if (words.length) commands.push(words);
      words = [];
    } else {
      words.push(token);
    }
  }
  return commands;
}

const outputRedirect = token => /^(?:1)?>>?$/.test(token);

function heredocDrivesBrowser(words, body) {
  const tool = executable(shellWord(words[0] ?? ''));
  if (tool === 'apply_patch') return patchDrivesBrowser(body);
  if (tool === 'osascript') return frontmost.test(body);
  if (/^(?:node|python[\d.]*|(?:ba|z)?sh)$/.test(tool)) return writesVisibleCode(body);
  const redirect = words.findIndex(outputRedirect);
  if (tool === 'cat' && redirect >= 0 && words[redirect + 1]) {
    return writesVisibleCode(body, shellWord(words[redirect + 1]));
  }
  if (tool === 'tee') {
    return words.slice(1, redirect < 0 ? undefined : redirect).map(shellWord)
      .some(path => !path.startsWith('-') && writesVisibleCode(body, path));
  }
  return false;
}

function visibleCommand(words) {
  const [program, ...args] = words.map(shellWord);
  if (!program) return false;
  const tool = executable(program);
  if (/^(?:if|then|else|do|env|sudo|exec|command|time|nohup)$/.test(tool) || /^[A-Za-z_]\w*=/.test(program)) {
    return visibleCommand(words.slice(1));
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
  if (/^(?:npx|bunx|uvx)$/.test(tool)) {
    return visibleCommand(words.slice(1).filter((word, i) => args[i] !== '--yes' && args[i] !== '-y'));
  }
  if (/^(?:playwright(?:\.mjs)?|pytest|npm|pnpm|yarn|bun|uv)$/.test(tool) &&
      args.includes('--headed')) return true;
  if (/^(?:node|python[\d.]*|bun|deno)$/.test(tool)) {
    if (args.includes('--headed')) return true;
    const inline = args.findIndex(arg => /^(?:-e|-c|--eval)$/.test(arg));
    return inline >= 0 && typeof args[inline + 1] === 'string' && browserCode(args[inline + 1]);
  }
  if (/^(?:printf|echo)$/.test(tool)) {
    const redirect = words.findIndex(outputRedirect);
    if (redirect > 1 && args[redirect]) {
      return writesVisibleCode(args.slice(0, redirect - 1).join(' '), args[redirect]);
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

if (blocked) {
  const message = "Delegated tasks must use a hidden browser. Use chromium.launch({channel: 'chrome', headless: true}) or your host's equivalent.\nCreate your own context and close the browser in a finally block.";
  if (legacyEvent) {
    console.log('json ' + JSON.stringify({ permission: 'deny', user_message: message, agent_message: message }));
  } else {
    console.log('refuse ' + message);
  }
}
NODE
}

# Only relay an explicit refusal after Node finishes successfully.
reply=$(check) || allow
case "$reply" in
  "json "*) printf '%s\n' "${reply#json }" ;;
  "refuse "*) printf '%s\n' "${reply#refuse }" >&2; exit 2 ;;
  *) allow ;;
esac
