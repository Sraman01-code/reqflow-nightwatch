import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { hideHome, publicTail } from "../src/home.js";
import { reportFromLog } from "../src/report.js";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const HOME = "/home/me.x";

test("hideHome replaces the home folder, but no folder that only starts like it", () => {
  for (const [text, hidden] of [
    ["/home/me.x/app and '/home/me.x'", "~/app and '~'"],
    ["file:///home/me.x/a.js:1:2", "file://~/a.js:1:2"],
    ["\u001b[31m/home/me.x/a", "\u001b[31m~/a"],
    ["/home/me.x2/a /home/me.x-old/a /home/meyx/a", "/home/me.x2/a /home/me.x-old/a /home/meyx/a"],
  ]) {
    assert.equal(hideHome(text, HOME), hidden);
  }
  assert.equal(hideHome("/usr/bin", "/"), "/usr/bin");
});

test("a cut through the path never leaves a part of it", () => {
  const text = `failed in ${HOME}/app/a.js`;
  for (let length = 1; length <= text.length; length++) assert.ok(!publicTail(text, length, HOME).includes("me.x"), `${length}`);
});

/** The sandbox's folder is the home folder here, so every path in it has to be hidden. */
function assertHidden(box) {
  const files = [...box.runs().map((file) => box.path("runs", file)), ...box.reports().map((file) => box.path("reports", file))];
  assert.ok(files.length >= 3);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const at = text.indexOf(basename(box.path()));
    assert.equal(at, -1, `${file}: ${text.slice(Math.max(0, at - 200), at + 100)}`);
  }
}

test("the public log and report have ~ for the home folder, the private log has the real paths", async (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } }, { folders: ["backend"] });
  const { runId } = resultOf(await box.runAside({}, { HOME: box.path() }));
  assertHidden(box);
  assert.ok(box.events().some(({ event, cwd }) => event === "command" && cwd.startsWith(`~/work/${runId}`)));
  assert.equal(box.events()[0].config.target, "~/target");
  assert.ok(box.report().html.includes("<td>~/target</td>"));
  assert.ok(readFileSync(box.path("runs", "private", `${runId}.jsonl`), "utf8").includes(box.target));
});

test("an error that names a path is hidden too", async (t) => {
  const box = sandbox(t, {});
  const { status } = await box.runAside({ target: box.path("missing") }, { HOME: box.path() });
  assert.equal(status, 1);
  assertHidden(box);
  assert.ok(box.report().html.includes("Target repo not found: ~/missing"));
});

test("a report from an older log with real paths hides them", (t) => {
  const box = sandbox(t, { outdated: { backend: { a: newer("1.0.1") } } }, { folders: ["backend"] });
  const { runId } = resultOf(box.run());
  const path = box.path("runs", `${runId}.jsonl`);
  assert.ok(readFileSync(path, "utf8").includes(box.target), "another home folder, so nothing was hidden");

  const { HOME: realHome } = process.env;
  t.after(() => {
    process.env.HOME = realHome;
  });
  process.env.HOME = box.path();
  reportFromLog({ rootDir: box.path(), runId });
  writeFileSync(path, hideHome(readFileSync(path, "utf8")));
  assertHidden(box);
});
