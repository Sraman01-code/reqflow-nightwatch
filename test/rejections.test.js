import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { test } from "node:test";
import { parseUpdateTitle, updateTitle } from "../src/fixer.js";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const outcomes = ({ items }) => items.map(({ id, status }) => `${id} ${status}`);
const count = (list, value) => list.filter((entry) => entry === value).length;
const today = () => new Date().toISOString().slice(0, 10);
const ONE = { outdated: { backend: { a: newer("1.0.1") } } };

test("a version that failed its tests is remembered and skipped, but not in another folder or a newer version", (t) => {
  const both = { backend: { a: newer("1.0.1") }, frontend: { a: newer("1.0.1") } };
  const box = sandbox(t, { outdated: both });
  box.behave({ outdated: { backend: both.backend }, fail: ["test a"] });
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a failed"]);
  const [{ date, ...rejection }, ...others] = box.rejections();
  assert.deepEqual(rejection, { folder: "backend", name: "a", version: "1.0.1", reason: "npm run test exited with 1" });
  assert.equal(date.slice(0, 10), today());
  assert.deepEqual(others, []);

  box.behave({ outdated: both });
  const second = resultOf(box.run());
  assert.deepEqual(outcomes(second), ["backend:a skipped", "frontend:a fixed"]);
  assert.equal(second.items[0].reason, `Rejected on ${today()}: npm run test exited with 1`);
  assert.equal(count(box.npmCalls(), "test a"), 2, "once in each folder");
  assert.ok(box.events().some(({ event, id }) => event === "item.skipped" && id === "backend:a"));

  box.behave({ outdated: { backend: { a: newer("1.0.2") } } });
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a fixed"]);
});

test("a failed install or build is tried again", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1") } } };
  const box = sandbox(t, { ...npm, fail: ["install a", "build b"] });
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a failed", "backend:b failed"]);
  box.behave(npm);
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a fixed", "backend:b fixed"]);
});

test("a pull request someone closed is remembered, a merged one or a stranger's is not", (t) => {
  const npm = { outdated: { backend: { a: newer("1.0.1"), b: newer("1.0.1"), c: newer("1.0.1") } } };
  const stranger = {
    number: 1,
    title: "Update c from 1.0.0 to 1.0.1 in backend",
    state: "CLOSED",
    isCrossRepository: true,
    headRefName: "nightwatch/c-1.0.1",
    closedAt: new Date().toISOString(),
  };
  const box = sandbox(t, npm, { gh: { prs: [stranger] } });
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a ready", "backend:b ready", "backend:c ready"]);
  const [a, b] = ["a", "b"].map((name) => box.github().prs.find(({ title }) => title.startsWith(`Update ${name} `)));
  box.changePr(a.number, { state: "CLOSED", closedAt: "2030-01-02T03:04:05Z" });
  box.changePr(b.number, { state: "MERGED", closedAt: "2030-01-02T03:04:05Z" });

  const { items } = resultOf(box.run());
  assert.equal(items[0].status, "skipped");
  assert.equal(items[0].reason, `Rejected on 2030-01-02: Pull request closed without merging (${a.url})`);
  assert.ok(items.slice(1).every(({ status }) => status !== "skipped"));
  assert.equal(box.rejections().length, 1);
});

test("a pull request closed by the quality gate is remembered, also without the local list", (t) => {
  const box = sandbox(t, ONE, { gh: { gate: { "nightwatch/a-1.0.1": ["failure"] } } });
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a rejected"]);
  const [pr] = box.github().prs;
  const reason = `Gate: failure (${pr.url})`;
  assert.equal(box.rejections()[0].reason, reason);

  rmSync(box.path(".omega", "rejections.json"));
  const { items } = resultOf(box.run());
  assert.equal(items[0].reason, `Rejected on ${today()}: ${reason}`);
  assert.equal(box.github().prs.length, 1);
});

test("a pull request Nightwatch itself replaced, or could not finish, does not count", (t) => {
  const box = sandbox(t, ONE, { gh: { killRun: ["pr create"] } });
  assert.equal(box.run().signal, "SIGKILL");
  resultOf(box.run({ timeBudgetMinutes: 30 })); // replaces the draft
  box.changePr(2, { state: "CLOSED", comment: "Closed by Nightwatch: it could not finish this update.", closedAt: new Date().toISOString() });
  assert.deepEqual(outcomes(resultOf(box.run({ timeBudgetMinutes: 30 }))), ["backend:a ready"]);
});

test("clearRejections empties the list for good, and a dry run leaves the list alone", (t) => {
  const box = sandbox(t, ONE, { gh: {} });
  resultOf(box.run());
  box.changePr(1, { state: "CLOSED", closedAt: new Date().toISOString() });
  const dry = resultOf(box.run({ dryRun: true }));
  assert.deepEqual(outcomes(dry), ["backend:a skipped"], "a dry run shows it too");
  assert.ok(!existsSync(box.path(".omega", "rejections.json")));

  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a skipped"]);
  assert.deepEqual(outcomes(resultOf(box.run({ dryRun: true, clearRejections: true }))), ["backend:a planned"]);
  assert.equal(box.rejections().length, 1);

  assert.deepEqual(outcomes(resultOf(box.run({ clearRejections: true }))), ["backend:a ready"]);
  assert.deepEqual(box.rejections(), []);
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:a already-open"], "the old one is not imported again");
});

test("a security fix whose version npm picks is skipped once that version was rejected", (t) => {
  const deep = { name: "deep", severity: "high", via: [{ title: "bad" }], fixAvailable: true };
  const npm = { audit: { backend: { vulnerabilities: { deep } } }, newest: { deep: "2.3.4" }, fail: ["test deep"] };
  const box = sandbox(t, npm);
  assert.deepEqual(outcomes(resultOf(box.run())), ["backend:deep failed"]);
  const [item] = resultOf(box.run()).items;
  assert.deepEqual([item.status, item.target], ["skipped", "2.3.4"]);
  assert.equal(count(box.npmCalls(), "test deep"), 1);
});

test("parseUpdateTitle reads back what updateTitle wrote", () => {
  for (const folder of [".", "apps/my app"]) {
    for (const current of ["1.0.0", null]) {
      const update = { name: "@types/node", target: "2.0.0-rc.1", folder };
      assert.deepEqual(parseUpdateTitle(updateTitle({ ...update, current })), update);
    }
  }
  assert.equal(parseUpdateTitle("Update the README"), undefined);
});
