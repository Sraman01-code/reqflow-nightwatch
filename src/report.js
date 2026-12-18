import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { plainSentence, readFacts } from "./report-facts.js";
import { toHtml, toMarkdown } from "./report-render.js";

/** Writes reports/<run-id>.md and .html from the run's log alone, and returns their paths. */
export function writeReport({ log, reportsDir }) {
  const blocks = reportBlocks(readFacts(log.all()));
  const files = { markdown: join(reportsDir, `${log.runId}.md`), html: join(reportsDir, `${log.runId}.html`) };
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(files.markdown, toMarkdown(blocks));
  writeFileSync(files.html, toHtml(blocks));
  log("report.written", files);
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

function summaryLine({ ready, refused, skipped, human, updates, crashes, failure }) {
  const parts = [
    `${count(ready, "pull request")} ready for review`,
    `${count(refused, "update")} refused`,
    `${skipped.length} skipped`,
    `${count(human, "thing")} for a human to look at`,
  ];
  const result = updates.length === 0 && human.length === 0 ? "No updates were due." : `${parts.join(", ")}.`;
  const crashed = crashes.length > 0 ? ` The run was cut off and resumed ${count(crashes, "time")}.` : "";
  return `${failure ? "The run failed before it was done. " : ""}${result}${crashed}`;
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
    OPENED_RESULT[update.status] ?? "Still a draft: the run ended before the verdict",
    advisoryText(update),
  ]);
  return [{ table: { head: ["PR", "Update", "Risk", "Result", "Security advisories"], rows } }];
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
    case "review":
      return [{ strong: "Review:" }, " ", { link: url, text: "pull request" }, " for ", label(update)];
    case "decide":
      return [{ strong: "Decide:" }, " ", label(update), `. ${update.reason}`];
    case "refused":
      return [{ strong: "Refused:" }, " ", label(update), update.remembered ? ". Later runs skip this version" : ". The next run tries it again"];
    case "unfinished":
      return url
        ? [{ strong: "Unfinished:" }, " ", { link: url, text: "draft pull request" }, " for ", label(update)]
        : [{ strong: "Passed, not pushed:" }, " ", label(update), " is on the local branch ", { code: update.branch }];
    case "unfixable":
      return [{ strong: "No fix available:" }, " ", { code: task.name }, ` in ${place(task.folder)} (${task.severity})`];
    default:
      return [{ strong: "Went wrong:" }, " ", `${task.text}: ${task.message}`];
  }
}

function timeTable(facts) {
  const rows = [
    ["Started", clock(facts.startedAt)],
    ["Report written", clock(facts.endedAt)],
    ["Total time", duration(facts.totalMs)],
    ["Agent steps", `${facts.stepsFinished} finished, ${facts.stepsFailed} failed`],
    ["Omega checkpoints saved", String(facts.checkpoints)],
    ["Commands run", String(facts.commands)],
    ["Target", facts.target ?? "unknown"],
    ["Run", { code: facts.runId ?? "unknown" }],
  ];
  return { table: { head: ["What", "Value"], rows } };
}

function crashBlocks({ crashes, stoppedLeftovers }) {
  if (crashes.length === 0) return [{ text: "None. The run was never interrupted." }];
  const items = crashes.map(({ lastSeen, resumed, gapMs, during }) => [
    crashPlace(during),
    `Last sign of life ${clock(lastSeen)}, resumed ${clock(resumed)}, ${duration(gapMs)} later.`,
  ]);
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
const label = ({ name, current, target, folder }) => [
  { code: name },
  ` ${current ?? "unknown version"} to ${target ?? "the newest in range"} in ${place(folder)}`,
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
