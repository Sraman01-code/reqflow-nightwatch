import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TESTS_ONLY } from "./config.js";
import { lastSignOfLife, plainSentence, readFacts } from "./report-facts.js";
import { toHtml, toMarkdown } from "./report-render.js";
import { fullLogPath, readPublicLog, readRunLog } from "./run-log.js";

/**
 * Writes reports/<run-id>.md and .html from the run's public log alone, and returns their paths. If there are private
 * targets, a full report goes next to the full log in runs/private/, as `full` in the result.
 */
export function writeReport({ log, reportsDir }) {
  logPrivateSummaries(log);
  const files = {
    ...saveReport({ facts: readFacts(log.public()), runId: log.runId, reportsDir }),
    ...saveFullReport({ events: log.all(), runId: log.runId, runsDir: dirname(log.path) }),
  };
  log("report.written", files);
  return files;
}

/** Logs what may be known about each private target so far: only counts. The public report has them from there. */
export function logPrivateSummaries(log) {
  for (const { alias, counts } of privateSummaries(log.all())) log.child({ private: alias })("private.summary", counts, counts);
}

function privateSummaries(events) {
  const aliases = [...new Set(events.map((entry) => entry.private).filter(Boolean))];
  return aliases.map((alias) => {
    const facts = readFacts(events.filter((entry) => entry.private === alias));
    const withStatus = (status) => facts.updates.filter((update) => update.status === status).length;
    const counts = {
      tested: facts.updates.filter(({ tested }) => tested).length,
      drafts: withStatus("draft"),
      ready: withStatus("ready"),
      refused: facts.refused.length,
      held: withStatus("held"),
      skipped: facts.skipped.length,
      waiting: facts.waiting.length,
      changes: facts.changes.length,
      left: facts.left.reduce((sum, { count: more }) => sum + more, 0),
      human: facts.human.length,
    };
    return { alias, counts };
  });
}

function saveFullReport({ events, runId, runsDir }) {
  if (!events.some((entry) => entry.private)) return {};
  return { full: saveReport({ facts: readFacts(events), runId, reportsDir: dirname(fullLogPath(runsDir, runId)) }) };
}

/** The same for a run that was killed and never continued. Needs nothing but the log, and leaves it as it is. */
export function reportFromLog({ rootDir, runId }) {
  const runsDir = join(rootDir, "runs");
  const file = existsSync(runsDir) && readdirSync(runsDir).find((name) => name === `${runId}.jsonl`);
  if (!file) throw new Error("There is no log of that run in runs/");
  const id = file.slice(0, -".jsonl".length);
  const fullPath = fullLogPath(runsDir, id);
  const full = existsSync(fullPath) ? readRunLog(fullPath) : [];
  // The last counts in the public log can be older than the kill.
  const summaries = privateSummaries(full).map(({ alias, counts }) => ({ event: "private.summary", repo: alias, redacted: true, ...counts }));
  const events = [...readPublicLog(join(runsDir, file)), ...summaries];
  const isFinished = events.some(({ event }) => event === "run.finished" || event === "run.failed");
  const facts = { ...readFacts(events), cutOff: isFinished ? null : lastSignOfLife(events) };
  return {
    ...saveReport({ facts, runId: id, reportsDir: join(rootDir, "reports") }),
    ...saveFullReport({ events: full, runId: id, runsDir }),
  };
}

function saveReport({ facts, runId, reportsDir }) {
  const blocks = reportBlocks(facts);
  const files = { markdown: join(reportsDir, `${runId}.md`), html: join(reportsDir, `${runId}.html`) };
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(files.markdown, toMarkdown(blocks));
  writeFileSync(files.html, toHtml(blocks));
  return files;
}

/** The whole report. The model's sentences are only in the opening paragraph; our own code writes all the rest. */
export function reportBlocks(facts) {
  const story = facts.story.map((update) => sentenceOf(facts, update)?.text ?? plainSentence(update));
  return [
    { title: `Nightwatch report, ${facts.startedAt?.slice(0, 10) ?? "unknown date"}` },
    { lead: summaryLine(facts) },
    ...(story.length > 0 ? [{ text: story.join(" ") }] : []),
    ...privateBlocks(facts),
    { heading: "Pull requests opened" },
    ...openedBlocks(facts),
    { heading: "Still waiting from earlier runs" },
    ...waitingBlocks(facts),
    ...(facts.changes.length > 0 ? [{ heading: "Changes to open pull requests" }, { list: facts.changes.map(changeLine) }] : []),
    { heading: "Updates refused" },
    ...refusedBlocks(facts),
    { heading: "Skipped" },
    ...listOr([...facts.skipped.map((update) => [label(update), `. ${update.reason}`]), ...facts.left.map(leftLine)], "Nothing was skipped."),
    { heading: "Needs a human" },
    ...listOr([...facts.human.map(humanLine), ...facts.privateTargets.filter(({ human }) => human > 0).map(privateHumanLine)], "Nothing."),
    { heading: "Time and steps" },
    timeTable(facts),
    { heading: "Crashes and resumes" },
    ...crashBlocks(facts),
    { note: writerNote(facts) },
  ];
}

const sentenceOf = ({ writer }, { id }) => writer?.sentences?.find((sentence) => sentence.id === id);

function summaryLine({ ready, drafts, logged, waiting, refused, skipped, left, human, updates, targets, privateTargets, crashes, failure, cutOff }) {
  const urgent = waiting.filter(({ security }) => security).length;
  const parts = [
    `${count(ready, "pull request")} ready for review`,
    ...(drafts.length > 0 ? [`${count(drafts, "draft")} without a SonarQube check`] : []),
    ...(logged.length > 0 ? [`${count(logged, "pull request")} logged but not opened (demo)`] : []),
    ...(waiting.length > 0 ? [`${waiting.length} still waiting from earlier runs (${urgent} with a security fix)`] : []),
    `${count(refused, "update")} refused`,
    `${skipped.length} skipped`,
    ...(left.length > 0 ? [`${left.reduce((sum, { count: more }) => sum + more, 0)} left for later`] : []),
    `${count(human, "thing")} for a human to look at`,
  ];
  const isQuiet = updates.length === 0 && human.length === 0 && left.length === 0;
  const nothing = privateTargets.length > 0 ? "No updates were due in the public targets." : "No updates were due.";
  const hasPublicTargets = targets.length === 0 || targets.length > privateTargets.length;
  const publicResult = hasPublicTargets ? [isQuiet ? nothing : `${parts.join(", ")}.`] : [];
  const result = [...publicResult, ...privateTargets.map((target) => `${capital(target.repo)}: ${privateCounts(target).slice(0, 2).join(", ")}.`)].join(" ");
  const crashed = crashes.length > 0 ? ` The run was cut off and resumed ${count(crashes, "time")}.` : "";
  const unfinished = cutOff ? "The log ends before the run was done. " : "";
  return `${unfinished}${failure ? "The run failed before it was done. " : ""}${result}${crashed}`;
}

function privateBlocks({ privateTargets }) {
  if (privateTargets.length === 0) return [];
  return [
    { heading: "Private targets" },
    { text: "Only counts are given here. The details are in runs/private/, which is never committed." },
    { list: privateTargets.map((target) => [{ strong: `${capital(target.repo)}:` }, ` ${privateCounts(target).join(", ")}`]) },
  ];
}

/** The first two are always there, the rest only when there is something to tell. */
function privateCounts({ tested, drafts, ready, refused, held, skipped, waiting, changes, left, human }) {
  const rest = [
    [ready, "ready for review"],
    [refused, "refused"],
    [held, "on hold for a human to decide"],
    [skipped, "skipped"],
    [waiting, "still waiting for review from earlier runs"],
    [changes, "changed on GitHub"],
    [left, "left for later"],
    [human, "to look at in all"],
  ];
  return [
    `${number(tested, "update")} tested`,
    `${number(drafts, "draft PR")} opened`,
    ...rest.filter(([amount]) => amount > 0).map(([amount, what]) => `${amount} ${what}`),
  ];
}

const privateHumanLine = ({ repo, human }) => [{ strong: `${capital(repo)}:` }, ` ${number(human, "thing")} to look at, listed in runs/private/`];

const leftLine = ({ count: amount, repo, reason }) => `${number(amount, "more update")}${repo ? ` of ${repo}` : ""} left for later. ${reason}`;

const OPENED_RESULT = {
  ready: "Passed the quality gate, ready for review",
  rejected: "Closed again",
  failed: "Not finished, see Updates refused",
};

function openedBlocks({ opened, logged }) {
  if (opened.length === 0 && logged.length === 0) return [{ text: "None." }];
  const rows = opened.map((update) => [
    { link: update.openedPr.url, text: `#${update.openedPr.number}` },
    label(update),
    { risk: update.risk },
    openedResult(update),
    advisoryText(update),
  ]);
  const demoRows = logged.map((update) => ["not opened", label(update), { risk: update.risk }, "Passed the local gate. Demo: only logged", advisoryText(update)]);
  rows.push(...demoRows);
  return [{ table: { head: ["PR", "Update", "Risk", "Result", "Security advisories"], rows } }];
}

const ENDED = { MERGED: "merged since", CLOSED: "closed since without merging" };
const GATE = { success: "Passed", failure: "Failed", [TESTS_ONLY]: "No SonarQube check ran" };

function openedResult({ status, prState, checks }) {
  const ended = ENDED[prState];
  if (status === "draft") {
    const tests = checks?.test === "passed" ? "Tests passed" : "No tests to run";
    return `${tests}, no SonarQube check ran. ${ended ? `It was ${ended}` : "Stays a draft"}`;
  }
  if (ended) return `Passed the quality gate, ${ended}`;
  return OPENED_RESULT[status] ?? "Still a draft: the run ended before the verdict";
}

function waitingBlocks({ waiting }) {
  if (waiting.length === 0) return [{ text: "None." }];
  const rows = waiting.map((pr) => [
    { link: pr.url, text: `#${pr.number}` },
    pr.update ? label(pr.update) : pr.title,
    pr.risk ? { risk: pr.risk } : "unknown",
    GATE[pr.gate] ?? "No result",
    advisoryText(pr),
  ]);
  return [{ table: { head: ["PR", "Update", "Risk", "Quality gate", "Security advisories"], rows } }];
}

function changeLine({ time, number, url, title, change, from, to }) {
  const what = {
    merged: " was merged",
    closed: " was closed without merging",
    gate: `: the quality gate went from ${GATE[from]?.toLowerCase() ?? from} to ${GATE[to]?.toLowerCase() ?? to}`,
  };
  return [`Seen ${clock(time)}: `, { link: url, text: `#${number}` }, ` (${title})${what[change]}`];
}

function advisoryText({ advisories = [] }) {
  if (advisories.length === 0) return "None";
  return advisories.flatMap(({ severity, title, url }, i) => [i > 0 ? "; " : "", `${severity}: `, { link: url, text: title ?? url ?? "no title" }]);
}

function refusedBlocks({ refused }) {
  if (refused.length === 0) return [{ text: "None." }];
  return refused.flatMap((update) => {
    const pr = update.openedPr ? [" Pull request: ", { link: update.openedPr.url, text: `#${update.openedPr.number}` }, "."] : [];
    return [
      { subheading: label(update) },
      { text: ["Risk: ", { risk: update.risk }, ". ", update.security ? `Security fix (${update.security}). ` : "", "Exact reason from the log:", ...pr] },
      { output: update.reason ?? "No reason was logged." },
    ];
  });
}

function humanLine(task) {
  const { kind, update, url } = task;
  switch (kind) {
    case "review": {
      const fixes = task.security ? `. It fixes a ${task.security} vulnerability` : "";
      const unchecked = task.unchecked ? ". No SonarQube check ran on it" : "";
      return [{ strong: "Review:" }, " ", { link: url, text: "pull request" }, " for ", update ? label(update) : task.title, fixes, unchecked];
    }
    case "gate":
      return [{ strong: "Quality gate fails now:" }, " ", { link: url, text: task.title }];
    case "decide":
      return [{ strong: "Decide:" }, " ", label(update), `. ${update.reason}`];
    case "refused":
      return [{ strong: "Refused:" }, " ", label(update), update.remembered ? ". Later runs skip this version" : ". The next run tries it again"];
    case "unfinished":
      return url
        ? [{ strong: "Unfinished:" }, " ", { link: url, text: "draft pull request" }, " for ", label(update)]
        : [{ strong: "Passed, not pushed:" }, " ", label(update), " is on the local branch ", { code: update.branch }];
    case "unfixable":
      return [{ strong: "No fix available:" }, " ", { code: task.name }, ` in ${place(task.folder)}${task.repo ? ` of ${task.repo}` : ""} (${task.severity})`];
    default:
      return [{ strong: "Went wrong:" }, " ", `${task.text}: ${task.message}${task.times > 1 ? ` (${task.times} times)` : ""}`];
  }
}

function timeTable(facts) {
  const { night, cutOff, targets } = facts;
  const nightRows = night && [
    ["Planned night", `${night.start} to ${night.end} ${night.timeZone} (${clock(night.startsAt)} to ${clock(night.endsAt)})`],
    ["Cycles finished", `${night.cycles}, one every ${night.cycleMinutes} min`],
    ["Heartbeats", String(night.heartbeats)],
    ["Longest silence in the log", `${duration(night.longestGapMs)}, not counting crashes`],
  ];
  const rows = [
    ["Started", clock(facts.startedAt)],
    [cutOff ? "Last log line" : "Report written", clock(facts.endedAt)],
    ["Total time", duration(facts.totalMs)],
    ...(nightRows ?? []),
    ["Agent steps", `${facts.stepsFinished} finished, ${facts.stepsFailed} failed`],
    ["Omega checkpoints saved", String(facts.checkpoints)],
    ["Commands run", String(facts.commands)],
    [targets.length > 1 ? "Targets" : "Target", targets.join(", ") || "unknown"],
    ...(facts.uncheckedTargets.length > 0 ? [["No SonarQube check for", facts.uncheckedTargets.join(", ")]] : []),
    ["Run", { code: facts.runId ?? "unknown" }],
  ];
  return { table: { head: ["What", "Value"], rows } };
}

function crashBlocks({ crashes, stoppedLeftovers, cutOff }) {
  if (crashes.length === 0 && !cutOff) return [{ text: "None. The run was never interrupted." }];
  const items = crashes.map(({ lastSeen, resumed, gapMs, during }) => [
    crashPlace(during),
    `Last sign of life ${clock(lastSeen)}, resumed ${clock(resumed)}, ${duration(gapMs)} later.`,
  ]);
  if (cutOff) {
    items.push([crashPlace(cutOff.during), `Last sign of life ${clock(cutOff.lastSeen)}. It was not continued before this report, or is still running.`]);
  }
  const leftovers = `Commands a cut-off run had left running, stopped on resume: ${stoppedLeftovers}.`;
  return [{ list: stoppedLeftovers > 0 ? [...items, leftovers] : items }];
}

function crashPlace(during) {
  if (!during) return "Cut off while no update was being worked on. ";
  if (during.redacted) return `Cut off during the ${during.step} step of an update of a private target. `;
  return during.id ? `Cut off during the ${during.step} step of ${during.id}. ` : "Cut off while Reporter was writing. ";
}

function writerNote(facts) {
  const { writer, story } = facts;
  const source = "Every fact and number comes from the run log.";
  if (writer?.event === "reporter.finished") {
    const written = story.filter((update) => sentenceOf(facts, update)).length;
    return `${source} The model ${writer.model} worded ${written} of the ${count(story, "sentence")} under the summary.`;
  }
  return `${source} Plain report without a model${writer ? `: ${writer.reason}` : ""}.`;
}

const listOr = (items, empty) => [items.length > 0 ? { list: items } : { text: empty }];
const place = (folder) => (folder === "." ? "the repo root" : folder);
const label = ({ name, current, target, folder, repo, dev }) => [
  { code: name },
  `${dev ? " (dev)" : ""} ${current ?? "unknown version"} to ${target ?? "the newest in range"} in ${place(folder)}${repo ? ` of ${repo}` : ""}`,
];
const number = (amount, noun) => `${amount} ${noun}${amount === 1 ? "" : "s"}`;
const count = ({ length }, noun) => number(length, noun);
const capital = (text) => text[0].toUpperCase() + text.slice(1);
const clock = (time) => (time ? `${time.slice(0, 10)} ${time.slice(11, 19)} UTC` : "unknown");

export function duration(ms) {
  if (!Number.isFinite(ms)) return "unknown";
  const seconds = Math.round(ms / 1000);
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  if (hours > 0) return `${hours} h ${minutes} min`;
  return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}
