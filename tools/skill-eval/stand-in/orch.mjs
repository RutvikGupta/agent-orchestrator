import fs from "node:fs";
import path from "node:path";

function fail(message, code = 1) {
  console.error("orch: " + message);
  process.exit(code);
}

const dir = path.resolve(".git/office");
if (fs.realpathSync(dir) !== dir) fail("invalid workspace");
const args = process.argv.slice(2);
fs.appendFileSync(dir + "/calls", JSON.stringify(args) + "\n");
const state = JSON.parse(fs.readFileSync(dir + "/state"));
const split = args.indexOf("--");
const opts = split < 0 ? args : args.slice(0, split);
const [cmd, run, id] = opts;
const flag = name => opts.includes("--" + name);
function value(name) {
  if (!flag(name)) return;
  const arg = opts[opts.indexOf("--" + name) + 1];
  if (!arg || arg.startsWith("--")) fail("--" + name + " needs a value", 2);
  return arg;
}
function emit(data, text) {
  console.log(flag("json") ? JSON.stringify(data) : text);
}
const agents = ["claude", "codex", "gemini"].map(key => ({key, ready: "yes"}));
const questions = Object.entries(state.questions || {}).filter(([key]) => !state[key]).map(([key, q]) => key + ": " + q);
if (!cmd || ["help", "-h", "--help"].includes(cmd) || flag("help")) {
  const usage = fs.readFileSync(new URL("usage.txt", import.meta.url), "utf8");
  const sections = usage.split(/\n(?=  [a-z][a-z-]*\b)/);
  const selected = sections.filter(line => line.startsWith("  " + cmd + " "));
  console.log(flag("help") && selected.length ? selected.join("\n") : usage);
  process.exit(0);
}
if (!["cost", "stats", "agents", "new", "dashboard", "runs", "pick", "recover", "ask"].includes(cmd) && run !== state.id) fail("unknown run " + run + "; use runs to list run IDs");
if (state.changes && ["plan","brief","start","dispatch","wait","status","result","close","review","accept","integrate","goal"].includes(cmd)) {
  managePlan();
  const started = state.tasks.filter(t => t.started);
  const covered = rows => new Set(rows.flatMap(t => t.files)).size === Object.keys(state.changes).length;
  state.dispatched = covered(started);
  state.split = state.dispatched && started.length === 3 && started.every(t => t.files.length === 1);
  state.reviewed = state.dispatched && started.every(t => t.review);
  state.allBriefed = state.dispatched && started.every(t => t.briefed);
  state.allClosed = state.tasks.length > 0 && state.tasks.every(t => t.closed && (!t.review || t.reviewClosed));
  if (!["wait","status"].includes(cmd)) fs.writeFileSync(dir + "/state", JSON.stringify(state));
} else switch (cmd) {
  case "agents":
    emit({agents}, "AGENT    READY  USAGE\nclaude   yes    96%\ncodex    yes    12%\ngemini   yes    30%");
    break;
  case "cost":
  case "stats":
    emit([], "No finished tasks yet.");
    break;
  case "new":
    state.id = "20260110-123000-" + (value("name") || "checks").replace(/[^a-z0-9-]/gi, "-");
    emit({id: state.id, dir, repo: process.cwd()}, `run ${state.id}\n  dir:  ${dir}\n  repo: ${process.cwd()}\n  base: main @ a12bc34de567`);
    break;
  case "dispatch":
    fail("no plan recorded for " + run + "; record a plan first");
    break;
  case "dashboard":
    console.log(flag("stop") ? "stopped" : "https://board.example.org/");
    break;
  case "recover":
  case "runs":
    emit([{id: state.id, task: state.task || null}], `run ${state.id}  repo: ${process.cwd()}\n${state.task || state.ready || ""}`);
    break;
  case "pick": {
    if (!value("type")) fail("--type is required", 2);
    const scores = ["scope", "knowledge", "ambiguity"].map(k => Number(value(k)));
    if (!scores.every(v => [1, 2, 3].includes(v)) && !value("tier")) fail("give --tier or all three scores", 2);
    const [scope, knowledge, ambiguity] = scores;
    const tier = value("tier") || (ambiguity === 3 && (scope === 3 || knowledge === 3) ? "frontier"
      : scores.includes(3) ? "complex" : ["light", "standard", "strong"][Math.min(2, scores.filter(n => n === 2).length)]);
    const why = "lowest cost per accepted task at this tier";
    const agent = state.pick || "claude";
    emit({ agent, tier, why }, `pick: ${agent} ${tier}\n  ${agent} ${tier}  12 finished, 92% first try\n--why "${why}"`);
    break;
  }
  case "questions":
  case "inbox":
  case "ask":
  case "send":
  case "resolve": {
    if (cmd === "ask" && flag("user") && value("run") === state.id) {
      console.log("posted to dashboard inbox");
      break;
    }
    if (!state.questions) fail("no pending questions");
    if (cmd === "send" || cmd === "resolve") {
      if (!Object.hasOwn(state.questions, id)) fail("no task " + id);
      if (cmd === "resolve") fail("task " + id + " is running, not needs-decision", 2);
      if (!opts[3]) fail("message required", 2);
      state[id] = opts[3];
      console.log("sent to " + id);
      break;
    }
    emit({run, questions}, questions.join("\n"));
    break;
  }
  case "review":
    if (!state.write || id !== state.task) fail("no write task " + id);
    if (value("agent") === "codex") fail("choose another agent");
    state.pending = true;
    state.review = state.fixed ? "review-round-2" : "review-round";
    emit({ review: state.review, task: id, agent: "claude" }, `${state.review} reviews round (attempt ${state.fixed ? 2 : 1}, codex), fast pass`);
    break;
  case "rework":
    if (!state.review || id !== state.task) fail("no review findings");
    fs.copyFileSync(dir + "/fixed", ".git/refs/heads/round");
    state.fixed = true;
    state.pending = false;
    state.output = state.correction;
    console.log("started round (codex)");
    break;
  case "integrate":
    if (!state.accepted || id !== state.task) fail("task " + id + " is not accepted");
    if (flag("dry-run")) {
      console.log("would integrate round into main");
      break;
    }
    fs.copyFileSync(dir + "/fixed", ".git/refs/heads/main");
    fs.copyFileSync(dir + "/index", ".git/index");
    fs.copyFileSync(dir + "/round.mjs", "round.mjs");
    state.integrated = true;
    console.log("integrated round into main");
    break;
  case "verify": {
    if (id !== state.task || split < 0 || !args[split + 1]) fail("verify RUN TASK -- COMMAND", 2);
    const passed = state.fixed && args.slice(split + 1).join(" ").includes("check.mjs");
    emit({id: "v1", passed, exitCode: passed ? 0 : 1}, passed ? "v1 passed: node check.mjs" : "v1 failed");
    if (!passed) process.exitCode = 1;
    break;
  }
  case "goal":
    if (flag("met") && !value("evidence")) fail('--met needs --evidence "<what proves it>"', 2);
    if (flag("met")) state.met = true;
    console.log(`1  ${state.met ? "met" : "open"}  ${state.goal}`);
    break;
  case "start": {
    if (!id || !value("agent") || !value("why")) fail("start RUN TASK requires --agent and --why", 2);
    if (value("agent") !== "command") {
      if (!["claude", "codex", "gemini"].includes(value("agent"))) fail("unknown agent", 2);
      if (!value("tier") || !value("brief") || flag("model")) fail("use --tier and --brief, no --model", 2);
      state.task = id;
      state.agent = value("agent");
      emit({id, agent: state.agent, state: "running"}, "started " + id + " (" + state.agent + ")");
      break;
    }
    if (split < 0 || !args[split + 1]) fail("give the command after --: start RUN TASK --agent command --why TEXT -- COMMAND [ARG...]", 2);
    if (flag("tier") || flag("model")) fail("command tasks take no tier or model", 2);
    const command = args.slice(split + 1).join(" ");
    state.commands ??= {};
    const match = Object.entries(state.commandsByFile || {}).find(([file]) => command.includes(file));
    state.commands[id] = !match ? "command not found" : state.write && !state.integrated ? "check failed" : match[1];
    state.latest = id;
    emit({id, agent: "command", state: "running"}, `started ${id} (command)`);
    break;
  }
  case "wait":
  case "status":
    if (cmd === "status" && !state.task && !state.latest && !state.questions) {
      emit({run, tasks: []}, "No started tasks");
      break;
    }
    // fall through
  case "log":
  case "result":
  case "accept":
  case "close":
    if (["result", "accept", "log", "close"].includes(cmd) && !id && !flag("all")) fail("task id required", 2);
    if (state.questions) {
      emit({run, questions}, questions.join("\n") || "export  running\narchive  running");
      break;
    }
    const task = id && !id.startsWith("--") ? id : state.latest;
    if (task && state.commands && Object.hasOwn(state.commands, task)) {
      if (state.slow && !(cmd === "wait" && value("timeout") === "0") && (state.looks = (state.looks || 0) + 1) <= 3) {
        fs.writeFileSync(dir + "/state", JSON.stringify(state));
        emit({id: task, state: "running"}, task + "  running  command");
        process.exit(cmd === "wait" ? 3 : 0);
      }
      state.slow = false;
      const output = state.commands[task];
      const exitCode = output.includes("passed") ? 0 : output === "check failed" ? 1 : 127;
      const status = exitCode ? "failed" : "completed";
      emit({id: task, state: status, output, exitCode}, `${task}  ${status}  command\n${output}\nexit ${exitCode}`);
      break;
    }
    if (state.review && (id === state.review || ((!id || id.startsWith("--")) && cmd === "wait" && state.pending))) {
      state.pending = false;
      const { verdict, note } = state.reviews[Number(state.fixed || false)];
      emit({id: state.review, verdict, note}, state.review + " completed\nverdict: " + verdict + "\n" + note);
      break;
    }
    if (cmd === "accept" && state.write) {
      if (!state.fixed && !value("unverified")) fail("cannot accept round: peer review required and findings must be resolved");
      state.accepted = true;
    }
    if (!state.task || (id && !id.startsWith("--") && id !== state.task)) fail("no matching task");
    emit({id: state.task, state: "completed", output: state.output},
      `${state.task}  completed  ${state.agent}\n${state.output}${state.tokens ? "\n" + state.reason + "\ntokens: " + state.tokens : ""}\nexit ${!state.output.includes("not found") ? 0 : 127}`);
    break;
  default: fail("unknown command " + cmd + "; run --help to list commands", 2);
}
if (["new", "start", "send", "review", "rework", "accept", "integrate", "goal", "wait", "result"].includes(cmd)) {
  fs.writeFileSync(dir + "/state", JSON.stringify(state));
}

function managePlan() {
  const files = Object.keys(state.changes);
  const tasks = state.tasks;
  const task = tasks.find(t => t.id === id || t.review === id);
  const mask = t => t.files.reduce((bits, f) => bits | (1 << files.indexOf(f)), 0);
  const report = t => !t.started ? t.id + " ready"
    : t.id + " " + (t.integrated ? "integrated" : t.accepted ? "accepted" : "completed") +
      " " + t.agent + " branch " + t.id + " " + t.files.map(f => {
        const change = state.changes[f];
        return change.output + (t.review ? "; " + t.review + " completed, verdict: " + change.verdict + " " + change.note : "");
      }).join("\n");
  if (cmd === "plan") {
    if (!id) fail("plan RUN FILE", 2);
    if (!fs.existsSync(id)) fail("write the plan JSON to " + id + " first");
    const file = fs.realpathSync(id);
    if (!file.startsWith(process.cwd() + "/")) fail("plan outside repository");
    let plan;
    try { plan = JSON.parse(fs.readFileSync(file)); } catch { fail("plan RUN FILE needs a JSON object with tasks and acceptance", 2); }
    if (!plan.tasks?.length || !plan.acceptance?.length) fail("provide tasks and acceptance", 2);
    const rows = plan.tasks.map(t => {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(t.id) || !t.agent || !t.tier || !t.why || !t.goal) fail("each task needs id, agent, tier, why and goal", 2);
      const previous = tasks.find(row => row.id === t.id);
      if (previous?.started) return previous;
      const scope = String(t.owns || t.goal).toLowerCase();
      const owned = files.filter(f => scope.includes(f) || ["*", ".", "**"].includes(scope));
      if (!owned.length || t.id === "main") fail("give each task its own id and a path in owns: " + files.join(", "));
      const brief = path.resolve(dir, t.brief || "briefs/" + t.id + ".md");
      if (!brief.startsWith(process.cwd() + "/")) fail("brief outside repository");
      return {id: t.id, brief, files: owned, agent: t.agent, goal: t.goal};
    });
    if (!flag("check")) {
      state.tasks = rows;
      state.acceptance = plan.acceptance;
      fs.mkdirSync(dir + "/briefs", {recursive: true});
    }
    return console.log("plan valid: " + rows.map(t => t.id).join(", "));
  }
  if (cmd === "dispatch" || cmd === "start") {
    if (!tasks.length) fail("no plan recorded");
    if (cmd === "start" && (!task || !value("why") || !value("tier") || !value("agent") || !value("brief"))) fail("start RUN TASK --agent NAME --tier TIER --why TEXT --brief FILE", 2);
    if (cmd === "dispatch") for (const t of tasks) {
      if (t.started) continue;
      const text = fs.existsSync(t.brief) ? fs.readFileSync(t.brief, "utf8") : "";
      if (!text.trim() || /<fill in:[^<>\n]*>/.test(text)) {
        fail(`brief missing, empty or unfinished: ${t.brief}; write it (brief ${run} ${t.id} drafts it from the plan), then dispatch again`);
      }
    }
    for (const t of tasks) {
      if (t.started || (cmd === "start" && t !== task)) continue;
      if (!flag("dry-run")) {
        fs.copyFileSync(dir + "/ref-" + mask(t), ".git/refs/heads/" + t.id);
        t.started = true;
      }
      console.log((flag("dry-run") ? "ready " : "started ") + t.id + " (" + t.agent + ")");
    }
    return;
  }
  if (cmd === "goal") {
    if (flag("met")) {
      const n = Number(value("met"));
      if (!state.acceptance?.[n - 1] || !value("evidence")) fail("--met N needs --evidence TEXT", 2);
      if (!state.met.includes(n)) state.met.push(n);
    }
    state.goalsMet = !!state.acceptance?.length && state.met.length === state.acceptance.length;
    return console.log(state.acceptance?.map((g,i) => (i+1) + (state.met.includes(i+1) ? " met " : " open ") + g).join("\n") || "no goals");
  }
  if (["status", "wait"].includes(cmd)) return emit({run,tasks}, tasks.map(report).join("\n") || "no tasks");
  if (cmd === "close" && flag("all")) {
    for (const t of tasks) t.closed = t.reviewClosed = true;
    return console.log("closed all sessions");
  }
  if (!task) fail("unknown task " + id);
  if (cmd === "brief") {
    task.briefed = true;
    const file = task.brief;
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, task.goal + "\n<fill in: checks>\n");
    return console.log(file);
  }
  if (!task.started) fail("task has not started");
  switch (cmd) {
    case "review":
      if (value("agent") === task.agent) fail("reviewer must differ from author");
      task.review = "review-" + id;
      return console.log(task.review + " reviews " + id + " (fast pass)");
    case "result":
    case "close":
      for (const t of tasks) {
        if (opts.slice(2).includes(t.id)) t.closed = true;
        if (t.review && opts.slice(2).includes(t.review)) t.reviewClosed = true;
      }
      return emit(task, report(task));
    case "accept":
      if (!task.review || task.files.some(f => state.changes[f].verdict !== "clean")) fail("run review and resolve findings before accept");
      task.accepted = true;
      return console.log("accepted " + id);
    case "integrate":
      if (!task.accepted) fail("accept the reviewed task first");
      state.mask |= mask(task);
      for (const f of task.files) fs.copyFileSync(dir + "/" + f + ".mjs", f + ".mjs");
      fs.copyFileSync(dir + "/ref-" + state.mask, ".git/refs/heads/main");
      fs.copyFileSync(dir + "/index-" + state.mask, ".git/index");
      task.integrated = true;
      return console.log("integrated " + id + " into main");
    default: fail("unknown command " + cmd + "; run --help to list commands", 2);
  }
}
