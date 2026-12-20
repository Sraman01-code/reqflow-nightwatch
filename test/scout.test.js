import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const NPM = {
  outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1") }, frontend: { d: newer("1.0.1") } },
  audit: { frontend: { error: { code: "ENOLOCK", summary: "needs a lockfile" } } },
};
const DRY = { changes: { dryRun: true } };

test("a run killed while scanning continues in the same log, without scanning finished folders again", (t) => {
  const box = sandbox(t, { ...NPM, killRun: ["audit frontend"] }, DRY);
  for (const ignored of ["backend/node_modules/dependency", "work/clone/.git", "work/clone"]) {
    mkdirSync(join(box.target, ignored), { recursive: true });
    writeFileSync(join(box.target, ignored, "package.json"), "{}");
  }

  assert.equal(box.run().signal, "SIGKILL");
  const { items, scans } = resultOf(box.run());
  assert.deepEqual(items.map(({ id, status }) => `${id} ${status}`), [
    "backend:a planned",
    "backend:b planned",
    "frontend:d planned",
  ]);
  assert.deepEqual(scans[1].errors, [{ command: "npm audit", message: "needs a lockfile" }]);
  const backend = ["outdated backend", "audit backend"];
  const frontend = ["outdated frontend", "audit frontend"];
  assert.deepEqual(box.npmCalls(), [...backend, ...frontend, ...frontend]);

  assert.equal(box.runs().length, 1);
  const events = box.events();
  assert.ok(events.every(({ time, runId }) => !Number.isNaN(Date.parse(time)) && runId === events[0].runId));
  assert.equal(events[0].event, "run.started");
  assert.equal(events.filter(({ event }) => event === "run.resumed").length, 1);
  assert.equal(events.at(-1).event, "run.finished");
});

test("a finished run, or a killed one with another config, is not continued", (t) => {
  const box = sandbox(t, NPM, DRY);
  resultOf(box.run());
  box.behave({ ...NPM, killRun: ["audit frontend"] });
  assert.equal(box.run().signal, "SIGKILL");
  resultOf(box.run({ timeBudgetMinutes: 30 }));
  assert.equal(box.runs().length, 3);
});

test("dev dependencies are in the queue and the report, marked as dev", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1") }, "backend-dev": { tool: newer("2.0.0") } } };
  const box = sandbox(t, npm, { folders: ["backend"] });
  const { items } = resultOf(box.run());
  assert.deepEqual(items.map(({ id, dev, risk, status }) => [id, dev, risk, status]), [
    ["backend:a", false, "green", "fixed"],
    ["backend:tool", true, "red", "fixed"],
  ]);
  const manifest = JSON.parse(box.git(box.clone(), "show", `${items[1].branch}:backend/package.json`));
  assert.deepEqual([manifest.devDependencies, manifest.dependencies], [{ tool: "^2.0.0" }, { a: "^1.0.0" }]);
  const { markdown } = box.report();
  assert.ok(markdown.includes("`tool` (dev) 1.0.0 to 2.0.0 in backend"), markdown);
  assert.ok(markdown.includes("`a` 1.0.0 to 1.0.1 in backend"), markdown);
});

test("items past the time budget are deferred", (t) => {
  const box = sandbox(t, NPM);
  const { items } = resultOf(box.run({ timeBudgetMinutes: 0.0001 }));
  assert.ok(items.length === 3 && items.every(({ status }) => status === "deferred"));
  assert.ok(!box.npmCalls().some((call) => call.startsWith("install")));
});
