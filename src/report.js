import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TESTS_ONLY } from "./config.js";
import { lastSignOfLife, plainSentence, readFacts } from "./report-facts.js";
import { toHtml, toMarkdown } from "./report-render.js";
import { readRunLog } from "./run-log.js";

/** Writes reports/<run-id>.md and .html from the run's log alone, and returns their paths. */
export function writeReport({ log, reportsDir }) {
  const files = saveReport({ facts: readFacts(log.all()), runId: log.runId, reportsDir });
  log("report.written", files);
  return files;
}

/** The same for a run that was killed and never continued. Needs nothing but the log, and leaves it as it is. */
export function reportFromLog({ rootDir, runId }) {
  const runsDir = join(rootDir, "runs");
  const file = existsSync(runsDir) && readdirSync(runsDir).find((name) => name === `${runId}.jsonl`);
  if (!file) throw new Error("There is no log of that run in runs/");
  const events = readRunLog(join(runsDir, file));
  const isFinished = events.some(({ event }) => event === "run.finished" || event === "run.failed");
  const facts = { ...readFacts(events), cutOff: isFinished ? null : lastSignOfLife(events) };
  return saveReport({ facts, runId: file.slice(0, -".jsonl".length), reportsDir: join(rootDir, "reports") });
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
    { heading: "Pull requests opened" },
    ...openedBlocks(facts),
    { heading: "Still waiting from earlier runs" },
    ...waitingBlocks(facts),
    ...(facts.changes.length > 0 ? [{ heading: "Changes to open pull requests" }, { list: facts.changes.map(changeLine) }] : []),
    { heading: "Updates refused" },
    ...refusedBlocks(facts),
    { heading: "Skipped" },
    ...listOr(facts.skipped.map((update) => [label(update), `. ${update.reason}`]), "Nothing was skipped."),
    { heading: "Needs a human" },
    ...listOr(facts.human.map(humanLine), "Nothing."),
    { heading: "Time and steps" },
    timeTable(facts),
    { heading: "Crashes and resumes" },
    ...crashBlocks(facts),
    { note: writerNote(facts) },
  ];
}

const sentenceOf = ({ writer }, { id }) => writer?.sentences?.find((sentence) => sentence.id === id);

function summaryLine({ ready, drafts, waiting, refused, skipped, human, updates, crashes, failure, cutOff }) {
  const urgent = waiting.filter(({ security }) => security).length;
  const parts = [
    `${count(ready, "pull request")} ready for review`,
    ...(drafts.length > 0 ? [`${count(drafts, "draft")} without a SonarQube check`] : []),
    ...(waiting.length > 0 ? [`${waiting.length} still waiting from earlier runs (${urgent} with a security fix)`] : []),
    `${count(refused, "update")} refused`,
    `${skipped.length} skipped`,
    `${count(human, "thing")} for a human to look at`,
  ];
  const result = updates.length === 0 && human.length === 0 ? "No updates were due." : `${parts.join(", ")}.`;
  const crashed = crashes.length > 0 ? ` The run was cut off and resumed ${count(crashes, "time")}.` : "";
  const unfinished = cutOff ? "The log ends before the run was done. " : "";
  return `${unfinished}${failure ? "The run failed before it was done. " : ""}${result}${crashed}`;
}

const OPENED_RESULT = {
  ready: "Passed the quality gate, ready for review",
  rejected: "Closed again",
  failed: "Not finished, see Updates refused",
};

function openedBlocks({ opened }) {
  if (opened.length === 0) return [{ text: "None." }];
  const rows = opened.map((update) => [
    { link: update.openedPr.url, text: `#${update.openedPr.number}` },
    label(update),
    { risk: update.risk },
    openedResult(update),
    advisoryText(update),
  ]);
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
const label = ({ name, current, target, folder, repo }) => [
  { code: name },
  ` ${current ?? "unknown version"} to ${target ?? "the newest in range"} in ${place(folder)}${repo ? ` of ${repo}` : ""}`,
];
const count = ({ length }, noun) => `${length} ${noun}${length === 1 ? "" : "s"}`;
const clock = (time) => (time ? `${time.slice(0, 10)} ${time.slice(11, 19)} UTC` : "unknown");

export function duration(ms) {
  if (!Number.isFinite(ms)) return "unknown";
  const seconds = Math.round(ms / 1000);
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  if (hours > 0) return `${hours} h ${minutes} min`;
  return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}
