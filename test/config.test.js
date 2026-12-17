import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";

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
      JSON.stringify({ target: ".", maxPullRequestsPerNight: 5, timeBudgetMinutes: 60, gitPath: executable, ...fields }),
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
  assert.deepEqual(load({}).stepTimeoutMinutes, { install: 15, build: 15, test: 30 });
  assert.equal(load({ stepTimeoutMinutes: { test: 45 } }).stepTimeoutMinutes.test, 45);
  assert.throws(() => load({ stepTimeoutMinutes: { test: 0 } }), /"stepTimeoutMinutes.test" must be above 0/);
  assert.throws(() => load({ stepTimeoutMinutes: { tset: 5 } }), /unknown step "tset"/);
});

test("npmPath and gitPath override the defaults", (t) => {
  const { load, executable } = setup(t);
  const { npmPath, gitPath } = load({ npmPath: executable });
  assert.deepEqual([npmPath, gitPath], [executable, executable]);
});

test("a command path that is not absolute, or not an executable file, stops the run", (t) => {
  const { load, dir, notExecutable } = setup(t);
  for (const setting of ["npmPath", "gitPath"]) {
    for (const path of ["npm", "./npm", "", 5]) {
      assert.throws(() => load({ [setting]: path }), new RegExp(`"${setting}" must be an absolute path`));
    }
    for (const path of [join(dir, "missing"), dir, notExecutable]) {
      assert.throws(() => load({ [setting]: path }), /is not an executable file at/);
    }
  }
});
