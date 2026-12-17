import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { npmEnv } from "./commands.js";

const NPM_TIMEOUT_MS = 5 * 60_000;

/** Runs both npm checks in one folder. A check that fails is reported in `errors`, never as "nothing found". */
export async function scanFolder(folder, dir, { exec, npmPath }) {
  const errors = [];
  const check = (command) =>
    npmJson(exec, npmPath, command, dir).catch((error) => {
      errors.push({ command: `npm ${command}`, message: error.message });
      return {};
    });
  const outdated = await check("outdated");
  const audit = await check("audit");
  const locked = lockedVersions(dir);

  return {
    folder,
    errors,
    outdated: Object.entries(outdated).map(([name, value]) => {
      const entry = [value].flat()[0]; // npm gives a list when several workspaces use the package
      // A fresh clone has no node_modules, so npm leaves `current` out: prefer the lockfile.
      return {
        name,
        current: locked(name) ?? entry.current ?? entry.wanted ?? null,
        wanted: entry.wanted ?? null,
        latest: entry.latest ?? null,
      };
    }),
    ...readAudit(audit, locked),
  };
}

/**
 * `fixAvailable` is false (no fix), true (a newer version fits the current range),
 * or the direct dependency to bump: { name, version, isSemVerMajor }.
 */
function readAudit({ vulnerabilities = {} }, locked) {
  const fixes = [];
  const unfixable = [];
  /** What is wrong with a package, also when that is only a problem in one of its dependencies. */
  const advisoriesOf = (name, seen = new Set()) => {
    if (seen.has(name)) return [];
    seen.add(name);
    return (vulnerabilities[name]?.via ?? []).flatMap((cause) =>
      typeof cause === "string"
        ? advisoriesOf(cause, seen)
        : [{ severity: cause.severity, title: cause.title, url: cause.url }],
    );
  };
  for (const { name, severity, via, fixAvailable } of Object.values(vulnerabilities)) {
    if (!fixAvailable) {
      unfixable.push({ name, severity });
    } else if (fixAvailable === true) {
      // Only affected through another package, which has its own entry.
      if (via.every((cause) => typeof cause === "string")) continue;
      const advisories = advisoriesOf(name);
      fixes.push({ name, severity, advisories, current: locked(name) ?? null, target: null, major: false });
    } else {
      const { name: bumped, version: target, isSemVerMajor: major } = fixAvailable;
      const advisories = advisoriesOf(name);
      fixes.push({ name: bumped, severity, advisories, current: locked(bumped) ?? null, target, major });
    }
  }
  return { fixes, unfixable };
}

function lockedVersions(dir) {
  const path = join(dir, "package-lock.json");
  const packages = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")).packages ?? {}) : {};
  return (name) => packages[`node_modules/${name}`]?.version;
}

/** Both commands exit 1 when they find something, so the JSON decides what is an error, not the exit code. */
async function npmJson(exec, npmPath, command, cwd) {
  const options = { cwd, env: npmEnv(), timeoutMs: NPM_TIMEOUT_MS };
  const { exitCode, timedOut, stdout, output } = await exec(npmPath, [command, "--json"], options);
  if (timedOut) throw new Error("timed out");
  let json;
  try {
    json = JSON.parse(stdout.trim() || (exitCode === 0 ? "{}" : ""));
  } catch {
    throw new Error(output.trim().split("\n")[0] || `exited with ${exitCode} and printed no JSON`);
  }
  if (json.error?.summary !== undefined) {
    throw new Error(json.error.summary || json.message || json.error.code || "npm failed");
  }
  return json;
}
