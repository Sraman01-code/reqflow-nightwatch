import assert from "node:assert/strict";
import { test } from "node:test";
import { startSchedules } from "../src/schedule.js";
import { FakeClock } from "./fixtures/fake-clock.js";

const START = "2026-12-18T23:00:00.000Z";
const MINUTE = 60_000;

/** Runs jobs on a fake clock for `minutes` and returns when each one started, in minutes. */
async function runFor(minutes, jobsFor) {
  const clock = new FakeClock(START);
  const started = {};
  const minute = () => (clock.now() - Date.parse(START)) / MINUTE;
  const wait = (ms) => new Promise((done) => clock.setTimeout(done, ms));
  const jobs = jobsFor({ clock, wait });
  for (const [name, job] of Object.entries(jobs)) {
    const { run = () => {} } = job;
    started[name] = [];
    job.run = (plan) => {
      started[name].push(minute());
      return run(plan);
    };
  }
  const errors = [];
  const stopSchedules = startSchedules({ jobs, clock, onError: (error) => errors.push(error.message) });
  const stopClock = clock.start();
  await wait(minutes * MINUTE);
  stopSchedules();
  stopClock();
  return { started, errors };
}

test("a job runs when it is due, and others go on while it takes long", async () => {
  const { started } = await runFor(100, ({ clock, wait }) => ({
    heartbeat: { everyMs: 4 * MINUTE },
    cycle: { everyMs: 30 * MINUTE, lastRunAt: clock.now() - 20 * MINUTE, run: () => wait(45 * MINUTE) },
  }));
  assert.deepEqual(started.cycle, [10, 55, 100].slice(0, started.cycle.length), "one at a time, and no catching up");
  assert.ok(started.cycle.length >= 2);
  assert.deepEqual(started.heartbeat.slice(0, 25), Array.from({ length: 25 }, (_, i) => i * 4));
});

test("a job that fails is reported, and the others go on", async () => {
  const { started, errors } = await runFor(10, () => ({
    broken: {
      everyMs: 60 * MINUTE,
      run() {
        throw new Error("disk full");
      },
    },
    heartbeat: { everyMs: 4 * MINUTE },
  }));
  assert.deepEqual(errors, ["disk full"]);
  assert.deepEqual(started.heartbeat, [0, 4, 8]);
});

test("time lost while the computer slept is not made up for", async () => {
  const { started } = await runFor(40, ({ clock }) => ({
    cycle: { everyMs: 30 * MINUTE, lastRunAt: clock.now() - 300 * MINUTE },
  }));
  assert.deepEqual(started.cycle, [0, 30]);
});
