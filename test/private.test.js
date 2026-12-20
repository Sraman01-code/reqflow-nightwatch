import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { publicConfig } from "../src/config.js";
import { reportFromLog } from "../src/report.js";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const GITHUB = "https://github.com/test/target";
const via = [{ severity: "critical", title: "Secret flaw", url: "https://github.com/advisories/GHSA-hush" }];
const NPM = {
  outdated: {
    vault: { "hidden-lib": newer("1.0.7"), "doomed-lib": newer("1.1.9"), "major-lib": newer("8.7.6") },
    "vault-dev": { "hush-tool": newer("1.0.8") },
    backend: { openlib: newer("1.0.1") },
  },
  audit: {
    vault: {
      vulnerabilities: {
        "hidden-lib": { name: "hidden-lib", severity: "critical", via, fixAvailable: true },
        "stuck-lib": { name: "stuck-lib", severity: "high", via, fixAvailable: false },
      },
    },
  },
  fail: ["test doomed-lib"],
};
/** Package names, versions, folders, advisories, command output, links and the repo itself. */
const SECRETS = [
  "hidden-lib", "doomed-lib", "major-lib", "hush-tool", "stuck-lib", "1.0.7", "1.1.9", "8.7.6", "1.0.8", "vault",
  "Secret flaw", "GHSA-hush", "went wrong", "/pull/", "test/target", "exited with 1",
];

/** Everything that can be committed: the logs in runs/ and all of reports/. */
function publicFiles(box) {
  const inRuns = box.runs().map((file) => join("runs", file));
  return [...inRuns, ...box.reports().map((file) => join("reports", file))].map((file) => ({ file, text: readFileSync(box.path(file), "utf8") }));
}

function assertNoSecrets(box, more = []) {
  for (const { file, text } of publicFiles(box)) {
    for (const secret of [...SECRETS, box.target, ...more]) {
      const at = text.indexOf(secret);
      assert.equal(at, -1, `${file} has "${secret}": ${text.slice(Math.max(0, at - 200), at + 100)}`);
    }
  }
}

test("nothing about a private target gets into runs/*.jsonl or reports/, over kills, clean-ups and cycles", (t) => {
  const box = sandbox(t, { ...NPM, killRun: ["test hidden-lib"] }, { folders: ["vault"], gh: {} });
  const open = box.makeRepo("open", ["backend"]);

  // A single run that is never continued: the night has to clean up its half-done branch.
  assert.equal(box.run({ gate: "tests-only", private: true }).signal, "SIGKILL");
  const [abandoned] = box.runs();
  reportFromLog({ rootDir: box.path(), runId: abandoned.replace(".jsonl", "") });
  assert.match(box.report().markdown, /Cut off during the test step of an update of a private target\./);
  assertNoSecrets(box);

  // A night that is killed during a private update.
  rmSync(box.path("killed-by"));
  box.behave({ ...NPM, killRun: ["test doomed-lib"] });
  const settings = {
    targets: [open, GITHUB],
    options: { [GITHUB]: { gate: "tests-only", private: true } },
    night: { start: "23:00", end: "00:30", cycleMinutes: 30 },
  };
  assert.equal(box.night({ start: "2026-12-18T23:00:00Z" }, settings).signal, "SIGKILL");
  const { runId, report } = resultOf(box.night({ start: "2026-12-18T23:20:00Z" }, settings));

  const commits = box.github().prs.map(({ headRefOid }) => headRefOid);
  assert.equal(commits.length, 2);
  assertNoSecrets(box, [...commits, join("work", runId, "2")]);

  // The counts are there, and so is the public target.
  const markdown = readFileSync(report.markdown, "utf8");
  for (const text of [
    "Private target: 4 updates tested, 2 draft PRs opened.",
    "- **Private target:** 4 updates tested, 2 draft PRs opened, 1 refused, 1 on hold for a human to decide",
    "`openlib` 1.0.0 to 1.0.1 in backend",
    "Cut off during the test step of an update of a private target.",
    "| No SonarQube check for | private target |",
  ]) {
    assert.ok(markdown.includes(text), `${text} is in:\n${markdown}`);
  }
  const log = box.events().filter((entry) => entry.runId === runId);
  assert.ok(log.some(({ event, doing }) => event === "heartbeat" && /target 2 of 2: private target$/.test(doing)), "says it is alive, not on what");
  assert.ok(log.some(({ event, repo, exitCode }) => event === "command" && repo === "private target" && exitCode === 1));

  // All of it is in runs/private/, which git ignores.
  const full = readFileSync(report.full.markdown, "utf8");
  assert.equal(report.full.markdown, box.path("runs", "private", `${runId}.md`));
  for (const text of ["`hidden-lib` 1.0.0 to 1.0.7 in vault", "`hush-tool` (dev)", "Secret flaw", "test doomed-lib went wrong", "/pull/1"]) {
    assert.ok(full.includes(text), `${text} is in:\n${full}`);
  }
  assert.ok(readFileSync(box.path("runs", "private", `${runId}.jsonl`), "utf8").includes("hidden-lib"));
  assert.match(readFileSync(join(import.meta.dirname, "..", ".gitignore"), "utf8"), /^\/runs\/private\/$/m);
});

test("a private run that fails, and a dry run, keep the details out too", (t) => {
  const box = sandbox(t, NPM, { folders: ["vault"], gh: {}, changes: { private: true } });
  assert.equal(box.run({ folders: ["vault", "vault/missing"] }).status, 1);
  assert.match(box.report().markdown, /\*\*The run failed before it was done\. Private target: 0 updates tested/);
  assert.equal(resultOf(box.run({ dryRun: true })).items.length, 4, "the terminal still shows the queue");
  assertNoSecrets(box);
});

test("the report of a killed night needs only the public log", (t) => {
  const box = sandbox(t, { ...NPM, killRun: ["audit backend"] }, { folders: ["vault"], gh: {} });
  const targets = [GITHUB, box.makeRepo("open", ["backend"])];
  const options = { [GITHUB]: { gate: "tests-only", private: true } };
  assert.equal(box.night({ start: "2026-12-18T23:00:00Z" }, { targets, options }).signal, "SIGKILL");
  rmSync(box.path("runs", "private"), { recursive: true });
  const files = reportFromLog({ rootDir: box.path(), runId: box.runs()[0].replace(".jsonl", "") });
  assert.equal(files.full, undefined);
  assert.match(box.report().markdown, /Private target: 4 updates tested, 2 draft PRs opened\./);
  assertNoSecrets(box);
});

test("a run without private targets has the same log in both places, and no extra report", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } }, { folders: ["backend"] });
  const { runId, report } = resultOf(box.run());
  assert.equal(report.full, undefined);
  assert.deepEqual(readdirSync(box.path("runs", "private")), [`${runId}.jsonl`]);
  assert.equal(readFileSync(box.path("runs", "private", `${runId}.jsonl`), "utf8"), readFileSync(box.path("runs", `${runId}.jsonl`), "utf8"));
  assert.ok(existsSync(box.path("reports", `${runId}.md`)));
});

test("publicConfig names several private targets by number", () => {
  const [a, b, c] = ["https://github.com/o/a", "https://github.com/o/b", "/home/me/c"];
  const options = { [a]: { private: true }, [b]: { private: false }, [c]: { private: true } };
  const shown = publicConfig({ targets: [a, b, c], options, folders: ["vault"] });
  assert.deepEqual(shown.targets, ["private target 1", b, "private target 2"]);
  assert.deepEqual(Object.keys(shown.options), shown.targets);
  assert.equal(shown.folders, "not shown");
});
