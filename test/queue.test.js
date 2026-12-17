import assert from "node:assert/strict";
import { test } from "node:test";
import { buildQueue, bumpType } from "../src/queue.js";

const scan = (fields) => ({ folder: "backend", outdated: [], fixes: [], ...fields });
const summary = (items) => items.map(({ name, target, risk, security }) => [name, target, risk, security]);

test("bumpType compares versions", () => {
  assert.equal(bumpType("1.2.3", "1.2.4"), "patch");
  assert.equal(bumpType("1.2.3", "1.10.0"), "minor");
  assert.equal(bumpType("1.2.3", "2.0.0"), "major");
  assert.equal(bumpType("2.0.0-rc.1", "2.0.0"), "patch");
  assert.equal(bumpType("2.0.0", "2.0.0"), null);
  assert.equal(bumpType("3.0.0-beta.1", "2.9.0"), null, "a downgrade is not an update");
  assert.equal(bumpType("1.0.0", "git"), null);
});

test("patch is green, minor is yellow, major is red, safest first", () => {
  const outdated = [
    { name: "major", current: "1.0.0", wanted: "1.0.0", latest: "2.0.0" },
    { name: "minor", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" },
    { name: "patch", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" },
    { name: "same", current: "1.0.0", wanted: "1.0.0", latest: "1.0.0" },
  ];
  assert.deepEqual(summary(buildQueue([scan({ outdated })])), [
    ["patch", "1.0.1", "green", null],
    ["minor", "1.1.0", "yellow", null],
    ["major", "2.0.0", "red", null],
  ]);
});

test("a security fix takes the smallest fixing bump and is red only if that is major", () => {
  const outdated = [{ name: "inRange", current: "1.0.0", wanted: "1.0.5", latest: "3.0.0" }];
  const fixes = [
    { name: "inRange", severity: "high", current: "1.0.0", target: null, major: false },
    { name: "needsMajor", severity: "low", current: "1.0.0", target: "2.0.0", major: true },
    { name: "needsMajor", severity: "critical", current: "1.0.0", target: "2.0.0", major: true },
    { name: "transitive", severity: "moderate", current: "1.0.0", target: null, major: false },
  ];
  assert.deepEqual(summary(buildQueue([scan({ outdated, fixes })])), [
    ["inRange", "1.0.5", "green", "high"],
    ["transitive", null, "yellow", "moderate"],
    ["needsMajor", "2.0.0", "red", "critical"],
  ]);
});
