import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  FileWorkflowRunStore,
  mapStep,
  toolStep,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY as STILL_RUNNING,
  workflowEdge,
  workflowRunStoreToolJournal,
} from "@future-agi/omega-core";
import { fixerSteps } from "./fixer.js";
import { gatekeeperSteps } from "./gatekeeper.js";
import { githubCli } from "./gh.js";
import { scanFolder } from "./npm-scan.js";
import { step } from "./omega-step.js";
import { createRunner, stopLeftover } from "./processes.js";
import { buildQueue } from "./queue.js";
import { importClosed, openRejections } from "./rejections.js";
import { writeReport } from "./report.js";
import { reporterProviders, reporterSteps } from "./reporter.js";
import { createRunLog } from "./run-log.js";
import { acquireRunLock } from "./run-lock.js";
import { githubRepo } from "./config.js";
import { findPackageFolders, prepareRepo } from "./target.js";
import { workRepo } from "./work-repo.js";

const RUN_ID = /^\d{4}-\d\d-\d\dT[\d-]+Z$/;
const OUTPUT_TAIL = 2000; // characters of each command's output kept in the log

/**
 * Scans the target, runs Fixer and Gatekeeper on each queue item and Reporter at the end, or continues the last
 * run if it was killed.
 * Every folder scan and every step of every item is its own Omega checkpoint, so a continued run
 * skips the finished ones. Only one run can be active at a time.
 */
export async function runScout({ config, rootDir }) {
  const stateDir = join(rootDir, ".omega", "scout");
  mkdirSync(stateDir, { recursive: true });
  const releaseLock = acquireRunLock(join(stateDir, "run.lock"));
  try {
    return await runLocked({ config, rootDir, stateDir });
  } finally {
    releaseLock();
  }
}

async function runLocked({ config, rootDir, stateDir }) {
  const pidFile = join(stateDir, "child.json");
  const stoppedLeftover = await stopLeftover(pidFile);

  const unfinished = await findUnfinishedRun(stateDir, config);
  const input = unfinished ?? { runId: new Date().toISOString().replace(/[:.]/g, "-"), startedAt: Date.now(), config };
  const { runId } = input;
  const log = createRunLog(join(rootDir, "runs"), runId);
  log(unfinished ? "run.resumed" : "run.started", { config });
  if (stoppedLeftover) log("leftover.stopped");

  const run = createRunner(pidFile);
  const exec = async (path, args, options) => {
    const { output, stdout, ...result } = await run(path, args, options);
    const command = [basename(path), ...(options.shownArgs ?? args)].join(" ");
    log("command", { command, cwd: options.cwd, ...result, output: output.slice(-OUTPUT_TAIL) });
    return { ...result, output, stdout };
  };
  const workDir = join(rootDir, "work");
  const openRepo = (id) => workRepo({ dir: join(workDir, id), gitPath: config.gitPath, exec });
  const repo = openRepo(runId);
  repo.removeGitLocks();
  if (!config.dryRun) await cleanAbandonedRuns({ workDir, runId, openRepo, log });

  const store = new FileWorkflowRunStore(join(stateDir, `${runId}.json`));
  const providers = reporterProviders({ config, log });
  const app = createOmega({ journal: workflowRunStoreToolJournal(store, runId), providers });
  const rejections = openRejections({ path: join(stateDir, "..", "rejections.json"), target: config.target, dryRun: config.dryRun, log });
  const reportsDir = join(rootDir, "reports");
  const workflow = scoutWorkflow({ input, log, repo, exec, rejections, reportsDir });
  try {
    return await runWorkflow({ app, store, input, log, workflow });
  } catch (error) {
    log("run.failed", { error: error.message });
    if (config.dryRun) throw error;
    log("reporter.fallback", { reason: "the run failed" });
    throw Object.assign(error, { report: writeReport({ log, reportsDir }) });
  }
}

async function runWorkflow({ app, store, input, log, workflow }) {
  const { runId } = input;
  const run = await app.runWorkflow(workflow, input, {
    threadId: runId,
    checkpointer: createWorkflowCheckpointer({ store }),
    onEvent: ({ kind, checkpoint }) => {
      if (kind === "workflow.checkpointed") log("checkpoint", { checkpointId: checkpoint.id });
    },
  });

  if (run.status !== "succeeded") throw new Error(run.output?.error ?? `Run ended as ${run.status}`);
  const outputOf = (nodeId) => run.steps.findLast((done) => done.nodeId === nodeId).output;
  const report = input.config.dryRun ? null : outputOf("report").content;
  const result = { runId, logPath: log.path, scans: outputOf("scan"), items: outputOf("items"), report };
  log("run.finished", { items: result.items.length });
  return result;
}

function scoutWorkflow({ input: { startedAt, config }, log, repo, exec, rejections, reportsDir }) {
  const deadline = startedAt + config.timeBudgetMinutes * 60_000;

  const prepare = step("prepare", "Get the target repo and list its package folders", async () => {
    const repoDir = await prepareRepo(config, repo);
    const folders = findPackageFolders(repoDir, config.folders);
    if (folders.length === 0) throw new Error(`No package.json found in ${config.target}`);
    log("target.ready", { repoDir, folders });
    return folders.map((folder) => ({ folder, dir: join(repoDir, folder) }));
  });

  const scan = step("scan_folder", "Run npm outdated and npm audit in one folder", async ({ folder, dir }) => {
    const result = await scanFolder(folder, dir, { exec, npmPath: config.npmPath });
    const { outdated, fixes, unfixable, errors } = result;
    log("folder.scanned", { folder, outdated: outdated.length, fixes: fixes.length, unfixable, errors });
    return result;
  });

  const queue = step("build_queue", "Turn the scans into a queue with risk levels", async ({ scans }) => {
    if (config.clearRejections) rejections.clear();
    const found = buildQueue(scans);
    if (found.length > 0 && githubRepo(config.target)) {
      await importClosed({ gh: githubCli({ config, repo, exec }), items: found, rejections, log });
    }
    const items = found.map((item) => ({ ...item, ...rejections.skip(item) }));
    log("queue.built", { items: items.length, skipped: items.filter(({ status }) => status === "skipped").length });
    return items;
  });

  const fixer = fixerSteps({ config, repo, exec, log, deadline, rejections });
  const gatekeeper = gatekeeperSteps({ config, repo, exec, log, rejections });

  return defineWorkflow({
    name: "scout",
    steps: [
      toolStep("prepare", prepare),
      forEach("scan", [toolStep("scan_folder", scan)], "nodes.prepare.content"),
      toolStep("queue", queue, { arguments: { scans: "{{nodes.scan}}" } }),
      forEach("items", chain({ fixer, gatekeeper }), "nodes.queue.content"),
      ...reporterSteps({ config, log, reportsDir }),
    ],
  });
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

/** A killed run that is not continued can leave an update half done. Its finished branches stay. */
async function cleanAbandonedRuns({ workDir, runId, openRepo, log }) {
  if (!existsSync(workDir)) return;
  for (const id of readdirSync(workDir).filter((name) => RUN_ID.test(name) && name !== runId)) {
    const repo = openRepo(id);
    try {
      repo.removeGitLocks();
      if (await repo.isComplete()) {
        const deleted = await repo.reset();
        if (deleted.length > 0) log("branch.deleted", { abandonedRun: id, branches: deleted });
      } else {
        rmSync(repo.dir, { recursive: true, force: true });
      }
    } catch (error) {
      log("cleanup.failed", { abandonedRun: id, error: error.message });
    }
  }
}

/**
 * The input of the newest run with this config, if it was killed and still has time left.
 * Dry runs in between do not count. A real run with another config does: it cleaned up the killed one's work.
 */
async function findUnfinishedRun(stateDir, config) {
  // Omega writes <runId>.json when a run ends. A killed run has only <runId>.json.checkpoints.jsonl.
  const runIds = new Set(readdirSync(stateDir).map((file) => file.split(".")[0]));
  for (const runId of [...runIds].filter((id) => RUN_ID.test(id)).sort((a, b) => b.localeCompare(a))) {
    const [record] = await new FileWorkflowRunStore(join(stateDir, `${runId}.json`)).list();
    const input = record?.input.input;
    if (!input) continue;
    if (!isDeepStrictEqual(input.config, config)) {
      if (input.config.dryRun) continue;
      return undefined;
    }
    const timeLeft = input.startedAt + config.timeBudgetMinutes * 60_000 > Date.now();
    return timeLeft && record.status === "failed" && record.metadata?.[STILL_RUNNING] ? input : undefined;
  }
  return undefined;
}
