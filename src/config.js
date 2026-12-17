import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolveCommand } from "./commands.js";

export const isGitUrl = (target) => /^(https?|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:/.test(target);

/**
 * Reads and checks config.json. A relative `target` path is relative to the config file.
 * `npmPath` and `gitPath` are optional there, and always checked absolute paths in the result.
 */
export function loadConfig(path) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  const { target, folders = "auto", maxPullRequestsPerNight, timeBudgetMinutes, dryRun = true } = config;

  const check = (ok, message) => {
    if (!ok) throw new Error(`${path}: ${message}`);
  };
  check(typeof target === "string" && target !== "", '"target" must be a repo path or git URL');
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

  return {
    target: isGitUrl(target) ? target : resolve(dirname(path), target),
    folders,
    maxPullRequestsPerNight,
    timeBudgetMinutes,
    dryRun,
    npmPath: resolveCommand("npm", config.npmPath),
    gitPath: resolveCommand("git", config.gitPath),
  };
}
