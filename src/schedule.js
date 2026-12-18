import { omegaDurableTaskScheduleDueState, runDueOmegaDurableTaskSchedules } from "@future-agi/omega-core";

export const systemClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

const iso = (time) => new Date(time).toISOString();

/**
 * Runs jobs on Omega's durable-task schedules. `jobs` is { name: { everyMs, lastRunAt, run(plan) } }: a job is due
 * `everyMs` after `lastRunAt`, or at once without one. Omega decides what is due but has no timer, so this sets
 * one for the moment the next job is due. A job that is still running is not started again until it is done.
 * `jobs` can be changed while this runs. `onError(error)` is called when a job fails. Returns a function that stops it.
 */
export function startSchedules({ jobs, clock, onError }) {
  const running = new Set();
  let timer;
  let stopped = false;
  let checked = Promise.resolve();

  const schedules = () =>
    Object.entries(jobs)
      .filter(([name]) => !running.has(name))
      .map(([name, { everyMs, lastRunAt }]) => ({
        scheduleId: name,
        taskId: name,
        cadence: "interval",
        intervalMs: everyMs,
        ...(lastRunAt !== undefined && { lastRunAt: iso(lastRunAt) }),
      }));

  const queue = {
    async queueDueTask(plan) {
      const { taskId: name } = plan;
      const job = jobs[name];
      if (!job || running.has(name)) return false;
      job.lastRunAt = Date.parse(plan.generatedAt);
      running.add(name);
      Promise.resolve(plan)
        .then(job.run)
        .catch(onError)
        .then(() => {
          running.delete(name);
          check();
        })
        .catch(onError);
      return true;
    },
  };

  const check = () => {
    checked = checked.then(runDue).catch(onError);
  };
  async function runDue() {
    if (stopped) return;
    clock.clearTimeout(timer);
    await runDueOmegaDurableTaskSchedules({ schedules: schedules(), queue, now: iso(clock.now()) });
    const now = clock.now();
    const next = schedules().map((schedule) => Date.parse(omegaDurableTaskScheduleDueState(schedule, iso(now)).nextRunAt));
    if (!stopped && next.length > 0) timer = clock.setTimeout(check, Math.max(0, Math.min(...next) - now));
  }

  check();
  return () => {
    stopped = true;
    clock.clearTimeout(timer);
  };
}
