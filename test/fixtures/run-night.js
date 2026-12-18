// Runs a night in its own process with a fake clock: node run-night.js <rootDir> <config JSON> <{ start, events } JSON>
// An event is { at, npm?, pr?, kill?, block? }: the new npm.json, { number, ...changed fields }, true to kill the
// night, or a file that can no longer be written.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runNight } from "../../src/night.js";
import { runThread } from "../../src/thread.js";
import { FakeClock } from "./fake-clock.js";

const [rootDir, config, plan] = process.argv.slice(2);
const { start, events = [] } = JSON.parse(plan);

function happen({ npm, pr, kill, block }) {
  if (block) mkdirSync(block);
  if (npm) writeFileSync(join(rootDir, "npm.json"), JSON.stringify(npm));
  if (pr) {
    const path = join(rootDir, "github.json");
    const github = JSON.parse(readFileSync(path, "utf8"));
    Object.assign(github.prs.find(({ number }) => number === pr.number), pr);
    writeFileSync(path, JSON.stringify(github));
  }
  if (kill) process.kill(process.pid, "SIGKILL");
}

const clock = new FakeClock(start, events.map((event) => ({ at: event.at, run: () => happen(event) })));
const stop = clock.start();
const runJob = (job) => clock.during(() => runThread(job));
try {
  console.log(JSON.stringify(await runNight({ rootDir, config: JSON.parse(config), clock, runJob })));
} finally {
  stop();
}
