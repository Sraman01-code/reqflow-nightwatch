import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { readFacts } from "../src/report-facts.js";
import { toHtml, toMarkdown } from "../src/report-render.js";
import { duration, reportBlocks } from "../src/report.js";
import { newer, resultOf, sandbox } from "./fixtures/sandbox.js";

const count = (list, value) => list.filter((entry) => entry === value).length;
const WITH_MODEL = { reporter: { model: "ollama:test-model" } };
const NPM = { outdated: { backend: { alpha: newer("1.0.1"), beta: newer("1.0.1") } }, fail: ["test beta"] };
const DRAFT = {
  sentences: [
    { id: "backend:alpha", text: "alpha is at 1.0.1 now and passed its tests." },
    { id: "backend:beta", text: "The tests of beta 1.0.1 exited with 1." },
  ],
};

/** A stand-in for Ollama. `answer(request)` returns the model's text, or undefined to never answer. */
async function fakeOllama(t, answer) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const content = answer(requests.at(-1), requests.length);
    if (content === undefined) return;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ model: "test-model", message: { role: "assistant", content }, done: true, done_reason: "stop" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const stop = () => {
    server.closeAllConnections();
    server.close();
  };
  t.after(stop);
  return { requests, stop, env: { OLLAMA_HOST: `127.0.0.1:${port}` } };
}

test("the agent's text goes into a report whose facts come from the log", async (t) => {
  const ollama = await fakeOllama(t, () => JSON.stringify(DRAFT));
  const box = sandbox(t, NPM, { gh: {}, changes: WITH_MODEL });
  const result = resultOf(await box.runAside({}, ollama.env));
  assert.deepEqual(box.reports(), [`${result.runId}.html`, `${result.runId}.md`]);
  assert.equal(result.report.markdown, box.path("reports", `${result.runId}.md`));

  const { markdown, html } = box.report();
  for (const text of [
    "**1 pull request ready for review, 1 update refused, 0 skipped, 2 things for a human to look at.**",
    "\n\nThe tests of beta 1.0.1 exited with 1. alpha is at 1.0.1 now and passed its tests.\n\n",
    "| [\\#1](https://github.com/test/target/pull/1) | `alpha` 1.0.0 to 1.0.1 in backend | green | Passed the quality gate, ready for review | None |",
    "npm run test exited with 1\ntest beta went wrong",
    "**Refused:** `beta` 1.0.0 to 1.0.1 in backend. Later runs skip this version",
    "None. The run was never interrupted.",
    "The model ollama:test-model worded 2 of the 2 sentences under the summary.",
  ]) {
    assert.ok(markdown.includes(text), `${text} is in:\n${markdown}`);
  }
  assert.match(html, /^<!doctype html>/);
  assert.ok(html.includes('<a href="https://github.com/test/target/pull/1">#1</a>'));
  assert.ok(!/<script|<link|src=/.test(html), "stands alone");

  const [{ messages, format }, ...more] = ollama.requests;
  assert.equal(more.length, 0);
  assert.deepEqual(format.required, ["sentences"]);
  assert.ok(messages.some(({ content }) => content.includes("beta 1.0.0 to 1.0.1 was refused: npm run test exited with 1")));
  assert.ok(JSON.stringify(messages).length < 10_000);
  assert.equal(box.events().at(-1).event, "run.finished");
});

for (const [problem, answer, reason, changes] of [
  ["is not running", null, /failed \(.*ECONNREFUSED/],
  ["never answers", () => undefined, /did not finish within 0\.02 minutes/, { stepTimeoutMinutes: { install: 1, build: 1, test: 1, gate: 1, report: 0.02 } }],
  ["answers nonsense", () => "Sure! Here is your report.", /did not hold up against the log \(not the JSON/],
  ["makes up a number", () => JSON.stringify({ sentences: [{ id: "backend:beta", text: "beta failed 7 updates." }] }), /did not hold up against the log \(the number "7"\)/],
]) {
  test(`a model that ${problem} leaves a plain report`, async (t) => {
    const { env, stop } = await fakeOllama(t, answer);
    if (!answer) stop();
    const box = sandbox(t, NPM, { changes: { ...WITH_MODEL, ...changes } });
    resultOf(await box.runAside({}, env));
    const { markdown, html } = box.report();
    assert.match(markdown, /Plain report without a model: /);
    assert.ok(markdown.includes("beta 1.0.0 to 1.0.1 was refused: npm run test exited with 1. alpha 1.0.0 to 1.0.1 passed its tests"));
    assert.match(box.events().find(({ event }) => event === "reporter.fallback").reason, reason);
    assert.ok(markdown.includes("npm run test exited with 1\ntest beta went wrong"));
    assert.ok(!markdown.includes("7 updates"));
    assert.ok(html.includes("Plain report without a model"));
  });
}

test("an unknown provider does not stop the night", (t) => {
  const box = sandbox(t, NPM, { changes: { reporter: { model: "nonsense:x" } } });
  const { items } = resultOf(box.run());
  assert.equal(items.length, 2);
  assert.match(box.report().markdown, /Plain report without a model: .*Unknown model vendor/);
});

test("a run killed while Reporter writes continues there and reports its own crash", async (t) => {
  let nightwatch;
  const ollama = await fakeOllama(t, (_, number) => {
    if (number > 1) return JSON.stringify(DRAFT);
    nightwatch.kill("SIGKILL");
    return undefined;
  });
  const box = sandbox(t, NPM, { changes: WITH_MODEL });
  const first = await box.runAside({}, ollama.env, (child) => (nightwatch = child));
  assert.equal(first.signal, "SIGKILL");
  assert.deepEqual(box.reports(), []);

  resultOf(await box.runAside({}, ollama.env));
  assert.equal(box.runs().length, 1);
  assert.equal(count(box.npmCalls(), "test alpha"), 1);
  assert.equal(count(box.npmCalls(), "outdated backend"), 1);
  const { markdown } = box.report();
  assert.match(markdown, /The run was cut off and resumed 1 time\./);
  assert.match(markdown, /Cut off while Reporter was writing\. Last sign of life .* UTC, resumed .* UTC/);
  assert.ok(markdown.includes(DRAFT.sentences[1].text));
});

test("a run killed during an update names the step in the report", (t) => {
  const box = sandbox(t, { ...NPM, killRun: ["build beta"] });
  assert.equal(box.run().signal, "SIGKILL");
  resultOf(box.run());
  const { markdown } = box.report();
  assert.match(markdown, /Cut off during the build step of backend:beta\./);
  assert.match(markdown, /Commands a cut-off run had left running, stopped on resume: 1\./);
});

test("a run that fails still leaves a report that says so", (t) => {
  const box = sandbox(t, NPM);
  const { status, stderr } = box.run({ folders: ["missing"] });
  assert.equal(status, 1);
  assert.match(stderr, /No package\.json in folder: missing/);
  const { markdown } = box.report();
  assert.match(markdown, /\*\*The run failed before it was done\./);
  assert.match(markdown, /Went wrong:\*\* the run itself: .*No package\.json in folder: missing/);
});

test("a dry run writes no report", (t) => {
  const box = sandbox(t, NPM, { changes: { dryRun: true } });
  assert.equal(resultOf(box.run()).report, null);
  assert.deepEqual(box.reports(), []);
  assert.ok(box.events().some(({ event }) => event === "report.planned"));
});

/** A log with one update of every outcome, and a crash. */
function sampleEvents() {
  const update = (name, fields) => ({ id: `.:${name}`, folder: ".", name, current: "1.0.0", target: "1.1.0", risk: "yellow", security: null, ...fields });
  const pr = (number) => ({ number, url: `https://github.com/o/r/pull/${number}` });
  const at = (time, event, fields) => ({ time: `2026-12-18T${time}.000Z`, runId: "run", event, ...fields });
  return [
    at("01:00:00", "run.started", { config: { target: "https://github.com/o/r" } }),
    at("01:00:01", "folder.scanned", { folder: ".", unfixable: [{ name: "stuck", severity: "low" }], errors: [{ command: "npm audit", message: "no lockfile" }] }),
    at("01:00:02", "open_pr.finished", { id: ".:good", pr: pr(11) }),
    at("01:00:03", "item.ready", update("good", { status: "ready", pr: pr(11), advisories: [{ severity: "high", title: "Bad | <b>thing</b>", url: "javascript:alert(1)" }] })),
    at("01:00:04", "open_pr.finished", { id: ".:gated", pr: pr(12) }),
    at("01:00:05", "gate.started", { id: ".:gated" }),
    at("03:30:05", "run.resumed"),
    at("03:30:06", "rejection.saved", { id: ".:gated" }),
    at("03:30:07", "item.rejected", update("gated", { status: "rejected", reason: "Quality Gate failed", pr: pr(12) })),
    at("03:30:08", "item.held", update("major", { status: "held", reason: "Major update", risk: "red", target: "2.0.0" })),
    at("03:30:09", "item.skipped", update("old", { status: "skipped", reason: "Rejected on 2026-12-01: tests" })),
    { event: "log.unreadable" },
    at("03:30:10", "checkpoint"),
  ];
}

test("every outcome in the log is in the report", () => {
  const blocks = reportBlocks(readFacts(sampleEvents()));
  const markdown = toMarkdown(blocks);
  for (const text of [
    "**1 pull request ready for review, 1 update refused, 1 skipped, 6 things for a human to look at. The run was cut off and resumed 1 time.**",
    "`good` 1.0.0 to 1.1.0 in the repo root | yellow | Passed the quality gate, ready for review | high: Bad \\| \\<b\\>thing\\</b\\> |",
    "\n\ngated 1.0.0 to 1.1.0 was refused: Quality Gate failed. good 1.0.0 to 1.1.0 has no tests to run, passed the quality gate and is ready for review. major 1.0.0 to 2.0.0 is on hold: Major update.\n\n",
    "| Closed again |",
    "```text\nQuality Gate failed\n```",
    "- `old` 1.0.0 to 1.1.0 in the repo root. Rejected on 2026-12-01: tests",
    "- **Decide:** `major` 1.0.0 to 2.0.0 in the repo root. Major update",
    "- **No fix available:** `stuck` in the repo root (low)",
    "- **Went wrong:** npm audit in .: no lockfile",
    "| Total time | 2 h 30 min |",
    "| Agent steps | 3 finished, 0 failed |",
    "| Omega checkpoints saved | 1 |",
    "- Cut off during the gate step of .:gated. Last sign of life 2026-12-18 01:00:05 UTC, resumed 2026-12-18 03:30:05 UTC, 2 h 30 min later.",
  ]) {
    assert.ok(markdown.includes(text), `${text} is in:\n${markdown}`);
  }
  const html = toHtml(blocks);
  assert.ok(html.includes("high: Bad | &lt;b&gt;thing&lt;/b&gt;"), "no markup from an advisory");
  assert.ok(!html.includes("javascript:") && !markdown.includes("javascript:"), "and no unsafe link");
});

test("the page's security policy allows its own style sheet and nothing else", () => {
  const page = toHtml(reportBlocks(readFacts(sampleEvents())));
  const [, style] = /<style>([\s\S]*?)<\/style>/.exec(page);
  const hash = createHash("sha256").update(style).digest("base64");
  assert.ok(page.includes(`content="default-src 'none'; style-src 'sha256-${hash}'"`), page.slice(0, 500));
  assert.ok(!page.includes("unsafe-"));
  assert.ok(!/<[^>]+ style=/.test(page), "a style attribute would be blocked");
});

test("test output cannot break out of its block", () => {
  const output = [{ output: "\u001b[31m```\n</pre><script>alert(1)</script>" }];
  assert.equal(toMarkdown(output), "````text\n```\n</pre><script>alert(1)</script>\n````\n");
  assert.ok(toHtml(output).includes("<pre>```\n&lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt;</pre>"));
});

test("duration is easy to read", () => {
  assert.deepEqual([0, 48_400, 185_000, 22_320_000, NaN].map(duration), ["0 s", "48 s", "3 min 5 s", "6 h 12 min", "unknown"]);
});
