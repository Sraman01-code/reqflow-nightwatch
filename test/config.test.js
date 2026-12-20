import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { forTarget, githubRepo, loadConfig } from "../src/config.js";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "nightwatch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "command");
  writeFileSync(executable, "", { mode: 0o755 });
  const notExecutable = join(dir, "notes.txt");
  writeFileSync(notExecutable, "", { mode: 0o644 });
  const load = (fields) => {
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({ target: ".", maxPullRequestsPerNight: 5, timeBudgetMinutes: 60, gitPath: executable, ghPath: executable, ...fields }),
    );
    return loadConfig(path);
  };
  return { dir, executable, notExecutable, load };
}

test("npm defaults to the one next to the running Node", (t) => {
  const { load } = setup(t);
  assert.equal(load({}).npmPath, join(dirname(process.execPath), "npm"));
});

test("step timeouts have defaults, can be set one by one, and are checked", (t) => {
  const { load } = setup(t);
  assert.deepEqual(load({}).stepTimeoutMinutes, { install: 15, build: 15, test: 30, gate: 20, report: 10 });
  assert.equal(load({ stepTimeoutMinutes: { test: 45 } }).stepTimeoutMinutes.test, 45);
  assert.throws(() => load({ stepTimeoutMinutes: { test: 0 } }), /"stepTimeoutMinutes.test" must be above 0/);
  assert.throws(() => load({ stepTimeoutMinutes: { tset: 5 } }), /unknown step/);
});

test("the Reporter model is local by default, and can be another provider's or none", (t) => {
  const { load } = setup(t);
  assert.deepEqual(load({}).reporter, { model: "ollama:qwen2.5:3b" });
  for (const model of ["anthropic:claude-sonnet-4-6", null]) assert.deepEqual(load({ reporter: { model } }).reporter, { model });
  for (const model of ["qwen2.5", "", 5]) assert.throws(() => load({ reporter: { model } }), /"reporter.model" must be/);
  assert.throws(() => load({ clearRejections: "yes" }), /"clearRejections" must be true or false/);
});

test("a target with a token or password is refused, and the error does not repeat it", (t) => {
  const { load } = setup(t);
  for (const target of ["https://s3cret@github.com/a/b", "HTTPS://me:s3cret@github.com/a/b", "ssh://git:s3cret@host/a"]) {
    assert.throws(() => load({ target }), ({ message }) => /must not contain a token/.test(message) && !message.includes("s3cret"));
  }
  for (const target of ["https://github.com/a/b.git", "ssh://git@github.com/a/b", "git@github.com:a/b.git"]) {
    assert.deepEqual(load({ target }).targets, [target]);
  }
});

test("targets takes a list, and target still takes one", (t) => {
  const { dir, load } = setup(t);
  const list = ["https://github.com/a/b", "./local"];
  assert.deepEqual(load({ target: undefined, targets: list }).targets, [list[0], join(dir, "local")]);
  assert.throws(() => load({ targets: list }), /not both/);
  assert.throws(() => load({ target: undefined, targets: [] }), /"targets" must be a list/);
  assert.throws(() => load({ target: undefined, targets: [list[0], "https://github.com/A/b.git"] }), /the same repo twice/);
  assert.throws(() => load({ target: undefined, targets: ["https://s3cret@github.com/a/b"] }), /must not contain a token/);
});

test("each target can have a gate mode", (t) => {
  const { load } = setup(t);
  const [a, b] = ["https://github.com/o/a", "https://github.com/o/b"];
  const config = load({ target: undefined, targets: [a, { target: b, gate: "tests-only" }] });
  assert.deepEqual(config.targets, [a, b]);
  assert.deepEqual([a, b].map((target) => forTarget(config, target).gate), ["sonarcloud", "tests-only"]);
  const single = load({ target: a, gate: "tests-only" });
  assert.equal(forTarget(single, a).gate, "tests-only");

  for (const gate of ["none", "", null, true]) {
    assert.throws(() => load({ target: undefined, targets: [{ target: a, gate }] }), /"gate" must be one of: sonarcloud, tests-only/);
  }
  assert.throws(() => load({ target: undefined, targets: [{ target: a, gates: "tests-only" }] }), /nothing else/, "a typo is not ignored");
  for (const entry of [null, 5]) assert.throws(() => load({ target: undefined, targets: [entry] }), /nothing else/);
  assert.throws(() => load({ target: undefined, targets: [a], gate: "tests-only" }), /set "gate" in each target/);
});

test("each target can be private and have limits of its own", (t) => {
  const { load } = setup(t);
  const [a, b] = ["https://github.com/o/a", "https://github.com/o/b"];
  const many = (entry, more) => load({ target: undefined, targets: [a, { target: b, ...entry }], ...more });
  const own = many({ private: true, maxPullRequestsPerNight: 2, maxItemsPerCycle: 9 });
  const limits = (config, target) => {
    const { private: isPrivate, targetPullRequestLimit, maxItemsPerCycle, maxPullRequestsPerNight } = forTarget(config, target);
    return [isPrivate, targetPullRequestLimit, maxItemsPerCycle, maxPullRequestsPerNight];
  };
  assert.deepEqual(limits(own, a), [false, null, 5, 5]);
  assert.deepEqual(limits(own, b), [true, 2, 9, 5]);
  assert.deepEqual(limits(many({}, { maxItemsPerCycle: 7 }), b), [false, null, 7, 5], "a default for all targets");
  assert.equal(forTarget(load({ target: a, private: true }), a).private, true);

  assert.throws(() => many({ private: "yes" }), /"private" must be true or false/);
  assert.throws(() => many({ maxPullRequestsPerNight: -1 }), /a target's "maxPullRequestsPerNight" must be/);
  for (const maxItemsPerCycle of [0, 1.5, "5"]) assert.throws(() => many({ maxItemsPerCycle }), /"maxItemsPerCycle" must be/);
  assert.throws(() => many({}, { private: true }), /set "private" in each target/, "not silently ignored");
});

test("the night has default times, and they are checked", (t) => {
  const { load } = setup(t);
  assert.deepEqual(load({}).night, { start: "23:00", end: "07:00", cycleMinutes: 30 });
  assert.equal(load({ night: { end: "06:30" } }).night.end, "06:30");
  for (const start of ["24:00", "9:00", 23]) assert.throws(() => load({ night: { start } }), /"night.start" must be a time/);
  assert.throws(() => load({ night: { start: "07:00" } }), /must differ/);
  assert.throws(() => load({ night: { cycleMinutes: 0 } }), /"night.cycleMinutes" must be from 1/);
});

test("an error about invalid JSON does not quote the file", (t) => {
  const { dir } = setup(t);
  const path = join(dir, "broken.json");
  writeFileSync(path, "s3cret");
  assert.throws(() => loadConfig(path), { message: `${path}: not valid JSON` });
});

test("--config only takes a file in the Nightwatch folder, also through a symlink", (t) => {
  const { dir, notExecutable } = setup(t);
  const link = join(dir, "link.json");
  symlinkSync(notExecutable, link);
  const cli = join(import.meta.dirname, "..", "src", "cli.js");
  for (const file of [notExecutable, link]) {
    const { status, stderr } = spawnSync(process.execPath, [cli, "--dry-run", "--config", file], { encoding: "utf8" });
    assert.equal(status, 1);
    assert.match(stderr, /--config must be a file in the Nightwatch folder/);
  }
});

test("npmPath and gitPath override the defaults", (t) => {
  const { load, executable } = setup(t);
  const { npmPath, gitPath } = load({ npmPath: executable });
  assert.deepEqual([npmPath, gitPath], [executable, executable]);
});

test("githubRepo finds the repo in GitHub URLs only", () => {
  for (const url of ["https://github.com/a/b.c", "https://github.com/a/b.c.git", "ssh://git@github.com/a/b.c", "git@github.com:a/b.c.git"]) {
    assert.equal(githubRepo(url), "a/b.c");
  }
  for (const other of ["/home/me/b", "https://gitlab.com/a/b", "https://github.com.evil.example/a/b", "https://github.com/a/b/c"]) {
    assert.equal(githubRepo(other), undefined);
  }
});

test("a command path that is not absolute, or not an executable file, stops the run", (t) => {
  const { load, dir, notExecutable } = setup(t);
  for (const setting of ["npmPath", "gitPath", "ghPath"]) {
    for (const path of ["npm", "./npm", "", 5]) {
      assert.throws(() => load({ [setting]: path }), new RegExp(`"${setting}" must be an absolute path`));
    }
    for (const path of [join(dir, "missing"), dir, notExecutable]) {
      assert.throws(() => load({ [setting]: path }), new RegExp(`"${setting}" is not an executable file`));
    }
  }
});
