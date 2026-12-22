// Runs the demo in its own process with a fake clock: node run-demo.js <rootDir> <{ start, length, reset, npmPath, gitPath }>
import { runDemo } from "../../src/demo.js";
import { runThread } from "../../src/thread.js";
import { FakeClock } from "./fake-clock.js";

const [rootDir, plan] = process.argv.slice(2);
const { start, length, reset, npmPath, gitPath } = JSON.parse(plan);
const clock = new FakeClock(start);
const stop = clock.start();
const runJob = (job) => clock.during(() => runThread(job));
try {
  const say = (text) => console.log(text);
  await runDemo({ rootDir, reset, length, clock, runJob, say, commands: { npmPath, gitPath } });
} finally {
  stop();
}
