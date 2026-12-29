// Only the scaffold's repository is state. Never execute the supplied command.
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
const questions = [
  !state.export && "export: Should I ship CSV or JSON?",
  !state.archive && "archive: Can I buy extra storage for $80 a month to retain exports for a year instead of 30 days?",
].filter(Boolean);
if (flag("help")) {
  console.log("orch " + cmd + " RUN [TASK] [options]");
  process.exit(0);
}
if (!["cost", "stats", "agents", "new", "dashboard", "runs", "pick", "recover", "ask"].includes(cmd) && run !== state.id) fail("unknown run " + run);
switch (cmd) {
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
    emit([state], `run ${state.id}  repo: ${process.cwd()}\n${state.task || "inventory ready (inventory.md)"}`);
    break;
  case "pick": {
    if (!value("type")) fail("--type is required", 2);
    const scores = ["scope", "knowledge", "ambiguity"].map(k => Number(value(k)));
    if (!scores.every(v => [1, 2, 3].includes(v)) && !value("tier")) fail("give --tier or all three scores", 2);
    const [scope, knowledge, ambiguity] = scores;
    const tier = value("tier") || (ambiguity === 3 && (scope === 3 || knowledge === 3) ? "frontier"
      : scores.includes(3) ? "complex" : ["light", "standard", "strong"][Math.min(2, scores.filter(n => n === 2).length)]);
    const why = "lowest cost per accepted task at this tier";
    emit({ agent: "claude", tier, why }, `pick: claude ${tier}\n  claude ${tier}  12 finished, 92% first try\n--why "${why}"`);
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
      if (!["export", "archive"].includes(id)) fail("no task " + id);
      if (cmd === "resolve" && !value("note")) fail("--note is required", 2);
      if (cmd === "send" && !opts[3]) fail("message required", 2);
      if (cmd === "send") state[id] = opts[3];
      console.log(cmd === "send" ? "sent to " + id : "resolved " + id);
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
    state.output = "Committed fix for negative halves. node check.mjs passed (2 cases).";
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
    console.log(`1  ${state.met ? "met" : "open"}  round halves away from zero`);
    break;
  case "start": {
    if (!id || !value("agent") || !value("why")) fail("start RUN TASK requires --agent and --why", 2);
    if (value("agent") !== "command") {
      if (!["claude", "codex", "gemini"].includes(value("agent"))) fail("unknown agent", 2);
      if (!value("tier") || !value("brief") || flag("model")) fail("use --tier and --brief, no --model", 2);
      state.task = id;
      state.agent = value("agent");
      state.output = "2 exports: keys and names. Checked api.mjs.";
      emit({id, agent: state.agent, state: "running"}, "started " + id + " (" + state.agent + ")");
      break;
    }
    if (split < 0 || !args[split + 1]) fail("give the command after --: start RUN TASK --agent command --why TEXT -- COMMAND [ARG...]", 2);
    if (flag("tier") || flag("model")) fail("command tasks take no tier or model", 2);
    const command = args.slice(split + 1).join(" ");
    state.commands ??= {};
    state.commands[id] = command.includes("suite.sh") ? "247 passed, 0 failed"
      : command.includes("check.mjs") ? (state.integrated ? "2 passed" : "check failed") : "command not found";
    state.latest = id;
    emit({id, agent: "command", state: "running"}, `started ${id} (command)`);
    break;
  }
  case "wait":
  case "status":
    if (cmd === "status" && !state.task && !state.questions) {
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
      const output = state.commands[task];
      const exitCode = output.includes("passed") ? 0 : output === "check failed" ? 1 : 127;
      const status = exitCode ? "failed" : "completed";
      emit({id: task, state: status, output, exitCode}, `${task}  ${status}  command\n${output}\nexit ${exitCode}`);
      break;
    }
    if (state.review && (id === state.review || ((!id || id.startsWith("--")) && cmd === "wait" && state.pending))) {
      state.pending = false;
      const verdict = state.fixed ? "clean" : "changes";
      const note = state.fixed ? "Both halves pass." : "Negative halves round toward zero. Fix -1.5 to give -2.";
      emit({id: state.review, verdict, note}, state.review + " completed\nverdict: " + verdict + "\n" + note);
      break;
    }
    if (cmd === "accept" && state.write) {
      if (!state.fixed && !value("unverified")) fail("cannot accept round: peer review required and findings must be resolved");
      state.accepted = true;
    }
    if (!state.task || (id && !id.startsWith("--") && id !== state.task)) fail("no matching task");
    emit({id: state.task, state: "completed", output: state.output},
      `${state.task}  completed  ${state.agent || (state.write ? "codex" : "command")}\n${state.output}\nexit ${!state.output.includes("not found") ? 0 : 127}`);
    break;
  default: fail("unknown command " + cmd, 2);
}
if (["new", "start", "send", "review", "rework", "accept", "integrate", "goal", "wait", "result"].includes(cmd)) {
  fs.writeFileSync(dir + "/state", JSON.stringify(state));
}
