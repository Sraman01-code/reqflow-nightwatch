import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { defineWorkflow, mapStep, toolStep, workflowEdge } from "@future-agi/omega-core";
import { aliasOf, githubRepo, publicConfig } from "./config.js";
import { fixerSteps } from "./fixer.js";
import { gatekeeperSteps } from "./gatekeeper.js";
import { githubCli } from "./gh.js";
import { pullRequestLimit } from "./limits.js";
import { scanFolder } from "./npm-scan.js";
import { step } from "./omega-step.js";
import { nightwatchPullRequests } from "./pull-requests.js";
import { buildQueue } from "./queue.js";
import { importClosed, openRejections } from "./rejections.js";
import { writeReport } from "./report.js";
import { reporterProviders, reporterSteps } from "./reporter.js";
import { createRunLog } from "./run-log.js";
import { newRunId, openSession, rejectionsPathOf, RUN_ID, stateDirOf, withRunLock } from "./session.js";
import { findPackageFolders, prepareRepo } from "./target.js";
import { outputOf, runThread, savedThread } from "./thread.js";

const MAX_TRIES_PER_NIGHT = 2; // for an update that fails for a reason that may pass, such as a network error
const NOT_HANDLED = new Set(["item.deferred", "item.left", "item.repeat"]);

/**
 * Scans the target, runs Fixer and Gatekeeper on each queue item and Reporter at the end, or continues the last
 * run if it was killed.
 * Every folder scan and every step of every item is its own Omega checkpoint, so a continued run
 * skips the finished ones. Only one run can be active at a time.
 */
export function runScout({ config, rootDir }) {
  return withRunLock(rootDir, () => runLocked({ config, rootDir, stateDir: stateDirOf(rootDir) }));
}

async function runLocked({ config, rootDir, stateDir }) {
  const unfinished = await findUnfinishedRun(stateDir, config);
  const input = unfinished ?? { runId: newRunId(Date.now()), startedAt: Date.now(), config };
  const { runId, startedAt } = input;
  const runLog = createRunLog(join(rootDir, "runs"), runId);
  const alias = aliasOf(config, config.target);
  const log = alias ? runLog.child({ private: alias }) : runLog;
  runLog(unfinished ? "run.resumed" : "run.started", { config }, { config: publicConfig(config) });

  const { execWith, openRepo } = await openSession({ rootDir, config, log });
  const repo = openRepo("");
  repo.removeGitLocks();
  const reportsDir = join(rootDir, "reports");
  mkdirSync(stateDir, { recursive: true });
  const deadline = startedAt + config.timeBudgetMinutes * 60_000;
  const steps = targetSteps({ config, log, repo, exec: execWith(log), deadline, rejectionsPath: rejectionsPathOf(rootDir) });
  try {
    const run = await runThread({
      storePath: join(stateDir, `${runId}.json`),
      threadId: runId,
      workflow: defineWorkflow({ name: "scout", steps: [...steps, ...reporterSteps({ config, log: runLog, reportsDir })] }),
      input,
      log,
      providers: reporterProviders({ config, log: runLog }),
    });
    const report = config.dryRun ? null : outputOf(run, "report").content;
    const result = { runId, logPath: log.path, scans: outputOf(run, "scan"), items: outputOf(run, "items"), report };
    runLog("run.finished", { items: result.items.length });
    return result;
  } catch (error) {
    log("run.failed", { error: error.message });
    if (config.dryRun) throw error;
    runLog("reporter.fallback", { reason: "the run failed" });
    throw Object.assign(error, { report: writeReport({ log: runLog, reportsDir }) });
  }
}

/**
 * The workflow steps that take one target from a fresh clone to judged pull requests. `maxItems` is how many updates
 * to work on at most; the rest is left for a later cycle.
 */
export function targetSteps({ config, log, repo, exec, deadline, rejectionsPath, maxItems = Infinity }) {
  const github = githubRepo(config.target);
  const gh = github && githubCli({ config, repo, exec });
  const pullRequests = github && nightwatchPullRequests({ gh, github, log, gateMode: config.gate });
  const rejections = openRejections({ path: rejectionsPath, target: config.target, dryRun: config.dryRun, log });
  const known = async (item) => handledTonight(log, item) ?? (await pullRequests?.waitingFor(item)) ?? rejections.skip(item);
  const limitReached = (branch) => (github ? pullRequestLimit({ log, config }, branch) : undefined);

  const prepare = step("prepare", "Get the target repo and list its package folders", async () => {
    const repoDir = await prepareRepo(config, repo);
    const folders = findPackageFolders(repoDir, config.folders);
    if (folders.length === 0) throw new Error(`No package.json found in ${config.target}`);
    log("target.ready", { repoDir, folders });
    return folders.map((folder) => ({ folder, dir: join(repoDir, folder) }));
  });

  const check = step("check_pull_requests", "Look again at the open pull requests", () => pullRequests.check());

  const scan = step("scan_folder", "Run npm outdated and npm audit in one folder", async ({ folder, dir }) => {
    const result = await scanFolder(folder, dir, { exec, npmPath: config.npmPath });
    const { outdated, fixes, unfixable, errors } = result;
    log("folder.scanned", { folder, outdated: outdated.length, fixes: fixes.length, unfixable, errors });
    return result;
  });

  const queue = step("build_queue", "Turn the scans into a queue with risk levels", async ({ scans }) => {
    const isCleared = log.read("rejections.cleared").some(({ repo: target }) => target === log.context.repo);
    if (config.clearRejections && !isCleared) rejections.clear();
    const found = buildQueue(scans);
    if (found.length > 0 && github) {
      await importClosed({ gh, prs: (await pullRequests.list()) ?? [], items: found, rejections, log });
    }
    const items = [];
    for (const item of found) items.push({ ...item, ...(await known(item)) });
    const fresh = items.filter(({ status }) => status !== "repeat");
    const skipped = fresh.filter(({ status }) => status === "skipped").length;
    const limit = limitReached();
    const left = new Set(fresh.filter(({ status }) => !status).slice(limit ? 0 : maxItems));
    const leftBecause = limit ?? `At most ${maxItems} updates of a target are tried in one cycle`;
    const now = fresh.filter((item) => !left.has(item));
    const counts = { items: now.length, skipped, handledBefore: items.length - fresh.length, left: left.size };
    log("queue.built", { ...counts, ...(left.size > 0 && { leftBecause }) });
    return now;
  });

  const fixer = fixerSteps({ config, repo, exec, log, deadline, rejections, known, limitReached });
  const gatekeeper = gatekeeperSteps({ config, repo, exec, log, rejections, limitReached });
  return [
    toolStep("prepare", prepare),
    ...(github ? [toolStep("check", check, { arguments: {} })] : []),
    forEach("scan", [toolStep("scan_folder", scan)], "nodes.prepare.content"),
    toolStep("queue", queue, { arguments: { scans: "{{nodes.scan}}" } }),
    forEach("items", chain({ fixer, gatekeeper }), "nodes.queue.content"),
  ];
}

/**
 * An update that an earlier cycle of this night dealt with is not done again. One that failed, but was not
 * rejected for good, gets a second try. Without a known version, any version counts: it would be the same one again.
 * Read from the log, so it also holds after a kill.
 */
function handledTonight(log, { id, target }) {
  const isSame = (version) => !target || version === target;
  const events = log.all().filter((entry) => entry.repo === log.context.repo && entry.id === id);
  const ended = events.filter(({ event, target: version }) => event.startsWith("item.") && isSame(version));
  const outcomes = [...new Map(ended.map(({ cycle, event }) => [cycle, event])).values()].filter((event) => !NOT_HANDLED.has(event));
  const failed = outcomes.filter((event) => event === "item.failed").length;
  const isRejected = events.some(({ event, version }) => event === "rejection.saved" && isSame(version));
  const isDone = outcomes.length > failed || failed >= MAX_TRIES_PER_NIGHT || (failed > 0 && isRejected);
  return isDone ? { status: "repeat", reason: "Handled earlier this night" } : undefined;
}

/** Workflow steps that hand an item from one function to the next, through all agents' steps in order. */
const chain = (agents) =>
  Object.entries(agents)
    .flatMap(([agent, steps]) => Object.entries(steps).map(([name, run]) => ({ agent, name, run })))
    .map(({ agent, name, run }, i, all) => {
      const item = i === 0 ? "{{input}}" : `{{nodes.${all[i - 1].name}.content}}`;
      const work = step(`${agent}_${name}`, `${agent}: ${name}`, (args) => run(args.item));
      return toolStep(name, work, { arguments: { item } });
    });

/** Runs `steps` in order for each list item, one item at a time. Omega saves a checkpoint after each step. */
const forEach = (id, steps, inputFrom) => {
  const ids = steps.map(({ node }) => node.id);
  const edges = ids.slice(1).map((next, i) => workflowEdge(ids[i], next));
  return mapStep(id, defineWorkflow({ name: `${id}-one`, steps, edges }), {
    inputFrom,
    outputFrom: `nodes.${ids.at(-1)}.content`,
    maxConcurrency: 1,
  });
};

/**
 * The input of the newest run with this config, if it was killed and still has time left.
 * Dry runs in between do not count. A real run with another config does: it cleaned up the killed one's work.
 */
async function findUnfinishedRun(stateDir, config) {
  // Omega writes <runId>.json when a run ends. A killed run has only <runId>.json.checkpoints.jsonl.
  const runIds = new Set(readdirSync(stateDir).map((file) => file.split(".")[0]));
  for (const runId of [...runIds].filter((id) => RUN_ID.test(id)).sort((a, b) => b.localeCompare(a))) {
    const saved = await savedThread(join(stateDir, `${runId}.json`));
    if (!saved?.input) continue;
    const { input, wasKilled } = saved;
    if (!isDeepStrictEqual(input.config, config)) {
      if (input.config.dryRun) continue;
      return undefined;
    }
    const timeLeft = input.startedAt + config.timeBudgetMinutes * 60_000 > Date.now();
    return timeLeft && wasKilled ? input : undefined;
  }
  return undefined;
}
