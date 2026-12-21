import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { hideHome, publicTail } from "./home.js";
import { createRunner, stopLeftover } from "./processes.js";
import { acquireRunLock } from "./run-lock.js";
import { workRepo } from "./work-repo.js";

export const RUN_ID = /^\d{4}-\d\d-\d\dT[\d-]+Z$/;
export const newRunId = (now) => new Date(now).toISOString().replace(/[:.]/g, "-");

const OUTPUT_TAIL = 2000; // characters of each command's output kept in the log

export const stateDirOf = (rootDir) => join(rootDir, ".omega", "scout");
export const rejectionsPathOf = (rootDir) => join(rootDir, ".omega", "rejections.json");

/** Runs `work` while no other Nightwatch run, single or night, can be active. */
export async function withRunLock(rootDir, work) {
  const stateDir = stateDirOf(rootDir);
  mkdirSync(stateDir, { recursive: true });
  const releaseLock = acquireRunLock(join(stateDir, "run.lock"));
  try {
    return await work();
  } finally {
    releaseLock();
  }
}

/**
 * What a run works with: `exec` runs and logs a command, `activity.command` is the one running now, and
 * `openRepo(name)` is a clone in work/<run-id>/. Also cleans up after runs that were killed.
 */
export async function openSession({ rootDir, config, log }) {
  const pidFile = join(stateDirOf(rootDir), "child.json");
  if (await stopLeftover(pidFile)) log("leftover.stopped");

  const run = createRunner(pidFile);
  const activity = { command: null };
  const execWith = (logTo) => async (path, args, options) => {
    const command = hideHome([basename(path), ...(options.shownArgs ?? args)].join(" "));
    activity.command = command;
    try {
      const { output, stdout, ...result } = await run(path, args, options);
      logTo("command", { command, cwd: options.cwd, ...result, output: publicTail(output, OUTPUT_TAIL) });
      return { ...result, output, stdout };
    } finally {
      activity.command = null;
    }
  };

  const workDir = join(rootDir, "work");
  const openRepo = (name, logTo = log) =>
    workRepo({ dir: join(workDir, log.runId, name), gitPath: config.gitPath, exec: execWith(logTo) });
  if (!config.dryRun) {
    const cleanupLog = log.child({ cleanup: "earlier runs" }); // nobody knows any more which of those were private
    const open = (dir) => workRepo({ dir, gitPath: config.gitPath, exec: execWith(cleanupLog) });
    await cleanAbandonedRuns({ workDir, log, cleanupLog, open });
  }
  return { execWith, activity, openRepo };
}

/** A killed run that is not continued can leave an update half done. Its finished branches stay. */
async function cleanAbandonedRuns({ workDir, log, cleanupLog, open }) {
  if (!existsSync(workDir)) return;
  const abandoned = readdirSync(workDir).filter((name) => RUN_ID.test(name) && name !== log.runId);
  for (const id of abandoned) {
    for (const dir of clonesIn(join(workDir, id))) {
      const repo = open(dir);
      try {
        repo.removeGitLocks();
        if (await repo.isComplete()) {
          const deleted = await repo.reset();
          if (deleted.length > 0) cleanupLog("branch.deleted", { abandonedRun: id, branches: deleted });
        } else {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch (error) {
        log("cleanup.failed", { abandonedRun: id, error: error.message }, { abandonedRun: id, error: "see the full log" });
      }
    }
  }
}

/** A single run's folder is its clone. A night's has one clone for each target. */
function clonesIn(dir) {
  if (existsSync(join(dir, ".git"))) return [dir];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name));
}
