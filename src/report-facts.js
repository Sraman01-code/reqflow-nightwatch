/** The events that end one step of an agent's work. */
const STEP_NAMES = ["branch", "install", "build", "test", "commit", "push", "open_pr", "gate"];
const FINISHED = new Set(["target.ready", "folder.scanned", "queue.built", ...STEP_NAMES.map((name) => `${name}.finished`)]);
const FAILED = new Set(STEP_NAMES.map((name) => `${name}.failed`));
const STEP_EVENT = new RegExp(`^(${[...STEP_NAMES, "reporter"].join("|")})\\.(\\w+)$`);

const MAX_STORY = 8;
const MAX_WHY = 200; // characters of a reason in a sentence. The report has all of it further down

/** What became of an update, in words that only use its log entries. */
export function plainSentence({ name, current, target, status, reason = "no reason was logged", checks }) {
  const what = `${name} ${current ?? ""} to ${target ?? "a newer version"}`.replace(/\s+/g, " ");
  const tested = checks?.test === "passed" ? "passed its tests" : "has no tests to run";
  const [firstLine] = reason.split("\n");
  const why = firstLine.length > MAX_WHY ? `${firstLine.slice(0, MAX_WHY)}...` : firstLine.replace(/\.$/, "");
  if (status === "ready") return `${what} ${tested}, passed the quality gate and is ready for review.`;
  if (status === "fixed") return `${what} ${tested} and waits without a verdict.`;
  if (status === "held") return `${what} is on hold: ${why}.`;
  return `${what} was refused: ${why}.`;
}

/** What happened in a run, worked out from the events of its log and nothing else. */
export function readFacts(events) {
  const of = (name) => events.filter(({ event }) => event === name);
  const times = events.map(({ time }) => time).filter(Boolean);
  const crashes = events.flatMap(({ event }, i) => (event === "run.resumed" ? [crashBefore(events, i)] : []));
  const updates = readUpdates(events);
  const withStatus = (...statuses) => updates.filter(({ status }) => statuses.includes(status));
  const { runId, config = {} } = events.find(({ event }) => event === "run.started") ?? events.find((entry) => entry.runId) ?? {};

  return {
    runId,
    target: config.target,
    startedAt: times[0],
    endedAt: times.at(-1),
    totalMs: Date.parse(times.at(-1)) - Date.parse(times[0]),
    stepsFinished: events.filter(({ event }) => FINISHED.has(event)).length,
    stepsFailed: events.filter(({ event }) => FAILED.has(event)).length,
    checkpoints: of("checkpoint").length,
    commands: of("command").length,
    crashes,
    stoppedLeftovers: of("leftover.stopped").length,
    updates,
    opened: updates.filter(({ openedPr }) => openedPr),
    ready: withStatus("ready"),
    refused: withStatus("rejected", "failed"),
    /** The updates the opening paragraph tells about, failures first. */
    story: [...withStatus("rejected", "failed"), ...withStatus("ready", "fixed"), ...withStatus("held")].slice(0, MAX_STORY),
    skipped: withStatus("skipped", "already-open", "deferred"),
    human: humanTasks(events, updates),
    failure: of("run.failed").at(-1)?.error,
    writer: events.findLast(({ event }) => event === "reporter.finished" || event === "reporter.fallback"),
  };
}

/** The last known state of every queue item, in the order they were handled. */
function readUpdates(events) {
  const updates = new Map();
  const change = (id, fields) => updates.set(id, { ...updates.get(id), ...fields });
  for (const { time, runId, event, ...fields } of events) {
    if (event.startsWith("item.")) change(fields.id, fields);
    if (event === "open_pr.finished") change(fields.id, { openedPr: fields.pr });
    if (event === "rejection.saved" && updates.has(fields.id)) change(fields.id, { remembered: true });
    if (event === "branch.started") change(fields.id, {}); // so that a later "rejection.saved" finds it
  }
  return [...updates.values()].filter(({ status }) => status);
}

/** The log cannot say when a killed run died, only what it wrote last. */
function crashBefore(events, resumedAt) {
  const before = events.slice(0, resumedAt);
  const last = before.findLast(({ time }) => time);
  const lastStep = before.findLast(({ event }) => STEP_EVENT.test(event));
  const [, step, state] = STEP_EVENT.exec(lastStep?.event) ?? [];
  return {
    lastSeen: last?.time,
    resumed: events[resumedAt].time,
    gapMs: Date.parse(events[resumedAt].time) - Date.parse(last?.time),
    during: state === "started" ? { step, id: lastStep.id } : null,
  };
}

/** Everything a person has to look at, as { kind, ... }. */
function humanTasks(events, updates) {
  const tasks = updates.flatMap((update) => {
    if (update.status === "ready" || update.status === "already-open") return [{ kind: "review", update, url: update.pr.url }];
    if (update.status === "held") return [{ kind: "decide", update }];
    if (update.status === "rejected" || update.status === "failed") return [{ kind: "refused", update }];
    if (update.status === "fixed") return [{ kind: "unfinished", update, url: update.openedPr?.url }];
    return [];
  });
  for (const entry of events) {
    if (entry.event === "folder.scanned") {
      tasks.push(...entry.unfixable.map((problem) => ({ kind: "unfixable", folder: entry.folder, ...problem })));
      tasks.push(...entry.errors.map(({ command, message }) => ({ kind: "check", text: `${command} in ${entry.folder}`, message })));
    }
    if (entry.event === "cleanup.failed") tasks.push({ kind: "check", text: `clean-up of run ${entry.abandonedRun}`, message: entry.error });
    if (entry.event === "closed_prs.failed") tasks.push({ kind: "check", text: "the search for closed pull requests", message: entry.error });
    if (entry.event === "run.failed") tasks.push({ kind: "check", text: "the run itself", message: entry.error });
    if (entry.event === "log.unreadable") tasks.push({ kind: "check", text: "reading one line of the run log", message: "it is damaged" });
  }
  return tasks;
}
