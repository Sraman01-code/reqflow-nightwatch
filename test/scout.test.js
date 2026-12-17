import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const FIXTURE = join(import.meta.dirname, "fixtures", "run-scout.js");

/** A target repo with two packages, and a stand-in `npm` so the tests need no network. */
function setup(t, npmOutput) {
  const rootDir = mkdtempSync(join(tmpdir(), "nightwatch-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const target = join(rootDir, "target");
  for (const folder of ["backend", "frontend", "backend/node_modules/ignored"]) {
    mkdirSync(join(target, folder), { recursive: true });
    writeFileSync(join(target, folder, "package.json"), "{}");
  }
  const npmPath = join(rootDir, "fake-npm");
  const script = [
    "#!/usr/bin/env node",
    'const { appendFileSync } = require("node:fs");',
    'const folder = require("node:path").basename(process.cwd());',
    `appendFileSync(${JSON.stringify(join(rootDir, "npm-calls.txt"))}, process.argv[2] + " " + folder + "\\n");`,
    `console.log(JSON.stringify(${JSON.stringify(npmOutput)}[process.argv[2]][folder] ?? {}));`,
    "process.exitCode = 1;",
  ];
  writeFileSync(npmPath, script.join("\n"), { mode: 0o755 });

  const limits = { maxPullRequestsPerNight: 5, timeBudgetMinutes: 60 };
  const config = { target, folders: "auto", ...limits, dryRun: true, npmPath, gitPath: "/usr/bin/git" };
  const lines = (file) => readFileSync(join(rootDir, file), "utf8").trim().split("\n");
  return {
    lines,
    runs: () => readdirSync(join(rootDir, "runs")),
    scout: (dieOn = "", changes = {}) =>
      spawnSync(process.execPath, [FIXTURE, rootDir, JSON.stringify({ ...config, ...changes }), dieOn], {
        encoding: "utf8",
        // Nothing is on PATH, so a command run by its bare name fails.
        env: { ...process.env, PATH: join(rootDir, "empty"), OMEGA_HOME: join(rootDir, "omega-home") },
      }),
  };
}

const patch = { current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" };
const OUTPUT = {
  outdated: { backend: { a: patch, b: patch, broken: patch }, frontend: { d: patch } },
  audit: { frontend: { error: { code: "ENOLOCK", summary: "needs a lockfile" } } },
};

test("a killed run continues where it stopped, in the same log", (t) => {
  const { scout, lines, runs } = setup(t, OUTPUT);

  assert.equal(scout("b").signal, "SIGKILL");
  const resumed = scout();
  assert.equal(resumed.status, 0, resumed.stderr);

  // a was finished, so only b (cut off mid-way) runs twice, and no folder is scanned again.
  assert.deepEqual(lines("handled.txt"), ["a", "b", "b", "broken", "d"]);
  assert.deepEqual(lines("npm-calls.txt"), ["outdated backend", "audit backend", "outdated frontend", "audit frontend"]);

  const { items, scans } = JSON.parse(resumed.stdout);
  assert.deepEqual(
    items.map(({ id, status }) => [id, status]),
    [
      ["backend:a", "queued"],
      ["backend:b", "queued"],
      ["backend:broken", "failed"],
      ["frontend:d", "queued"],
    ],
  );
  assert.deepEqual(scans[1].errors, [{ command: "npm audit", message: "needs a lockfile" }]);

  assert.equal(runs().length, 1);
  const events = lines(join("runs", runs()[0])).map((line) => JSON.parse(line));
  assert.ok(events.every(({ time, runId }) => !Number.isNaN(Date.parse(time)) && runId === events[0].runId));
  assert.equal(events[0].event, "run.started");
  assert.equal(events.filter(({ event }) => event === "run.resumed").length, 1);
  assert.equal(events.at(-1).event, "run.finished");
});

test("a finished run, or a killed one with another config, is not continued", (t) => {
  const { scout, runs } = setup(t, OUTPUT);
  assert.equal(scout().status, 0);
  assert.equal(scout("b").signal, "SIGKILL");
  assert.equal(scout("", { timeBudgetMinutes: 30 }).status, 0);
  assert.equal(runs().length, 3);
});

test("items past the time budget are deferred", (t) => {
  const { scout, lines } = setup(t, OUTPUT);
  const { items } = JSON.parse(scout("", { timeBudgetMinutes: 0.0001 }).stdout);
  assert.ok(items.length === 4 && items.every(({ status }) => status === "deferred"));
  assert.throws(() => lines("handled.txt"), "no item was handled");
});
