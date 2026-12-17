import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  FileWorkflowRunStore,
  mapStep,
  tool,
  toolStep,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY as STILL_RUNNING,
  workflowRunStoreToolJournal,
} from "@future-agi/omega-core";
import { scanFolder } from "./npm-scan.js";
import { buildQueue } from "./queue.js";
import { createRunLog } from "./run-log.js";
import { findPackageFolders, prepareRepo } from "./target.js";

/**
 * Runs Scout, or continues the last run if it was killed. Every folder scan and every queue item is
 * its own Omega checkpoint, so a continued run skips the finished ones.
 * `handleItem(item)` does the work for one queue item. Scout only lists items, so its default does nothing.
 */
export async function runScout({ config, rootDir, handleItem = async () => {} }) {
  const stateDir = join(rootDir, ".omega", "scout");
  mkdirSync(stateDir, { recursive: true });

  const unfinished = await findUnfinishedRun(stateDir, config);
  const input = unfinished ?? { runId: new Date().toISOString().replace(/[:.]/g, "-"), startedAt: Date.now(), config };
  const { runId } = input;
  const log = createRunLog(join(rootDir, "runs"), runId);
  log(unfinished ? "run.resumed" : "run.started", { config });

  const store = new FileWorkflowRunStore(join(stateDir, `${runId}.json`));
  const app = createOmega({ journal: workflowRunStoreToolJournal(store, runId) });
  const workflow = scoutWorkflow({ input, log, handleItem, cloneDir: join(stateDir, "repos", runId) });
  const run = await app.runWorkflow(workflow, input, {
    threadId: runId,
    checkpointer: createWorkflowCheckpointer({ store }),
    onEvent: ({ kind, checkpoint }) => {
      if (kind === "workflow.checkpointed") log("checkpoint", { checkpointId: checkpoint.id });
    },
  });

  if (run.status !== "succeeded") {
    const error = run.output?.error ?? `Run ended as ${run.status}`;
    log("run.failed", { error });
    throw new Error(error);
  }
  const outputOf = (nodeId) => run.steps.findLast((step) => step.nodeId === nodeId).output;
  const result = { runId, logPath: log.path, scans: outputOf("scan"), items: outputOf("items") };
  log("run.finished", { items: result.items.length });
  return result;
}

function scoutWorkflow({ input: { startedAt, config }, log, handleItem, cloneDir }) {
  const deadline = startedAt + config.timeBudgetMinutes * 60_000;

  const prepare = step("prepare", "Get the target repo and list its package folders", async () => {
    const repoDir = await prepareRepo(config.target, cloneDir, config.gitPath);
    const folders = findPackageFolders(repoDir, config.folders);
    if (folders.length === 0) throw new Error(`No package.json found in ${config.target}`);
    log("target.ready", { repoDir, folders });
    return folders.map((folder) => ({ folder, dir: join(repoDir, folder) }));
  });

  const scan = step("scan_folder", "Run npm outdated and npm audit in one folder", async ({ folder, dir }) => {
    const result = await scanFolder(folder, dir, config.npmPath);
    const { outdated, fixes, unfixable, errors } = result;
    log("folder.scanned", { folder, outdated: outdated.length, fixes: fixes.length, unfixable, errors });
    return result;
  });

  const queue = step("build_queue", "Turn the scans into a queue with risk levels", async ({ scans }) => {
    const items = buildQueue(scans);
    log("queue.built", { items: items.length });
    return items;
  });

  // Never throws: a failed Omega run starts over instead of resuming, so a bad item is recorded and skipped.
  const process = step("process_item", "Handle one queue item", async ({ callId, ...item }) => {
    let outcome = { status: "deferred", reason: "time budget used up" };
    if (Date.now() < deadline) {
      outcome = await handleItem(item).then(
        () => ({ status: "queued" }),
        (error) => ({ status: "failed", reason: error.message }),
      );
    }
    log(`item.${outcome.status}`, { ...item, ...outcome });
    return { ...item, ...outcome };
  });

  return defineWorkflow({
    name: "scout",
    steps: [
      toolStep("prepare", prepare),
      forEach("scan", scan, "nodes.prepare.content"),
      toolStep("queue", queue, { arguments: { scans: "{{nodes.scan}}" } }),
      forEach("items", process, "nodes.queue.content"),
    ],
  });
}

const step = (name, description, execute) =>
  tool({
    name,
    description,
    inputSchema: { type: "object" },
    annotations: { readOnly: true, idempotent: true }, // lets Omega re-run a step that was cut off
    execute,
  });

/** Runs `work` once per list item, one at a time. Omega saves a checkpoint after each. */
const forEach = (id, work, inputFrom) =>
  mapStep(id, defineWorkflow({ name: `${id}-one`, steps: [toolStep("work", work)], edges: [] }), {
    inputFrom,
    outputFrom: "nodes.work.content",
    maxConcurrency: 1,
  });

/** The input of the newest run, if it was killed, used the same config and still has time left. */
async function findUnfinishedRun(stateDir, config) {
  // Omega writes <runId>.json when a run ends. A killed run has only <runId>.json.checkpoints.jsonl.
  const newest = readdirSync(stateDir)
    .flatMap((file) => /^[\dTZ-]+(?=\.json)/.exec(file) ?? [])
    .sort()
    .at(-1);
  if (!newest) return undefined;
  const [record] = await new FileWorkflowRunStore(join(stateDir, `${newest}.json`)).list("failed");
  if (!record?.metadata?.[STILL_RUNNING]) return undefined;
  const { input } = record.input;
  const timeLeft = input.startedAt + config.timeBudgetMinutes * 60_000 > Date.now();
  return timeLeft && isDeepStrictEqual(input.config, config) ? input : undefined;
}
