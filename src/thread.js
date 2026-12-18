import {
  createOmega,
  createWorkflowCheckpointer,
  FileWorkflowRunStore,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY as STILL_RUNNING,
  workflowRunStoreToolJournal,
} from "@future-agi/omega-core";

/** What is saved of the Omega run in `storePath`: { input, run, wasKilled }, or undefined. */
export async function savedThread(storePath) {
  const [record] = await new FileWorkflowRunStore(storePath).list();
  if (!record) return undefined;
  const { input, run, status, metadata } = record;
  return { input: input.input, run, wasKilled: status === "failed" && Boolean(metadata?.[STILL_RUNNING]) };
}

/**
 * Runs a workflow once, with its checkpoints in `storePath`. If it was killed it continues after its last
 * checkpoint, and if it had ended nothing runs again. Throws when it fails now. Returns Omega's run.
 */
export async function runThread({ storePath, threadId, workflow, input, log, providers = [] }) {
  const saved = await savedThread(storePath);
  if (saved && !saved.wasKilled) return saved.run;

  const store = new FileWorkflowRunStore(storePath);
  const app = createOmega({ journal: workflowRunStoreToolJournal(store, threadId), providers });
  const run = await app.runWorkflow(workflow, input, {
    threadId,
    checkpointer: createWorkflowCheckpointer({ store }),
    onEvent: ({ kind, checkpoint }) => {
      if (kind === "workflow.checkpointed") log("checkpoint", { checkpointId: checkpoint.id });
    },
  });
  if (run.status !== "succeeded") throw new Error(run.output?.error ?? `Run ended as ${run.status}`);
  return run;
}

export const outputOf = (run, nodeId) => run.steps.findLast((done) => done.nodeId === nodeId).output;
