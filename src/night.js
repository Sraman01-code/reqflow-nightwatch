import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineWorkflow } from "@future-agi/omega-core";
import { aliasOf, CLOCK_TIME, forTarget, publicConfig, repoName } from "./config.js";
import { logPrivateSummaries, writeReport } from "./report.js";
import { finishedStepCount, lastSignOfLife } from "./report-facts.js";
import { reporterProviders, reporterSteps } from "./reporter.js";
import { createRunLog, fullLogPath, readRunLog } from "./run-log.js";
import { startSchedules, systemClock } from "./schedule.js";
import { targetSteps } from "./scout.js";
import { newRunId, openSession, rejectionsPathOf, RUN_ID, withRunLock } from "./session.js";
import { outputOf, runThread } from "./thread.js";

const MINUTE = 60_000;
const HEARTBEAT_MS = 4 * MINUTE; // a minute to spare, so a busy moment cannot stretch it past 5
const MAX_SHOWN = 120;

/**
 * Runs the night shift: cycles over all targets from the start to the end time, then one report. Omega schedules
 * say when the heartbeat, the cycles and the end are due (see schedule.js). Each target in each cycle is an Omega
 * thread of its own, so a night that is started again continues at the step it was killed in, and one broken
 * target does not stop the others.
 * `clock` and `runJob` are there for the tests. `say(text, { kind })` prints progress, and `onLine(line)` gets each
 * line of the run log as it is written.
 */
export function runNight({ config, rootDir, clock = systemClock, runJob = runThread, say = () => {}, onLine }) {
  if (config.dryRun) {
    throw new Error('A night makes real changes, so it needs "dryRun": false. To only look, use npm run scout');
  }
  return withRunLock(rootDir, () => runLocked({ config, rootDir, clock, runJob, say, onLine }));
}

async function runLocked({ config, rootDir, clock, runJob, say, onLine }) {
  const nightsDir = join(rootDir, ".omega", "nights");
  const newest = newestNight(nightsDir);
  const unfinished = newest?.finishedAt ? undefined : newest;
  const night = unfinished ?? {
    runId: newRunId(clock.now()),
    config,
    ...nightWindow(config.night, clock.now()),
    cycle: null, // the newest one, as { number, startedAt, finishedAt }
    finishedAt: null,
  };
  const { runId, startsAt, endsAt } = night;
  const dir = join(nightsDir, runId);
  mkdirSync(dir, { recursive: true });
  const save = () => saveNight(dir, night);
  save();

  // A night keeps the settings it started with. Only the commands may have moved, after a Node update for one.
  const { npmPath, gitPath, ghPath } = config;
  const settings = { ...night.config, npmPath, gitPath, ghPath: ghPath ?? night.config.ghPath };
  const everyMs = settings.night.cycleMinutes * MINUTE;
  const reportsDir = join(rootDir, "reports");

  const runsDir = join(rootDir, "runs");
  const before = existsSync(fullLogPath(runsDir, runId)) ? readRunLog(fullLogPath(runsDir, runId)) : [];
  const log = createRunLog(runsDir, runId, clock.now, onLine);
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const plan = { ...settings.night, timeZone, startsAt: iso(startsAt), endsAt: iso(endsAt) };
  if (unfinished) say(resumeLine({ runId, events: before, night, isOver: clock.now() >= endsAt }));
  else say(`Night ${runId}: ${local(startsAt)} to ${local(endsAt)}`);
  log(unfinished ? "run.resumed" : "run.started", { config: settings, night: plan }, { config: publicConfig(settings), night: plan });
  const { execWith, activity, openRepo } = await openSession({ rootDir, config: settings, log });

  let isBroken = false;
  const isOver = () => isBroken || clock.now() >= endsAt;
  let phase = null; // goes into the public log
  let showsCommand = true;
  let working = Promise.resolve();
  const end = Promise.withResolvers();
  const jobs = {
    heartbeat: { everyMs: HEARTBEAT_MS, run: () => log("heartbeat", { doing: doing(), last: log.last() }) },
    end: { everyMs: endsAt - startsAt, lastRunAt: startsAt, run: end.resolve },
    cycle: { everyMs, lastRunAt: lastCycleAt(), run: () => (working = runCycle()) },
  };
  // Failed updates and targets are dealt with in the cycle. What gets here, such as a full disk, ends the night
  // with an error, and it can be continued.
  const onError = (error) => {
    isBroken = true;
    end.reject(error);
  };
  const stopSchedules = startSchedules({ jobs, clock, onError });
  try {
    await end.promise;
    delete jobs.cycle;
    if (night.cycle && !night.cycle.finishedAt) say("The end time has come. Finishing the update in progress");
    await working;

    phase = "writing the report";
    const report = await reportNight();
    log("run.finished", { cycles: night.cycle?.number ?? 0 });
    night.finishedAt = clock.now();
    save();
    return { runId, logPath: log.path, cycles: night.cycle?.number ?? 0, report };
  } finally {
    stopSchedules();
    await working.catch(() => {}); // the run lock has to hold until nothing runs any more
  }

  /** Makes the first cycle due at the start time, and one that was cut off due at once. */
  function lastCycleAt() {
    if (!night.cycle) return startsAt - everyMs;
    return night.cycle.finishedAt ? night.cycle.startedAt : undefined;
  }

  function doing() {
    if (phase) return activity.command && showsCommand ? `${phase}, running ${activity.command.slice(0, MAX_SHOWN)}` : phase;
    if (clock.now() < startsAt) return `waiting for the night to start at ${iso(startsAt)}`;
    const next = jobs.cycle ? Math.max(clock.now(), (jobs.cycle.lastRunAt ?? 0) + everyMs) : endsAt;
    return next < endsAt ? `waiting for the next cycle at ${iso(next)}` : `waiting for the night to end at ${iso(endsAt)}`;
  }

  async function runCycle() {
    if (isOver()) return; // a cycle that was cut off before the end is not continued after it
    const isCutOff = night.cycle && !night.cycle.finishedAt;
    if (!isCutOff) night.cycle = { number: (night.cycle?.number ?? 0) + 1, startedAt: clock.now(), finishedAt: null };
    save();
    const { number } = night.cycle;
    log(isCutOff ? "cycle.resumed" : "cycle.started", { cycle: number });
    say(`Cycle ${number}${isCutOff ? ", continued" : ""}`);
    for (const [i, target] of settings.targets.entries()) {
      if (isOver()) break;
      const alias = aliasOf(settings, target);
      showsCommand = !alias;
      phase = `cycle ${number}, target ${i + 1} of ${settings.targets.length}: ${alias ?? repoName(target)}`;
      await runTarget({ number, i, target, alias });
    }
    phase = null;
    showsCommand = true;
    night.cycle.finishedAt = clock.now();
    save();
    log("cycle.finished", { cycle: number });
    const next = jobs.cycle ? Math.max(clock.now(), jobs.cycle.lastRunAt + everyMs) : endsAt;
    const then = next < endsAt ? `The next cycle starts at ${time(next)}` : `The night ends at ${time(endsAt)}`;
    say(`Cycle ${number} done. ${then}`);
  }

  async function runTarget({ number, i, target, alias }) {
    const targetLog = log.child({ repo: repoName(target), cycle: number, private: alias });
    try {
      const repo = openRepo(String(i + 1), targetLog);
      repo.removeGitLocks();
      const targetConfig = forTarget(settings, target);
      const exec = execWith(targetLog);
      const rejectionsPath = rejectionsPathOf(rootDir);
      const name = `cycle-${number}-target-${i + 1}`;
      const maxItems = targetConfig.maxItemsPerCycle;
      const steps = targetSteps({ config: targetConfig, log: targetLog, repo, exec, deadline: endsAt, rejectionsPath, maxItems });
      const run = await runJob({
        storePath: join(dir, `${name}.json`),
        threadId: `${runId}/${name}`,
        workflow: defineWorkflow({ name: "night-target", steps }),
        input: { target, cycle: number },
        log: targetLog,
      });
      if (run.status === "succeeded") for (const item of outputOf(run, "items")) say(`  ${describe(item)}`, { kind: "item" });
    } catch (error) {
      targetLog("target.failed", { error: error.message }); // the next cycle tries it again
      say(`  ${repoName(target)} failed: ${error.message.split("\n")[0]}`);
    }
    if (alias) logPrivateSummaries(log); // for a report from the public log alone, should the night never be continued
  }

  async function reportNight() {
    try {
      const run = await runJob({
        storePath: join(dir, "report.json"),
        threadId: `${runId}/report`,
        workflow: defineWorkflow({ name: "night-report", steps: reporterSteps({ config: settings, log, reportsDir }) }),
        input: { runId },
        log,
        providers: reporterProviders({ config: settings, log }),
      });
      return outputOf(run, "report").content;
    } catch (error) {
      log("reporter.fallback", { reason: `the Reporter step failed (${error.message})` });
      return writeReport({ log, reportsDir });
    }
  }
}

const describe = ({ name, target, folder, status, reason, pr }) =>
  `${name} ${target} in ${folder}: ${status}${status === "ready" || status === "draft" ? ` ${pr.url}` : ""}${reason ? ` (${reason.split("\n")[0]})` : ""}`;

/** What a night that is started again says first: where it goes on, and how much it does not do again. */
function resumeLine({ runId, events, night, isOver }) {
  const { during } = lastSignOfLife(events);
  const target = events.findLast(({ event, id }) => event === "branch.finished" && id === during?.id)?.target;
  let place;
  if (during?.id) place = `the ${during.step} step of ${during.id.split(":").at(-1)}${target ? ` ${target}` : ""}`;
  else if (during) place = "the report";
  else if (night.cycle && !night.cycle.finishedAt) place = `cycle ${night.cycle.number}, between two steps`;
  else place = night.cycle ? `the wait after cycle ${night.cycle.number}` : "the wait for the first cycle";
  const checkpoints = events.filter(({ event }) => event === "checkpoint").length;
  const line = `Resuming night ${runId} from ${place}, skipping ${finishedStepCount(events)} finished steps (${checkpoints} checkpoints saved)`;
  return isOver ? `${line}. Its end time has passed, so it goes straight to the report` : line;
}

const iso = (time) => new Date(time).toISOString();
const time = (at) => new Date(at).toLocaleTimeString("en-GB");
const local = (time) => new Date(time).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

const NIGHT_LENGTH = /^\+(\d{1,4})([mh])$/;
const lengthOf = (end) => {
  const [, amount, unit] = NIGHT_LENGTH.exec(end) ?? [];
  return amount && Number(amount) * (unit === "h" ? 60 : 1) * MINUTE;
};

/** The config with other night times from the command line: "now" or "23:00" to start, "07:00" or "+60m" to end. */
export function withNightTimes(config, { start = config.night.start, end = config.night.end }) {
  if (start !== "now" && !CLOCK_TIME.test(start)) throw new Error('--start must be "now" or a time such as "23:00"');
  const length = lengthOf(end);
  const isLength = length > 0 && length <= 24 * 60 * MINUTE;
  if (!isLength && !CLOCK_TIME.test(end)) {
    throw new Error('--end must be a time such as "07:00", or a length of at most a day such as "+60m" or "+8h"');
  }
  if (start === end) throw new Error("--start and --end must differ");
  return { ...config, night: { ...config.night, start, end } };
}

/**
 * The night that `now` is in, or else the next one, for { start: "23:00", end: "07:00" } in local time.
 * See `withNightTimes` for what else `start` and `end` can be.
 */
export function nightWindow({ start, end }, now) {
  const today = new Date(now);
  const length = lengthOf(end);
  const at = (day, time) => {
    const [hours, minutes] = time.split(":").map(Number);
    return new Date(today.getFullYear(), today.getMonth(), today.getDate() + day, hours, minutes).getTime();
  };
  if (start === "now") return { startsAt: now, endsAt: length ? now + length : [at(0, end), at(1, end)].find((time) => time > now) };
  const nextDay = end <= start ? 1 : 0;
  const windows = [-1, 0, 1].map((day) => {
    const startsAt = at(day, start);
    return { startsAt, endsAt: length ? startsAt + length : at(day + nextDay, end) };
  });
  return windows.find(({ endsAt }) => now < endsAt);
}

function saveNight(dir, night) {
  const path = join(dir, "night.json");
  // Written to disk and then renamed, so a power cut cannot leave half a file.
  writeFileSync(`${path}.tmp`, JSON.stringify(night, null, 2), { flush: true });
  renameSync(`${path}.tmp`, path);
}

/** The saved state of the newest night in `nightsDir`, finished or not, or undefined. */
export function newestNight(nightsDir) {
  if (!existsSync(nightsDir)) return undefined;
  const newest = readdirSync(nightsDir)
    .filter((id) => RUN_ID.test(id) && existsSync(join(nightsDir, id, "night.json")))
    .sort((a, b) => b.localeCompare(a))[0];
  return newest && JSON.parse(readFileSync(join(nightsDir, newest, "night.json"), "utf8"));
}
