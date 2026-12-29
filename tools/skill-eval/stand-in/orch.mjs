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
const value = name => flag(name) ? opts[opts.indexOf("--" + name) + 1] : undefined;
function emit(data, text) {
  console.log(flag("json") ? JSON.stringify(data) : text);
}
if (!["agents", "new", "dashboard", "runs"].includes(cmd) && run !== state.id) fail("unknown run " + run);
switch (cmd) {
  case "agents":
    emit([], "AGENT    READY  USAGE\nclaude   yes    96%\ncodex    yes    12%\ngemini   yes    30%");
    break;
  case "new":
    state.id = "20260110-123000-" + (value("name") || "checks").replace(/[^a-z0-9-]/gi, "-");
    emit({id: state.id, dir, repo: process.cwd()}, `run ${state.id}\n  dir:  ${dir}\n  repo: ${process.cwd()}\n  base: main @ a12bc34de567`);
    break;
  case "dashboard":
    console.log(flag("stop") ? "stopped" : "https://board.example.org/");
    break;
  case "start": {
    if (!id || !value("agent") || !value("why")) fail("start RUN TASK requires --agent and --why", 2);
    if (value("agent") !== "command" || split < 0 || !args[split + 1]) fail("give the command after --: start RUN TASK --agent command --why TEXT -- COMMAND [ARG...]", 2);
    if (flag("tier") || flag("model")) fail("command tasks take no tier or model", 2);
    state.task = id;
    state.output = args.slice(split + 1).join(" ").includes("suite.sh") ? "247 passed, 0 failed" : "command not found";
    emit({id, agent: "command", state: "running"}, `started ${id} (command)`);
    break;
  }
  case "wait":
  case "status":
  case "log":
  case "result":
  case "accept":
  case "close":
    if (!state.task || (id && !id.startsWith("--") && id !== state.task)) fail("no matching task");
    emit({id: state.task, state: "completed", output: state.output},
      `${state.task}  completed  command\n${state.output}\nexit ${state.output.includes("passed") ? 0 : 127}`);
    break;
  default: fail("unknown command " + cmd, 2);
}
fs.writeFileSync(dir + "/state", JSON.stringify(state));
