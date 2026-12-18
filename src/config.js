import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolveCommand } from "./commands.js";

const DEFAULT_STEP_TIMEOUTS = { install: 15, build: 15, test: 30, gate: 20, report: 10 };
const DEFAULT_MODEL = "ollama:qwen2.5:3b";
const DEFAULT_NIGHT = { start: "23:00", end: "07:00", cycleMinutes: 30 };
const MAX_TIMEOUT_MINUTES = 24 * 60;

/** Gate mode for a repo that SonarQube Cloud cannot analyse: its pull requests stay drafts. */
export const TESTS_ONLY = "tests-only";
const GATES = ["sonarcloud", TESTS_ONLY];

export const isGitUrl = (target) => /^(https?|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:/i.test(target);

/** "owner/repo" for the URL of a GitHub repo, else undefined. */
export const githubRepo = (target) =>
  /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(target)?.[1];

/** A target's short name in the log and report. */
export const repoName = (target) => githubRepo(target) ?? target;

/** The settings for one target out of the list. */
export const forTarget = ({ targets, gates, night, ...rest }, target) => ({ ...rest, target, gate: gates?.[target] ?? GATES[0] });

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
 * are relative to the config file. `gates` is the gate mode of each target, as { <target>: <mode> }.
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
  check(config.gate === undefined || config.targets === undefined, 'with "targets", set "gate" in each target');
  const listed = config.targets ?? [{ target: config.target, gate: config.gate }];
  check(Array.isArray(listed) && listed.length > 0, '"targets" must be a list of repo paths or git URLs');
  const given = listed.map((entry) => (typeof entry === "string" ? { target: entry } : entry));
  for (const entry of given) {
    const isKnown = entry instanceof Object && Object.keys(entry).every((name) => name === "target" || name === "gate");
    check(isKnown, 'each of the "targets" must be a string, or have a "target" and a "gate" and nothing else');
    const { target, gate = GATES[0] } = entry;
    check(GATES.includes(gate), `"gate" must be one of: ${GATES.join(", ")}`);
    check(typeof target === "string" && target !== "", '"target" must be a repo path or git URL');
    // The target ends up in the run log and in the clone's git config.
    check(!hasCredentials(target), '"target" must not contain a token or password. Use your git login or a local path');
  }
  const targets = given.map(({ target }) => (isGitUrl(target) ? target : resolve(dirname(path), target)));
  const gates = Object.fromEntries(targets.map((target, i) => [target, given[i].gate ?? GATES[0]]));
  check(new Set(targets.map((target) => repoName(target).toLowerCase())).size === targets.length, '"targets" has the same repo twice');
  const needsGh = targets.some((target) => githubRepo(target));
  check(
    folders === "auto" || (Array.isArray(folders) && folders.length > 0 && folders.every((f) => typeof f === "string")),
    '"folders" must be "auto" or a list of folder paths',
  );
  check(
    Number.isInteger(maxPullRequestsPerNight) && maxPullRequestsPerNight >= 0,
    '"maxPullRequestsPerNight" must be a whole number, 0 or more',
  );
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
    check(/^([01]\d|2[0-3]):[0-5]\d$/.test(night[name]), `"night.${name}" must be a time such as "${DEFAULT_NIGHT[name]}"`);
  }
  check(night.start !== night.end, '"night.start" and "night.end" must differ');
  check(
    Number.isFinite(night.cycleMinutes) && night.cycleMinutes >= 1 && night.cycleMinutes <= MAX_TIMEOUT_MINUTES,
    `"night.cycleMinutes" must be from 1 to ${MAX_TIMEOUT_MINUTES}`,
  );

  return {
    targets,
    gates,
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
