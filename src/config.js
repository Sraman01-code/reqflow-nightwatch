import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolveCommand } from "./commands.js";

const DEFAULT_STEP_TIMEOUTS = { install: 15, build: 15, test: 30, gate: 20, report: 10 };
const DEFAULT_MODEL = "ollama:qwen2.5:3b";
const DEFAULT_NIGHT = { start: "23:00", end: "07:00", cycleMinutes: 30 };
const MAX_TIMEOUT_MINUTES = 24 * 60;
export const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Gate mode for a repo that SonarQube Cloud cannot analyse: its pull requests stay drafts. */
export const TESTS_ONLY = "tests-only";
/** Gate mode for the demo: nothing is pushed, and pull requests are only logged after a local check. */
export const LOCAL_GATE = "local";
const GATES = ["sonarcloud", TESTS_ONLY, LOCAL_GATE];

/** What can differ per target. `targetPullRequestLimit` is its own maxPullRequestsPerNight, null for none. */
const DEFAULT_OPTIONS = { gate: GATES[0], private: false, maxItemsPerCycle: 5, targetPullRequestLimit: null };
const TARGET_KEYS = ["target", "gate", "private", "maxPullRequestsPerNight", "maxItemsPerCycle"];

export const isGitUrl = (target) => /^(https?|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:/i.test(target);

/** "owner/repo" for the URL of a GitHub repo, else undefined. */
export const githubRepo = (target) =>
  /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(target)?.[1];

/** A target's short name in the log and report. */
export const repoName = (target) => githubRepo(target) ?? target;

/** The settings for one target out of the list. */
export const forTarget = ({ targets, options, night, ...rest }, target) => ({ ...rest, target, ...DEFAULT_OPTIONS, ...options?.[target] });

/** What the public log and report call a private target, or undefined for any other. */
export function aliasOf({ targets = [], options, private: isPrivate }, target) {
  if (isPrivate) return "private target";
  const hidden = targets.filter((candidate) => options?.[candidate]?.private);
  if (!hidden.includes(target)) return undefined;
  return hidden.length === 1 ? "private target" : `private target ${hidden.indexOf(target) + 1}`;
}

/** The settings as the public log may have them: without anything that tells what a private target is. */
export function publicConfig(config) {
  const { target, targets, options = {}, folders } = config;
  const nameOf = (name) => aliasOf(config, name) ?? name;
  const names = targets ?? [target];
  if (names.every((name) => nameOf(name) === name)) return config;
  return {
    ...config,
    ...(targets ? { targets: targets.map(nameOf) } : { target: nameOf(target) }),
    options: Object.fromEntries(Object.entries(options).map(([name, value]) => [nameOf(name), value])),
    folders: folders === "auto" ? folders : "not shown",
  };
}

/** True for https://<token>@host/... and <user>:<password>@host. The user name in ssh://git@host is no secret. */
function hasCredentials(target) {
  if (!URL.canParse(target)) return false;
  const { protocol, username, password } = new URL(target);
  return password !== "" || (username !== "" && protocol.startsWith("http"));
}

function readJson(path) {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path}: not valid JSON`); // the original message quotes the file's contents
  }
}

/**
 * Reads and checks config.json. One `target` and a list of `targets` both end up in `targets`, and relative paths
 * are relative to the config file. `options` has what is set per target, as { <target>: { ...DEFAULT_OPTIONS } }.
 * `npmPath`, `gitPath` and `ghPath` are optional there, and checked absolute paths in the result.
 * Only a GitHub target needs gh, so `ghPath` can be null for others.
 */
export function loadConfig(path) {
  const config = readJson(path);
  const { folders = "auto", maxPullRequestsPerNight, timeBudgetMinutes, dryRun = true } = config;

  const check = (ok, message) => {
    if (!ok) throw new Error(`${path}: ${message}`);
  };
  check(config.target === undefined || config.targets === undefined, 'use either "target" or "targets", not both');
  for (const name of ["gate", "private"]) {
    check(config[name] === undefined || config.targets === undefined, `with "targets", set "${name}" in each target`);
  }
  const isLimit = (value, least) => Number.isInteger(value) && value >= least;
  const { maxItemsPerCycle = DEFAULT_OPTIONS.maxItemsPerCycle } = config;
  const listed = config.targets ?? [{ target: config.target, gate: config.gate, private: config.private }];
  check(Array.isArray(listed) && listed.length > 0, '"targets" must be a list of repo paths or git URLs');
  const given = listed.map((entry) => (typeof entry === "string" ? { target: entry } : entry));
  for (const entry of given) {
    const isKnown = entry instanceof Object && Object.keys(entry).every((name) => TARGET_KEYS.includes(name));
    check(isKnown, `each of the "targets" must be a string, or have ${TARGET_KEYS.join(", ")} and nothing else`);
    const { target, gate = GATES[0], private: isPrivate = false, maxPullRequestsPerNight: own = null } = entry;
    check(GATES.includes(gate), `"gate" must be one of: ${GATES.join(", ")}`);
    check(typeof isPrivate === "boolean", '"private" must be true or false');
    check(own === null || isLimit(own, 0), 'a target\'s "maxPullRequestsPerNight" must be a whole number, 0 or more');
    check(isLimit(entry.maxItemsPerCycle ?? maxItemsPerCycle, 1), '"maxItemsPerCycle" must be a whole number, 1 or more');
    check(typeof target === "string" && target !== "", '"target" must be a repo path or git URL');
    // The target ends up in the run log and in the clone's git config.
    check(!hasCredentials(target), '"target" must not contain a token or password. Use your git login or a local path');
  }
  const targets = given.map(({ target }) => (isGitUrl(target) ? target : resolve(dirname(path), target)));
  const options = Object.fromEntries(
    given.map((entry, i) => {
      const { gate, private: isPrivate, targetPullRequestLimit } = DEFAULT_OPTIONS;
      const own = {
        gate: entry.gate ?? gate,
        private: entry.private ?? isPrivate,
        maxItemsPerCycle: entry.maxItemsPerCycle ?? maxItemsPerCycle,
        targetPullRequestLimit: entry.maxPullRequestsPerNight ?? targetPullRequestLimit,
      };
      return [targets[i], own];
    }),
  );
  check(new Set(targets.map((target) => repoName(target).toLowerCase())).size === targets.length, '"targets" has the same repo twice');
  const needsGh = targets.some((target) => githubRepo(target));
  check(
    folders === "auto" || (Array.isArray(folders) && folders.length > 0 && folders.every((f) => typeof f === "string")),
    '"folders" must be "auto" or a list of folder paths',
  );
  check(isLimit(maxPullRequestsPerNight, 0), '"maxPullRequestsPerNight" must be a whole number, 0 or more');
  check(Number.isFinite(timeBudgetMinutes) && timeBudgetMinutes > 0, '"timeBudgetMinutes" must be above 0');
  check(typeof dryRun === "boolean", '"dryRun" must be true or false');
  const { clearRejections = false, reporter = {} } = config;
  check(typeof clearRejections === "boolean", '"clearRejections" must be true or false');
  const { model = DEFAULT_MODEL } = reporter ?? {};
  check(
    model === null || (typeof model === "string" && /^[\w-]+:\S+$/.test(model)),
    '"reporter.model" must be null or <provider>:<model>, such as "ollama:qwen2.5:3b"',
  );
  const stepTimeoutMinutes = { ...DEFAULT_STEP_TIMEOUTS, ...config.stepTimeoutMinutes };
  const steps = Object.keys(DEFAULT_STEP_TIMEOUTS);
  check(
    Object.keys(stepTimeoutMinutes).length === steps.length,
    `"stepTimeoutMinutes" has an unknown step. The steps are ${steps.join(", ")}`,
  );
  for (const step of steps) {
    const minutes = stepTimeoutMinutes[step];
    check(
      Number.isFinite(minutes) && minutes > 0 && minutes <= MAX_TIMEOUT_MINUTES,
      `"stepTimeoutMinutes.${step}" must be above 0 and at most ${MAX_TIMEOUT_MINUTES}`,
    );
  }
  const night = { ...DEFAULT_NIGHT, ...config.night };
  for (const name of ["start", "end"]) {
    check(CLOCK_TIME.test(night[name]), `"night.${name}" must be a time such as "${DEFAULT_NIGHT[name]}"`);
  }
  check(night.start !== night.end, '"night.start" and "night.end" must differ');
  check(
    Number.isFinite(night.cycleMinutes) && night.cycleMinutes >= 1 && night.cycleMinutes <= MAX_TIMEOUT_MINUTES,
    `"night.cycleMinutes" must be from 1 to ${MAX_TIMEOUT_MINUTES}`,
  );

  return {
    targets,
    options,
    night: { start: night.start, end: night.end, cycleMinutes: night.cycleMinutes },
    folders,
    maxPullRequestsPerNight,
    timeBudgetMinutes,
    stepTimeoutMinutes,
    dryRun,
    clearRejections,
    reporter: { model },
    npmPath: resolveCommand("npm", config.npmPath),
    gitPath: resolveCommand("git", config.gitPath),
    ghPath: needsGh || config.ghPath !== undefined ? resolveCommand("gh", config.ghPath) : null,
  };
}
