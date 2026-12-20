import assert from "node:assert/strict";
import { test } from "node:test";
import { workRepo } from "../src/work-repo.js";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const count = (list, value) => list.filter((entry) => entry === value).length;
const outcomes = ({ items }) => items.map(({ name, status }) => `${name} ${status}`);
const A = "nightwatch/a-1.0.1";
const ONE = { outdated: { backend: { a: newer("1.0.1") } } };
const fast = (gate) => ({ stepTimeoutMinutes: { install: 1, build: 1, test: 1, gate } });

/** A branch on the fake GitHub with one commit on top of main. */
function remoteBranch(box, branch, email) {
  const author = ["-c", "user.name=x", "-c", `user.email=${email}`];
  const commit = box.git(box.target, ...author, "commit-tree", "-p", "main", "-m", "earlier", "main^{tree}");
  box.git(box.target, "update-ref", `refs/heads/${branch}`, commit);
  return commit;
}

test("an update that passes the gate becomes a labelled pull request, ready for review", (t) => {
  const via = [{ severity: "high", title: "Bad @thing <b>", url: "https://github.com/advisories/GHSA-1" }];
  const audit = { backend: { vulnerabilities: { a: { name: "a", severity: "high", via, fixAvailable: true } } } };
  // Someone's fork has a pull request from a branch of the same name.
  const fork = { number: 1, state: "OPEN", isDraft: true, isCrossRepository: true, headRefName: A, headRefOid: "f", labels: [] };
  const gh = { gate: { [A]: [null, "neutral", "success"] }, prs: [fork] };
  const box = sandbox(t, { ...ONE, audit }, { gh, changes: fast(0.2) });
  const main = box.git(box.target, "rev-parse", "main");

  const result = resultOf(box.run());
  const [item] = result.items;
  assert.equal(item.status, "ready");
  const [, pr, ...others] = box.github().prs;
  assert.deepEqual(others, []);
  assert.equal(item.pr.number, 2);
  assert.equal(item.pr.url, pr.url);
  assert.deepEqual([pr.state, pr.isDraft, pr.base, pr.headRefOid], ["OPEN", false, "main", item.commit]);
  assert.deepEqual(pr.labels.map(({ name }) => name), ["nightwatch", "green"]);
  assert.equal(pr.title, "Update a from 1.0.0 to 1.0.1 in backend");
  for (const text of [
    "| Package | `a` in `backend` |",
    "| Old version | 1.0.0 |",
    "| New version | 1.0.1 |",
    "| Risk | green (patch) |",
    "| Build | passed |",
    "| Tests | passed |",
    `| Nightwatch run | ${result.runId} |`,
    "- high: Bad  thing  b https://github.com/advisories/GHSA-1",
  ]) {
    assert.ok(pr.body.includes(text), `${text} is in:\n${pr.body}`);
  }

  assert.deepEqual(box.pushes(), [`${item.commit}:refs/heads/${A}`]);
  assert.equal(box.git(box.target, "rev-parse", "main"), main);
  const created = box.events().find(({ command }) => command?.includes(" pr create "));
  assert.ok(created.command.includes("--draft"));
});

test("a failed or missing gate result closes the pull request and deletes the remote branch", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1"), c: newer("1.0.1") } } };
  const gate = { [A]: ["failure"], "nightwatch/b-1.0.1": ["neutral"] };
  const box = sandbox(t, npm, { gh: { gate }, changes: fast(0.02) });

  const result = resultOf(box.run());
  assert.deepEqual(outcomes(result), ["a rejected", "b rejected", "c ready"]);
  assert.equal(result.items[0].reason, "Gate: failure");
  assert.equal(result.items[1].reason, "No quality gate result within 0.02 minutes (last seen: Gate: neutral)");
  const { prs } = box.github();
  assert.deepEqual(prs.map(({ state, isDraft }) => [state, isDraft]), [["CLOSED", true], ["CLOSED", true], ["OPEN", false]]);
  assert.equal(prs[0].comment, "Closed by Nightwatch: Gate: failure");
  assert.deepEqual(box.branches(box.target), ["nightwatch/c-1.0.1"]);
  assert.equal(box.events().find(({ event }) => event === "item.rejected").reason, "Gate: failure");
});

for (const [command, calls] of [
  ["push", { create: 1, ready: 1 }],
  ["pr create", { create: 1, ready: 1 }],
  ["api", { create: 1, ready: 1 }],
  ["pr ready", { create: 1, ready: 2 }],
]) {
  test(`a run killed right after "${command}" continues there, without a duplicate pull request`, (t) => {
    const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1") } } };
    const box = sandbox(t, npm, { gh: { killRun: [command] }, changes: { maxPullRequestsPerNight: 1 } });
    assert.equal(box.run().signal, "SIGKILL");
    const openedBefore = box.github().prs.length;
    assert.equal(openedBefore, command === "push" ? 0 : 1);

    const result = resultOf(box.run());
    assert.deepEqual(outcomes(result), ["a ready", "b left"], "the limit also counts the one from before the kill");
    const { prs } = box.github();
    assert.equal(prs.length, 1);
    assert.equal(result.items[0].pr.number, 1);
    assert.deepEqual([prs[0].state, prs[0].isDraft], ["OPEN", false]);
    assert.equal(count(box.ghCalls(), "pr create"), calls.create);
    assert.equal(count(box.ghCalls(), "pr ready"), calls.ready);
    assert.equal(box.pushes().length, 1);
    assert.equal(count(box.npmCalls(), "test a"), 1);
    const saved = box.events().filter(({ event }) => event === "open_pr.finished");
    assert.ok(saved.every(({ pr }) => pr.number === 1));
    assert.equal(box.runs().length, 1);
  });
}

test("a major update gets a log entry but no pull request", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1"), major: newer("2.0.0") } } }, { gh: {} });
  assert.deepEqual(outcomes(resultOf(box.run())), ["a ready", "major held"]);
  assert.deepEqual(box.branches(box.target), [A]);
  const [held] = box.events().filter(({ event }) => event === "item.held");
  assert.match(held.reason, /Major update/);
});

test("once the limit is reached, Fixer does not work on the rest", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1"), major: newer("2.0.0") } } };
  const box = sandbox(t, npm, { gh: {}, changes: { maxPullRequestsPerNight: 1 } });
  assert.deepEqual(outcomes(resultOf(box.run())), ["a ready", "b left", "major left"]);
  assert.equal(box.github().prs.length, 1);
  assert.deepEqual(box.npmCalls().filter((call) => /^(install|build|test) /.test(call)), ["install a", "build a", "test a"]);
  const { markdown } = box.report();
  assert.match(markdown, /0 skipped, 2 left for later/);
  assert.match(markdown, /- 2 more updates left for later\. The limit of 1 pull requests per night is reached/);
});

test("a pull request that cannot be opened leaves no branch on GitHub", (t) => {
  const box = sandbox(t, ONE, { gh: { fail: ["pr create"] } });
  const [item] = resultOf(box.run()).items;
  assert.equal(item.status, "failed");
  assert.match(item.reason, /pr create went wrong/);
  assert.equal(box.github().prs[0].state, "CLOSED", "also when gh failed after GitHub had opened it");
  assert.deepEqual(box.branches(box.target), []);
});

test("a pull request that waits for review since an earlier night is left alone", (t) => {
  const box = sandbox(t, ONE, { gh: {} });
  resultOf(box.run());
  const before = box.github().prs;
  const [item] = resultOf(box.run()).items;
  assert.equal(item.status, "already-open");
  assert.match(item.reason, /pull\/1$/);
  assert.deepEqual(box.github().prs, before);
  assert.equal(box.pushes().length, 1);
});

test("a draft left by a killed run that was not continued is replaced", (t) => {
  const box = sandbox(t, ONE, { gh: { killRun: ["pr create"] } });
  assert.equal(box.run().signal, "SIGKILL");
  assert.deepEqual(outcomes(resultOf(box.run({ timeBudgetMinutes: 30 }))), ["a ready"]);
  const { prs } = box.github();
  assert.deepEqual(prs.map(({ state, isDraft }) => [state, isDraft]), [["CLOSED", true], ["OPEN", false]]);
  assert.equal(box.git(box.target, "rev-parse", A), prs[1].headRefOid);
});

test("a branch with someone else's commit is not overwritten or deleted", (t) => {
  const box = sandbox(t, ONE, { gh: {} });
  const theirs = remoteBranch(box, A, "someone@example.invalid");
  const [item] = resultOf(box.run()).items;
  assert.equal(item.status, "failed");
  assert.match(item.reason, /someone else's commit/);
  assert.equal(box.git(box.target, "rev-parse", A), theirs);
  assert.deepEqual(box.github().prs, []);
});

const TESTS_ONLY = { changes: { gate: "tests-only" } };

test("a tests-only pull request stays a labelled draft that says no SonarQube check ran", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1"), major: newer("2.0.0") } } }, { gh: {}, ...TESTS_ONLY });
  const { items } = resultOf(box.run());
  assert.deepEqual(outcomes({ items }), ["a draft", "major held"]);
  const [pr, ...others] = box.github().prs;
  assert.deepEqual(others, []);
  assert.deepEqual([pr.state, pr.isDraft], ["OPEN", true]);
  assert.deepEqual(pr.labels.map(({ name }) => name), ["nightwatch", "no-sonar-gate", "green"]);
  assert.match(pr.body, /^> \[!WARNING\]\n> \*\*No SonarQube check ran on this pull request\.\*\*/);
  assert.ok(pr.body.includes("| SonarQube | **not checked** |"));
  assert.deepEqual([count(box.ghCalls(), "pr ready"), count(box.ghCalls(), "api")], [0, 0], "SonarQube Cloud is not even asked");

  const first = box.report().markdown;
  for (const text of [
    "**0 pull requests ready for review, 1 draft without a SonarQube check, 0 updates refused",
    "a 1.0.0 to 1.0.1 passed its tests and is a draft pull request. No SonarQube check ran.",
    "| green | Tests passed, no SonarQube check ran. Stays a draft | None |",
    "`a` 1.0.0 to 1.0.1 in backend. No SonarQube check ran on it",
    "| No SonarQube check for | https://github.com/test/target |",
  ]) {
    assert.ok(first.includes(text), `${text} is in:\n${first}`);
  }

  // The next night leaves it alone and still says so.
  assert.deepEqual(outcomes(resultOf(box.run())), ["a already-open", "major held"]);
  const second = box.report().markdown;
  assert.ok(second.includes("| green | No SonarQube check ran | None |"), second);
  assert.ok(second.includes("a 1.0.0 to 1.0.1 still waits for review since an earlier run. No SonarQube check ran."));
  assert.deepEqual([box.github().prs.length, box.github().prs[0].isDraft], [1, true]);
  assert.deepEqual([count(box.ghCalls(), "pr ready"), count(box.ghCalls(), "api")], [0, 0]);
});

for (const command of ["pr create", "pr edit"]) {
  test(`a tests-only run killed right after "${command}" continues with the same draft`, (t) => {
    const box = sandbox(t, ONE, { gh: { killRun: [command] }, ...TESTS_ONLY });
    assert.equal(box.run().signal, "SIGKILL");
    assert.deepEqual(outcomes(resultOf(box.run())), ["a draft"]);
    const { prs } = box.github();
    assert.deepEqual(prs.map(({ state, isDraft }) => [state, isDraft]), [["OPEN", true]]);
    assert.ok(prs[0].labels.some(({ name }) => name === "no-sonar-gate"));
    assert.equal(count(box.ghCalls(), "pr ready"), 0);
  });
}

test("a tests-only dry run says that no SonarQube check runs", (t) => {
  const box = sandbox(t, ONE, { gh: {}, changes: { gate: "tests-only", dryRun: true } });
  resultOf(box.run());
  const { would } = box.events().find(({ event }) => event === "pull_request.planned");
  assert.equal(would.length, 2);
  assert.match(would[1], /leave it a draft .* no-sonar-gate .* no SonarQube check runs/);
});

test("a dry run only logs what Gatekeeper would do", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), major: newer("2.0.0") } } };
  const box = sandbox(t, npm, { gh: {}, changes: { dryRun: true } });
  assert.deepEqual(outcomes(resultOf(box.run())), ["a planned", "major planned"]);
  assert.deepEqual([box.ghCalls(), box.pushes()], [["pr list"], []], "only looks for closed pull requests");
  const [a, major] = box.events().filter(({ event }) => event === "pull_request.planned");
  assert.match(a.would[0], /open a draft pull request/);
  assert.match(major.would[0], /no pull request/);
});

test("only nightwatch/* branches can be pushed or deleted, and never the default branch", async () => {
  const commands = [];
  const exec = async (path, args) => {
    commands.push(args);
    return { exitCode: 0, stdout: args.includes("symbolic-ref") ? "origin/nightwatch/default\n" : "", output: "" };
  };
  const repo = workRepo({ dir: "/nowhere", gitPath: "/usr/bin/git", exec });
  for (const branch of ["main", "feature/x", "nightwatch", "x/nightwatch/a", "nightwatch/default"]) {
    await assert.rejects(repo.push(branch, "c0ffee"), /Refused to push/);
    await assert.rejects(repo.deleteRemote(branch, "c0ffee"), /Refused to push/);
  }
  assert.ok(!commands.some((args) => args.includes("push")));
});
