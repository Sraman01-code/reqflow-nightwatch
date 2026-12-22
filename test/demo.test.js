import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { resultOf, sandbox } from "./fixtures/sandbox.js";

const count = (list, value) => list.filter((entry) => entry === value).length;
const from = (current, latest) => ({ current, wanted: current, latest });
/** The demo's sample repo. Its clone is work/<run-id>/1, which the stand-in npm knows as folder "1". */
const NPM = {
  outdated: { 1: { minimist: from("1.2.5", "1.2.8"), dayjs: from("1.11.0", "1.11.23"), uuid: from("8.3.2", "14.0.3"), chalk: from("4.1.2", "6.0.1") } },
  fail: ["test chalk"],
};
const START = "2026-12-22T10:00:00Z";

function demoRuns(box) {
  const dir = box.path("demo", "runs");
  return existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".jsonl")) : [];
}

const events = (box, runId) =>
  readFileSync(box.path("demo", "runs", `${runId}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));

function finished(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("the demo survives a kill in the middle of an install, then says where it goes on and repeats nothing else", (t) => {
  const box = sandbox(t, { ...NPM, killRun: ["install dayjs"] }, { folders: ["unused"] });

  const first = box.demo({ start: START, length: "+30m" });
  assert.equal(first.signal, "SIGKILL");
  for (const text of ["Pull the plug any time", "scout      queue: 2 to work on now, 2 left for later cycles", "fixer      dayjs 1.11.23: install..."]) {
    assert.ok(first.stdout.includes(text), `${text} is in:\n${first.stdout}`);
  }
  assert.match(first.stdout, / {13}checkpoint 1 saved\n/);
  const [file] = demoRuns(box);
  const runId = file.replace(".jsonl", "");
  assert.match(first.stdout, new RegExp(`Night ${runId}: `));
  const saved = events(box, runId).filter(({ event }) => event === "checkpoint").length;

  const later = new Date(Date.parse(events(box, runId).at(-1).time) + 60_000).toISOString();
  const second = finished(box.demo({ start: later }));
  const resumed = new RegExp(`^Resuming night ${runId} from the install step of dayjs 1\\.11\\.23, skipping \\d+ finished steps \\(${saved} checkpoints saved\\)$`, "m");
  assert.match(second, resumed);
  assert.match(second, new RegExp(`^Morning report: \\S*demo/reports/${runId}\\.md and \\S*demo/reports/${runId}\\.html$`, "m"));
  assert.match(second, /^fixer {6}dayjs 1\.11\.23: install\.\.\.$/m, "knows the version from before the kill");
  assert.match(second, new RegExp(` {13}checkpoint ${saved + 1} saved\n`), "the count goes on");
  for (const text of [
    'gatekeeper would open a pull request: "Update minimist from 1.2.5 to 1.2.8"',
    "result     dayjs 1.11.23 passed every check. Its pull request was only logged",
    "result     uuid 14.0.3 is held for a human (Major update: a human has to decide)",
    "fixer      chalk 6.0.1: test FAILED: npm run test exited with 1",
    "memory     remembers that chalk 6.0.1 was refused",
    "Steps that ran twice: 1 (the install step of dayjs), cut off by the kill. Every other step ran once.",
  ]) {
    assert.ok(second.includes(text), `${text} is in:\n${second}`);
  }

  const calls = box.npmCalls();
  assert.deepEqual(["install minimist", "install dayjs", "test dayjs", "install uuid", "test chalk"].map((call) => count(calls, call)), [1, 2, 1, 1, 1]);
  const log = events(box, runId);
  assert.deepEqual(log.filter(({ event }) => event === "pr.would_open").map(({ title }) => title.split(" ")[1]), ["dayjs", "minimist"]);
  const report = readFileSync(box.path("demo", "reports", `${runId}.md`), "utf8");
  assert.match(report, /\*\*0 pull requests ready for review, 2 pull requests logged but not opened \(demo\), 1 update refused/);
  assert.match(report, /The run was cut off and resumed 1 time\./);
  assert.match(report, /Cut off during the install step of \.:dayjs\./);
  assert.match(report, /\| not opened \| `minimist` 1\.2\.5 to 1\.2\.8 in the repo root \| green \| Passed the local gate\. Demo: only logged \|/);

  // Everything stays in demo/, including Omega's key.
  for (const outside of ["runs", "work", "reports", ".omega"]) assert.ok(!existsSync(box.path(outside)), outside);
  assert.ok(existsSync(box.path("demo", "omega-home", "store.key")));
  assert.ok(!existsSync(box.path("demo", "demo.pid")), "removed at the end");
  assert.match(second, /^heartbeat {2}waiting for the next cycle at \d\d:\d\d:\d\d$/m, "in local time");

  // Once it is over it says so, and --reset starts a new one.
  const over = finished(box.demo({ start: "2026-12-22T12:00:00Z" }));
  assert.match(over, new RegExp(`The demo night ${runId} is over\\. Its morning report: .*demo/reports/${runId}\\.md`));
  assert.match(over, /npm run demo -- --reset/);
  assert.deepEqual(box.npmCalls(), calls, "no more work");

  const fresh = finished(box.demo({ start: "2026-12-22T12:05:00Z", length: "+30m", reset: true }));
  assert.match(fresh, /^Removed the old demo\. Starting a new one\.$/m);
  const [newFile, ...others] = demoRuns(box);
  assert.deepEqual(others, []);
  assert.notEqual(newFile, file);
  assert.match(fresh, /^No step ran twice\.$/m);
});

test("the local gate logs the pull request it would open, pushes nothing and holds a major update", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: { current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" }, major: { current: "1.0.0", wanted: "1.0.0", latest: "2.0.0" } } } }, { folders: ["backend"] });
  const { items, runId } = resultOf(box.run({ gate: "local" }));
  assert.deepEqual(items.map(({ name, status }) => `${name} ${status}`), ["a logged", "major held"]);
  assert.equal(items[0].reason, "Local gate passed: only package.json and the lockfile changed, after the build and tests passed");
  const [planned] = box.events().filter(({ event }) => event === "pr.would_open");
  assert.equal(planned.title, "Update a from 1.0.0 to 1.0.1 in backend");
  assert.ok(planned.body.includes("| Quality gate | local check only (demo) |"));
  assert.deepEqual(box.branches(box.target), [], "nothing pushed to the target");
  assert.ok(existsSync(box.path("reports", `${runId}.md`)));
  assert.match(box.report().markdown, /1 pull request logged but not opened \(demo\)/);
});
