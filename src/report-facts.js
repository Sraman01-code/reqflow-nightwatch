import { TESTS_ONLY } from "./config.js";
import { worstOf } from "./queue.js";

/** The events that end one step of an agent's work. */
const STEP_NAMES = ["branch", "install", "build", "test", "commit", "push", "open_pr", "gate"];
const FINISHED = new Set(["target.ready", "folder.scanned", "queue.built", ...STEP_NAMES.map((name) => `${name}.finished`)]);
const FAILED = new Set(STEP_NAMES.map((name) => `${name}.failed`));

/** How many steps of agents' work a log says were finished. A continued run does not do those again. */
export const finishedStepCount = (events) => events.filter(({ event }) => FINISHED.has(event)).length;
const STEP_EVENT = new RegExp(`^(${[...STEP_NAMES, "reporter"].join("|")})\\.(\\w+)$`);

const MAX_STORY = 8;
const MAX_WHY = 200; // characters of a reason in a sentence. The report has all of it further down

/** Whether the pull request of an update is open without any SonarQube check. */
export const isUnchecked = ({ status, prGate }) => status === "draft" || (status === "already-open" && prGate === TESTS_ONLY);

/** What became of an update, in words that only use its log entries. */
export function plainSentence(update) {
  const { name, current, target, status, reason = "no reason was logged", checks } = update;
  const what = `${name} ${current ?? ""} to ${target ?? "a newer version"}`.replace(/\s+/g, " ");
  const tested = checks?.test === "passed" ? "passed its tests" : "has no tests to run";
  const [firstLine] = reason.split("\n");
  const why = firstLine.length > MAX_WHY ? `${firstLine.slice(0, MAX_WHY)}...` : firstLine.replace(/\.$/, "");
  if (status === "ready") return `${what} ${tested}, passed the quality gate and is ready for review.`;
  if (status === "draft") return `${what} ${tested} and is a draft pull request. No SonarQube check ran.`;
  if (status === "logged") return `${what} ${tested} and passed the local gate. Demo: its pull request was only logged.`;
  if (status === "already-open") {
    return `${what} still waits for review since an earlier run.${isUnchecked(update) ? " No SonarQube check ran." : ""}`;
  }
  if (status === "fixed") return `${what} ${tested} and waits without a verdict.`;
  if (status === "held") return `${what} is on hold: ${why}.`;
  return `${what} was refused: ${why}.`;
}

/**
 * What happened in a run or a night, worked out from the events of its log and nothing else. The public log only has
 * counts of private targets: their events are `redacted`, and count for the totals but not as updates.
 */
export function readFacts(allEvents) {
  const events = allEvents.filter(({ redacted }) => !redacted);
  return { ...readTotals(allEvents), ...readDetails(events, readTargets(allEvents)), privateTargets: readPrivateTargets(allEvents) };
}

function readTargets(events) {
  const { runId, config = {}, night } = events.find(({ event }) => event === "run.started") ?? events.find((entry) => entry.runId) ?? {};
  return { runId, config, night, targets: config.targets ?? [config.target].filter(Boolean) };
}

/** The last counts of each private target. */
function readPrivateTargets(events) {
  const summaries = events.filter(({ event, redacted }) => event === "private.summary" && redacted);
  return [...new Map(summaries.map((summary) => [summary.repo, summary])).values()];
}

function readTotals(events) {
  const of = (name) => events.filter(({ event }) => event === name);
  const times = events.map(({ time }) => time).filter(Boolean);
  const crashes = events.flatMap(({ event }, i) => (event === "run.resumed" ? [crashBefore(events, i)] : []));
  const { runId, config, night, targets } = readTargets(events);
  return {
    runId,
    targets,
    /** The targets that no SonarQube check runs for. */
    uncheckedTargets: targets.filter((target) => (config.options?.[target]?.gate ?? config.gate) === TESTS_ONLY),
    startedAt: times[0],
    endedAt: times.at(-1),
    totalMs: Date.parse(times.at(-1)) - Date.parse(times[0]),
    stepsFinished: finishedStepCount(events),
    stepsFailed: events.filter(({ event }) => FAILED.has(event)).length,
    checkpoints: of("checkpoint").length,
    commands: of("command").length,
    night: night && {
      ...night,
      cycles: of("cycle.finished").length,
      heartbeats: of("heartbeat").length,
      longestGapMs: longestGap(events),
    },
    crashes,
    stoppedLeftovers: of("leftover.stopped").length,
    failure: of("run.failed").length > 0,
    writer: events.findLast(({ event }) => event === "reporter.finished" || event === "reporter.fallback"),
  };
}

function readDetails(events, { targets }) {
  const pullRequests = readPullRequests(events);
  const updates = readUpdates(events, { pullRequests, severalTargets: targets.length > 1 });
  const withStatus = (...statuses) => updates.filter(({ status }) => statuses.includes(status));
  const waiting = waitingSince(updates, pullRequests);
  const refused = withStatus("rejected", "failed");
  const ready = withStatus("ready").filter(isStillOpen);
  const drafts = withStatus("draft").filter(isStillOpen);
  const logged = withStatus("logged");
  const stillOpen = withStatus("already-open").filter(isStillOpen);

  return {
    updates,
    opened: updates.filter(({ openedPr }) => openedPr),
    ready,
    drafts,
    logged,
    waiting,
    changes: events.filter(({ event }) => event === "pr.changed"),
    refused,
    /** The updates the opening paragraph tells about, failures first. */
    story: [...refused, ...ready, ...drafts, ...logged, ...withStatus("fixed"), ...stillOpen, ...withStatus("held")].slice(0, MAX_STORY),
    skipped: withStatus("skipped", "deferred"),
    left: readLeft(events),
    human: humanTasks({ events, updates, waiting, pullRequests }),
  };
}

/** How many updates of each target its last cycle left for later because of a limit, as { repo, count, reason }. */
function readLeft(events) {
  const last = new Map();
  for (const { event, repo, id, left, leftBecause, reason } of events) {
    if (event === "queue.built") last.set(repo, { repo, inQueue: left ?? 0, ids: new Set(), reason: leftBecause });
    if (event === "item.left" && last.has(repo)) {
      last.get(repo).ids.add(id);
      last.get(repo).reason = reason;
    }
  }
  return [...last.values()].map(({ inQueue, ids, ...rest }) => ({ ...rest, count: inQueue + ids.size })).filter(({ count }) => count > 0);
}

/** Each open pull request as it was last seen, by URL. */
function readPullRequests(events) {
  const last = new Map();
  for (const { event, number, url, title, state, gate, risk, advisories, repo } of events) {
    if (event === "pr.checked") last.set(url, { number, url, title, state, gate, risk, advisories, repo });
  }
  return last;
}

const isStillOpen = ({ prState = "OPEN" }) => prState === "OPEN";

/** The last known state of every update, in the order they were first handled. */
function readUpdates(events, { pullRequests, severalTargets }) {
  // A package comes up once in a cycle, and one log line does not always tell its version yet.
  const handled = new Map();
  for (const { time, runId, event, repo, cycle, ...fields } of events) {
    if (!fields.id) continue;
    const key = JSON.stringify([repo, cycle, fields.id]);
    const change = (more) => handled.set(key, { ...handled.get(key), ...more });
    if (event.startsWith("item.") && event !== "item.repeat" && event !== "item.left") change({ ...fields, repo });
    if (event === "test.failed" || (event === "test.finished" && fields.checks?.test === "passed")) change({ tested: true });
    if (event === "open_pr.finished" && fields.pr?.url) change({ openedPr: fields.pr }); // not one the demo only logged
    if (event === "rejection.saved" && handled.has(key)) change({ remembered: true });
    if (event === "branch.started") change({}); // so that a later "rejection.saved" finds it
  }

  // A later cycle can try the same version again. Then its last outcome counts.
  const updates = new Map();
  for (const update of [...handled.values()].filter(({ status }) => status)) {
    const key = JSON.stringify([update.repo, update.id, update.target]);
    const seen = pullRequests.get((update.openedPr ?? update.pr)?.url);
    updates.set(key, { ...updates.get(key), ...update, ...(seen && { prState: seen.state, prGate: seen.gate }) });
  }

  const ids = new Set();
  return [...updates.values()].map(({ repo, ...update }) => {
    const id = severalTargets ? `${repo} ${update.id}` : update.id;
    const unique = ids.has(id) ? `${id}@${update.target}` : id;
    ids.add(unique);
    return { ...update, id: unique, ...(severalTargets && { repo }) };
  });
}

/** The pull requests from before this run that were still open when it last looked. */
function waitingSince(updates, pullRequests) {
  const openedNow = new Set(updates.map(({ openedPr }) => openedPr?.url));
  const waiting = new Map();
  for (const update of updates.filter(({ status }) => status === "already-open")) {
    const { pr, risk, security, advisories } = update;
    waiting.set(pr.url, { ...pr, risk, security, advisories, update });
  }
  for (const [url, pr] of pullRequests) {
    const known = waiting.get(url);
    const advisories = known?.advisories?.length > 0 ? known.advisories : (pr.advisories ?? []);
    const security = known?.security ?? worstOf(advisories);
    waiting.set(url, { ...pr, ...known, state: pr.state, gate: pr.gate, advisories, security });
  }
  return [...waiting.values()].filter(({ url, state = "OPEN" }) => state === "OPEN" && !openedNow.has(url));
}

/** The longest time without a log line, leaving out the time a killed run was down. */
function longestGap(events) {
  const stamped = events.filter(({ time }) => time);
  const gaps = stamped.slice(1).map(({ event, time }, i) => (event === "run.resumed" ? 0 : Date.parse(time) - Date.parse(stamped[i].time)));
  return gaps.reduce((longest, gap) => Math.max(longest, gap), 0);
}

/** The log cannot say when a killed run died, only what it wrote last. */
function crashBefore(events, resumedAt) {
  const { lastSeen, during } = lastSignOfLife(events.slice(0, resumedAt));
  const resumed = events[resumedAt].time;
  return { lastSeen, resumed, gapMs: Date.parse(resumed) - Date.parse(lastSeen), during };
}

export function lastSignOfLife(events) {
  const lastStep = events.findLast(({ event }) => STEP_EVENT.test(event));
  const [, step, state] = STEP_EVENT.exec(lastStep?.event) ?? [];
  return {
    lastSeen: events.findLast(({ time }) => time)?.time,
    during: state === "started" ? { step, id: lastStep.id, redacted: lastStep.redacted } : null,
  };
}

/** Everything a person has to look at, as { kind, ... }. One that came up in several cycles is there once, with `times`. */
function humanTasks({ events, updates, waiting, pullRequests }) {
  const tasks = waiting.map(({ url, update, title, security, repo, gate }) => {
    return { kind: "review", url, update, title, security, repo, unchecked: gate === TESTS_ONLY };
  });
  for (const update of updates) {
    const { status, security } = update;
    if ((status === "ready" || status === "draft") && isStillOpen(update)) {
      tasks.push({ kind: "review", update, url: update.pr.url, security, unchecked: isUnchecked(update) });
    }
    if (status === "held") tasks.push({ kind: "decide", update });
    if (status === "rejected" || status === "failed") tasks.push({ kind: "refused", update });
    if (status === "fixed") tasks.push({ kind: "unfinished", update, url: update.openedPr?.url });
  }
  for (const { url, title, state, gate } of pullRequests.values()) {
    if (state === "OPEN" && gate === "failure") tasks.push({ kind: "gate", url, title });
  }

  const problems = new Map();
  const add = (task) => {
    const key = JSON.stringify(task);
    problems.set(key, { ...task, times: (problems.get(key)?.times ?? 0) + 1 });
  };
  const check = (text, message) => add({ kind: "check", text, message });
  for (const { event, repo, error, ...entry } of events) {
    const where = repo ? ` of ${repo}` : "";
    if (event === "folder.scanned") {
      for (const problem of entry.unfixable) add({ kind: "unfixable", folder: entry.folder, repo, ...problem });
      for (const { command, message } of entry.errors) check(`${command} in ${entry.folder}${where}`, message);
    }
    if (event === "cleanup.failed") check(`clean-up of run ${entry.abandonedRun}`, error);
    if (event === "pull_requests.failed" || event === "closed_prs.failed") check(`reading the pull requests${where}`, error);
    if (event === "target.failed") check(`a whole cycle on ${repo}`, error);
    if (event === "run.failed") check("the run itself", error);
    if (event === "log.unreadable") check("reading one line of the run log", "it is damaged");
  }
  return [...tasks, ...problems.values()];
}
