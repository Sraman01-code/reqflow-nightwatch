import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { resolveCommand } from "./commands.js";
import { loadConfig } from "./config.js";
import { DEMO_FILES } from "./demo-target.js";
import { hideHome } from "./home.js";
import { newestNight, runNight, withNightTimes } from "./night.js";
import { fullLogPath, readRunLog } from "./run-log.js";
import { acquireRunLock } from "./run-lock.js";
import { stateDirOf } from "./session.js";

const DEMO_CONFIG = {
  target: "target",
  gate: "local",
  night: { cycleMinutes: 1 },
  maxItemsPerCycle: 2, // spreads the six updates over three cycles
  maxPullRequestsPerNight: 15,
  timeBudgetMinutes: 60,
  reporter: { model: null }, // no Ollama needed
  dryRun: false,
};
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Nightwatch demo",
  GIT_AUTHOR_EMAIL: "demo@localhost",
  GIT_COMMITTER_NAME: "Nightwatch demo",
  GIT_COMMITTER_EMAIL: "demo@localhost",
};

/**
 * A short real night on a sample repo in demo/, which git ignores. Nothing is pushed: Gatekeeper uses the local gate
 * and only logs the pull requests it would open. Started again after a kill, it continues the same night. Once the
 * night is over it only says where the report is, until `reset` starts a new one. Omega's store key is in demo/ too,
 * so the demo needs nothing outside it.
 * `clock`, `runJob`, `length` and `commands` ({ npmPath, gitPath }) are there for the tests.
 */
export async function runDemo({ rootDir, reset = false, say = console.log, clock, runJob, length = "+3m", commands = {} }) {
  const dir = join(rootDir, "demo");
  const shown = (path) => relative(process.cwd(), path) || ".";
  if (reset) resetDemo(dir, say);
  process.env.OMEGA_HOME = join(dir, "omega-home");
  mkdirSync(process.env.OMEGA_HOME, { recursive: true, mode: 0o700 });
  const latest = newestNight(join(dir, ".omega", "nights"));
  if (latest?.finishedAt) {
    say(`The demo night ${latest.runId} is over. Its morning report: ${shown(join(dir, "reports", `${latest.runId}.md`))}`);
    say("To watch a new one from the start: npm run demo -- --reset");
    return { runId: latest.runId, isOver: true };
  }

  const configPath = join(dir, "demo.json");
  if (!latest) {
    makeTarget(join(dir, "target"), resolveCommand("git", commands.gitPath));
    writeFileSync(configPath, JSON.stringify({ ...DEMO_CONFIG, ...commands }, null, 2));
  }
  const config = withNightTimes(loadConfig(configPath), { start: "now", end: length });

  const pidPath = join(dir, "demo.pid");
  writeFileSync(pidPath, String(process.pid));
  // Also on Ctrl+C, which exits without the `finally` below: a stale pid could be another process by now.
  const forgetPid = () => rmSync(pidPath, { force: true });
  process.once("exit", forgetPid);
  const lasting = length.replace(/^\+(\d+)m$/, "$1 minutes").replace(/^\+(\d+)h$/, "$1 hours");
  say(`Demo: a real night of ${lasting} on a sample repo in ${shown(join(dir, "target"))}. Nothing is pushed.`);
  say(`Pull the plug any time: Ctrl+C here, or in another terminal: kill -9 $(cat ${shown(pidPath)})`);
  say("Then run npm run demo again, and it continues where it stopped.");
  try {
    const before = latest ? logOf(dir, latest.runId) : [];
    const quiet = (text, { kind } = {}) => kind !== "item" && say(text); // the printer has shown those already
    const { runId, report } = await runNight({ config, rootDir: dir, clock, runJob, say: quiet, onLine: printer(say, before) });
    const summary = readFileSync(report.markdown, "utf8").split("\n").find((line) => line.startsWith("**"));
    say(`Morning report: ${shown(report.markdown)} and ${shown(report.html)}`);
    say(summary.replaceAll("**", ""));
    say(repeatedLine(logOf(dir, runId)));
    return { runId, report };
  } finally {
    forgetPid();
    process.off("exit", forgetPid);
  }
}

/** Deletes demo/, unless a demo is running. */
function resetDemo(dir, say) {
  const lockPath = join(stateDirOf(dir), "run.lock");
  if (existsSync(lockPath)) {
    let release;
    try {
      release = acquireRunLock(lockPath);
    } catch {
      throw new Error("The demo is still running. Stop it first, then reset");
    }
    release();
  }
  rmSync(dir, { recursive: true, force: true });
  say("Removed the old demo. Starting a new one.");
}

/** The sample repo, as a git repo with one commit. One that was cut off while being made is made again. */
function makeTarget(dir, gitPath) {
  const git = (...args) =>
    execFileSync(gitPath, ["-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env: { ...process.env, ...GIT_ENV }, stdio: "pipe" });
  if (existsSync(join(dir, ".git"))) {
    try {
      git("rev-parse", "--verify", "--quiet", "HEAD");
      return;
    } catch {
      // no commit yet
    }
  }
  rmSync(dir, { recursive: true, force: true });
  for (const [file, text] of Object.entries(DEMO_FILES)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  git("init", "--quiet", "--initial-branch=main");
  git("add", ".");
  git("commit", "--quiet", "-m", "Sample repo with old packages");
}

/** The full log of a demo night so far. */
function logOf(dir, runId) {
  const path = fullLogPath(join(dir, "runs"), runId);
  return existsSync(path) ? readRunLog(path) : [];
}

const AGENTS = { branch: "fixer", install: "fixer", build: "fixer", test: "fixer", commit: "fixer", push: "gatekeeper", open_pr: "gatekeeper", gate: "gatekeeper" };
const ISO_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
const RESULTS = {
  logged: "passed every check. Its pull request was only logged",
  held: "is held for a human",
  rejected: "was refused by the gate",
  failed: "was refused",
  skipped: "was skipped",
  left: "is left for a later cycle",
  deferred: "is left for later",
};

/** Turns log lines into lines that are easy to follow. `before` is what the night logged before it was killed. */
export function printer(say, before = []) {
  let checkpoints = before.filter(({ event }) => event === "checkpoint").length;
  const versions = new Map(before.filter(({ event }) => event === "branch.finished").map(({ id, target }) => [id, target]));
  const startedAt = new Map();
  const nameOf = (id) => `${id.split(":").at(-1)}${versions.has(id) ? ` ${versions.get(id)}` : ""}`;
  const show = (who, text) => say(`${who.padEnd(10)} ${text}`);

  return (line) => {
    const { event, id } = line;
    const [, step, state] = /^(\w+)\.(started|finished|failed)$/.exec(event) ?? [];
    if (event === "checkpoint") return say(`${"".padEnd(10)}   checkpoint ${(checkpoints += 1)} saved`);
    if (step === "branch" && state === "finished") versions.set(id, line.target);
    if (AGENTS[step]) {
      const key = `${id} ${step}`;
      if (state === "started") {
        startedAt.set(key, Date.parse(line.time));
        return show(AGENTS[step], `${nameOf(id)}: ${step}...`);
      }
      const seconds = startedAt.has(key) ? ` (${((Date.parse(line.time) - startedAt.get(key)) / 1000).toFixed(1)} s)` : "";
      const how = state === "finished" ? `done${seconds}` : `FAILED: ${line.error.split("\n")[0]}`;
      return show(AGENTS[step], `${nameOf(id)}: ${step} ${how}`);
    }
    if (event.startsWith("item.") && RESULTS[line.status]) {
      versions.set(id, line.target ?? versions.get(id));
      const why = line.status === "logged" ? "" : ` (${(line.reason ?? "").split("\n")[0]})`;
      return show("result", `${nameOf(id)} ${RESULTS[line.status]}${why}`);
    }
    const lines = {
      "target.ready": () => show("scout", `got the sample repo, package folders: ${line.folders.join(", ")}`),
      "folder.scanned": () => show("scout", `scanned ${line.folder}: ${line.outdated} outdated, ${line.fixes} security fixes`),
      "queue.built": () => show("scout", `queue: ${line.items} to work on now, ${line.left} left for later cycles`),
      "pr.would_open": () => show("gatekeeper", `would open a pull request: "${line.title}"`),
      "rejection.saved": () => show("memory", `remembers that ${line.name} ${line.version} was refused`),
      "leftover.stopped": () => show("night", "stopped a command the killed run had left running"),
      heartbeat: () => show("heartbeat", hideHome(line.doing).replace(ISO_TIME, (at) => new Date(at).toLocaleTimeString("en-GB"))),
      "report.written": () => show("reporter", "wrote the morning report"),
    };
    return lines[event]?.();
  };
}

/** Says which steps ran twice. Only one that a kill cut off should: everything else is taken from the checkpoints. */
export function repeatedLine(events) {
  const starts = new Map();
  for (const { event, repo, cycle, id } of events) {
    const [, step] = /^(\w+)\.started$/.exec(event) ?? [];
    if (!AGENTS[step]) continue;
    const key = JSON.stringify([repo, cycle, id, step]);
    starts.set(key, (starts.get(key) ?? 0) + 1);
  }
  const twice = [...starts].filter(([, count]) => count > 1).map(([key]) => JSON.parse(key));
  if (twice.length === 0) return "No step ran twice.";
  const crashes = events.filter(({ event }) => event === "run.resumed").length;
  const names = twice.map(([, , id, step]) => `the ${step} step of ${id.split(":").at(-1)}`).join(", ");
  return `Steps that ran twice: ${twice.length} (${names}), cut off by ${crashes === 1 ? "the kill" : `${crashes} kills`}. Every other step ran once.`;
}
