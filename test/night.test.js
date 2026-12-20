import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { nightWindow, withNightTimes } from "../src/night.js";
import { advisoriesIn } from "../src/pull-requests.js";
import { reportFromLog } from "../src/report.js";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const MINUTE = 60_000;
const count = (list, value) => list.filter((entry) => entry === value).length;
const named = (events, name) => events.filter(({ event }) => event === name);
const current = newer("1.0.0"); // up to date, for now
const GATE = { "nightwatch/b-1.0.1": ["success", "success", "failure"] };
const VULNERABLE = {
  backend: {
    vulnerabilities: {
      a: { name: "a", severity: "critical", via: [{ severity: "critical", title: "Bad a", url: "https://github.com/advisories/GHSA-1" }], fixAvailable: true },
    },
  },
};

/** The minutes between each log line and the next, without the time a killed night was down. */
const gaps = (events) =>
  events.slice(1).map(({ event, time }, i) => (event === "run.resumed" ? 0 : (Date.parse(time) - Date.parse(events[i].time)) / MINUTE));

test("a full 8-hour night over two targets, killed in the middle of an update", (t) => {
  const npm = (b, more) => ({ outdated: { backend: { a: newer("1.0.1"), b } }, ...more });
  const box = sandbox(t, npm(current), { folders: ["backend"], gh: { gate: GATE } });
  const other = box.path("other");
  box.git(box.target, "clone", "--quiet", box.target, other);
  const targets = ["https://github.com/test/target", other];
  const began = Date.now();

  const events = [
    { at: "2026-12-19T01:10:00Z", pr: { number: 1, state: "MERGED" } },
    { at: "2026-12-19T03:10:00Z", npm: npm(newer("1.0.1"), { killRun: ["test b"] }) }, // b 1.0.1 is published
  ];
  assert.equal(box.night({ start: "2026-12-18T22:50:00Z", events }, { targets }).signal, "SIGKILL");
  const killedAt = box.events().at(-1).time;
  assert.match(killedAt, /^2026-12-19T03:3/, "in the first cycle after the new version came out");

  const start = new Date(Date.parse(killedAt) + 25 * MINUTE).toISOString();
  const result = resultOf(box.night({ start }, { targets }));
  t.diagnostic(`the night took ${((Date.now() - began) / 1000).toFixed(1)} s`);

  // The same night: one log, one report.
  assert.deepEqual(box.runs(), [`${result.runId}.jsonl`]);
  assert.deepEqual(box.reports(), [`${result.runId}.html`, `${result.runId}.md`]);
  const log = box.events();
  assert.equal(named(log, "run.started").length, 1);
  assert.equal(named(log, "run.resumed").length, 1);

  // Nothing finished is done again, and the update goes on at its test step.
  const calls = box.npmCalls();
  const counted = ["install a", "test a", "install b", "test b"].map((call) => count(calls, call));
  assert.deepEqual(counted, [2, 2, 2, 3], "once for each target, and the test that was cut off again");
  assert.equal(count(box.ghCalls(), "pr create"), 2);
  assert.deepEqual(box.github().prs.map(({ headRefName }) => headRefName), ["nightwatch/a-1.0.1", "nightwatch/b-1.0.1"]);

  // Alive all night, and cycling on time.
  assert.equal(log[0].time, "2026-12-18T22:50:00.000Z");
  assert.ok(log.at(-1).time >= "2026-12-19T07:00" && log.at(-1).time < "2026-12-19T07:20");
  assert.ok(Math.max(...gaps(log)) <= 5, `the longest silence was ${Math.max(...gaps(log))} min`);
  const cycles = named(log, "cycle.started");
  assert.equal(cycles[0].time, "2026-12-18T23:00:00.000Z");
  assert.equal(cycles.at(-1).cycle, cycles.length, "numbered without a gap");
  assert.ok(cycles.length >= 14 && cycles.length <= 16, `${cycles.length} cycles`);
  assert.deepEqual(named(log, "cycle.resumed").map(({ cycle }) => cycle), [10]);
  assert.equal(named(log, "cycle.finished").length, cycles.length);
  const beats = named(log, "heartbeat").map(({ doing }) => doing);
  assert.equal(beats[0], "waiting for the night to start at 2026-12-18T23:00:00.000Z");
  assert.ok(beats.some((doing) => doing.startsWith("waiting for the next cycle at")));
  assert.ok(beats.some((doing) => /^cycle \d+, target [12] of 2: /.test(doing)), "also while working");

  const { markdown } = box.report();
  for (const text of [
    "The run was cut off and resumed 1 time.",
    "| Planned night | 23:00 to 07:00 UTC (2026-12-18 23:00:00 UTC to 2026-12-19 07:00:00 UTC) |",
    `| Cycles finished | ${cycles.length}, one every 30 min |`,
    "Cut off during the test step of backend:b.",
    "`a` 1.0.0 to 1.0.1 in backend of test/target | green | Passed the quality gate, merged since |",
    "[\\#1](https://github.com/test/target/pull/1) (Update a from 1.0.0 to 1.0.1 in backend) was merged",
    "(Update b from 1.0.0 to 1.0.1 in backend): the quality gate went from passed to failed",
    "**Quality gate fails now:** [Update b from 1.0.0 to 1.0.1 in backend]",
    "**Passed, not pushed:** `a` 1.0.0 to 1.0.1 in backend of ",
  ]) {
    assert.ok(markdown.includes(text), `${text} is in:\n${markdown}`);
  }
  assert.equal(count(markdown.split("\n").map((line) => line.startsWith("- **Passed, not pushed:**")), true), 2, "each update is there once");
});

test("a night started again after its end goes straight to the report, and the next command is the next night", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1") } }, killRun: ["test a"] };
  const box = sandbox(t, npm, { folders: ["backend"] });
  assert.equal(box.night({ start: "2026-12-18T23:30:00Z" }).signal, "SIGKILL", "joins a night that has begun");
  const calls = box.npmCalls();

  const { runId, report } = resultOf(box.night({ start: "2026-12-19T09:00:00Z" }));
  assert.deepEqual(box.npmCalls(), calls, "no more work");
  assert.equal(basename(report.markdown), `${runId}.md`);
  assert.match(box.report().markdown, /resumed 2026-12-19 09:00:00 UTC, 9 h \d+ min later/);

  const next = resultOf(box.night({ start: "2026-12-19T22:00:00Z", events: [] }, { night: { start: "23:00", end: "23:10", cycleMinutes: 30 } }));
  assert.notEqual(next.runId, runId);
  assert.equal(next.cycles, 1);
});

test("a target that cannot be reached does not stop the others, and is tried again", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } }, { folders: ["backend"] });
  const targets = [box.path("missing"), box.target];
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { targets, night: { start: "23:00", end: "00:30", cycleMinutes: 30 } }));
  const log = box.events();
  assert.equal(named(log, "target.failed").length, 3);
  assert.equal(count(box.npmCalls(), "test a"), 1);
  const { markdown } = box.report();
  assert.match(markdown, /a whole cycle on .*missing: .*Target repo not found: .*missing \(3 times\)/);
});

test("an update that fails for a passing reason gets a second try, not one every cycle", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } }, fail: ["install a"] }, { folders: ["backend"] });
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { night: { start: "23:00", end: "01:00", cycleMinutes: 30 } }));
  assert.equal(count(box.npmCalls(), "install a"), 2);
  assert.match(box.report().markdown, /\*\*0 pull requests ready for review, 1 update refused/);
});

test("a night that was killed and never continued gets its report from the log alone", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1") } }, killRun: ["build b"] };
  const box = sandbox(t, npm, { folders: ["backend"], gh: {} });
  assert.equal(box.night({ start: "2026-12-18T23:00:00Z" }).signal, "SIGKILL");
  const runId = box.runs()[0].replace(".jsonl", "");
  const before = readFileSync(box.path("runs", `${runId}.jsonl`), "utf8");

  assert.deepEqual(reportFromLog({ rootDir: box.path(), runId }), {
    markdown: box.path("reports", `${runId}.md`),
    html: box.path("reports", `${runId}.html`),
  });
  const { markdown } = box.report();
  assert.match(markdown, /\*\*The log ends before the run was done\. 1 pull request ready for review/);
  assert.match(markdown, /Cut off during the build step of backend:b\. Last sign of life .* It was not continued before this report/);
  assert.equal(readFileSync(box.path("runs", `${runId}.jsonl`), "utf8"), before, "the log stays as it is");
  for (const unknown of ["nope", "../runs/x", ""]) {
    assert.throws(() => reportFromLog({ rootDir: box.path(), runId: unknown }), /There is no log of that run/);
  }
});

test("a pull request still waiting from an earlier run is in the report with its advisories, and not tested again", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1") } }, audit: VULNERABLE };
  const box = sandbox(t, npm, { folders: ["backend"], gh: {} });
  resultOf(box.run());
  const row = "| [\\#1](https://github.com/test/target/pull/1) | `a` 1.0.0 to 1.0.1 in backend | green | Passed | critical: [Bad a](https://github.com/advisories/GHSA-1) |";

  resultOf(box.run());
  const { markdown } = box.report();
  assert.ok(markdown.includes(row), markdown);
  assert.match(markdown, /0 pull requests ready for review, 1 still waiting from earlier runs \(1 with a security fix\)/);
  assert.match(markdown, /\*\*Review:\*\* .* in backend\. It fixes a critical vulnerability/);
  assert.equal(count(box.npmCalls(), "test a"), 1);

  // Also when a newer version has taken its place in the queue: then the advisories come from the pull request.
  box.behave({ outdated: { backend: { a: newer("1.0.2") } } });
  resultOf(box.run());
  const newest = box.report().markdown;
  assert.ok(newest.includes(row.replace("`a` 1.0.0 to 1.0.1 in backend", "Update a from 1.0.0 to 1.0.1 in backend")), newest);
});

test("the log goes on in a new line after a power cut left half of one", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } }, killRun: ["test a"] }, { folders: ["backend"] });
  assert.equal(box.night({ start: "2026-12-18T23:00:00Z" }).signal, "SIGKILL");
  const path = box.path("runs", box.runs()[0]);
  writeFileSync(path, `${readFileSync(path, "utf8")}{"time":"2026-12-18T23`);
  resultOf(box.night({ start: "2026-12-19T08:00:00Z" }));
  const lines = readFileSync(path, "utf8").trim().split("\n");
  assert.equal(lines.filter((line) => line.includes('"event":"run.resumed"') && JSON.parse(line)).length, 1);
  assert.match(box.report().markdown, /one line of the run log: it is damaged/);
});

test("a night that cannot save its state stops with an error, and can be continued", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } }, { folders: ["backend"] });
  const night = { start: "23:00", end: "00:00", cycleMinutes: 30 };
  const runId = "2026-12-18T22-59-00-000Z";
  const blocker = box.path(".omega", "nights", runId, "night.json.tmp");
  const failing = box.night({ start: "2026-12-18T22:59:00Z", events: [{ at: "2026-12-18T22:59:30Z", block: blocker }] }, { night });
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /EISDIR/);
  assert.deepEqual(box.reports(), []);

  rmSync(blocker, { recursive: true });
  assert.equal(resultOf(box.night({ start: "2026-12-18T23:10:00Z" }, { night })).runId, runId);
  assert.equal(count(box.npmCalls(), "test a"), 1);
});

test("each target of a night has its own gate mode", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } }, { folders: ["backend"], gh: {} });
  const github = "https://github.com/test/target";
  const targets = [github, box.target];
  const night = { start: "23:00", end: "00:30", cycleMinutes: 30 };
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { targets, night, options: { [github]: { gate: "tests-only" } } }));
  assert.deepEqual(box.github().prs.map(({ state, isDraft }) => [state, isDraft]), [["OPEN", true]]);
  const checks = named(box.events(), "pr.checked");
  assert.ok(checks.length >= 2 && checks.every(({ gate }) => gate === "tests-only"), "later cycles look at it again");
  assert.equal(count(box.ghCalls(), "api"), 0);
  assert.deepEqual(named(box.events(), "pr.changed"), []);
  const { markdown } = box.report();
  assert.ok(markdown.includes("1 draft without a SonarQube check"), markdown);
  assert.ok(markdown.includes(`| No SonarQube check for | ${github} |`), markdown);
});

const SHORT = { start: "23:00", end: "00:30", cycleMinutes: 30 };
const packages = (...names) => Object.fromEntries(names.map((name) => [name, newer("1.0.1")]));
const perCycle = (events, name) => named(events, "cycle.started").map(({ cycle }) => named(events, name).filter((entry) => entry.cycle === cycle).length);

test("a long queue is spread over the cycles", (t) => {
  const box = sandbox(t, { outdated: { backend: packages("a", "b", "c", "d", "e", "f", "g") } }, { folders: ["backend"] });
  const options = { [box.target]: { maxItemsPerCycle: 3 } };
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { night: SHORT, options }));
  const log = box.events();
  assert.deepEqual(perCycle(log, "item.fixed").slice(0, 3), [3, 3, 1]);
  assert.deepEqual(named(log, "queue.built").map(({ left }) => left).slice(0, 3), [4, 1, 0]);
  assert.equal(box.npmCalls().filter((call) => call.startsWith("test ")).length, 7, "each one once");
  assert.ok(!box.report().markdown.includes("left for later"));
});

test("a target at its own pull request limit is left alone, and the others go on", (t) => {
  const npm = { outdated: { backend: packages("a", "b", "c", "d"), other: packages("x", "y", "z") } };
  const box = sandbox(t, npm, { folders: ["backend"], gh: {} });
  const github = "https://github.com/test/target";
  const targets = [github, box.makeRepo("second", ["other"])];
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { targets, night: SHORT, options: { [github]: { targetPullRequestLimit: 2 } } }));
  assert.equal(box.github().prs.length, 2);
  const tested = box.npmCalls().filter((call) => call.startsWith("test "));
  assert.deepEqual(tested, ["test a", "test b", "test x", "test y", "test z"]);
  const { markdown } = box.report();
  assert.match(markdown, /2 more updates of test\/target left for later\. The limit of 2 pull requests per night for this target is reached/);
});

test("a fix that npm cannot find does not take a place in every cycle", (t) => {
  const deep = { name: "deep", severity: "high", via: [{ title: "bad" }], fixAvailable: true };
  const npm = { audit: { backend: { vulnerabilities: { deep } } }, fail: ["resolve deep"] };
  const box = sandbox(t, npm, { folders: ["backend"] });
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { night: { ...SHORT, end: "02:00" } }));
  assert.ok(named(box.events(), "cycle.started").length >= 4);
  assert.equal(count(box.npmCalls(), "resolve deep"), 2);
});

test("cycles never overlap: after a long one the next starts at once", (t) => {
  const box = sandbox(t, { outdated: { backend: packages("a", "b") } }, { folders: ["backend"] });
  resultOf(box.night({ start: "2026-12-18T23:00:00Z" }, { night: { start: "23:00", end: "23:40", cycleMinutes: 2 } }));
  const cycles = box.events().filter(({ event }) => event.startsWith("cycle."));
  assert.ok(cycles.length >= 6);
  cycles.forEach(({ event, cycle }, i) => {
    assert.deepEqual([event, cycle], [i % 2 === 0 ? "cycle.started" : "cycle.finished", Math.floor(i / 2) + 1]);
  });
  const minutes = (from, to) => (Date.parse(to.time) - Date.parse(from.time)) / MINUTE;
  assert.ok(minutes(cycles[0], cycles[1]) > 2, "the first one took longer than cycleMinutes");
  assert.ok(minutes(cycles[1], cycles[2]) <= 1);
});

test("a test night can start now and last an hour, also when it is killed in between", (t) => {
  const box = sandbox(t, { outdated: { backend: packages("a") } }, { folders: ["backend"] });
  const night = { start: "now", end: "+60m", cycleMinutes: 30 };
  const events = [{ at: "2026-12-18T14:45:00Z", kill: true }];
  assert.equal(box.night({ start: "2026-12-18T14:05:00Z", events }, { night }).signal, "SIGKILL");
  const { cycles } = resultOf(box.night({ start: "2026-12-18T14:50:00Z" }, { night }));
  const log = box.events();
  assert.equal(box.runs().length, 1);
  assert.equal(named(log, "cycle.started")[0].time, "2026-12-18T14:05:00.000Z");
  assert.ok(cycles >= 2 && cycles <= 3, `${cycles} cycles`);
  assert.ok(log.at(-1).time >= "2026-12-18T15:05" && log.at(-1).time < "2026-12-18T15:20", log.at(-1).time);
  assert.match(box.report().markdown, /now to \+60m UTC \(2026-12-18 14:05:00 UTC to 2026-12-18 15:05:00 UTC\)/);
});

test("--start and --end are checked, and replace only what is given", () => {
  const config = { night: { start: "23:00", end: "07:00", cycleMinutes: 30 } };
  const night = (times) => withNightTimes(config, times).night;
  assert.deepEqual(night({}), config.night);
  assert.deepEqual(night({ start: "now", end: "+60m" }), { start: "now", end: "+60m", cycleMinutes: 30 });
  assert.equal(night({ end: "+8h" }).start, "23:00");
  for (const start of ["later", "+5m", "24:00", ""]) assert.throws(() => night({ start }), /--start must be "now" or a time/);
  for (const end of ["now", "60m", "+0m", "+25h", "+60", "+1.5h"]) assert.throws(() => night({ end }), /--end must be a time/);
  assert.throws(() => night({ end: "23:00" }), /must differ/);
});

test("a night needs dryRun to be off", (t) => {
  const box = sandbox(t, {}, { changes: { dryRun: true } });
  const { status, stderr } = box.night({ start: "2026-12-18T23:00:00Z" });
  assert.equal(status, 1);
  assert.match(stderr, /needs "dryRun": false/);
});

test("nightWindow finds the night that is going on, or the next one", () => {
  const at = (day, hours, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime();
  const overnight = { start: "23:00", end: "07:00" };
  const tonight = { startsAt: at(18, 23), endsAt: at(19, 7) };
  for (const now of [at(18, 7), at(18, 15), at(18, 23), at(19, 2), at(19, 6, 59)]) assert.deepEqual(nightWindow(overnight, now), tonight);
  assert.deepEqual(nightWindow(overnight, at(19, 7)), { startsAt: at(19, 23), endsAt: at(20, 7) });
  const sameDay = { start: "01:00", end: "07:30" };
  assert.deepEqual(nightWindow(sameDay, at(18, 3)), { startsAt: at(18, 1), endsAt: at(18, 7, 30) });
  assert.deepEqual(nightWindow(sameDay, at(18, 8)), { startsAt: at(19, 1), endsAt: at(19, 7, 30) });
  const noon = at(18, 12);
  assert.deepEqual(nightWindow({ start: "now", end: "+90m" }, noon), { startsAt: noon, endsAt: at(18, 13, 30) });
  assert.deepEqual(nightWindow({ start: "now", end: "14:00" }, noon), { startsAt: noon, endsAt: at(18, 14) });
  assert.deepEqual(nightWindow({ start: "now", end: "07:00" }, noon), { startsAt: noon, endsAt: at(19, 7) });
  assert.deepEqual(nightWindow({ start: "22:00", end: "+6h" }, at(19, 3)), { startsAt: at(18, 22), endsAt: at(19, 4) });
});

test("advisoriesIn reads back what Gatekeeper wrote", () => {
  const body = "| Risk | green |\n\n### Security advisories\n- high: Bad: very https://example.com/1\n- low: No link\n";
  assert.deepEqual(advisoriesIn(body), [
    { severity: "high", title: "Bad: very", url: "https://example.com/1" },
    { severity: "low", title: "No link", url: undefined },
  ]);
  assert.deepEqual(advisoriesIn("### Security advisories\nNone known for the old version."), []);
  assert.deepEqual(advisoriesIn(undefined), []);
});
