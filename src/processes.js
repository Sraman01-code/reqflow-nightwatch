import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_STDOUT = 64 * 1024 * 1024;
const MAX_OUTPUT = 64 * 1024; // stdout and stderr together, the last part
const SIGNALS = { SIGINT: 130, SIGTERM: 143 };

/**
 * Returns run(path, args, options), which runs one command at a time and never throws for a failing one.
 * Each command gets its own process group, so a timeout also stops what it started (npm starts your test
 * runner, which starts workers). `pidFile` remembers the group for `stopLeftover`.
 */
export function createRunner(pidFile) {
  return (path, args, { cwd, env, timeoutMs }) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const child = spawn(path, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      child.once("error", reject); // could not start
      if (child.pid === undefined) return;
      writeFileSync(pidFile, JSON.stringify({ pid: child.pid, identity: processIdentity(child.pid) }));

      let stdout = "";
      let output = "";
      let timedOut = false;
      child.stdout.setEncoding("utf8").on("data", (text) => {
        if (stdout.length < MAX_STDOUT) stdout += text;
        output = (output + text).slice(-MAX_OUTPUT);
      });
      child.stderr.setEncoding("utf8").on("data", (text) => {
        output = (output + text).slice(-MAX_OUTPUT);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
      }, timeoutMs);
      // The group does not get the terminal's Ctrl-C, so pass it on before stopping.
      const onSignal = (signal) => {
        killGroup(child.pid);
        process.exit(SIGNALS[signal]);
      };
      for (const signal of Object.keys(SIGNALS)) process.once(signal, onSignal);

      child.once("exit", async (exitCode, signal) => {
        clearTimeout(timer);
        for (const name of Object.keys(SIGNALS)) process.off(name, onSignal);
        killGroup(child.pid); // a server the tests left running would also hold the output open
        await Promise.race([new Promise((done) => child.once("close", done)), sleep(1000)]);
        rmSync(pidFile, { force: true });
        resolve({ exitCode, signal, timedOut, ms: Date.now() - started, stdout, output });
      });
    });
}

/** Stops the command a killed run left behind, so it cannot write to the working copy during the next run. */
export async function stopLeftover(pidFile) {
  let leftover;
  try {
    leftover = JSON.parse(readFileSync(pidFile, "utf8"));
  } catch {
    return false; // no file, or a half-written one
  }
  const { pid, identity } = leftover;
  const isRunning = () => identity !== null && processIdentity(pid) === identity;
  const found = isRunning();
  if (found) killGroup(pid);
  for (let tries = 0; tries < 50 && isRunning(); tries++) await sleep(100);
  rmSync(pidFile, { force: true });
  return found;
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Tells a process from a later one that got the same pid. Null when it is gone, or on a system without /proc. */
function processIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${startTime}`;
  } catch {
    return null;
  }
}
