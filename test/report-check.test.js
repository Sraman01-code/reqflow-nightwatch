import assert from "node:assert/strict";
import { test } from "node:test";
import { readFacts } from "../src/report-facts.js";
import { briefFrom, checkDraft } from "../src/reporter.js";

const good = { id: "x:good", name: "good", current: "1.2.5", target: "1.2.8", security: "critical", status: "ready", checks: { test: "passed" } };
const lib = {
  id: "x:base64-js",
  name: "base64-js",
  current: "1.0.0",
  target: "2.0.0-rc.1",
  security: "high",
  status: "failed",
  reason: "npm run test exited with 1\nafter 30 s",
};
const held = { id: "x:big", name: "big", current: "1.0.0", target: "2.0.0", status: "held", reason: "Major update: a human has to decide" };
const draft = { id: "x:draft-lib", name: "draft-lib", current: "1.0.0", target: "1.0.1", status: "draft", checks: { test: "passed" } };
const updates = [lib, good, held, draft];
const facts = { story: updates, updates };
const check = ({ id }, text) => checkDraft(JSON.stringify({ sentences: [{ id, text }, { id: "x:unknown", text: "Made up." }] }), facts);

test("sentences that hold up against the log are used", () => {
  for (const [update, text] of [
    [good, "good (1.2.5 -> 1.2.8) passed its tests and the quality gate. It fixes a critical security issue."],
    [lib, "base64-js 2.0.0-rc.1 was refused because its tests exited with 1 after 30 s."],
    [lib, "The tests of base64-js returned a non-zero status, so it was refused."],
    [held, "big is a major update, so a human has to decide."],
    [draft, "draft-lib passed its tests and is a draft. No SonarQube check ran."],
  ]) {
    assert.deepEqual(check(update, text).sentences, [{ id: update.id, text }]);
  }
});

test("made-up sentences are not", () => {
  for (const [update, text, problem] of [
    [good, "good 1.2.9 passed its tests.", /"1\.2\.9"/],
    [good, "good 11.2.8 passed its tests.", /"11\.2\.8"/],
    [good, "good is the first of 3 updates.", /"3"/],
    [good, "good is ready after Two attempts.", /"Two"/],
    [good, "good passed, see https://evil.example", /a link/],
    [good, "The update passed its tests.", /does not name its package/],
    [good, "good passed, unlike base64-js.", /the package base64-js/],
    [good, "good failed its tests.", /wrong outcome/],
    [good, "good was merged.", /a merge/],
    [lib, "base64-js failed with a critical security issue.", /security, which the log does not mention/],
    [lib, "base64-js caused a crash.", /a crash, which/],
    [lib, "base64-js failed because of a breaking change.", /a breaking change, which/],
    [lib, "base64-js failed the quality gate.", /the quality gate, which/],
    [lib, "base64-js runs its tests.", /no word about what became/],
    [lib, "base64-js did not fail and is ready.", /wrong outcome/],
    [held, "big failed to update.", /no word about what became/],
    [held, "big failed, a human has to decide.", /wrong outcome/],
    [draft, "draft-lib passed its tests and is a draft.", /no word about what became/],
    [draft, "draft-lib is ready for review. No SonarQube check ran.", /wrong outcome/],
    [draft, "draft-lib passed the quality gate with no SonarQube check.", /wrong outcome/],
    [lib, "", /empty/],
    [lib, `base64-js failed ${"very ".repeat(80)}`, /too long/],
  ]) {
    const { sentences, problems } = check(update, text);
    assert.deepEqual(sentences, [], text);
    assert.ok(problems.some((found) => problem.test(found)), `${text}: ${problems}`);
  }
});

test("a draft can come in a code fence, and a broken one is no draft", () => {
  const fenced = `\`\`\`json\n${JSON.stringify({ sentences: [{ id: "x:big", text: "big is on hold." }] })}\n\`\`\``;
  assert.equal(checkDraft(fenced, facts).sentences.length, 1);
  for (const broken of [undefined, "", "{", '{"sentences": 5}', '{"sentences": [null, {"id": "x:big"}]}']) {
    assert.deepEqual(checkDraft(broken, facts).sentences, []);
  }
});

test("the request to the model stays small after a busy night", () => {
  const events = Array.from({ length: 200 }, (_, i) => ({
    event: "item.failed",
    id: `x:p${i}`,
    name: `p${i}`,
    folder: "x",
    risk: "red",
    status: "failed",
    reason: "x".repeat(5000),
  }));
  const busy = readFacts(events);
  assert.equal(busy.refused.length, 200);
  assert.ok(JSON.stringify(briefFrom(busy)).length < 8000);
});
