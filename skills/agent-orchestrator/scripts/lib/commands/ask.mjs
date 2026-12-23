// `ask`: a delegated agent posts a question to whoever started it and keeps working. The question
// goes into the parent task's inbox when the parent is an orch task that is running and reads its
// messages; while a coordinator runs in the asker's run, that is the coordinator (finish-notice.mjs,
// parentOf). In a top-level run, whose parent is the launching main session (a Claude Code or Codex
// session with no inbox), it becomes a `question` attention item for that session, which wakes its
// `wait` on the run (exit 5); the user gets it only once that session is gone (addressee.mjs). It
// goes to the user directly with --user, from a run started from a terminal, or when the parent task
// cannot take it (its run is gone, or it will not read messages, such as a Codex attempt whose brief
// has no inbox note): then it shows in the dashboard's lane for the user. The answer comes back as
// an ordinary message in the asker's inbox, and the question closes once its addressee's side sends
// one after it: the user from the dashboard's box, the session with `send` (openQuestions, inbox.mjs).
// The question is written before its notice reaches the parent, so the parent's answer always comes
// after it and is recorded on it (recordAnswers).

import { ORCHESTRATOR, mainSession, sessionLabel } from "../addressee.mjs";
import { CLI_PATH } from "../config.mjs";
import { callerTask, parentOf, runById } from "../finish-notice.mjs";
import { appendQuestion, recordAnswers } from "../inbox.mjs";
import { guard } from "../ownership.mjs";
import { loadRun, loadTask, taskDir } from "../runs.mjs";
import { cleanupInboxImages, markTodoDone, readInboxImages, saveInboxImages, validLink, withdrawQuestion } from "../user-inbox.mjs";
import { die, emit } from "../util.mjs";
import { SendError, deliverMessage, messageReach } from "./inbox.mjs";

// What the parent task receives.
function questionText(run, task, attempt, question, options, recommend, { title = null, link = null } = {}) {
  return [
    `Question from agent ${run.id}/${task.id} (attempt ${attempt}), which keeps working meanwhile:`,
    ...(title ? [`Title: ${title}`] : []),
    question,
    ...(link ? [`Link: ${link}`] : []),
    ...(options.length ? [`Options: ${options.join(" | ")}`] : []),
    ...(recommend ? [`Recommended: ${recommend}`] : []),
    `Answer it now with \`node ${CLI_PATH} send ${run.id} ${task.id} "<answer>"\` if your brief covers it. If it is beyond your brief, ask your own parent at once with \`node ${CLI_PATH} ask "<question>"\`, and pass the answer down when it comes.`,
  ].join("\n");
}

function handleUpdate(args, me) {
  if (args.withdraw && args.done) die("use either --withdraw ID or --done ID, not both", 2);
  const action = args.withdraw ? "withdraw" : "done";
  const id = String(args[action]).trim();
  if (!id) die(`--${action} requires an item id`, 2);
  let run;
  let task = null;
  let dir;
  if (args.run) {
    run = loadRun(args.run);
    guard(run, `${action === "withdraw" ? "withdraw" : "mark done"} inbox item ${id} of run ${run.id}`, { adopt: args.adopt });
    dir = run.dir;
  } else if (me) {
    run = runById(me.run) || die(`unknown run "${me.run}" (from AGENT_ORCH_RUN)`, 2);
    task = loadTask(run, me.task) || die(`no task ${me.task} in run ${run.id} (from AGENT_ORCH_TASK)`, 2);
    dir = taskDir(run, task.id);
  } else {
    die(`--${action} outside a delegated task requires --run RUN`, 2);
  }
  try {
    const result = action === "withdraw"
      ? withdrawQuestion(dir, id, { note: args.note })
      : markTodoDone(dir, id, { note: args.note });
    const text = action === "withdraw"
      ? `withdrew inbox item ${result.id}${result.note ? ` (${result.note})` : ""}`
      : `marked to-do ${result.id} done${result.answer && result.answer !== "Done" ? ` (${result.answer})` : ""}`;
    emit(args, { run: run.id, task: task?.id || null, ...result }, text);
  } catch (error) {
    if (error instanceof SendError) die(error.message, error.status === 400 || error.status === 404 ? 2 : 1);
    throw error;
  }
}

export function cmdAsk(args) {
  const me = callerTask();
  const rawImages = Array.isArray(args.image) ? args.image : [];
  if (args.withdraw !== undefined || args.done !== undefined) {
    if (rawImages.length) die("--image cannot be used with --withdraw or --done", 2);
    return handleUpdate(args, me);
  }
  const title = String(args.title ?? "").trim() || null;
  const linkCheck = validLink(args.link);
  if (linkCheck?.error) die(linkCheck.error, 2);
  const link = linkCheck?.url || null;
  const options = String(args.options ?? "").split("|").map((o) => o.trim()).filter(Boolean);
  const recommend = String(args.recommend ?? "").trim() || null;
  if (recommend && options.length && !options.includes(recommend)) die(`--recommend must be one of the options: ${options.join(", ")}`, 2);
  const isTodo = Boolean(args.todo) || Boolean(title && !options.length && !recommend);
  const question = args._.join(" ").trim();
  const loadImages = () => {
    if (!rawImages.length) return [];
    try {
      return readInboxImages(rawImages);
    } catch (error) {
      if (error instanceof SendError) die(error.message, 2);
      throw error;
    }
  };
  const imageNote = (saved) => (saved.length ? ` with ${saved.length} ${saved.length === 1 ? "image" : "images"}` : "");

  // At depth 0 (or with --run explicitly named by a session), `ask --user --run RUN` posts a
  // question or to-do directly to the user's decision inbox.
  if (!me || args.run) {
    if (!me && !args.user && !args.todo) {
      die("ask is for a delegated agent, whose AGENT_ORCH_RUN and AGENT_ORCH_TASK name its task; in your own session, ask the user directly (or post to the dashboard inbox with ask --user --run RUN)", 2);
    }
    if (!args.run) die('ask --user outside a delegated task requires --run RUN', 2);
    if (!question) die('missing the text: ask --user --run RUN "<question or step>" [--title TEXT] [--link URL] [--options "a|b|c"] [--recommend a] [--image FILE]... [--todo]', 2);
    const run = loadRun(args.run);
    guard(run, `post to the inbox of run ${run.id}`, { adopt: args.adopt });
    const validatedImages = loadImages();
    let savedImages = [];
    let entry;
    try {
      savedImages = saveInboxImages(run.dir, validatedImages);
      entry = appendQuestion(run.dir, {
        attempt: null,
        question,
        options,
        recommend,
        to: "user",
        answerFrom: "user",
        source: "session",
        ...(isTodo ? { kind: "todo" } : {}),
        ...(title ? { title } : {}),
        ...(link ? { link } : {}),
        ...(savedImages.length ? { images: savedImages } : {}),
      });
    } catch (error) {
      cleanupInboxImages(run.dir, savedImages);
      die(`could not post to the inbox (${error.message})`, 1);
    }
    const kindLabel = isTodo ? "to-do" : "question";
    const text = [
      `posted ${kindLabel} ${entry.id}${imageNote(savedImages)} for the user on run ${run.id}'s dashboard inbox`,
      `When the user answers it, \`node ${CLI_PATH} wait ${run.id}\` wakes (exit 6) with the answer and item id.`,
      isTodo
        ? `Mark done: \`node ${CLI_PATH} ask --run ${run.id} --done ${entry.id}\`; withdraw: \`node ${CLI_PATH} ask --run ${run.id} --withdraw ${entry.id}\`.`
        : `Withdraw: \`node ${CLI_PATH} ask --run ${run.id} --withdraw ${entry.id}\`.`,
    ].join("\n");
    emit(args, { run: run.id, task: null, ...entry }, text);
    return;
  }

  const run = runById(me.run) || die(`unknown run "${me.run}" (from AGENT_ORCH_RUN)`, 2);
  const task = loadTask(run, me.task) || die(`no task ${me.task} in run ${run.id} (from AGENT_ORCH_TASK)`, 2);
  if (!question) die('missing the question: ask "<question>" [--options "a|b|c"] [--recommend a] [--user] [--title TEXT] [--link URL] [--image FILE]... [--todo]', 2);
  const attempt = task.attempt || 1;
  const forUser = Boolean(args.user || isTodo);
  if (rawImages.length && !forUser) die("--image requires --user or --todo", 2);
  const validatedImages = forUser ? loadImages() : [];
  let savedImages = [];
  const parent = forUser ? null : parentOf(run, task);
  const session = !forUser && !parent ? mainSession(run) : null;
  let to = session ? ORCHESTRATOR : "user";
  let sent = null;
  let fallback = null;
  let entry = null;
  const dir = taskDir(run, task.id);
  // Only its addressee's side answers it: the user from the dashboard, or the session with `send`.
  const record = (addressee, extra) => {
    const answerFrom = addressee === "user" ? "user" : addressee === ORCHESTRATOR ? ORCHESTRATOR : null;
    const meta = {
      ...(isTodo ? { kind: "todo" } : {}),
      ...(title ? { title } : {}),
      ...(link ? { link } : {}),
      ...(savedImages.length ? { images: savedImages } : {}),
    };
    return appendQuestion(dir, { attempt, question, options, recommend, to: addressee, ...(answerFrom ? { answerFrom } : {}), ...meta, ...extra });
  };
  try {
    if (forUser && validatedImages.length) savedImages = saveInboxImages(run.dir, validatedImages);
    if (parent) {
      const parentRun = runById(parent.run);
      // A parent that will not read the question must not swallow it: the user gets it instead.
      const parentTask = parentRun ? loadTask(parentRun, parent.task) : null;
      const reach = parentTask ? messageReach(parentTask) : null;
      const unread = (how) => `it will not read messages (${how.replace(/; stop it and resume it .*$/, "")})`;
      if (!parentRun) fallback = `its run ${parent.run} is gone`;
      else if (reach && !reach.reaches) fallback = unread(reach.delivery);
      else {
        const target = `agent:${parent.run}/${parent.task}`;
        try {
          // The question is recorded once the parent can take it, before its notice is written.
          sent = deliverMessage(parentRun, parent.task, questionText(run, task, attempt, question, options, recommend, { title, link }), {
            from: `agent:${run.id}/${task.id}`, kind: "question", about: { run: run.id, task: task.id, attempt },
            prepare: ({ id, delivery, reaches }) => {
              if (!reaches) throw new SendError(unread(delivery), 409);
              entry = record(target, { message: id });
            },
          });
          to = target;
        } catch (error) {
          if (!(error instanceof SendError)) throw error;
          fallback = error.message;
        }
      }
    }
    entry ??= record(to, fallback ? { fallback } : {});
  } catch (error) {
    cleanupInboxImages(run.dir, savedImages);
    // A sandboxed agent may be unable to write the state folder.
    die(`could not post the question (${error.message}); finish what does not depend on it, then end with NEEDS DECISION:`, 1);
  }
  // An answer sent while the question was being written is recorded now; answerOf finds it anyway.
  try {
    recordAnswers(dir, { question: entry.id });
  } catch {}
  const where = sent
    ? `asked your parent, ${parent.run}/${parent.task}, in its inbox`
    : to === ORCHESTRATOR
      ? `asked your orchestrator, ${sessionLabel(session)}: its \`wait\` on run ${run.id} wakes with it, and the user gets it only if that session is gone`
      : isTodo
        ? `posted to-do ${entry.id}${imageNote(savedImages)} for the user on the dashboard inbox`
        : `asked the user on the dashboard${imageNote(savedImages)}${fallback ? ` (your parent ${parent.run}/${parent.task} cannot take it: ${fallback})` : ""}`;
  const text = isTodo
    ? [
      where,
      `Mark done: \`node ${CLI_PATH} ask --done ${entry.id}\`; withdraw: \`node ${CLI_PATH} ask --withdraw ${entry.id}\`.`,
    ].join("\n")
    : [
      `${where} (question ${entry.id})`,
      "Keep working on everything that does not depend on the answer. The answer arrives as a message in your inbox: Claude gets it after a tool call; otherwise read it with",
      `\`node ${CLI_PATH} inbox ${run.id} ${task.id} --ack\`. To wait for it, run \`node ${CLI_PATH} nap 5m\`, which exits 6 when a message arrives.`,
      "End with NEEDS DECISION: only when nothing else is left and no answer has come.",
    ].join("\n");
  emit(args, { run: run.id, task: task.id, ...entry, ...(sent ? { delivery: sent.delivery } : {}) }, text);
}
