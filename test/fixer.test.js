import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GIT, newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const outcomes = ({ items }) => items.map(({ id, status }) => `${id} ${status}`);
const count = (list, value) => list.filter((entry) => entry === value).length;

test("a passing update becomes one commit on its own branch, and the target stays untouched", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } });
  const before = box.git(box.target, "rev-parse", "HEAD");

  const { items } = resultOf(box.run());
  const [item] = items;
  assert.equal(item.status, "fixed");
  assert.equal(item.branch, "nightwatch/a-1.0.1");
  assert.deepEqual(item.checks, { build: "passed", test: "passed" });

  const clone = box.clone();
  assert.deepEqual(box.branches(clone), ["nightwatch/a-1.0.1"]);
  assert.equal(box.git(clone, "rev-parse", "nightwatch/a-1.0.1~1"), before, "exactly one commit on top of the base");
  assert.deepEqual(box.git(clone, "diff", "--name-only", before, item.commit).split("\n"), [
    "backend/package-lock.json",
    "backend/package.json",
  ]);
  assert.match(box.git(clone, "log", "-1", "--format=%s", item.commit), /^Update a from 1\.0\.0 to 1\.0\.1 in backend$/);
  assert.equal(box.git(clone, "rev-parse", "main"), before, "main has no new commit");

  assert.equal(box.git(box.target, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
  assert.equal(box.git(box.target, "rev-parse", "HEAD"), before);
  assert.equal(box.git(box.target, "status", "--porcelain", "--ignored"), "");

  const build = box.events().find(({ event, command }) => event === "command" && command.endsWith("run build"));
  assert.equal(build.exitCode, 0);
});

test("a failed or timed-out update leaves no branch, and the next item still runs", (t) => {
  const packages = ["install-fails", "build-fails", "test-fails", "test-hangs", "works"];
  const box = sandbox(
    t,
    {
      outdated: { backend: Object.fromEntries(packages.map((name) => [name, newer("1.0.1")])) },
      fail: ["install install-fails", "build build-fails", "test test-fails"],
      hang: ["test test-hangs"],
    },
    { changes: { stepTimeoutMinutes: { install: 1, build: 1, test: 0.03 } } },
  );

  const { items } = resultOf(box.run());
  const reasons = Object.fromEntries(items.map(({ name, status, reason }) => [name, `${status}: ${reason}`]));
  assert.deepEqual(reasons, {
    "install-fails": "failed: npm install exited with 1\ninstall install-fails went wrong",
    "build-fails": "failed: npm run build exited with 1\nbuild build-fails went wrong",
    "test-fails": "failed: npm run test exited with 1\ntest test-fails went wrong",
    "test-hangs": "failed: npm run test timed out",
    works: "fixed: undefined",
  });
  assert.deepEqual(box.branches(box.clone()), ["nightwatch/works-1.0.1"]);
  assert.equal(box.git(box.clone(), "status", "--porcelain", "--ignored"), "");

  const failedTest = box.events().find(({ exitCode, command }) => exitCode === 1 && command?.endsWith("run test"));
  assert.match(failedTest.output, /test test-fails went wrong/);
});

for (const step of ["install", "build", "test"]) {
  test(`a run killed during ${step} continues at ${step}, and the finished item is not redone`, (t) => {
    const box = sandbox(t, {
      outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1"), c: newer("1.0.1") } },
      killRun: [`${step} b`],
    });
    assert.equal(box.run().signal, "SIGKILL");
    const leftover = Number(readFileSync(box.path("killed-by"), "utf8"));
    assert.ok(isRunning(leftover), "the killed run left its command running");

    assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a fixed", "backend:b fixed", "backend:c fixed"]);
    assert.ok(!isRunning(leftover), "the next run stopped it");

    const calls = box.npmCalls();
    for (const name of ["install", "build", "test"]) {
      assert.equal(count(calls, `${name} a`), 1, `${name} a`);
      assert.equal(count(calls, `${name} b`), name === step ? 2 : 1, `${name} b`);
    }
    assert.equal(count(calls, "outdated backend"), 1);
    assert.equal(box.events().filter(({ event, id }) => event === "branch.started" && id === "backend:b").length, 1);
    assert.equal(box.runs().length, 1);
    assert.deepEqual(box.branches(box.clone()), ["nightwatch/a-1.0.1", "nightwatch/b-1.0.1", "nightwatch/c-1.0.1"]);
  });
}

test("a run killed right after git committed does not commit twice or test again", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } });
  const gitPath = box.path("git-that-kills");
  const script = `#!/bin/sh
${GIT} "$@" || exit
case " $* " in *" commit "*)
  [ -e ${box.path("committed")} ] || { : > ${box.path("committed")}; : > "$PWD/.git/index.lock"; kill -9 $PPID; } ;;
esac
`;
  writeFileSync(gitPath, script, { mode: 0o755 });

  assert.equal(box.run({ gitPath }).signal, "SIGKILL");
  const [item] = resultOf(box.run({ gitPath })).items;
  assert.equal(item.status, "fixed");
  assert.equal(box.git(box.clone(), "rev-list", "--count", `refs/nightwatch/base..${item.branch}`), "1");
  assert.equal(count(box.npmCalls(), "test a"), 1);
});

test("a killed run that is not continued keeps its finished branches and loses the half-done one", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1") } }, killRun: ["build b"] };
  const box = sandbox(t, npm);
  assert.equal(box.run().signal, "SIGKILL");
  const killedClone = box.clone();
  assert.deepEqual(box.branches(killedClone), ["nightwatch/a-1.0.1", "nightwatch/b-1.0.1"]);

  resultOf(box.run({ timeBudgetMinutes: 30 }));
  assert.equal(box.runs().length, 2);
  assert.notEqual(box.clone(), killedClone);
  assert.deepEqual(box.branches(killedClone), ["nightwatch/a-1.0.1"]);
});

test("a dry run only logs the plan, and does not stop a killed run from continuing", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } }, killRun: ["build a"] });
  assert.deepEqual(outcomes(resultOf(box.run({ dryRun: true }))), ["backend:a planned"]);
  assert.ok(!existsSync(box.path("work")));
  assert.deepEqual(box.npmCalls(), ["outdated backend", "audit backend", "outdated frontend", "audit frontend"]);
  const planned = box.events().find(({ event }) => event === "item.planned");
  assert.equal(planned.would[0], "create branch nightwatch/a-1.0.1");
  const commands = box.events().filter(({ event }) => event === "command").map(({ command }) => command.split(" ")[1]);
  assert.deepEqual(commands, ["outdated", "audit", "outdated", "audit"], "no git command and no install");

  assert.equal(box.run().signal, "SIGKILL");
  resultOf(box.run({ dryRun: true }));
  resultOf(box.run());
  assert.equal(count(box.npmCalls(), "install a"), 1, "continued after the dry run in between");
});

test("a second run is refused while one is active", async (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1") } } };
  const box = sandbox(t, { ...npm, hang: ["build a"] });
  const first = box.start();
  t.after(() => first.kill("SIGKILL"));
  while (!box.npmCalls().includes("build a")) {
    assert.equal(first.exitCode, null, "the first run is still going");
    await sleep(50);
  }

  const second = box.run();
  assert.equal(second.status, 1);
  assert.match(second.stderr, /Another Nightwatch run is active/);
  assert.equal(box.runs().length, 1);

  first.kill("SIGTERM");
  assert.deepEqual(await once(first, "exit"), [143, null]);
  box.behave(npm);
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a fixed"]);
  assert.equal(count(box.npmCalls(), "install a"), 1, "a run stopped with SIGTERM continues too");
});

test("the same update in two folders gets two branches", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") }, frontend: { a: newer("1.0.1") } } });
  const { items } = resultOf(box.run());
  assert.deepEqual(items.map(({ branch }) => branch), ["nightwatch/a-1.0.1", "nightwatch/a-1.0.1-frontend"]);
  assert.match(box.git(box.clone(), "show", "--format=", "--name-only", items[1].branch), /^frontend\//);
});

test("a security fix in a dependency of a dependency only changes the lockfile", (t) => {
  const deep = { name: "deep", severity: "high", via: [{ title: "bad" }], fixAvailable: true };
  const box = sandbox(t, { audit: { backend: { vulnerabilities: { deep } } }, newest: { deep: "2.3.4" } });
  const [item] = resultOf(box.run()).items;
  assert.equal(item.branch, "nightwatch/deep-2.3.4");
  assert.deepEqual(item.files, ["backend/package-lock.json"]);
  assert.deepEqual(box.npmCalls().slice(-4), ["resolve deep", "update deep", "build deep", "test deep"]);
});

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
